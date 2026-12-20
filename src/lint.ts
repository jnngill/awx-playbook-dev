// AWX / AAP compatibility checks for playbooks and task files. Pure module (no vscode).
import YAML, { LineCounter, isMap, isSeq, isScalar, isPair, Pair, YAMLMap, Node } from 'yaml';

export type Severity = 'error' | 'warning' | 'info';

export interface Finding {
  code: string;
  severity: Severity;
  message: string;
  line: number; // 0-based
  col: number;
  endLine: number;
  endCol: number;
  fixes?: Fix[];
}

/** A text replacement in the linted document, 0-based positions. */
export interface TextEditSpec {
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  newText: string;
}

export interface Fix {
  title: string;
  edits: TextEditSpec[];
  preferred?: boolean;
  /** Extra vars to merge into .awxdev/job_template.yml (existing keys are kept). */
  jobTemplateExtraVars?: Record<string, unknown>;
  /** VS Code command to run after the edit. */
  command?: string;
}

/** Modules shipped in ansible-core (ansible.builtin), for the FQCN quick fix. */
export const BUILTIN_MODULES = new Set([
  'add_host', 'apt', 'apt_key', 'apt_repository', 'assemble', 'assert', 'async_status', 'blockinfile', 'command', 'copy', 'cron',
  'deb822_repository', 'debconf', 'debug', 'dnf', 'dnf5', 'dpkg_selections', 'expect', 'fail', 'fetch', 'file', 'find', 'gather_facts',
  'get_url', 'getent', 'git', 'group', 'group_by', 'hostname', 'import_playbook', 'import_role', 'import_tasks', 'include_role',
  'include_tasks', 'include_vars', 'iptables', 'known_hosts', 'lineinfile', 'meta', 'mount_facts', 'package', 'package_facts', 'pause',
  'ping', 'pip', 'raw', 'reboot', 'replace', 'rpm_key', 'script', 'service', 'service_facts', 'set_fact', 'set_stats', 'setup', 'shell',
  'slurp', 'stat', 'subversion', 'systemd', 'systemd_service', 'sysvinit', 'tempfile', 'template', 'unarchive', 'uri', 'user',
  'validate_argument_spec', 'wait_for', 'wait_for_connection', 'yum_repository',
]);

const IGNORE_RE = /#\s*awx-ignore(?::\s*([A-Z0-9_,\s]+))?\s*$/;

/** Is this finding silenced with "# awx-ignore" or "# awx-ignore: CODE" at the end of its line? */
export function ignoredOnLine(line: string, code: string): boolean {
  const m = line.match(IGNORE_RE);
  return !!m && (!m[1] || m[1].split(/[\s,]+/).includes(code));
}

export interface LintOptions {
  requireFqcn: boolean;
  /** Collections in the EE image ("ns.name"); undefined when not known yet. */
  eeCollections?: Set<string>;
  /** Collections listed in the project's collections/requirements.yml. */
  requirementCollections?: Set<string>;
  eeImage?: string;
}

const PLAY_KEYWORDS = new Set([
  'name', 'hosts', 'gather_facts', 'gather_subset', 'gather_timeout', 'fact_path', 'vars', 'vars_files', 'vars_prompt', 'roles', 'tasks',
  'pre_tasks', 'post_tasks', 'handlers', 'become', 'become_user', 'become_method', 'become_flags', 'become_exe', 'connection', 'collections',
  'environment', 'serial', 'strategy', 'max_fail_percentage', 'any_errors_fatal', 'ignore_errors', 'ignore_unreachable', 'order', 'force_handlers',
  'check_mode', 'diff', 'tags', 'when', 'module_defaults', 'no_log', 'port', 'remote_user', 'run_once', 'throttle', 'timeout', 'debugger',
  'import_playbook', 'ansible.builtin.import_playbook', 'vars_files', 'keep_remote_files',
]);

export const TASK_KEYWORDS = new Set([
  'name', 'action', 'local_action', 'args', 'async', 'poll', 'become', 'become_exe', 'become_flags', 'become_method', 'become_user', 'changed_when',
  'check_mode', 'collections', 'connection', 'debugger', 'delay', 'delegate_facts', 'delegate_to', 'diff', 'environment', 'failed_when',
  'ignore_errors', 'ignore_unreachable', 'loop', 'loop_control', 'module_defaults', 'no_log', 'notify', 'listen', 'poll', 'port', 'register',
  'remote_user', 'retries', 'run_once', 'tags', 'throttle', 'timeout', 'until', 'vars', 'when', 'block', 'rescue', 'always', 'with_items',
  'with_dict', 'with_fileglob', 'with_first_found', 'with_together', 'with_subelements', 'with_sequence', 'with_random_choice', 'with_lines',
  'with_indexed_items', 'with_nested', 'with_flattened', 'with_list', 'with_inventory_hostnames', 'with_cartesian', 'with_file', 'with_template',
  'with_url', 'with_password', 'with_env', 'with_ini', 'with_csvfile', 'with_dnstxt', 'any_errors_fatal',
]);

const WRITES_LOCAL = new Set(['copy', 'template', 'lineinfile', 'blockinfile', 'file', 'fetch', 'get_url', 'unarchive', 'replace', 'ini_file', 'command', 'shell']);
const SRC_MODULES = new Set(['copy', 'template', 'unarchive', 'script', 'include_vars', 'assemble', 'patch', 'authorized_key']);
const SECRET_VARS = /^(ansible_(ssh_)?pass(word)?|ansible_become_pass(word)?|ansible_sudo_pass|ansible_ssh_private_key_file)$/;

export function shortName(mod: string) {
  const parts = mod.split('.');
  return parts.length >= 3 ? parts.slice(2).join('.') : mod;
}

export function isPlaybookText(text: string): boolean {
  try {
    const data = YAML.parse(text, { logLevel: 'error' });
    return (
      Array.isArray(data) &&
      data.length > 0 &&
      data.every(p => p && typeof p === 'object' && ('hosts' in p || 'import_playbook' in p || 'ansible.builtin.import_playbook' in p))
    );
  } catch {
    return false;
  }
}

/** Collection names (ns.name) from a requirements.yml text. */
export function parseRequirementCollections(text: string): Set<string> {
  const out = new Set<string>();
  try {
    const data = YAML.parse(text, { logLevel: 'error' });
    const list = Array.isArray(data) ? [] : (data?.collections ?? []);
    for (const c of list) {
      const name = typeof c === 'string' ? c : c?.name;
      if (typeof name === 'string') {
        const m = name.match(/^([a-z0-9_]+\.[a-z0-9_]+)/i);
        if (m) out.add(m[1].toLowerCase());
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

/** Parse `ansible-galaxy collection list --format json` output. */
export function parseGalaxyList(json: string): Set<string> {
  const out = new Set<string>();
  const data = JSON.parse(json) as Record<string, Record<string, unknown>>;
  for (const colls of Object.values(data)) for (const name of Object.keys(colls ?? {})) out.add(name.toLowerCase());
  return out;
}

export function lintText(text: string, opts: LintOptions, kind: 'auto' | 'playbook' | 'tasks' = 'auto'): Finding[] {
  const lc = new LineCounter();
  const doc = YAML.parseDocument(text, { lineCounter: lc, keepSourceTokens: false });
  if (doc.errors.length) return [];
  const findings: Finding[] = [];
  const pos = (offset: number) => {
    const p = lc.linePos(offset);
    return { line: p.line - 1, col: p.col - 1 };
  };
  const add = (node: Node | null | undefined, code: string, severity: Severity, message: string, fixes?: Fix[]): Finding | undefined => {
    const r = node?.range;
    if (!r) return undefined;
    const a = pos(r[0]);
    const b = pos(r[1]);
    const f: Finding = { code, severity, message, line: a.line, col: a.col, endLine: b.line, endCol: b.col, fixes };
    findings.push(f);
    return f;
  };
  const replaceNode = (node: Node, newText: string): TextEditSpec => {
    const a = pos(node.range![0]);
    const b = pos(node.range![1]);
    return { line: a.line, col: a.col, endLine: b.line, endCol: b.col, newText };
  };
  /** Delete the whole lines a key/value pair occupies. */
  const deletePairLines = (pair: Pair<Node, Node>): TextEditSpec => {
    const start = pos(pair.key.range![0]).line;
    const endNode = (pair.value ?? pair.key) as Node;
    let end = pos(endNode.range![1]);
    if (end.col === 0 && end.line > start) end = { line: end.line - 1, col: 0 };
    return { line: start, col: 0, endLine: end.line + 1, endCol: 0, newText: '' };
  };
  const root = doc.contents;
  if (!isSeq(root)) return findings;

  const keyOf = (p: Pair) => (isScalar(p.key) ? String(p.key.value) : '');
  const get = (m: YAMLMap, k: string) => m.items.find(p => isPair(p) && keyOf(p as Pair) === k) as Pair<Node, Node> | undefined;

  const looksLikePlaybook = kind === 'playbook' || (kind === 'auto' && root.items.every(i => isMap(i) && (get(i, 'hosts') || get(i, 'import_playbook') || get(i, 'ansible.builtin.import_playbook'))));
  const looksLikeTasks = kind === 'tasks' || (kind === 'auto' && !looksLikePlaybook && root.items.length > 0 && root.items.every(i => isMap(i)));

  const checkVarsMap = (varsPair: Pair<Node, Node> | undefined) => {
    const vars = varsPair?.value;
    if (!varsPair || !isMap(vars)) return;
    for (const p of vars.items as Pair<Node, Node>[]) {
      const k = keyOf(p);
      if (SECRET_VARS.test(k)) {
        const del = vars.items.length === 1 ? deletePairLines(varsPair) : deletePairLines(p);
        add(p.key, 'AWX009', 'warning', `"${k}" in plain text: on the controller attach a Machine credential instead of hard-coding connection secrets.`, [
          { title: `Remove ${k} and add a Machine credential`, edits: [del], command: 'awxDev.credentials.add' },
        ]);
      }
    }
  };

  const checkTask = (task: Node | null | undefined, inLocalPlay: boolean) => {
    if (!isMap(task)) return;
    let module: Pair<Node, Node> | undefined;
    for (const p of task.items as Pair<Node, Node>[]) {
      const k = keyOf(p);
      if (k === 'include')
        add(p.key, 'AWX003', 'error', '"include" was removed in ansible-core 2.16 (used by AAP 2.5+ EEs). Use include_tasks, import_tasks or import_playbook.', [
          { title: 'Change to ansible.builtin.include_tasks', edits: [replaceNode(p.key, 'ansible.builtin.include_tasks')], preferred: true },
          { title: 'Change to ansible.builtin.import_tasks', edits: [replaceNode(p.key, 'ansible.builtin.import_tasks')] },
        ]);
      if (!TASK_KEYWORDS.has(k) && !module) module = p;
    }
    for (const nested of ['block', 'rescue', 'always']) {
      const b = get(task, nested);
      if (b && isSeq(b.value)) for (const t of b.value.items) checkTask(t as Node, inLocalPlay);
    }
    checkVarsMap(get(task, 'vars'));
    if (!module) return;
    const mod = keyOf(module);
    const short = shortName(mod);
    if (mod !== 'include' && !mod.includes('.') && opts.requireFqcn) {
      const fqcnFix: Fix[] | undefined = BUILTIN_MODULES.has(mod)
        ? [{ title: `Use ansible.builtin.${mod}`, edits: [replaceNode(module.key, `ansible.builtin.${mod}`)], preferred: true }]
        : undefined;
      add(module.key, 'AWX004', 'info', `Use the fully qualified collection name (e.g. ansible.builtin.${mod}) so the module resolves the same way in every execution environment.`, fqcnFix);
    }
    if (mod.split('.').length >= 3) {
      const coll = mod.split('.').slice(0, 2).join('.').toLowerCase();
      if (!['ansible.builtin', 'ansible.legacy'].includes(coll) && opts.eeCollections && !opts.eeCollections.has(coll) && !opts.requirementCollections?.has(coll)) {
        add(module.key, 'AWX005', 'warning', `Collection ${coll} is not in the execution environment${opts.eeImage ? ` (${opts.eeImage})` : ''} and not in collections/requirements.yml. The job will fail on the controller.`);
      }
    }
    if (short === 'pause' && isMap(module.value)) {
      const hasTime = get(module.value, 'seconds') || get(module.value, 'minutes');
      const first = module.value.items[0]?.key as Node | undefined;
      const fix: Fix[] = [];
      if (first?.range) {
        const at = pos(first.range[0]);
        fix.push({ title: 'Add "seconds: 30" so the pause ends on its own', edits: [{ line: at.line, col: at.col, endLine: at.line, endCol: at.col, newText: `seconds: 30\n${' '.repeat(at.col)}` }], preferred: true });
      }
      if (!hasTime) add(module.key, 'AWX002', 'error', 'pause without seconds/minutes waits for keyboard input, which never comes in an AWX / AAP job. Add seconds/minutes, or use a workflow approval node.', fix);
    } else if (short === 'pause' && (module.value === null || (isScalar(module.value) && !module.value.value))) {
      add(module.key, 'AWX002', 'error', 'pause without seconds/minutes waits for keyboard input, which never comes in an AWX / AAP job.');
    }
    const delegate = get(task, 'delegate_to');
    const local = inLocalPlay || get(task, 'local_action') || (delegate && isScalar(delegate.value) && ['localhost', '127.0.0.1'].includes(String(delegate.value.value)));
    if (local && WRITES_LOCAL.has(short)) {
      add(module.key, 'AWX008', 'info', `This ${short} runs on localhost, which in AWX / AAP is the execution environment container: anything it writes there is discarded when the job ends.`);
    }
    if (short === 'fetch') add(module.key, 'AWX008', 'info', 'fetch stores files in the execution environment container; they are discarded after the job. Push them somewhere durable instead.');
    if (SRC_MODULES.has(short) && isMap(module.value)) {
      const src = get(module.value, 'src') ?? get(module.value, 'file') ?? get(module.value, 'key');
      if (src && isScalar(src.value) && typeof src.value.value === 'string' && /^(\/(home|Users|root|tmp|mnt)\/|~|[A-Za-z]:\\)/.test(src.value.value)) {
        add(src.value, 'AWX007', 'warning', 'This path is on your machine, not in the project. The execution environment only has the project files; put the file under files/ or templates/.');
      }
    }
  };

  if (looksLikePlaybook) {
    for (const play of root.items) {
      if (!isMap(play)) continue;
      const vp = get(play, 'vars_prompt');
      if (vp) {
        const vars: Record<string, unknown> = {};
        if (isSeq(vp.value))
          for (const item of vp.value.items) {
            if (!isMap(item)) continue;
            const n = get(item, 'name')?.value;
            const d = get(item, 'default')?.value;
            if (isScalar(n)) vars[String(n.value)] = isScalar(d) ? d.value : '';
          }
        const names = Object.keys(vars);
        add(vp.key, 'AWX001', 'error', 'vars_prompt is ignored by AWX / AAP (jobs cannot prompt). Use a survey on the job template or extra_vars.', [
          {
            title: names.length ? `Move ${names.join(', ')} to extra_vars in the job template` : 'Remove vars_prompt',
            edits: [deletePairLines(vp)],
            jobTemplateExtraVars: vars,
            preferred: true,
          },
        ]);
      }
      checkVarsMap(get(play, 'vars'));
      const conn = get(play, 'connection');
      const hosts = get(play, 'hosts');
      const isLocal = (conn && isScalar(conn.value) && conn.value.value === 'local') || (hosts && isScalar(hosts.value) && ['localhost', '127.0.0.1'].includes(String(hosts.value.value)));
      for (const p of play.items as Pair<Node, Node>[]) {
        const k = keyOf(p);
        if (k === 'include')
          add(p.key, 'AWX003', 'error', 'Play-level "include" was removed; use import_playbook.', [
            { title: 'Change to ansible.builtin.import_playbook', edits: [replaceNode(p.key, 'ansible.builtin.import_playbook')], preferred: true },
          ]);
        if (!PLAY_KEYWORDS.has(k)) add(p.key, 'AWX010', 'warning', `"${k}" is not a play keyword.`);
      }
      for (const section of ['pre_tasks', 'tasks', 'post_tasks', 'handlers']) {
        const s = get(play, section);
        if (s && isSeq(s.value)) for (const t of s.value.items) checkTask(t as Node, !!isLocal);
      }
    }
  } else if (looksLikeTasks) {
    for (const t of root.items) checkTask(t as Node, false);
  } else return [];

  YAML.visit(doc, {
    Scalar(_k, node) {
      if (typeof node.value !== 'string') return;
      if (/(lookup|query|q)\(\s*['"](ansible\.builtin\.)?env['"]/.test(node.value)) {
        add(node, 'AWX006', 'warning', "lookup('env') reads the execution environment's environment. On the controller only variables injected by credentials exist there; prefer a credential or extra var.");
      }
      if (/lookup\(\s*['"](ansible\.builtin\.)?(file|template)['"]\s*,\s*['"](\/(home|Users|root)\/|~)/.test(node.value)) {
        add(node, 'AWX007', 'warning', 'This lookup reads a file outside the project, which does not exist in the execution environment.');
      }
    },
  });
  return finishFindings(findings, text);
}

/** Drop findings silenced with "# awx-ignore[: CODE, ...]" and add the ignore / fix-all actions. */
export function finishFindings(findings: Finding[], text: string): Finding[] {
  const lines = text.split('\n').map(l => l.replace(/\r$/, ''));
  const kept = findings.filter(f => {
    return !ignoredOnLine(lines[f.line] ?? '', f.code);
  });
  const fqcn = kept.filter(f => f.code === 'AWX004' && f.fixes?.length);
  for (const f of kept) {
    f.fixes ??= [];
    if (f.code === 'AWX004' && f.fixes.length && fqcn.length > 1) {
      f.fixes.push({ title: `Use FQCN for all ${fqcn.length} built-in modules in this file`, edits: fqcn.map(x => x.fixes![0].edits[0]) });
    }
    const line = lines[f.line] ?? '';
    const m = line.match(/#\s*awx-ignore:\s*([A-Z0-9_,\s]+)$/);
    const edit: TextEditSpec = m
      ? { line: f.line, col: line.length, endLine: f.line, endCol: line.length, newText: `, ${f.code}` }
      : { line: f.line, col: line.length, endLine: f.line, endCol: line.length, newText: `  # awx-ignore: ${f.code}` };
    f.fixes.push({ title: `Ignore ${f.code} on this line`, edits: [edit] });
  }
  return kept;
}
