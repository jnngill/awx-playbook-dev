// Headless pieces shared by the extension, preflight and the command-line tool: git snapshots of the
// project and running one ansible-runner job in an execution environment. No vscode imports.
import * as fs from 'fs';
import * as path from 'path';
import { spawn, execFile, ChildProcess } from 'child_process';
import { LOCAL_ENGINE, deepMounts, localJobEnv } from './hostEnv';
import { BuildInput, ContainerOptions, entryEnv, buildContainerArgs, buildPrivateDir, maskSecrets } from './jobBuilder';
import { HostSummary, JobStatus, summarizeStats } from './jobTypes';

export type ProjectSource = 'workspace' | 'tracked' | 'head';

export function execText(cmd: string, args: string[], cwd?: string, timeout = 30000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).toString().trim())) : resolve(stdout.toString())
    )
  );
}

export async function detectEngineHeadless(preferred: string[] = ['podman', 'docker']): Promise<string | undefined> {
  for (const c of preferred) {
    try {
      await execText(c, ['--version']);
      return c;
    } catch {
      /* next */
    }
  }
  return undefined;
}

// ---------------- git ----------------

export interface GitInfo {
  isRepo: boolean;
  head?: string;
  branch?: string;
  /** Tracked files with changes not in HEAD (staged or not). */
  changed: string[];
  /** Files git would add with "git add ." (not ignored, not tracked). */
  untracked: string[];
}

/** Parse `git status --porcelain=v1 -z` output. */
export function parsePorcelain(out: string): { changed: string[]; untracked: string[] } {
  const changed: string[] = [];
  const untracked: string[] = [];
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const code = e.slice(0, 2);
    const file = e.slice(3);
    if (code === '??') untracked.push(file);
    else if (code !== '!!') changed.push(file);
    if (code[0] === 'R' || code[0] === 'C') i++; // rename/copy: next entry is the old path
  }
  return { changed, untracked };
}

export async function gitInfo(root: string): Promise<GitInfo> {
  try {
    const top = (await execText('git', ['rev-parse', '--show-toplevel'], root)).trim();
    if (!top) return { isRepo: false, changed: [], untracked: [] };
  } catch {
    return { isRepo: false, changed: [], untracked: [] };
  }
  let head: string | undefined;
  let branch: string | undefined;
  try {
    head = (await execText('git', ['rev-parse', 'HEAD'], root)).trim();
  } catch {
    /* no commits yet */
  }
  try {
    branch = (await execText('git', ['rev-parse', '--abbrev-ref', 'HEAD'], root)).trim();
  } catch {
    /* ignore */
  }
  const { changed, untracked } = parsePorcelain(await execText('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.'], root));
  return { isRepo: true, head, branch, changed, untracked };
}

/** Paths in git status are relative to the repository top; make them relative to the project folder. */
export async function repoPrefix(root: string): Promise<string> {
  return (await execText('git', ['rev-parse', '--show-prefix'], root)).trim();
}

/** Read-only view of the project as the controller would sync it. */
export interface ProjectView {
  source: ProjectSource;
  rev?: string;
  files(): Promise<string[]>; // project-relative, posix
  read(rel: string): Promise<string | undefined>;
  /** Read many files at once; much faster than read() for a commit. */
  readAll?(rels: string[]): Promise<Map<string, string>>;
}

export async function readFiles(view: ProjectView, rels: string[]): Promise<Map<string, string>> {
  if (view.readAll) return view.readAll(rels);
  const out = new Map<string, string>();
  for (const f of rels) {
    const text = await view.read(f);
    if (text !== undefined) out.set(f, text);
  }
  return out;
}

/** Contents of "<rev>:<path>" objects through one `git cat-file --batch`. */
function catFiles(root: string, specs: string[]): Promise<(string | undefined)[]> {
  return new Promise((resolve, reject) => {
    const p = spawn('git', ['cat-file', '--batch'], { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => chunks.push(d));
    p.on('error', reject);
    p.stdin.on('error', () => undefined); // reported by close
    p.on('close', code => {
      if (code !== 0) return reject(new Error(`git cat-file failed (exit ${code})`));
      const all = Buffer.concat(chunks);
      const out: (string | undefined)[] = [];
      let at = 0;
      for (let i = 0; i < specs.length; i++) {
        const eol = all.indexOf(10, at);
        if (eol < 0) return reject(new Error('unexpected output from git cat-file'));
        const m = all.toString('utf8', at, eol).match(/^[0-9a-f]{40,64} (\w+) (\d+)$/);
        at = eol + 1;
        if (!m) {
          out.push(undefined); // "... missing"
          continue;
        }
        const size = Number(m[2]);
        out.push(m[1] === 'blob' ? all.toString('utf8', at, at + size) : undefined);
        at += size + 1;
      }
      resolve(out);
    });
    p.stdin.end(specs.map(s => s + '\n').join(''));
  });
}

export function workspaceView(root: string): ProjectView {
  const walk = (dir: string, out: string[]) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else out.push(path.relative(root, p).split(path.sep).join('/'));
    }
    return out;
  };
  return {
    source: 'workspace',
    files: async () => walk(root, []),
    read: async rel => {
      try {
        return fs.readFileSync(path.join(root, rel), 'utf8');
      } catch {
        return undefined;
      }
    },
  };
}

export async function gitView(root: string, source: 'tracked' | 'head', rev = 'HEAD'): Promise<ProjectView> {
  const prefix = await repoPrefix(root);
  const strip = (f: string) => (prefix && f.startsWith(prefix) ? f.slice(prefix.length) : f);
  if (source === 'tracked') {
    const list = (await execText('git', ['ls-files', '-z', '--', '.'], root)).split('\0').filter(Boolean);
    return {
      source,
      files: async () => list.filter(f => fs.existsSync(path.join(root, f))),
      read: async rel => {
        try {
          return fs.readFileSync(path.join(root, rel), 'utf8');
        } catch {
          return undefined;
        }
      },
    };
  }
  const resolved = (await execText('git', ['rev-parse', '--verify', `${rev}^{commit}`], root)).trim();
  const list = (await execText('git', ['ls-tree', '-r', '-z', '--name-only', '--full-tree', resolved], root))
    .split('\0')
    .filter(Boolean)
    .filter(f => !prefix || f.startsWith(prefix))
    .map(strip);
  return {
    source,
    rev: resolved,
    files: async () => list,
    read: async rel => {
      try {
        return await execText('git', ['show', `${resolved}:${prefix}${rel}`], root);
      } catch {
        return undefined;
      }
    },
    readAll: async rels => {
      const names = rels.filter(f => !f.includes('\n'));
      const texts = await catFiles(root, names.map(f => `${resolved}:${prefix}${f}`));
      return new Map(names.flatMap((f, i) => (texts[i] === undefined ? [] : [[f, texts[i]!] as [string, string]])));
    },
  };
}

/**
 * Materialise the project for a container: the workspace folder itself, a copy of the tracked files,
 * or a tar of a commit (extracted inside the container, so no tar is needed on the host).
 */
export async function snapshotProject(root: string, source: ProjectSource, workDir: string, rev = 'HEAD'): Promise<{ projectDir?: string; projectTar?: string; rev?: string }> {
  if (source === 'workspace') return { projectDir: root };
  fs.mkdirSync(workDir, { recursive: true });
  const prefix = await repoPrefix(root);
  if (source === 'tracked') {
    const dest = path.join(workDir, 'project');
    fs.rmSync(dest, { recursive: true, force: true });
    for (const f of (await execText('git', ['ls-files', '-z', '--', '.'], root)).split('\0').filter(Boolean)) {
      const from = path.join(root, f);
      if (!fs.existsSync(from) || fs.statSync(from).isDirectory()) continue; // deleted, or a submodule
      const to = path.join(dest, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
    }
    fs.mkdirSync(dest, { recursive: true });
    return { projectDir: dest };
  }
  const resolved = (await execText('git', ['rev-parse', '--verify', `${rev}^{commit}`], root)).trim();
  const tar = path.join(workDir, 'project.tar');
  const treeish = prefix ? `${resolved}:${prefix.replace(/\/$/, '')}` : resolved;
  await execText('git', ['archive', '--format=tar', '-o', tar, treeish], root, 120000);
  return { projectTar: tar, rev: resolved };
}

// ---------------- running a job ----------------

export interface TaskOutcome {
  file: string; // project-relative
  line: number; // 1-based, as Ansible reports it
  name: string;
  ran: boolean;
}

export interface RunnerResult {
  status: JobStatus;
  rc: number;
  hosts: Record<string, HostSummary>;
  artifacts: Record<string, unknown>;
  /** Tasks that reported "changed", per host (for idempotence reports). */
  changedTasks: { host: string; task: string }[];
  /** Tasks by where they are in the project, and whether any host really ran them. */
  tasks: TaskOutcome[];
  transcript: string;
}

/** Read ansible-runner artifacts (status, stats, changed tasks) after a run. */
export function readRunnerResults(outputDir: string): { runnerStatus: string; stats?: Record<string, unknown>; changedTasks: { host: string; task: string }[]; tasks: TaskOutcome[] } {
  const runnerDir = path.join(outputDir, 'job');
  let runnerStatus = '';
  try {
    runnerStatus = fs.readFileSync(path.join(runnerDir, 'status'), 'utf8').trim();
  } catch {
    /* runner never ran */
  }
  let stats: Record<string, unknown> | undefined;
  const changedTasks: { host: string; task: string }[] = [];
  const tasks = new Map<string, TaskOutcome>();
  try {
    const evDir = path.join(runnerDir, 'job_events');
    const files = fs.readdirSync(evDir).filter(f => f.endsWith('.json'));
    files.sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const f of files) {
      const ev = JSON.parse(fs.readFileSync(path.join(evDir, f), 'utf8'));
      if (ev.event === 'playbook_on_stats') stats = ev.event_data;
      const at = /^runner_on_(ok|failed|skipped)$/.test(ev.event) && String(ev.event_data?.task_path ?? '').match(/^\/runner\/project\/(.+):(\d+)$/);
      if (at) {
        const t = tasks.get(at[0]) ?? { file: at[1], line: Number(at[2]), name: String(ev.event_data.task ?? ''), ran: false };
        t.ran ||= ev.event !== 'runner_on_skipped';
        tasks.set(at[0], t);
      }
      if ((ev.event === 'runner_on_ok' || ev.event === 'runner_item_on_ok') && ev.event_data?.res?.changed) {
        const entry = { host: String(ev.event_data.host), task: String(ev.event_data.task ?? ev.event_data.task_action ?? '?') };
        if (!changedTasks.some(c => c.host === entry.host && c.task === entry.task)) changedTasks.push(entry);
      }
    }
  } catch {
    /* no events */
  }
  return { runnerStatus, stats, changedTasks, tasks: [...tasks.values()] };
}

export interface RunJobOptions {
  engine: string;
  input: BuildInput;
  project: { projectDir?: string; projectTar?: string };
  jobDir: string; // receives private/ (deleted after the run) and artifacts/
  cacheDir: string;
  container: Omit<ContainerOptions, 'engine'>;
  secretValues: string[];
  onOutput: (masked: string) => void;
  onSpawn?: (proc: ChildProcess, containerName: string) => void;
  isCanceled?: () => boolean;
  /** Extra env for entry.sh (e.g. AWXDEV_MODE=preflight) and extra private files. */
  extraEnv?: Record<string, string>;
  extraFiles?: Record<string, string>;
}

/** Everything a job creates under /runner, which is also the home folder of the dev container's user. */
const RUNNER_DIRS = ['env', 'inventory', 'project', 'cp', 'artifacts', 'requirements_collections', 'requirements_roles'];

function cleanRunnerDirs() {
  for (const d of RUNNER_DIRS) fs.rmSync(`/runner/${d}`, { recursive: true, force: true });
}

/** Stop a job started in the dev container, with everything it started. */
export function stopLocalJob(proc: ChildProcess) {
  const kill = (signal: NodeJS.Signals) => {
    try {
      process.kill(-proc.pid!, signal);
    } catch {
      /* already gone */
    }
  };
  kill('SIGTERM');
  const timer = setTimeout(() => kill('SIGKILL'), 5000);
  proc.once('close', () => clearTimeout(timer));
}

export async function runJob(o: RunJobOptions): Promise<RunnerResult> {
  const privateDir = path.join(o.jobDir, 'private');
  const outputDir = path.join(o.jobDir, 'artifacts');
  const collections = path.join(o.cacheDir, 'collections');
  const roles = path.join(o.cacheDir, 'roles');
  for (const d of [privateDir, outputDir, collections, roles]) fs.mkdirSync(d, { recursive: true });
  const files = { ...buildPrivateDir(o.input), ...(o.extraFiles ?? {}) };
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(privateDir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, content.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o600 });
  }
  const local = o.engine === LOCAL_ENGINE;
  if (local) {
    // The home folder outlives the job here, so anything installed into it by hand must not count.
    const envvars = path.join(privateDir, 'env', 'envvars');
    fs.writeFileSync(envvars, fs.readFileSync(envvars, 'utf8').replace(/:~\/\.ansible\/(collections|roles)/g, ''), { mode: 0o600 });
    cleanRunnerDirs();
  }
  const args = buildContainerArgs(
    o.input,
    { privateDir, projectDir: o.project.projectDir, projectTar: o.project.projectTar, outputDir, collectionsCache: collections, rolesCache: roles, extraEnv: o.extraEnv },
    { engine: o.engine, ...o.container }
  );
  let transcript = '';
  const write = (s: string) => {
    const masked = maskSecrets(s, o.secretValues);
    transcript += masked;
    o.onOutput(masked);
  };
  const deep = local ? [] : deepMounts([o.project.projectDir, o.project.projectTar, privateDir, outputDir, collections, roles]);
  let rc: number;
  try {
    const proc = local
      ? spawn('/bin/bash', [path.join(privateDir, 'entry.sh')], {
          detached: true, // its own process group, so that canceling stops ansible and ssh too
          cwd: '/runner',
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            ...localJobEnv(process.env),
            ...entryEnv(o.input),
            ...(o.extraEnv ?? {}),
            AWXDEV_PRIVATE: privateDir,
            AWXDEV_PROJECT: o.project.projectDir ?? '/nonexistent',
            AWXDEV_PROJECT_TAR: o.project.projectTar ?? '/nonexistent',
            AWXDEV_OUTPUT: outputDir,
            AWXDEV_CACHE: o.cacheDir,
          },
        })
      : spawn(o.engine, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } });
    o.onSpawn?.(proc, args[args.indexOf('--name') + 1]);
    proc.stdout.on('data', (d: Buffer) => write(d.toString('utf8')));
    proc.stderr.on('data', (d: Buffer) => write(d.toString('utf8')));
    rc = await new Promise<number>(resolve => {
      proc.on('error', err => {
        write(`\nFailed to start ${o.engine}: ${err.message}\n`);
        resolve(-1);
      });
      proc.on('close', code => resolve(code ?? -1));
    });
  } finally {
    // Secrets are only needed while the container runs.
    fs.rmSync(privateDir, { recursive: true, force: true });
    if (local) cleanRunnerDirs();
  }
  if (rc !== 0 && deep.length && /Input\/output error/.test(transcript))
    write(`\nWindows folders more than 16 levels deep can't be read from a container. Move the project to a shorter path. Too deep: ${deep[0]}\n`);
  const { runnerStatus, stats, changedTasks, tasks } = readRunnerResults(outputDir);
  let status: JobStatus;
  if (o.isCanceled?.() || runnerStatus === 'canceled') status = 'canceled';
  else if (runnerStatus === 'successful' && rc === 0) status = 'successful';
  else if (runnerStatus === 'failed' || runnerStatus === 'timeout') status = 'failed';
  else status = rc === 0 ? 'successful' : 'error';
  return {
    status,
    rc,
    hosts: summarizeStats(stats),
    artifacts: ((stats?.artifact_data as Record<string, unknown>) ?? {}) as Record<string, unknown>,
    changedTasks,
    tasks,
    transcript,
  };
}

/** Total "changed" across hosts. */
export function totalChanged(hosts: Record<string, HostSummary>): number {
  return Object.values(hosts).reduce((n, h) => n + h.changed, 0);
}
