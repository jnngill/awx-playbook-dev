// "Improve before pushing": things that work, but would make a playbook safer, clearer or easier to trust.
// No vscode imports. Per-file rules give lint findings (with quick fixes); project rules need every file.
import YAML, { LineCounter, isMap, isSeq, isScalar, Pair, YAMLMap, Node } from 'yaml';
import { Finding, Fix, Severity, TASK_KEYWORDS, finishFindings, isPlaybookText, shortName } from './lint';
import { TaskOutcome } from './core';
import { SurveySpec } from './survey';
import { isSecretName } from './secrets';

export type Level = 'high' | 'medium' | 'low';

export const SECRET_RULE = 'AWX101';

/** Every rule the improvement section can report. */
export const RULES: Record<string, { level: Level; title: string }> = {
  AWX101: { level: 'high', title: 'Secret in a file' },
  AWX102: { level: 'high', title: 'Secret can show up in the job output' },
  AWX105: { level: 'high', title: 'Errors are ignored' },
  AWX106: { level: 'high', title: 'Download or package is not verified' },
  AWX103: { level: 'medium', title: 'Command always reports "changed"' },
  AWX104: { level: 'medium', title: 'Installs whatever is newest' },
  AWX107: { level: 'medium', title: 'Requirement without a version' },
  AWX108: { level: 'medium', title: 'Execution environment is not pinned' },
  AWX110: { level: 'medium', title: 'Variable that nothing sets' },
  AWX112: { level: 'medium', title: 'Never ran in a test: list a job template that reaches it under idempotence:' },
  AWX109: { level: 'low', title: 'Survey answer that nothing uses' },
  AWX113: { level: 'low', title: 'Role that nothing uses' },
  AWX114: { level: 'low', title: 'Play or task without a name' },
  AWX004: { level: 'low', title: 'Short module name' },
  AWX008: { level: 'low', title: 'File that is lost when the job ends' },
};

export interface Suggestion {
  code: string;
  level: Level;
  file: string; // project-relative
  line: number; // 0-based
  col: number;
  message: string;
}

const SEVERITY: Record<Level, Severity> = { high: 'warning', medium: 'info', low: 'info' };
const LEVELS: Level[] = ['high', 'medium', 'low'];

// ---------------- one file ----------------

/** Modules that print their arguments or keep them in the result, so a secret in them reaches the job output. */
const SHOWS_ARGS = new Set(['shell', 'command', 'raw', 'script', 'expect', 'win_shell', 'win_command', 'debug', 'set_fact', 'copy', 'lineinfile', 'blockinfile', 'replace', 'uri', 'get_url', 'assert', 'fail']);
const COMMANDS = new Set(['shell', 'command', 'raw', 'script', 'win_shell', 'win_command']);

/** Names used as values in a Jinja expression: the last part of a.b.c, without filters, tests and text. */
export function secretsShown(expr: string, extra: Set<string> = new Set()): string[] {
  const out: string[] = [];
  const code = expr.replace(/(["'])(?:\\.|(?!\1).)*\1/g, (s, _q, at: number) => (expr[at - 1] === '[' ? s : "''"));
  for (const m of code.matchAll(/(?<![\w.'"\]|])[A-Za-z_]\w*(?:\.\w+|\[\s*['"][^'"]+['"]\s*\])*/g)) {
    const before = code.slice(0, m.index).trimEnd();
    if (before.endsWith('|')) continue; // a filter
    const after = code.slice(m.index! + m[0].length);
    if (/^\s*[=(](?!=)/.test(after)) continue; // a keyword argument or function
    const parts = m[0].split(/\.|\[\s*['"]|['"]\s*\]/).filter(Boolean);
    while (parts.length > 1 && /^(?:stdout|content|value|stdout_lines)$/.test(parts[parts.length - 1])) parts.pop();
    const name = parts[parts.length - 1];
    if (!isSecretName(name) && !(parts.length === 1 && extra.has(name))) continue;
    // Its length, a hash of it, or whether it exists does not give it away.
    if (/^\s*(?:\|\s*default\([^)]*\)\s*)?(?:\)\s*)?\|\s*(?:length|count|hash|password_hash|bool|type_debug)\b/.test(after)) continue;
    if (/^\s*is\s+(?:not\s+)?(?:defined|undefined|none|search|match)\b/.test(after)) continue;
    out.push(name);
  }
  return [...new Set(out)];
}

const expressions = (text: string) => [...text.matchAll(/\{\{([\s\S]*?)\}\}/g)].map(m => m[1]);

function stringsIn(node: unknown, out: string[] = []): string[] {
  if (isScalar(node)) {
    if (typeof node.value === 'string') out.push(node.value);
  } else if (isMap(node)) for (const p of node.items) stringsIn(p.value, out);
  else if (isSeq(node)) for (const i of node.items) stringsIn(i, out);
  return out;
}

export interface AdviceOptions {
  /** Variables of survey questions of type password. */
  secretVars?: Set<string>;
  /** A handlers file. */
  handlers?: boolean;
}

/** Suggestions for one playbook or task file. */
export function adviseText(text: string, kind: 'auto' | 'playbook' | 'tasks' = 'auto', opts: AdviceOptions = {}): Finding[] {
  const lc = new LineCounter();
  const doc = YAML.parseDocument(text, { lineCounter: lc, logLevel: 'silent' });
  const root = doc.contents;
  if (doc.errors.length || !isSeq(root) || !root.items.length || !root.items.every(i => isMap(i))) return [];
  const playbook = kind === 'playbook' || (kind === 'auto' && isPlaybookText(text));
  const findings: Finding[] = [];
  const pos = (offset: number) => {
    const p = lc.linePos(offset);
    return { line: p.line - 1, col: p.col - 1 };
  };
  const add = (node: Node | null | undefined, code: string, message: string, fixes?: Fix[]) => {
    if (!node?.range) return;
    const a = pos(node.range[0]);
    const b = pos(node.range[1]);
    findings.push({ code, severity: SEVERITY[RULES[code].level], message, line: a.line, col: a.col, endLine: b.line, endCol: b.col, fixes });
  };
  const keyOf = (p: Pair) => (isScalar(p.key) ? String(p.key.value) : '');
  const get = (m: unknown, k: string) => (isMap(m) ? (m.items.find(p => keyOf(p as Pair) === k) as Pair<Node, Node> | undefined) : undefined);
  const valueOf = (m: unknown, k: string) => {
    const v = get(m, k)?.value;
    return isScalar(v) ? v.value : undefined;
  };
  const yes = (v: unknown) => v === true || /^(?:yes|true|on)$/i.test(String(v));
  const no = (v: unknown) => v === false || /^(?:no|false|off)$/i.test(String(v));

  /** Add a line to a task, after its module. */
  const addLine = (title: string, task: YAMLMap, after: Pair<Node, Node>, line: string): Fix[] => {
    if (task.flow || !after.key.range) return [];
    const indent = pos(after.key.range[0]).col;
    const end = after.value?.range?.[1] ?? after.key.range[1];
    const last = pos(text.slice(0, end).trimEnd().length).line;
    const col = (text.split('\n')[last] ?? '').replace(/\r$/, '').length;
    return [{ title, edits: [{ line: last, col, endLine: last, endCol: col, newText: `\n${' '.repeat(indent)}${line}` }] }];
  };

  const checkTask = (task: unknown, ctx: { noLog: boolean; handler: boolean }) => {
    if (!isMap(task)) return;
    const noLog = ctx.noLog || !!get(task, 'no_log');
    if (yes(valueOf(task, 'ignore_errors')))
      add(get(task, 'ignore_errors')!.key, 'AWX105', 'ignore_errors hides every failure, so the job can succeed with broken results. Say which result is acceptable with failed_when, or handle it with block/rescue.');
    const sections = ['block', 'rescue', 'always'].map(s => get(task, s)).filter(s => s);
    if (sections.length) {
      for (const s of sections) if (isSeq(s!.value)) for (const t of s!.value.items) checkTask(t, { ...ctx, noLog });
      return;
    }
    const module = task.items.find(p => !TASK_KEYWORDS.has(keyOf(p as Pair))) as Pair<Node, Node> | undefined;
    if (!module) return;
    const mod = shortName(keyOf(module));
    const args = module.value;
    const free = isScalar(args) && typeof args.value === 'string' ? args.value : '';
    const arg = (k: string) => valueOf(args, k) ?? valueOf(get(task, 'args')?.value, k) ?? free.match(new RegExp(`(?:^|\\s)${k}=("[^"]*"|'[^']*'|\\S+)`))?.[1].replace(/^["']|["']$/g, '');

    if (!get(task, 'name') && !/^(?:include|import)_/.test(mod) && mod !== 'meta')
      add(module.key, 'AWX114', `This ${mod} task has no name, so the job output only shows "${mod}".`);

    if (!noLog && SHOWS_ARGS.has(mod)) {
      const shown = [...new Set(stringsIn(args).concat(stringsIn(get(task, 'args')?.value)).flatMap(expressions).flatMap(e => secretsShown(e, opts.secretVars)))];
      if (shown.length)
        add(module.key, 'AWX102', `${mod} can print ${shown.map(s => `"${s}"`).join(', ')} in the job output, which everyone who can see the job can read. Add no_log: true.`, addLine('Add no_log: true', task, module, 'no_log: true').map(f => ({ ...f, preferred: true })));
    }
    if (COMMANDS.has(mod) && !ctx.handler && !get(task, 'changed_when') && arg('creates') === undefined && arg('removes') === undefined)
      add(module.key, 'AWX103', `${mod} reports "changed" every time, so the job never shows whether anything really changed. Add changed_when, or creates/removes to skip it when the work is done.`, addLine('Add changed_when: false (it only reads)', task, module, 'changed_when: false'));
    if (arg('state') === 'latest')
      add(get(args, 'state')?.key ?? module.key, 'AWX104', 'state: latest can install a different version on every run. Use state: present, with a version if it matters.');
    if (mod === 'git' && arg('repo') !== undefined && (arg('version') === undefined || /^(?:HEAD|main|master)$/.test(String(arg('version')))))
      add(get(args, 'version')?.key ?? module.key, 'AWX104', 'This checks out whatever is newest in the repository. Set version to a tag or commit.');
    if (mod === 'get_url' && arg('checksum') === undefined)
      add(module.key, 'AWX106', 'The downloaded file is not verified. Add checksum: "sha256:…" so that a changed or damaged file is refused.');
    for (const k of ['validate_certs', 'sslverify', 'gpgcheck'])
      if (arg(k) !== undefined && no(arg(k))) add(get(args, k)?.key ?? module.key, 'AWX106', `${k} is off, so a forged server or package is accepted. Install the CA certificate or signing key in the execution environment or on the host instead.`);
    for (const k of ['disable_gpg_check', 'allow_unauthenticated'])
      if (yes(arg(k))) add(get(args, k)?.key ?? module.key, 'AWX106', `${k} installs packages without checking their signature.`);
  };

  if (playbook) {
    for (const play of root.items) {
      if (!isMap(play) || !get(play, 'hosts')) continue;
      if (!get(play, 'name')) add(get(play, 'hosts')!.key, 'AWX114', 'This play has no name, so the job output only shows its hosts.');
      if (yes(valueOf(play, 'ignore_errors'))) add(get(play, 'ignore_errors')!.key, 'AWX105', 'ignore_errors on a play hides every failure in it.');
      for (const s of ['pre_tasks', 'tasks', 'post_tasks', 'handlers']) {
        const list = get(play, s)?.value;
        if (isSeq(list)) for (const t of list.items) checkTask(t, { noLog: !!get(play, 'no_log'), handler: s === 'handlers' });
      }
    }
  } else if (kind === 'tasks' || kind === 'auto') for (const t of root.items) checkTask(t, { noLog: false, handler: !!opts.handlers });
  return finishFindings(findings, text);
}

// ---------------- the whole project ----------------

export interface AdviceProject {
  /** Text files as they will be pushed. */
  files: Map<string, string>;
  playbooks: string[];
  taskFiles: string[];
  templates: { file: string; text: string; name: string; image: string; ownImage: boolean; extraVars: string[] }[];
  surveys: { file: string; text: string; spec: SurveySpec }[];
  /** Tasks of the test runs. */
  tasks: TaskOutcome[];
}

const isYaml = (f: string) => /\.ya?ml$/i.test(f);
const LOCAL = /^\.awxdev\//;

function lineOf(text: string, needle: string | RegExp): number {
  const at = typeof needle === 'string' ? text.indexOf(needle) : text.search(needle);
  return at < 0 ? 0 : text.slice(0, at).split('\n').length - 1;
}
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function parse(text: string): unknown {
  try {
    return YAML.parse(text, { logLevel: 'silent' });
  } catch {
    return undefined;
  }
}

function pinning(file: string, text: string): Suggestion[] {
  const data = parse(text) as { collections?: unknown; roles?: unknown } | unknown[] | undefined;
  if (!data || typeof data !== 'object') return [];
  const lists: [string, unknown][] = Array.isArray(data) ? [['role', data]] : [['collection', data.collections], ['role', data.roles]];
  const out: Suggestion[] = [];
  for (const [what, list] of lists)
    for (const item of Array.isArray(list) ? list : []) {
      const o = typeof item === 'string' ? { name: item } : (item ?? {});
      const name = String(o.name ?? o.src ?? o.source ?? '');
      const version = o.version === undefined || o.version === null ? '' : String(o.version);
      if (!name || (version && !/^(?:\*|latest|HEAD|main|master)$/.test(version))) continue;
      if (/(?:,|:\D*)v?\d+\.\d+|\.tar\.gz$/.test(name)) continue; // version inside the name
      out.push({ code: 'AWX107', level: 'medium', file, line: lineOf(text, name), col: 0, message: `The ${what} ${name} has no fixed version, so the next project sync can bring a different one. Add version:.` });
    }
  return out;
}

const JINJA_WORDS = new Set(
  ('if else elif endif for endfor in is not and or true false none True False None set endset block endblock macro endmacro call endcall filter endfilter with endwith include import from as do raw endraw without context recursive loop self varargs kwargs caller ' +
    'range lookup query q now undef omit dict namespace lipsum cycler joiner finalize url_for item hostvars groups group_names inventory_hostname inventory_hostname_short inventory_dir inventory_file play_hosts playbook_dir role_path role_name role_names environment vars ' +
    'template_host template_path template_uid template_fullpath template_run_date template_destpath template_mtime ansible_managed discovered_interpreter_python e').split(' ')
);

/** Variables a Jinja expression needs a value for. */
export function variablesIn(code: string): { used: string[]; optional: string[] } {
  const used: string[] = [];
  const optional: string[] = [];
  const text = code.replace(/(["'])(?:\\.|(?!\1).)*\1/g, "''");
  for (const m of text.matchAll(/(?<![\w.])[A-Za-z_]\w*/g)) {
    const name = m[0];
    const before = text.slice(0, m.index).trimEnd();
    const after = text.slice(m.index! + name.length);
    if (JINJA_WORDS.has(name) || before.endsWith('|') || /\bis(?:\s+not)?$/.test(before)) continue;
    if (/^\s*(?:=(?!=)|\()/.test(after)) continue; // a keyword argument, assignment or function
    if (/^[\w.[\]']*\s*(?:\|\s*(?:default|d)\b|is\s+(?:not\s+)?(?:defined|undefined))/.test(after)) optional.push(name);
    else used.push(name);
  }
  return { used, optional };
}

/**
 * Variables used in {{ }} that nothing in the project could set. Deliberately forgiving: any key, register or
 * loop variable of that name anywhere counts, and so does a default or "is defined" anywhere.
 */
function unsetVariables(p: AdviceProject): Suggestion[] {
  const known = new Set<string>([...p.templates.flatMap(t => t.extraVars), ...p.surveys.flatMap(s => s.spec.spec.map(q => q.variable))]);
  const uses = new Map<string, { file: string; line: number }>();
  const note = (file: string, text: string, name: string) => {
    if (!uses.has(name)) uses.set(name, { file, line: lineOf(text, new RegExp(`\\{[{%][^}]*(?<![\\w.])${escapeRe(name)}\\b`)) });
  };
  const keys = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(keys);
    else if (v && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        known.add(k);
        if ((k === 'register' || k === 'loop_var' || k === 'index_var') && typeof x === 'string') known.add(x);
        // Free-form set_fact and add_host: "a=1 b=2"
        if (typeof x === 'string') for (const m of x.matchAll(/(?:^|\s)([A-Za-z_]\w*)=/g)) known.add(m[1]);
        keys(x);
      }
  };
  const inUse = new Set([...p.playbooks, ...p.taskFiles]);
  for (const [file, text] of p.files) {
    if (/\$ANSIBLE_VAULT;/.test(text)) return []; // names may be inside a vaulted file
    const template = /\.j2$/i.test(file) || /(^|\/)templates\//.test(file);
    if (isYaml(file)) keys(parse(text));
    else if (!template) for (const m of text.matchAll(/(?:^|[\s"'])([A-Za-z_]\w*)["']?\s*[=:]/gm)) known.add(m[1]);
    for (const m of text.matchAll(/\{%-?\s*(?:set\s+([\w\s,]+?)\s*=|set\s+(\w+)\s*-?%|for\s+([\w\s,()]+?)\s+in\b|macro\s+\w+\(([^)]*)\)|(?:import|from)\b(.*?)-?%)/g))
      for (const n of m.slice(1).join(' ').match(/[A-Za-z_]\w*/g) ?? []) known.add(n);
    const code = [...text.matchAll(/\{\{([\s\S]*?)\}\}|\{%([\s\S]*?)%\}/g)].map(m => ({ out: m[1] !== undefined, code: m[1] ?? m[2] }));
    const readable = isYaml(file) && !LOCAL.test(file);
    for (const c of code) {
      const v = variablesIn(c.code);
      v.optional.forEach(n => known.add(n));
      if (c.out && (template || (readable && inUse.has(file)))) v.used.forEach(n => note(file, text, n));
    }
    for (const m of text.matchAll(/\b([A-Za-z_]\w*)(?:\.\w+)*\s+is\s+(?:not\s+)?(?:defined|undefined)\b/g)) known.add(m[1]);
    for (const m of text.matchAll(/\b([A-Za-z_]\w*)(?:\.\w+)*\s*\|\s*(?:default|d)\b/g)) known.add(m[1]);
  }
  return [...uses]
    .filter(([n]) => !known.has(n) && !/^(?:ansible|awx|tower|eda)_/.test(n))
    .map(([n, at]) => ({ code: 'AWX110', level: 'medium' as const, ...at, col: 0, message: `Nothing in the project sets "${n}", so the task fails unless the AWX inventory or template does. Give it a default, or ask for it in the survey.` }));
}

function unusedRoles(p: AdviceProject): Suggestion[] {
  const roles = new Map<string, string>();
  for (const f of [...p.files.keys()].sort()) {
    const m = f.match(/^roles\/([^/]+)\/(?:tasks|handlers|defaults|vars|meta|templates|files)\//);
    if (m && (!roles.has(m[1]) || f.endsWith('/tasks/main.yml'))) roles.set(m[1], f);
  }
  if (!roles.size || !p.playbooks.length) return [];
  const used = new Set<string>();
  let dynamic = false;
  const see = (v: unknown, from: string | undefined) => {
    if (typeof v !== 'string') return;
    if (v.includes('{{')) dynamic = true;
    const name = v.trim().split('/').pop()!;
    if (name !== from) used.add(name);
  };
  const walk = (v: unknown, from: string | undefined) => {
    if (Array.isArray(v)) return v.forEach(x => walk(x, from));
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if ((k === 'roles' || k === 'dependencies') && Array.isArray(x)) for (const r of x) see(typeof r === 'string' ? r : (r?.role ?? r?.name), from);
      if (/(?:^|\.)(?:include|import)_role$/.test(k)) see(typeof x === 'string' ? x.match(/name=(\S+)/)?.[1] : (x as { name?: string } | null)?.name, from);
      walk(x, from);
    }
  };
  for (const [f, text] of p.files) if (isYaml(f) && !LOCAL.test(f)) walk(parse(text), f.match(/^roles\/([^/]+)\//)?.[1]);
  if (dynamic) return [];
  return [...roles].filter(([n]) => !used.has(n)).map(([n, file]) => ({ code: 'AWX113', level: 'low' as const, file, line: 0, col: 0, message: `No playbook or role uses the role "${n}". Use it or delete it.` }));
}

function unusedAnswers(p: AdviceProject): Suggestion[] {
  const text = [...p.files].filter(([f]) => !LOCAL.test(f) && !/\.(?:md|rst|txt)$/i.test(f)).map(([, t]) => t).join('\n');
  return p.surveys.flatMap(s =>
    s.spec.spec
      .filter(q => q.variable && !new RegExp(`\\b${escapeRe(q.variable)}\\b`).test(text))
      .map(q => ({ code: 'AWX109', level: 'low' as const, file: s.file, line: lineOf(s.text, `"${q.variable}"`), col: 0, message: `The survey asks for "${q.variable}" (${q.question_name}), but no playbook uses the answer.` }))
  );
}

function unpinnedImages(p: AdviceProject): Suggestion[] {
  const out: Suggestion[] = [];
  const seen = new Set<string>();
  for (const t of p.templates) {
    if (seen.has(t.image) || /@sha256:/.test(t.image)) continue;
    const tag = t.image.split('/').pop()!.split(':')[1];
    if (tag && tag !== 'latest') continue;
    seen.add(t.image);
    out.push({
      code: 'AWX108', level: 'medium', file: t.file, line: lineOf(t.text, /^execution_environment:/m), col: 0,
      message: t.ownImage
        ? `${t.image} changes over time, so AWX may run this with another version than the one tested here. Use a version tag or digest.`
        : `No execution_environment is set, so this was tested with ${t.image}, which changes over time. Name the image and version that AWX uses.`,
    });
  }
  return out;
}

/** All suggestions for a project, most important first. Silenced lines are left out. */
export function adviseProject(p: AdviceProject, lintInfos: Suggestion[] = []): Suggestion[] {
  const out: Suggestion[] = [...lintInfos];
  const secretVars = new Set(p.surveys.flatMap(s => s.spec.spec.filter(q => q.type === 'password').map(q => q.variable)));
  for (const f of [...p.playbooks, ...p.taskFiles]) {
    const tasks = p.taskFiles.includes(f);
    for (const x of adviseText(p.files.get(f) ?? '', tasks ? 'tasks' : 'auto', { secretVars, handlers: tasks && /(^|\/)handlers\//.test(f) }))
      out.push({ code: x.code, level: RULES[x.code].level, file: f, line: x.line, col: x.col, message: x.message });
  }
  for (const f of ['requirements.yml', 'requirements.yaml', 'collections/requirements.yml', 'collections/requirements.yaml', 'roles/requirements.yml', 'roles/requirements.yaml'])
    if (p.files.has(f)) out.push(...pinning(f, p.files.get(f)!));
  out.push(...unpinnedImages(p), ...unsetVariables(p), ...unusedAnswers(p), ...unusedRoles(p));
  for (const t of p.tasks)
    if (!t.ran && p.files.has(t.file)) out.push({ code: 'AWX112', level: 'medium', file: t.file, line: t.line - 1, col: 0, message: `"${t.name}" was skipped in every test run.` });
  return sortSuggestions(out);
}

export function sortSuggestions(list: Suggestion[]): Suggestion[] {
  const order = Object.keys(RULES);
  return [...list].sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || order.indexOf(a.code) - order.indexOf(b.code) || a.file.localeCompare(b.file) || a.line - b.line);
}

/** Entries of improve_ignore: a rule ("AWX114") or a rule in some files ("AWX101:tests/"). */
export function isIgnored(s: { code: string; file: string }, ignore: string[]): boolean {
  return ignore.some(i => {
    const at = i.indexOf(':');
    return at < 0 ? i.trim() === s.code : i.slice(0, at).trim() === s.code && s.file.startsWith(i.slice(at + 1).trim());
  });
}

/** Problem with an improve_block or improve_ignore entry, if any. */
export function ruleProblem(entry: unknown, withPath: boolean): string | undefined {
  const s = String(entry);
  const code = withPath ? s.split(':')[0].trim() : s;
  return RULES[code] ? undefined : `Unknown rule "${code}". Known: ${Object.keys(RULES).sort().join(', ')}.`;
}

const PER_RULE = 3;

/** The section as text, grouped by rule. */
export function formatSuggestions(list: Suggestion[], scope: string, hidden: number): string {
  const n = (c: number) => `${c} suggestion${c === 1 ? '' : 's'}`;
  if (!list.length) return `\x1b[1mImprove before pushing\x1b[0m: nothing to suggest in ${scope}${hidden ? ` (${n(hidden)} in other files; improve: all shows them)` : ''}\n`;
  let out = `\x1b[1mImprove before pushing\x1b[0m: ${n(list.length)} in ${scope}${hidden ? `, ${hidden} more in other files (improve: all shows them)` : ''}\n`;
  const groups = new Map<string, Suggestion[]>();
  for (const s of sortSuggestions(list)) groups.set(s.code, [...(groups.get(s.code) ?? []), s]);
  const color = { high: '\x1b[33m', medium: '\x1b[36m', low: '\x1b[2m' };
  for (const [code, items] of groups) {
    out += `  ${color[items[0].level]}${items[0].level.padEnd(6)}\x1b[0m ${RULES[code].title} \x1b[2m${code}\x1b[0m\n`;
    for (const s of items.slice(0, PER_RULE)) out += `         ${s.file}:${s.line + 1}: ${s.message}\n`;
    if (items.length > PER_RULE) out += `         … ${items.length - PER_RULE} more: ${[...new Set(items.slice(PER_RULE).map(s => `${s.file}:${s.line + 1}`))].slice(0, 8).join(', ')}${items.length > PER_RULE + 8 ? ', …' : ''}\n`;
  }
  return out;
}
