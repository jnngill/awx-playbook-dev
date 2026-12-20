// "Ready to push": checks a project the way AWX will see it after the push. Shared by the VS Code
// command, the command-line tool and the git pre-push hook. No vscode imports.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import YAML from 'yaml';
import { ContainerOptions, BuildInput } from './jobBuilder';
import { ProjectSource, ProjectView, RunnerResult, TaskOutcome, gitInfo, gitView, readFiles, repoPrefix, runJob, snapshotProject, totalChanged, workspaceView } from './core';
import { isPlaybookText, lintText } from './lint';
import { checkEngine, engineAdvice } from './engineCheck';
import { keyHome } from './hostEnv';
import { checkConfig, configKind } from './configCheck';
import { CredentialMeta, emptyInjection, expandKeyPath, injectCredential, resolveKeyFile, validateCombination } from './credentialTypes';
import { AWXDEV_DIR } from './model';
import { DEFAULT_INVENTORY_FILE, DEFAULT_SURVEY_FILE, TEMPLATES_DIR, SURVEYS_DIR, TemplateFile, loadTemplates, resolveRun, templatesFor } from './templates';
import { SurveySpec, surveyDefaults, validateSpec } from './survey';
import { AdviceProject, RULES, SECRET_RULE, Suggestion, adviseProject, formatSuggestions, isIgnored, ruleProblem, sortSuggestions } from './advice';
import { PushRange, SecretHit, isTextFile, scanPush, scanSecrets } from './secrets';
import { TEST_HOSTS_FILE, TestHostSession, startTestHosts, testHostPlan, useTestHosts, usersFor, withoutSecrets, namesOf } from './testHosts';

export interface PreflightConfig {
  source: ProjectSource;
  syntax_check: boolean;
  ansible_lint: 'auto' | 'on' | 'off';
  /** Playbooks run twice against the inventory; the second run must change nothing. These runs touch real hosts. */
  idempotence: string[];
  exclude: string[];
  /** Fail on warnings too (uncommitted changes, AWX compatibility warnings). */
  strict: boolean;
  /** Do those runs on the throwaway hosts of .awxdev/test_hosts.yml, whatever the job templates say. */
  test_hosts: boolean;
  /** Suggestions for the files being pushed, for every file, or none. */
  improve: 'changed' | 'all' | 'off';
  /** Rules that block the push instead of only being suggested. */
  improve_block: string[];
  /** Rules to leave out, everywhere ("AWX114") or in some files ("AWX101:tests/"). */
  improve_ignore: string[];
}

export const DEFAULT_PREFLIGHT: PreflightConfig = { source: 'head', syntax_check: true, ansible_lint: 'auto', idempotence: [], exclude: [], strict: false, test_hosts: false, improve: 'changed', improve_block: [SECRET_RULE], improve_ignore: [] };

export const PREFLIGHT_TEMPLATE = `# "Ready to push" checks (AWX: Preflight, the pre-push hook and the awxdev-preflight command).
# source: head      -> check the last commit, i.e. exactly what AWX will sync after the push (default)
#         tracked   -> git-tracked files, including uncommitted edits
#         workspace -> the folder as it is
source: head
syntax_check: true        # ansible-playbook --syntax-check of every playbook inside the execution environment
ansible_lint: auto        # auto: run if the EE has ansible-lint | on: required, failures block | off
# Playbooks or job templates to run twice with the template's credentials, inventory and survey defaults.
# If a playbook has several job templates, list the ones to run by name.
# The second run must report no changes. These runs DO change the hosts in the inventory,
# unless test_hosts is true.
# Playbooks not listed here are only syntax-checked, and the result says so.
idempotence: []
#  - site.yml              # a playbook, or the name of a job template
test_hosts: false         # true: run them on new containers instead of the real hosts (.awxdev/test_hosts.yml)
exclude: []               # playbooks (project-relative paths) to skip
strict: false             # true: warnings (uncommitted changes, playbooks that were not run) also block the push
# Suggestions for playbooks that work but could be better ("Improve before pushing").
improve: changed          # changed: files in the commits being pushed | all: every file | off
improve_block: [AWX101]   # rules that block the push; AWX101 = passwords, tokens and private keys in files
improve_ignore: []        # rules to leave out: AWX114, or "AWX101:tests/" for some files only
`;

export function parsePreflightConfig(text: string | undefined): { config: PreflightConfig; error?: string } {
  if (!text?.trim()) return { config: { ...DEFAULT_PREFLIGHT } };
  try {
    const raw = (YAML.parse(text) ?? {}) as Partial<PreflightConfig>;
    const c = { ...DEFAULT_PREFLIGHT, ...raw };
    if (!['head', 'tracked', 'workspace'].includes(c.source)) throw new Error('source must be head, tracked or workspace');
    if (!['auto', 'on', 'off'].includes(String(c.ansible_lint))) c.ansible_lint = c.ansible_lint === (true as unknown) ? 'on' : c.ansible_lint === (false as unknown) ? 'off' : 'auto';
    c.idempotence = Array.isArray(c.idempotence) ? c.idempotence.map(String) : [];
    if (typeof c.test_hosts !== 'boolean') throw new Error('test_hosts must be true or false');
    c.exclude = Array.isArray(c.exclude) ? c.exclude.map(String) : [];
    if ((c.improve as unknown) === false || c.improve === null) c.improve = 'off';
    if (!['changed', 'all', 'off'].includes(c.improve)) throw new Error('improve must be changed, all or off');
    // A typo here must not silently stop a rule from blocking.
    for (const key of ['improve_block', 'improve_ignore'] as const) {
      if (c[key] !== null && !Array.isArray(c[key])) throw new Error(`${key} must be a list of rules`);
      c[key] = (c[key] ?? []).map(String);
      const problem = c[key].map(e => ruleProblem(e, key === 'improve_ignore')).find(x => x);
      if (problem) throw new Error(`${key}: ${problem}`);
    }
    return { config: c };
  } catch (e) {
    return { config: { ...DEFAULT_PREFLIGHT }, error: `preflight.yml: ${(e as Error).message.split('\n')[0]}` };
  }
}

export type CheckStatus = 'pass' | 'warn' | 'fail' | 'skip';

export interface PreflightDiagnostic {
  file: string; // project-relative
  line: number; // 0-based
  col: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  source: string;
}

export interface CheckResult {
  name: string;
  status: CheckStatus;
  summary: string;
  details: string[];
}

/** How far a playbook was tested: really run, run but failed, only syntax-checked, or not at all. */
export type CoverageLevel = 'run' | 'run-failed' | 'syntax' | 'syntax-failed' | 'none';

export interface PlaybookCoverage {
  playbook: string;
  level: CoverageLevel;
  note?: string;
}

export interface PreflightReport {
  /** No check failed. This alone does not mean the playbooks were run: see complete. */
  ok: boolean;
  /** Every playbook was really run in the EE. */
  complete: boolean;
  coverage: PlaybookCoverage[];
  source: ProjectSource;
  rev?: string;
  playbooks: string[];
  checks: CheckResult[];
  diagnostics: PreflightDiagnostic[];
  /** What could be better; only the rules in improve_block affect ok. */
  suggestions: Suggestion[];
  /** Suggestions in files that are not part of the push. */
  otherSuggestions: number;
}

export interface PreflightEnv {
  root: string;
  engine?: string;
  /** EE for job templates that name none. */
  image: string;
  /** Use this EE for everything, whatever the templates say (--image). */
  forceImage?: string;
  cacheDir: string;
  workDir: string;
  container: Omit<ContainerOptions, 'engine'>;
  rev?: string; // commit to check when source is head (pre-push hook passes the pushed commit)
  /** The remote being pushed to and what it has now (pre-push hook); otherwise any remote counts. */
  remote?: string;
  remoteSha?: string;
  eeCollections?: (image: string) => Set<string> | undefined;
  hostKeyChecking: boolean;
  userName: string;
  /** Stored secrets for a credential, or undefined when they are not available (command line). */
  getSecrets: (name: string) => Promise<Record<string, string> | undefined>;
  log: (text: string) => void;
}

const NOT_PLAYBOOK_DIR = /(^|\/)(roles|collections|group_vars|host_vars|vars|defaults|meta|tasks|handlers|templates|files|molecule|tests?|\.github|\.awxdev|changelogs|\.git)\//;
const NOT_PLAYBOOK_FILE = /(^|\/)(requirements|execution-environment|galaxy|\.ansible-lint|\.pre-commit-config|docker-compose|\.yamllint|mkdocs)\.ya?ml$/i;

export async function findPlaybooks(view: ProjectView, exclude: string[] = []): Promise<string[]> {
  const out: string[] = [];
  for (const f of (await view.files()).sort()) {
    if (!/\.ya?ml$/i.test(f) || NOT_PLAYBOOK_DIR.test(f) || NOT_PLAYBOOK_FILE.test(f) || exclude.includes(f)) continue;
    const text = await view.read(f);
    if (text && isPlaybookText(text)) out.push(f);
  }
  return out;
}

/** "The error appears to be in '/runner/project/site.yml': line 12, column 7" -> location. */
export function parseSyntaxError(log: string, playbook: string): PreflightDiagnostic {
  const loc = log.match(/The error appears to be in '\/runner\/project\/([^']+)': line (\d+), column (\d+)/);
  const lines = log.split('\n');
  const i = lines.findIndex(l => /^(ERROR!|\[ERROR\]:?)/.test(l.trim()));
  let message = (i >= 0 ? lines[i] : lines.filter(l => l.trim()).slice(-1)[0] ?? 'syntax check failed').replace(/^(ERROR!|\[ERROR\]:?)\s*/, '').trim();
  // The line after the error often names the file ("Could not find or access '...'").
  const next = i >= 0 ? lines[i + 1]?.trim() : '';
  if (next && !/^The error appears/.test(next)) message += `: ${next}`;
  message = message.replace(/\/runner\/project\//g, '').replace(/ on the Ansible Controller\.?/, '');
  if (/Could not find or access|could not be found|was not found|Unable to retrieve file contents/i.test(message)) message += ' (is it committed to git?)';
  return {
    file: loc ? loc[1] : playbook,
    line: loc ? Math.max(0, Number(loc[2]) - 1) : 0,
    col: loc ? Math.max(0, Number(loc[3]) - 1) : 0,
    severity: 'error',
    message,
    source: 'awx-preflight',
  };
}

interface CodeClimate {
  check_name?: string;
  description?: string;
  severity?: string;
  location?: { path?: string; lines?: { begin?: number | { line?: number } }; positions?: { begin?: { line?: number; column?: number } } };
}

export function parseLintJson(json: string): PreflightDiagnostic[] {
  let items: CodeClimate[] = [];
  try {
    items = JSON.parse(json || '[]');
  } catch {
    return [];
  }
  return items.map(i => {
    const begin = i.location?.lines?.begin;
    const line = typeof begin === 'number' ? begin : begin?.line ?? i.location?.positions?.begin?.line ?? 1;
    return {
      file: (i.location?.path ?? '').replace(/^\/runner\/project\//, ''),
      line: Math.max(0, line - 1),
      col: Math.max(0, (i.location?.positions?.begin?.column ?? 1) - 1),
      severity: 'warning' as const,
      message: `${i.check_name ?? 'ansible-lint'}: ${i.description ?? ''}`.trim(),
      source: 'ansible-lint',
    };
  });
}

function readIf(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

export function readTemplates(root: string): TemplateFile[] {
  const dir = path.join(root, TEMPLATES_DIR);
  return loadTemplates(fs.existsSync(dir) ? fs.readdirSync(dir) : [], rel => readIf(path.join(root, rel)));
}

const imageOf = (env: PreflightEnv, t?: TemplateFile) => env.forceImage || t?.data.execution_environment || env.image;

function inventoryPath(root: string, t?: TemplateFile) {
  const rel = t?.data.inventory || DEFAULT_INVENTORY_FILE;
  return path.isAbsolute(rel) ? rel : path.join(root, rel);
}

/** Build a job for an unattended run (idempotence): job template + credentials + survey defaults. */
export async function prepareUnattendedJob(env: PreflightEnv, template: TemplateFile, playbook: string, jobId: number, rev: string, testHosts = false): Promise<{ input?: BuildInput; hasMachine?: boolean; secretValues: string[]; skip?: string }> {
  const root = env.root;
  const jt = template.data;
  if (jt.job_type === 'check') return { secretValues: [], skip: `"${jt.name}" is a check-mode template (job_type: check), which never changes anything` };
  const metas = JSON.parse(readIf(path.join(root, AWXDEV_DIR, 'credentials.json')) ?? '[]') as CredentialMeta[];
  const chosen: CredentialMeta[] = [];
  for (const n of jt.credentials) {
    const m = metas.find(x => x.name === n);
    if (!m) return { secretValues: [], skip: `credential "${n}" does not exist` };
    chosen.push(m);
  }
  const combo = validateCombination(chosen);
  if (combo.length) return { secretValues: [], skip: combo.join(' ') };
  const injection = emptyInjection();
  const secretValues: string[] = [];
  for (const m of chosen) {
    if (testHosts && m.type === 'machine') {
      injectCredential(withoutSecrets(m), {}, injection); // the user name only; the key is made for the run
      continue;
    }
    let secrets = await env.getSecrets(m.name);
    if (secrets === undefined) {
      // Outside VS Code the secret storage is not reachable; key files still work.
      if (m.type === 'machine' && m.fields.ssh_key_file) secrets = {};
      else return { secretValues: [], skip: `credential "${m.name}" keeps its secrets in VS Code; run the preflight from VS Code, or use ssh_key_file` };
    }
    const r = resolveKeyFile(m, secrets, f => fs.readFileSync(expandKeyPath(f, keyHome(), root, path.join, path.isAbsolute), 'utf8'));
    secretValues.push(...Object.values(r.secrets));
    injectCredential(m, r.secrets, injection);
  }
  let extra = { ...(jt.extra_vars ?? {}) } as Record<string, unknown>;
  if (jt.survey_enabled) {
    const raw = readIf(path.isAbsolute(jt.survey) ? jt.survey : path.join(root, jt.survey || DEFAULT_SURVEY_FILE));
    const { spec, errors } = validateSpec(raw ? JSON.parse(raw) : undefined);
    if (!spec) return { secretValues, skip: `survey: ${errors.join(' ')}` };
    const d = surveyDefaults(spec as SurveySpec);
    if (d.missing.length) return { secretValues, skip: `survey questions without a default: ${d.missing.join(', ')}` };
    extra = { ...extra, ...d.vars };
  }
  const invFile = inventoryPath(root, template);
  const ext = path.extname(invFile).toLowerCase();
  return {
    secretValues,
    hasMachine: chosen.some(m => m.type === 'machine'),
    input: {
      jobId,
      jobName: jt.name,
      jobTemplateId: template.id,
      playbook,
      projectName: path.basename(root),
      projectRevision: rev,
      inventoryText: readIf(invFile) ?? 'all: {}\n',
      inventoryFileName: ext === '.yml' || ext === '.yaml' ? 'hosts.yml' : ext === '.json' ? 'hosts.json' : 'hosts',
      image: imageOf(env, template),
      jobType: 'run',
      limit: jt.limit ?? '',
      verbosity: 0,
      forks: Number(jt.forks) || 0,
      jobTags: jt.job_tags ?? '',
      skipTags: jt.skip_tags ?? '',
      diffMode: false,
      timeout: Number(jt.timeout) || 0,
      extraVars: extra,
      injection,
      credentialNames: jt.credentials,
      userName: env.userName,
      hostKeyChecking: env.hostKeyChecking,
      installRequirements: true,
      forceRequirements: false,
      launchType: 'manual',
    },
  };
}

/** Playbooks that run as part of `start` through static import_playbook (templated paths are ignored). */
export async function importedPlaybooks(view: ProjectView, start: string): Promise<string[]> {
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const pb = queue.shift()!;
    let plays: unknown;
    try {
      plays = YAML.parse((await view.read(pb)) ?? '', { logLevel: 'silent' });
    } catch {
      continue;
    }
    for (const play of Array.isArray(plays) ? plays : []) {
      // With tags or a condition the import may not have run, so it does not count.
      if (!play || typeof play !== 'object' || 'when' in play) continue;
      const ref = play['ansible.builtin.import_playbook'] ?? play.import_playbook;
      if (typeof ref !== 'string' || ref.includes('{{')) continue;
      const file = path.posix.normalize(path.posix.join(path.posix.dirname(pb), ref.trim()));
      if (!seen.has(file)) {
        seen.add(file);
        queue.push(file);
      }
    }
  }
  seen.delete(start);
  return [...seen];
}

const LEVEL_TEXT: Record<CoverageLevel, string> = {
  run: 'run',
  'run-failed': 'run, failed',
  syntax: 'syntax only, not run',
  'syntax-failed': 'syntax check failed, not run',
  none: 'not tested',
};

export function coverageCheck(coverage: PlaybookCoverage[], excluded: string[], strict: boolean): CheckResult {
  const ran = coverage.filter(c => c.level === 'run').length;
  const complete = ran === coverage.length;
  return {
    name: 'Playbooks run',
    status: complete ? 'pass' : strict ? 'fail' : 'warn',
    summary: `${ran} of ${coverage.length} playbook(s) ran successfully in the EE${coverage.some(c => c.level === 'syntax' && !c.note) ? '; list playbooks under idempotence: in preflight.yml to run them' : ''}`,
    details: [
      ...coverage.map(c => `${c.playbook}: ${LEVEL_TEXT[c.level]}${c.note ? ` (${c.note})` : ''}`),
      ...excluded.map(f => `${f}: excluded in preflight.yml`),
    ],
  };
}

export async function runPreflight(env: PreflightEnv, cfg: PreflightConfig): Promise<PreflightReport> {
  const checks: CheckResult[] = [];
  const diagnostics: PreflightDiagnostic[] = [];
  const add = (c: CheckResult) => {
    checks.push(c);
    const icon = { pass: '\x1b[32m✔', warn: '\x1b[33m!', fail: '\x1b[31m✖', skip: '\x1b[2m–' }[c.status];
    env.log(`${icon} ${c.name}\x1b[0m: ${c.summary}\n`);
    for (const d of c.details.slice(0, 25)) env.log(`    ${d}\n`);
    if (c.details.length > 25) env.log(`    … ${c.details.length - 25} more\n`);
  };
  const syntax = new Map<string, boolean>(); // playbook -> syntax check passed
  const runs = new Map<string, { ok: boolean; names?: string[]; note?: string; testHosts?: string[] }>(); // playbooks that were really run
  const notRun = new Map<string, string>(); // asked for in idempotence:, but could not run
  const tasks: TaskOutcome[] = []; // of the runs, to find tasks that never ran
  const infos: Suggestion[] = [];
  const warnOrFail = (warn: boolean): CheckStatus => (warn ? (cfg.strict ? 'fail' : 'warn') : 'pass');

  // 1. git: what will actually be pushed
  const git = await gitInfo(env.root);
  let source = cfg.source;
  let view: ProjectView;
  let rev: string | undefined;
  if (!git.isRepo) {
    if (source !== 'workspace') {
      add({ name: 'Git', status: 'fail', summary: 'not a git repository. AWX syncs projects from git; run "git init" and commit, or set source: workspace.', details: [] });
      return { ok: false, complete: false, coverage: [], source, playbooks: [], checks, diagnostics, suggestions: [], otherSuggestions: 0 };
    }
    add({ name: 'Git', status: warnOrFail(true), summary: 'not a git repository; AWX syncs projects from git', details: [] });
    view = workspaceView(env.root);
  } else {
    if (source === 'head' && !git.head) {
      add({ name: 'Git', status: 'fail', summary: 'no commits yet; commit the project first', details: [] });
      return { ok: false, complete: false, coverage: [], source, playbooks: [], checks, diagnostics, suggestions: [], otherSuggestions: 0 };
    }
    view = source === 'workspace' ? workspaceView(env.root) : await gitView(env.root, source, env.rev ?? 'HEAD');
    rev = view.rev;
    const relevant = (f: string) => !f.split('/').some(d => d === AWXDEV_DIR || d === '.devcontainer');
    const changed = git.changed.filter(relevant);
    const untracked = git.untracked.filter(relevant);
    const details = [
      ...changed.map(f => `uncommitted: ${f}${source === 'head' ? '  (not part of what is checked or pushed)' : ''}`),
      ...untracked.map(f => `not in git: ${f}  (AWX will not have it)`),
    ];
    add({
      name: 'Git',
      status: warnOrFail(details.length > 0),
      summary: `${source === 'head' ? `checking commit ${rev?.slice(0, 8)}` : source === 'tracked' ? 'checking git-tracked files' : 'checking the folder'}${git.branch ? ` on ${git.branch}` : ''}${details.length ? `; ${changed.length} uncommitted, ${untracked.length} untracked` : ', working tree clean'}`,
      details,
    });
  }

  // 2. local config files (.awxdev) - they are not pushed, but a broken one makes every other check meaningless
  {
    const dir = path.join(env.root, AWXDEV_DIR);
    const names = (f: string) => {
      try {
        return (JSON.parse(readIf(path.join(dir, f)) ?? '[]') as { name?: string }[]).map(x => String(x?.name ?? ''));
      } catch {
        return [];
      }
    };
    const details: string[] = [];
    let errors = 0;
    const templates = readTemplates(env.root);
    const inDir = (sub: string) => (fs.existsSync(path.join(env.root, sub)) ? fs.readdirSync(path.join(env.root, sub)) : []);
    const configFiles = [...inDir(AWXDEV_DIR), ...inDir(TEMPLATES_DIR).map(f => `job_templates/${f}`), ...inDir(SURVEYS_DIR).map(f => `surveys/${f}`)];
    for (const f of configFiles) {
      const kind = configKind(path.join(dir, f));
      if (!kind) continue;
      const problems = checkConfig(kind, readIf(path.join(dir, f)) ?? '', {
        credentialNames: names('credentials.json'),
        notifierNames: names('notifiers.json'),
        surveyExists: fs.existsSync(path.join(dir, 'survey.json')),
        inventoryNames: namesOf(templates.map(t => inventoryPath(env.root, t)), readIf),
        exists: rel => fs.existsSync(path.join(env.root, rel)),
        otherTemplateNames: templates.filter(t => t.file !== `${AWXDEV_DIR}/${f}`).map(t => t.data.name),
        // Test hosts never get the real key, so a machine without it (CI) can still run them.
        readKey: cfg.test_hosts ? undefined : p => fs.readFileSync(expandKeyPath(p, keyHome(), env.root, path.join, path.isAbsolute), 'utf8'),
      });
      for (const p of problems) {
        if (p.severity === 'error') errors++;
        details.push(`${AWXDEV_DIR}/${f}:${p.line + 1}: ${p.message}`);
        diagnostics.push({ file: `${AWXDEV_DIR}/${f}`, line: p.line, col: p.col, severity: p.severity, message: p.message, source: 'awx-config' });
      }
    }
    add({ name: 'Local AWX settings', status: errors ? 'fail' : details.length ? 'warn' : 'pass', summary: errors ? `${errors} error(s) in ${AWXDEV_DIR}` : details.length ? 'warnings' : 'ok', details });
  }

  // 3. playbooks and AWX compatibility
  const templates = readTemplates(env.root);
  const imagesFor = (pb: string) => [...new Set([...(templatesFor(templates, pb).length ? templatesFor(templates, pb) : [undefined])].map(t => imageOf(env, t)))];
  const playbooks = await findPlaybooks(view, cfg.exclude);
  {
    const details: string[] = [];
    let errors = 0;
    let warnings = 0;
    const files = await view.files();
    const taskFiles = files.filter(f => /(^|\/)roles\/[^/]+\/(tasks|handlers)\/[^/]+\.ya?ml$/.test(f));
    for (const f of [...playbooks, ...taskFiles]) {
      const text = (await view.read(f)) ?? '';
      // A role can be used from any playbook, so its collections are only checked when there is one EE.
      const images = taskFiles.includes(f) ? [...new Set(playbooks.flatMap(imagesFor))] : imagesFor(f);
      const image = images.length === 1 ? images[0] : undefined;
      for (const x of lintText(text, { requireFqcn: true, eeCollections: image ? env.eeCollections?.(image) : undefined, eeImage: image }, taskFiles.includes(f) ? 'tasks' : 'auto')) {
        if (x.severity === 'info') {
          // Most commands only read something, so AWX008 is too often wrong about them.
          if (RULES[x.code] && !(x.code === 'AWX008' && /^This (?:command|shell) /.test(x.message))) infos.push({ code: x.code, level: RULES[x.code].level, file: f, line: x.line, col: x.col, message: x.message });
          continue;
        }
        if (x.severity === 'error') errors++;
        else warnings++;
        details.push(`${f}:${x.line + 1}: ${x.code} ${x.message}`);
        diagnostics.push({ file: f, line: x.line, col: x.col, severity: x.severity, message: `${x.code} ${x.message}`, source: 'awx-preflight' });
      }
    }
    if (!playbooks.length) add({ name: 'Playbooks', status: 'warn', summary: 'no playbooks found', details: [] });
    else
      add({
        name: 'AWX compatibility',
        status: errors ? 'fail' : warnOrFail(warnings > 0),
        summary: `${playbooks.length} playbook(s), ${taskFiles.length} role task file(s): ${errors} error(s), ${warnings} warning(s)`,
        details,
      });
  }

  // Secrets and suggestions look at the files as they will be pushed, and at the commits no remote has yet
  const wanted = (code: string, file: string) => !isIgnored({ code, file }, cfg.improve_ignore);
  const blocks = (code: string) => cfg.improve_block.includes(code);
  const prefix = git.isRepo ? await repoPrefix(env.root) : '';
  const local = (f: string) => (f.startsWith(prefix) ? f.slice(prefix.length) : f);
  const edited = source === 'head' ? [] : [...git.changed, ...(source === 'workspace' ? git.untracked : [])].map(local);
  let names = (await view.files()).filter(isTextFile);
  if (git.isRepo && source === 'workspace') {
    const inGit = new Set([...(await (await gitView(env.root, 'tracked')).files()), ...edited]);
    names = names.filter(f => inGit.has(f)); // ignored files are never pushed
  }
  const texts = await readFiles(view, names);
  let push: PushRange | undefined;
  let pushError: string | undefined;
  if (git.head) {
    try {
      push = await scanPush(env.root, rev ?? 'HEAD', env.remote, env.remoteSha);
    } catch (e) {
      pushError = (e as Error).message.split('\n')[0];
    }
  }
  if (blocks(SECRET_RULE) || cfg.improve !== 'off') {
    const key = (h: SecretHit) => `${h.file}\n${h.text}`;
    const found = [...texts].flatMap(([f, t]) => scanSecrets(f, t)).filter(h => wanted(SECRET_RULE, h.file));
    const silenced = new Set(found.filter(h => h.ignored).map(key));
    const now = found.filter(h => !h.ignored);
    const here = new Set(now.map(key));
    const added = (push?.hits ?? []).filter(h => !h.ignored && !silenced.has(key(h)) && wanted(SECRET_RULE, h.file));
    const isNew = new Set(added.map(key));
    // Without git, or when the history could not be read, nothing is known to be on the remote already.
    const fresh = now.filter(h => !push || isNew.has(key(h)) || edited.includes(h.file));
    const old = now.filter(h => !fresh.includes(h));
    const gone = [...new Map(added.filter(h => !here.has(key(h))).map(h => [key(h), h])).values()];
    const say = (h: SecretHit) => `${h.file}:${h.line + 1}: ${h.what}`;
    const note = (h: SecretHit, severity: 'error' | 'warning', message: string) => diagnostics.push({ file: h.file, line: h.line, col: 0, severity, message: `${SECRET_RULE} ${message}`, source: 'awx-preflight' });
    const bad = fresh.length + gone.length;
    fresh.forEach(h => note(h, blocks(SECRET_RULE) ? 'error' : 'warning', `${h.what}. Keep it in a credential, or encrypt it with ansible-vault.`));
    old.forEach(h => note(h, 'warning', `${h.what} is already on the remote. Change that secret, then remove it here.`));
    add({
      name: 'Secrets in files',
      status: bad ? (blocks(SECRET_RULE) ? 'fail' : warnOrFail(true)) : warnOrFail(old.length > 0 || !!pushError),
      summary: bad ? `${bad} would be pushed` : old.length ? `${old.length} already on the remote` : pushError ? 'none in the files, but the commits could not be checked' : `none found in ${texts.size} file(s)${push?.commits.length ? ` and ${push.commits.length} commit(s) to push` : ''}`,
      details: [
        ...fresh.map(h => `${say(h)}. Keep it in a credential, or encrypt it with ansible-vault`),
        ...gone.map(h => `${say(h)} in commit ${h.commit?.slice(0, 8)}. A later commit removed it, but the push still sends that commit: squash or rebase it away`),
        ...old.map(h => `${say(h)}, already pushed: change that secret, then remove it here`),
        ...(fresh.length ? [`Not a secret? End the line with "# awx-ignore: ${SECRET_RULE}", or add "${SECRET_RULE}:path/" to improve_ignore in preflight.yml`] : []),
        ...(pushError ? [`git: ${pushError}`] : []),
      ],
    });
  }

  // 4. inside the execution environment: project update + syntax-check (+ ansible-lint)
  const needsEE = (cfg.syntax_check && playbooks.length) || cfg.idempotence.length;
  let project: { projectDir?: string; projectTar?: string } | undefined;
  if (needsEE && !env.engine) {
    add({ name: 'Execution environment', status: 'fail', summary: 'no container engine (podman or docker) found', details: [] });
  } else if (needsEE) {
    const engine = await checkEngine({ engines: [env.engine!] });
    if (!engine.ok) {
      add({ name: 'Execution environment', status: 'fail', summary: engineAdvice(engine), details: engine.detail ? engine.detail.split('\n') : [] });
      env = { ...env, engine: undefined };
    }
  }
  if (needsEE && env.engine) {
    project = await snapshotProject(env.root, view.source, path.join(env.workDir, 'snapshot'), rev ?? 'HEAD');
  }
  // Each playbook is checked in the EE and with the inventory of every template that runs it.
  const groups = new Map<string, { image: string; inventory: string; playbooks: string[] }>();
  for (const pb of playbooks) {
    const found = templatesFor(templates, pb);
    for (const t of found.length ? found : [undefined]) {
      const g = { image: imageOf(env, t), inventory: inventoryPath(env.root, t), playbooks: [] as string[] };
      const key = `${g.image}|${g.inventory}`;
      const group = groups.get(key) ?? g;
      if (!group.playbooks.includes(pb)) group.playbooks.push(pb);
      groups.set(key, group);
    }
  }
  if (!cfg.syntax_check) add({ name: 'Syntax check in EE', status: 'skip', summary: 'disabled in preflight.yml', details: [] });
  for (const group of cfg.syntax_check && env.engine && project ? groups.values() : []) {
    const { image, playbooks } = group;
    env.log(`\x1b[2m  … syntax-checking ${playbooks.length} playbook(s) in ${image}\x1b[0m\n`);
    const jobDir = path.join(env.workDir, 'syntax');
    fs.rmSync(jobDir, { recursive: true, force: true });
    const inv = readIf(group.inventory) ?? 'all: {}\n';
    const ext = path.extname(group.inventory).toLowerCase();
    const input: BuildInput = {
      jobId: 0, jobName: 'preflight', playbook: playbooks[0], projectName: path.basename(env.root), projectRevision: rev ?? '', inventoryText: inv,
      inventoryFileName: ext === '.yml' || ext === '.yaml' ? 'hosts.yml' : ext === '.json' ? 'hosts.json' : 'hosts', image: image, jobType: 'run', limit: '', verbosity: 0, forks: 0, jobTags: '', skipTags: '', diffMode: false,
      timeout: 0, extraVars: {}, injection: emptyInjection(), credentialNames: [], userName: env.userName, hostKeyChecking: false,
      installRequirements: true, forceRequirements: false, launchType: 'manual',
    };
    let transcript = '';
    const r = await runJob({
      engine: env.engine!,
      input,
      project: project!,
      jobDir,
      cacheDir: env.cacheDir,
      container: env.container,
      secretValues: [],
      onOutput: s => (transcript += s),
      extraEnv: { AWXDEV_MODE: 'preflight', AWXDEV_LINT: cfg.ansible_lint },
      extraFiles: { 'playbooks.txt': playbooks.join('\n') + '\n' },
    });
    const out = path.join(jobDir, 'artifacts', 'preflight');
    if (!fs.existsSync(out)) {
      add({ name: 'Syntax check in EE', status: 'fail', summary: `could not run (exit ${r.rc})`, details: transcript.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').slice(-12) });
    } else {
      const details: string[] = [];
      let failed = 0;
      playbooks.forEach((pb, i) => {
        const rc = Number(readIf(path.join(out, `syntax-${i + 1}.rc`)) ?? '1');
        syntax.set(pb, (syntax.get(pb) ?? true) && rc === 0);
        if (rc !== 0) {
          failed++;
          const d = parseSyntaxError(readIf(path.join(out, `syntax-${i + 1}.log`)) ?? '', pb);
          diagnostics.push(d);
          details.push(`${d.file}:${d.line + 1}: ${d.message}`);
        }
      });
      add({ name: 'Syntax check in EE', status: failed ? 'fail' : 'pass', summary: failed ? `${failed} of ${playbooks.length} playbook(s) fail` : `${playbooks.length} playbook(s) ok in ${image}`, details });
      if (cfg.ansible_lint !== 'off') {
        if (fs.existsSync(path.join(out, 'lint.missing'))) {
          add({ name: 'ansible-lint', status: cfg.ansible_lint === 'on' ? 'fail' : 'skip', summary: 'not available in this execution environment', details: [] });
        } else if (fs.existsSync(path.join(out, 'lint.rc'))) {
          const lint = parseLintJson(readIf(path.join(out, 'lint.json')) ?? '[]');
          diagnostics.push(...lint);
          const status: CheckStatus = lint.length ? (cfg.ansible_lint === 'on' ? 'fail' : 'warn') : 'pass';
          add({ name: 'ansible-lint', status, summary: `${(readIf(path.join(out, 'lint.version')) ?? '').trim() || 'ansible-lint'}: ${lint.length} finding(s)`, details: lint.map(d => `${d.file}:${d.line + 1}: ${d.message}`) });
        }
      }
    }
  }

  // 5. idempotence: run twice, the second run must change nothing
  for (const entry of cfg.idempotence) {
    if (!env.engine || !project) break;
    const target = resolveRun(templates, entry, playbooks);
    if (target.error) {
      add({ name: `Idempotence: ${entry}`, status: 'fail', summary: `${target.error}${view.source === 'head' ? ' (checked in the commit)' : ''}`, details: [] });
      continue;
    }
    const pb = target.playbook!;
    const template = target.template;
    const title = template && (templates.length > 1 || entry !== pb) ? `${pb} with "${template.data.name}"` : pb;
    if (!template) {
      notRun.set(pb, target.skip!);
      add({ name: `Idempotence: ${pb}`, status: 'skip', summary: target.skip!, details: [] });
      continue;
    }
    const results: RunnerResult[] = [];
    let skip: string | undefined;
    let failed: string | undefined;
    let session: TestHostSession | undefined;
    const onTestHosts = cfg.test_hosts || template.data.test_hosts === true;
    const notes: string[] = [];
    try {
    for (let pass = 1; pass <= 2; pass++) {
      const prep = await prepareUnattendedJob(env, template, pb, 900000 + pass, rev ?? '', onTestHosts);
      if (!prep.input) {
        skip = prep.skip;
        break;
      }
      if (onTestHosts && !session) {
        const plan = testHostPlan(readIf(path.join(env.root, TEST_HOSTS_FILE)), prep.input.inventoryText, prep.input.inventoryFileName);
        failed = plan.error;
        if (failed) break;
        if (plan.leftOut.length) notes.push(`no test host for ${plan.leftOut.join(', ')}; left out of the run`);
        if (plan.standIns.length) {
          env.log(`\x1b[2m  … ${title}: starting test hosts ${plan.standIns.map(s => `${s.name} (${s.image})`).join(', ')}\x1b[0m\n`);
          if (!prep.hasMachine) notes.push('no machine credential is attached: AWX could not log in to these hosts');
        }
        try {
          session = await startTestHosts({ engine: env.engine, plan, users: usersFor(prep.input, (await view.read(pb)) ?? ''), pull: env.container.pull, quiet: true, onOutput: s => env.log(`\x1b[2m  … ${s}\x1b[0m`) });
        } catch (e) {
          failed = `could not start the test hosts: ${(e as Error).message}`;
          break;
        }
      }
      const onTest = session && useTestHosts(prep.input, session, env.container.extraArgs);
      env.log(`\x1b[2m  … ${title}: run ${pass} of 2\x1b[0m\n`);
      const jobDir = path.join(env.workDir, `idem-${pass}`);
      fs.rmSync(jobDir, { recursive: true, force: true });
      const r = await runJob({ engine: env.engine, input: onTest?.input ?? prep.input, project, jobDir, cacheDir: env.cacheDir, container: onTest ? { ...env.container, extraArgs: onTest.extraArgs } : env.container, extraFiles: onTest?.extraFiles, secretValues: prep.secretValues, onOutput: () => undefined });
      results.push(r);
      for (const t of r.tasks) {
        const seen = tasks.find(x => x.file === t.file && x.line === t.line);
        if (seen) seen.ran ||= t.ran;
        else tasks.push({ ...t });
      }
      if (r.status !== 'successful') break;
    }
    } finally {
      await session?.remove();
    }
    if (failed) {
      notRun.set(pb, failed);
      add({ name: `Idempotence: ${title}`, status: 'fail', summary: failed, details: [] });
      continue;
    }
    if (!skip && results.every(r => r.status === 'successful') && !Object.keys(results[0].hosts).length) skip = notes.length ? `no task ran: ${notes.join('; ')}` : 'no host in the inventory matched, so no task ran';
    // A run that only used localhost is not a test on test hosts, even if some were started.
    const tested = !!session?.hosts.some(h => results.some(r => h.name in r.hosts));
    if (skip) notRun.set(pb, skip);
    else if (!Object.keys(results[0].hosts).length) notRun.set(pb, 'the run stopped before any task');
    else {
      const before = runs.get(pb);
      const names = [...(before?.names ?? []), template.data.name];
      const test = [...(before?.testHosts ?? []), ...(tested ? [template.data.name] : [])];
      runs.set(pb, { ok: (before?.ok ?? true) && results.every(r => r.status === 'successful'), names, testHosts: test });
    }
    if (skip) add({ name: `Idempotence: ${title}`, status: 'skip', summary: skip, details: [] });
    else if (results[0].status !== 'successful')
      add({ name: `Idempotence: ${title}`, status: 'fail', summary: `first run ${results[0].status}`, details: results[0].transcript.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').filter(l => /fatal|FAILED|ERROR|unreachable/i.test(l)).slice(-10).concat(notes) });
    else if (results[1].status !== 'successful') add({ name: `Idempotence: ${title}`, status: 'fail', summary: `second run ${results[1].status}`, details: notes });
    else {
      const n = totalChanged(results[1].hosts);
      add({
        name: `Idempotence: ${title}`,
        status: n ? 'fail' : 'pass',
        summary: n ? `second run changed ${n} thing(s)` : `second run changed nothing (${Object.keys(results[1].hosts).join(', ')})${tested ? ' on test hosts' : ''}`,
        details: [...results[1].changedTasks.map(c => `${c.host}: ${c.task}`), ...notes],
      });
    }
  }

  // 6. what was really run, so that "ready" never hides an untested playbook
  for (const [pb, r] of [...runs]) {
    if (!r.ok) continue;
    for (const f of await importedPlaybooks(view, pb)) if (!runs.has(f)) runs.set(f, { ok: true, note: `imported by ${pb}` });
  }
  const coverage = playbooks.map((playbook): PlaybookCoverage => {
    const run = runs.get(playbook);
    if (run) {
      // With several templates, say which ones were not tried: "run" must not suggest that all were.
      const others = templatesFor(templates, playbook).map(t => t.data.name);
      const left = others.filter(n => !run.names?.includes(n));
      const note = run.names && others.length > 1 ? `with ${run.names.join(', ')}${left.length ? `; not with ${left.join(', ')}` : ''}` : run.note;
      const where = run.testHosts?.length ? (run.testHosts.length === run.names?.length ? 'on test hosts' : `on test hosts with ${run.testHosts.join(', ')}`) : undefined;
      return { playbook, level: run.ok ? 'run' : 'run-failed', note: [note, where].filter(Boolean).join('; ') || undefined };
    }
    const s = syntax.get(playbook);
    return { playbook, level: s === undefined ? 'none' : s ? 'syntax' : 'syntax-failed', note: notRun.get(playbook) };
  });
  if (playbooks.length) {
    const files = await view.files();
    add(coverageCheck(coverage, cfg.exclude.filter(f => files.includes(f)), cfg.strict));
  }

  // 7. what works but could be better
  let suggestions: Suggestion[] = [];
  let otherSuggestions = 0;
  const blocking = cfg.improve_block.filter(c => c !== SECRET_RULE); // secrets have their own check
  if (cfg.improve !== 'off' || blocking.length) {
    const all = adviseProject(adviceProject(env, texts, playbooks, templates, tasks), infos).filter(s => wanted(s.code, s.file));
    // With nothing left to push there are no changed files, so look at everything.
    const changed = cfg.improve !== 'all' && push?.commits.length ? new Set([...push.files, ...edited]) : cfg.improve !== 'all' && edited.length ? new Set(edited) : undefined;
    const scope = changed ? `the ${changed.size} changed file(s)` : 'the project';
    const inScope = all.filter(s => !changed || changed.has(s.file));
    otherSuggestions = all.length - inScope.length;
    const must = inScope.filter(s => blocking.includes(s.code));
    if (must.length) add({ name: 'Required improvements', status: 'fail', summary: `${must.length} (improve_block in preflight.yml)`, details: must.map(s => `${s.file}:${s.line + 1}: ${s.code} ${s.message}`) });
    suggestions = sortSuggestions(cfg.improve === 'off' ? [] : inScope.filter(s => !must.includes(s)));
    for (const s of [...must, ...suggestions])
      diagnostics.push({ file: s.file, line: s.line, col: s.col, severity: must.includes(s) ? 'error' : s.level === 'high' ? 'warning' : 'info', message: `${s.code} ${s.message}`, source: 'awx-improve' });
    if (cfg.improve !== 'off') env.log(`\n${formatSuggestions(suggestions, scope, otherSuggestions)}`);
    else otherSuggestions = 0;
  }

  const ok = !checks.some(c => c.status === 'fail');
  return { suggestions, otherSuggestions, ok, complete: coverage.length > 0 && coverage.every(c => c.level === 'run'), coverage, source: view.source, rev, playbooks, checks, diagnostics };
}

function adviceProject(env: PreflightEnv, files: Map<string, string>, playbooks: string[], templates: TemplateFile[], tasks: TaskOutcome[]): AdviceProject {
  const rel = (f: string) => path.relative(env.root, path.resolve(env.root, f)).split(path.sep).join('/');
  const all = new Map(files);
  const surveys = new Map<string, AdviceProject['surveys'][number]>();
  for (const t of templates) {
    // The inventory may not be in git, but its variables do exist in the test runs.
    const inventory = inventoryPath(env.root, t);
    const text = readIf(inventory);
    if (text !== undefined) all.set(rel(inventory), text);
    if (!t.data.survey_enabled) continue;
    const file = rel(t.data.survey || DEFAULT_SURVEY_FILE);
    const raw = readIf(path.join(env.root, file));
    if (!raw || surveys.has(file)) continue;
    try {
      const { spec } = validateSpec(JSON.parse(raw));
      if (spec) surveys.set(file, { file, text: raw, spec });
    } catch {
      /* reported with the local settings */
    }
  }
  return {
    files: all,
    playbooks,
    taskFiles: [...files.keys()].filter(f => /(^|\/)(?:tasks|handlers)\/.+\.ya?ml$/.test(f) && !/^(?:\.awxdev|collections|\.github)\/|(^|\/)(?:molecule|tests?)\//.test(f)),
    templates: templates.filter(t => !t.error).map(t => ({ file: t.file, text: readIf(path.join(env.root, t.file)) ?? '', name: t.data.name, image: imageOf(env, t), ownImage: !!(env.forceImage || t.data.execution_environment), extraVars: Object.keys(t.data.extra_vars ?? {}) })),
    surveys: [...surveys.values()],
    tasks,
  };
}

export function reportSummary(r: PreflightReport): string {
  const count = (s: CheckStatus) => r.checks.filter(c => c.status === s).length;
  const ran = r.coverage.filter(c => c.level === 'run').length;
  const verdict = !r.ok ? 'NOT READY' : r.complete ? 'READY TO PUSH' : `CHECKS PASSED, NOT FULLY TESTED (${ran} of ${r.playbooks.length} playbooks run)`;
  return `${verdict}: ${count('pass')} passed, ${count('warn')} warning(s), ${count('fail')} failed, ${count('skip')} skipped${r.suggestions.length ? `, ${r.suggestions.length} suggestion(s)` : ''}`;
}
