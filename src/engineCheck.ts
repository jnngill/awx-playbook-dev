// Is there a container engine, does it answer, and can it really run the execution environment? No vscode imports.
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { execFile } from 'child_process';
import { deepMounts } from './hostEnv';

export type EngineProblem =
  | 'missing' // no podman or docker
  | 'not-on-path' // installed, but this window was started before that
  | 'no-machine' // Podman on Windows or macOS without its virtual machine
  | 'stopped'
  | 'permission'
  | 'windows-containers'
  | 'no-answer'
  | 'not-an-ee'
  | 'storage' // containers cannot use the extension's folder
  | 'project' // ... or the project folder
  | 'run';

/** A command that should fix the problem. */
export interface EngineFix {
  label: string;
  command: string;
  args: string[];
  /** Downloads or sets something up, so show its output. */
  long?: boolean;
}

export interface EngineState {
  /** Nothing is wrong as far as this was checked. */
  ok: boolean;
  /** A container of the execution environment really ran. */
  verified: boolean;
  engine?: string;
  version?: string;
  problem?: EngineProblem;
  /** The image is not downloaded yet, so no container could be tried. */
  imageMissing?: boolean;
  message: string;
  /** What the engine said. */
  detail?: string;
  fix?: EngineFix;
  /** What was checked, for the log. */
  steps: string[];
}

export interface ExecResult {
  code: number;
  out: string;
  err: string;
  notFound?: boolean;
  timedOut?: boolean;
}
export type Exec = (cmd: string, args: string[], timeout: number) => Promise<ExecResult>;

export const realExec: Exec = (cmd, args, timeout) =>
  new Promise(resolve =>
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (e, out, err) => {
      const x = e as (Error & { code?: string | number; killed?: boolean }) | null;
      resolve({
        code: !x ? 0 : typeof x.code === 'number' ? x.code : -1,
        out: String(out),
        err: String(err) || (x && typeof x.code !== 'number' ? x.message : ''),
        notFound: x?.code === 'ENOENT' || undefined,
        timedOut: x?.killed || undefined,
      });
    })
  );

export interface CheckOptions {
  /** In order of preference. */
  engines: string[];
  platform?: NodeJS.Platform;
  exec?: Exec;
  exists?: (file: string) => boolean;
}

export const engineName = (e: string) => (e === 'podman' ? 'Podman' : e === 'docker' ? 'Docker' : e);

/** Where the installers put the engines, to tell "not installed" from "not on PATH in this window". */
const USUAL_PLACES: Partial<Record<NodeJS.Platform, Record<string, string[]>>> = {
  win32: {
    podman: ['C:\\Program Files\\RedHat\\Podman\\podman.exe', `${process.env.LOCALAPPDATA ?? ''}\\Programs\\Podman\\podman.exe`],
    docker: ['C:\\Program Files\\Docker\\Docker\\resources\\bin\\docker.exe'],
  },
  darwin: { podman: ['/opt/podman/bin/podman', '/opt/homebrew/bin/podman', '/usr/local/bin/podman'], docker: ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker'] },
};

const tail = (r: ExecResult) => (r.err.trim() || r.out.trim()).split(/\r?\n/).filter(l => l.trim()).slice(-4).join('\n');

/** Find the engine and ask it something only a working one can answer. Fast; starts no container. */
export async function checkEngine(o: CheckOptions): Promise<EngineState> {
  const exec = o.exec ?? realExec;
  const platform = o.platform ?? process.platform;
  const exists = o.exists ?? fs.existsSync;
  const steps: string[] = [];
  const bad = (problem: EngineProblem, message: string, more: Partial<EngineState> = {}): EngineState => ({ ok: false, verified: false, problem, message, steps, ...more });

  let engine: string | undefined;
  let version = '';
  for (const e of o.engines) {
    const r = await exec(e, ['--version'], 15000);
    if (r.code === 0) {
      engine = e;
      version = r.out.match(/\d+\.\d+[\w.-]*/)?.[0] ?? '';
      steps.push(`${engineName(e)} ${version} is installed`);
      break;
    }
    steps.push(`${engineName(e)}: ${r.notFound ? 'not found' : tail(r) || `"${e} --version" failed`}`);
  }
  if (!engine) {
    for (const e of o.engines) {
      const at = (USUAL_PLACES[platform]?.[e] ?? []).find(f => exists(f));
      if (at) return bad('not-on-path', `${engineName(e)} is installed, but VS Code can't find it on PATH. Close every VS Code window and open it again.`, { engine: e, detail: `Found at ${at}` });
    }
    return bad('missing', o.engines.length === 1 ? `${engineName(o.engines[0])} is not installed, or not on PATH.` : 'No container engine found. Playbooks run in a container, so Podman (what AAP uses) or Docker is needed.');
  }

  const name = engineName(engine);
  const info = await exec(engine, ['info', '--format', engine === 'docker' ? '{{json .}}' : 'json'], 20000);
  const said = `${info.err}\n${info.out}`;
  // "docker info" can exit with 0 and only mention in its output that the server did not answer.
  let data: { OSType?: string; ServerErrors?: string[] | null; ServerVersion?: string } = {};
  try {
    data = JSON.parse(info.out.slice(info.out.indexOf('{')));
  } catch {
    /* judged by the exit code */
  }
  const down = info.code !== 0 || !!data.ServerErrors?.length;
  if (!down) {
    if (engine === 'docker' && data.OSType === 'windows')
      return bad('windows-containers', 'Docker is set to Windows containers. Execution environments need Linux containers: use "Switch to Linux containers" in the Docker Desktop menu.', { engine, version });
    steps.push(`${name} answers`);
    return { ok: true, verified: false, engine, version, message: `${name} ${version} is running.`, steps };
  }
  const detail = info.timedOut ? `No answer within 20 seconds.` : data.ServerErrors?.length ? data.ServerErrors.join('\n') : tail(info);
  steps.push(`${name} does not answer: ${detail}`);
  const more = { engine, version, detail };
  if (/permission denied/i.test(said) && platform === 'linux')
    return bad('permission', engine === 'docker' ? 'You are not allowed to use Docker. Add your user to the "docker" group, then log out and in again.' : 'Podman is not allowed to run containers for your user.', more);

  if (engine === 'podman' && (platform === 'win32' || platform === 'darwin')) {
    const list = await exec('podman', ['machine', 'list', '--format', 'json'], 15000);
    let machines: { Name?: string; Default?: boolean; Running?: boolean; Starting?: boolean }[] | undefined;
    try {
      const parsed = list.code === 0 ? JSON.parse(list.out || '[]') : undefined;
      if (Array.isArray(parsed)) machines = parsed;
    } catch {
      /* unknown */
    }
    if (machines && !machines.length) {
      steps.push('Podman has no virtual machine yet');
      return bad('no-machine', "Podman is installed but not set up: it has no virtual machine to run containers in. Setting it up downloads about 1 GB.", { ...more, fix: { label: 'Set Up Podman', command: 'podman', args: ['machine', 'init', '--now'], long: true } });
    }
    const machine = machines?.find(m => m.Default) ?? machines?.[0];
    const which = (machine?.Name ?? '').replace(/\*$/, '');
    if (machine && !machine.Running) {
      steps.push(`Podman's virtual machine "${which}" is ${machine.Starting ? 'starting' : 'stopped'}`);
      return bad('stopped', machine.Starting ? 'Podman is still starting.' : 'Podman is not running. Its virtual machine is stopped, which is normal after a restart.', { ...more, fix: machine.Starting ? undefined : { label: 'Start Podman', command: 'podman', args: ['machine', 'start', which] } });
    }
  }
  if (engine === 'docker' && (info.timedOut || /cannot connect|error during connect|daemon (?:is )?(?:not )?running|failed to connect|no such file or directory|pipe/i.test(said)))
    return bad('stopped', platform === 'linux' ? 'Docker is not running. Start it with: sudo systemctl start docker' : 'Docker is not running. Start Docker Desktop and wait until it says it is running.', more);
  return bad('no-answer', `${name} is installed but doesn't answer.`, more);
}

export interface TryOptions extends CheckOptions {
  image: string;
  /** A folder of the extension; jobs keep their files in the same place. */
  storage: string;
  project?: string;
  selinuxRelabel?: boolean;
  extraArgs?: string[];
}

const SCRIPT = 'command -v ansible-runner >/dev/null 2>&1 || exit 43; cat /awxdev-check/in > /awxdev-check/out || exit 44; [ ! -d /awxdev-project ] || ls /awxdev-project >/dev/null || exit 45';

/**
 * The whole check: the engine answers, and a container of the execution environment starts, reads and writes
 * the folders a job uses. Never downloads an image.
 */
export async function verifyEngine(o: TryOptions): Promise<EngineState> {
  const exec = o.exec ?? realExec;
  const state = await checkEngine(o);
  if (!state.ok) return state;
  const engine = state.engine!;
  const { steps } = state;
  const bad = (problem: EngineProblem, message: string, detail?: string): EngineState => {
    steps.push(`${message}${detail ? ` ${detail}` : ''}`);
    return { ...state, ok: false, problem, message, detail };
  };
  const image = await exec(engine, ['image', 'inspect', '--format', '{{.Id}}', o.image], 20000);
  if (image.code !== 0) {
    steps.push(`${o.image} is not downloaded, so no container was started`);
    return { ...state, imageMissing: true, message: `${state.message} The execution environment ${o.image} is not downloaded yet.`, fix: { label: 'Download', command: engine, args: ['pull', o.image], long: true } };
  }

  const id = `${process.pid}-${randomBytes(3).toString('hex')}`;
  const dir = path.join(o.storage, 'check', id);
  const run = async (project?: string): Promise<{ r: ExecResult; wrote: boolean }> => {
    const container = `awxdev-check-${id}`;
    const token = randomBytes(8).toString('hex');
    const rel = o.selinuxRelabel ? ',Z' : '';
    fs.rmSync(path.join(dir, 'out'), { force: true });
    fs.writeFileSync(path.join(dir, 'in'), token);
    const r = await exec(
      engine,
      ['run', '--rm', '--name', container, '--pull=never', '--entrypoint', '/bin/bash', '-v', `${dir}:/awxdev-check:rw${rel}`, ...(project ? ['-v', `${project}:/awxdev-project:ro${rel}`] : []), ...(o.extraArgs ?? []), o.image, '-c', SCRIPT],
      60000
    );
    if (r.timedOut) await exec(engine, ['rm', '-f', container], 20000);
    let wrote = false;
    try {
      wrote = fs.readFileSync(path.join(dir, 'out'), 'utf8') === token;
    } catch {
      /* not written */
    }
    return { r, wrote };
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    let { r, wrote } = await run(o.project);
    if (r.code === 43 || /\/bin\/bash\W.*(?:not found|no such file)/i.test(r.err)) return bad('not-an-ee', `${o.image} is not an execution environment: it has no ansible-runner.`);
    if (o.project && (r.code !== 0 || !wrote)) {
      // Which folder is it? Try again without the project.
      const first = r;
      ({ r, wrote } = await run());
      if (r.code === 0 && wrote) return bad('project', `${engineName(engine)} works, but containers can't read the project folder ${o.project}.`, tail(first) || undefined);
    }
    if (r.timedOut) return bad('run', `${engineName(engine)} answers, but a container did not start within a minute.`);
    if (r.code === 44 || (r.code === 0 && !wrote)) return bad('storage', `${engineName(engine)} works, but containers can't use the folder where jobs keep their files.`, `${dir}${tail(r) ? `: ${tail(r)}` : ''}`);
    if (r.code !== 0) return bad('run', `${engineName(engine)} answers, but can't start a container.`, tail(r) || `exit code ${r.code}`);
  } catch (e) {
    return bad('storage', "The folder where jobs keep their files can't be written.", (e as Error).message);
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* written by another user in the container; harmless */
    }
  }
  const deep = deepMounts([o.project], o.platform);
  if (deep.length) return bad('project', "The project folder is too deep: Windows folders more than 16 levels down can't be read from a container. Move it to a shorter path.", deep[0]);
  steps.push(`A container of ${o.image} started, and could use ${o.project ? 'the job and project folders' : 'the job folder'}`);
  return { ...state, verified: true, message: `${engineName(engine)} ${state.version} works: a test container ran in ${o.image}.` };
}

/** One line for a terminal. */
export function engineAdvice(s: EngineState): string {
  return `${s.message}${s.fix ? ` Fix: ${s.fix.command} ${s.fix.args.join(' ')}` : ''}`;
}
