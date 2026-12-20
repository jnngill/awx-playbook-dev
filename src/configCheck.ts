// Problems in the .awxdev files, shown live while editing. Pure module (no vscode).
import { ruleProblem } from './advice';
import YAML from 'yaml';
import { CRED_TYPES, looksLikePrivateKey } from './credentialTypes';
import { validateSpec } from './survey';
import { normalizePlaybook } from './templates';
import { TEST_HOSTS_FILE, parseTestHosts } from './testHosts';

export interface ConfigProblem {
  severity: 'error' | 'warning';
  message: string;
  line: number; // 0-based
  col: number;
  endLine: number;
  endCol: number;
}

export interface ConfigContext {
  credentialNames: string[];
  notifierNames: string[];
  surveyExists: boolean;
  /** Does a project-relative file exist? Without it only the default survey is checked. */
  exists?: (rel: string) => boolean;
  /** Hosts and groups of the project's inventories, when they can be listed. */
  inventoryNames?: string[];
  /** Names of the project's other job templates. */
  otherTemplateNames?: string[];
  /** Read an ssh_key_file path (expanded by the caller); throws when it cannot be read. */
  readKey?: (p: string) => string;
}

export type ConfigKind = 'job_template' | 'credentials' | 'notifiers' | 'survey' | 'inventory' | 'preflight' | 'test_hosts';

export function configKind(fileName: string): ConfigKind | undefined {
  const n = fileName.replace(/\\/g, '/');
  if (!n.includes('/.awxdev/')) return undefined;
  const base = n.split('/').pop()!;
  if (/^job_template\.ya?ml$/.test(base) || /\/\.awxdev\/job_templates\/[^/]+\.ya?ml$/.test(n)) return 'job_template';
  if (/\/\.awxdev\/surveys\/[^/]+\.json$/.test(n)) return 'survey';
  if (base === 'credentials.json') return 'credentials';
  if (base === 'notifiers.json') return 'notifiers';
  if (base === 'survey.json') return 'survey';
  if (/^inventory\.ya?ml$/.test(base)) return 'inventory';
  if (/^preflight\.ya?ml$/.test(base)) return 'preflight';
  if (base === 'test_hosts.yml') return 'test_hosts';
  return undefined;
}

function lineColOf(text: string, offset: number) {
  const before = text.slice(0, Math.max(0, Math.min(offset, text.length)));
  const line = before.split('\n').length - 1;
  return { line, col: before.length - before.lastIndexOf('\n') - 1 };
}

/** Find where a quoted JSON key/value first appears, for pointing a problem at it. */
function find(text: string, needle: string, from = 0) {
  const i = text.indexOf(needle, from);
  const at = lineColOf(text, i < 0 ? 0 : i);
  return { ...at, endLine: at.line, endCol: at.col + (i < 0 ? 1 : needle.length) };
}

/** Where a JSON.parse error is. V8 gives a position for some errors and only a quoted snippet for others. */
export function jsonErrorOffset(msg: string, text: string): number {
  const pos = msg.match(/position (\d+)/);
  if (pos) return Number(pos[1]);
  if (/Unexpected end of JSON input/.test(msg)) return text.trimEnd().length;
  const m = msg.match(/Unexpected token '(.+?)', (?:\.\.\.)?"([\s\S]*?)"(?:\.\.\.)? is not valid JSON/);
  if (m) {
    const start = text.indexOf(m[2]);
    if (start >= 0) {
      const tok = m[2].indexOf(m[1]);
      return start + (tok >= 0 ? tok : 0);
    }
  }
  return 0;
}

function jsonParse(text: string): { data?: unknown; problem?: ConfigProblem } {
  try {
    return { data: JSON.parse(text) };
  } catch (e) {
    const msg = (e as Error).message;
    const at = lineColOf(text, jsonErrorOffset(msg, text));
    return { problem: { severity: 'error', message: `Not valid JSON: ${msg.replace(/ in JSON at position \d+.*$/, '')}. The extension ignores this file until it is fixed.`, ...at, endLine: at.line, endCol: at.col + 1 } };
  }
}

export function checkConfig(kind: ConfigKind, text: string, ctx: ConfigContext): ConfigProblem[] {
  const out: ConfigProblem[] = [];
  if (!text.trim()) return out;

  if (kind === 'test_hosts') {
    const { hosts, error } = parseTestHosts(text);
    if (error) {
      const name = error.match(/^test_hosts\.yml: ([^\s:]+): /)?.[1];
      return [{ severity: 'error', message: error.replace(/^test_hosts\.yml: /, ''), ...find(text, name ? `${name}:` : 'hosts:') }];
    }
    for (const name of Object.keys(hosts))
      if (ctx.inventoryNames && !ctx.inventoryNames.includes(name)) out.push({ severity: 'warning', message: `No host or group "${name}" in the inventory.`, ...find(text, name, text.indexOf('\nhosts:')) });
    return out;
  }

  if (kind === 'preflight') {
    const doc = YAML.parseDocument(text, { prettyErrors: false });
    for (const err of doc.errors) {
      const at = lineColOf(text, err.pos[0]);
      out.push({ severity: 'error', message: `YAML error: ${err.message.split('\n')[0]}`, ...at, endLine: at.line, endCol: at.col + 1 });
    }
    if (doc.errors.length) return out;
    const c = (doc.toJS() ?? {}) as Record<string, unknown>;
    if (c.source !== undefined && !['head', 'tracked', 'workspace'].includes(String(c.source))) out.push({ severity: 'error', message: 'source must be head, tracked or workspace.', ...find(text, 'source:') });
    if (c.idempotence !== undefined && c.idempotence !== null && !Array.isArray(c.idempotence)) out.push({ severity: 'error', message: 'idempotence must be a list of playbooks.', ...find(text, 'idempotence:') });
    if (c.test_hosts !== undefined && typeof c.test_hosts !== 'boolean') out.push({ severity: 'error', message: 'test_hosts must be true or false.', ...find(text, 'test_hosts:') });
    if (c.test_hosts === true && ctx.exists && !ctx.exists(TEST_HOSTS_FILE)) out.push({ severity: 'error', message: `test_hosts is true but ${TEST_HOSTS_FILE} does not exist (run "AWX: Configure Test Hosts").`, ...find(text, 'test_hosts:') });
    if (c.improve !== undefined && c.improve !== null && c.improve !== false && !['changed', 'all', 'off'].includes(String(c.improve))) out.push({ severity: 'error', message: 'improve must be changed, all or off.', ...find(text, 'improve:') });
    for (const key of ['improve_block', 'improve_ignore']) {
      const list = c[key];
      if (list === undefined || list === null) continue;
      if (!Array.isArray(list)) out.push({ severity: 'error', message: `${key} must be a list of rules.`, ...find(text, `${key}:`) });
      else
        for (const e of list) {
          const message = ruleProblem(e, key === 'improve_ignore');
          if (message) out.push({ severity: 'error', message, ...find(text, String(e), text.indexOf(`${key}:`)) });
        }
    }
    if (Array.isArray(c.idempotence) && c.idempotence.length && c.test_hosts !== true)
      out.push({ severity: 'warning', message: `The idempotence check runs ${c.idempotence.join(', ')} twice against the inventory: it changes those hosts.`, ...find(text, 'idempotence:') });
    return out;
  }

  if (kind === 'job_template' || kind === 'inventory') {
    const doc = YAML.parseDocument(text, { prettyErrors: false });
    for (const err of doc.errors) {
      const at = lineColOf(text, err.pos[0]);
      out.push({ severity: 'error', message: `YAML error: ${err.message.split('\n')[0]}`, ...at, endLine: at.line, endCol: at.col + 1 });
    }
    if (doc.errors.length || kind === 'inventory') return out;
    const jt = doc.toJS() as Record<string, unknown> | null;
    if (!jt || typeof jt !== 'object' || Array.isArray(jt)) return [{ severity: 'error', message: 'The job template must be a mapping of fields.', line: 0, col: 0, endLine: 0, endCol: 1 }];
    for (const [field, known, label] of [
      ['credentials', ctx.credentialNames, 'credential'],
      ['notifiers', ctx.notifierNames, 'notifier'],
    ] as const) {
      const list = jt[field];
      if (list !== undefined && !Array.isArray(list)) {
        out.push({ severity: 'error', message: `${field} must be a list of names.`, ...find(text, `${field}:`) });
        continue;
      }
      for (const name of (list as unknown[] | undefined) ?? []) {
        if (!known.includes(String(name))) out.push({ severity: 'error', message: `No ${label} named "${name}". Known: ${known.join(', ') || 'none'}.`, ...find(text, String(name), text.indexOf(`${field}:`)) });
      }
    }
    if (jt.project_source !== undefined && !['workspace', 'tracked', 'head'].includes(String(jt.project_source)))
      out.push({ severity: 'error', message: 'project_source must be workspace, tracked or head.', ...find(text, 'project_source:') });
    if (jt.job_type !== undefined && !['run', 'check'].includes(String(jt.job_type))) out.push({ severity: 'error', message: 'job_type must be "run" or "check".', ...find(text, 'job_type:') });
    const inProject = (p: string) => !/^([a-zA-Z]:|[\\/])/.test(p) && !p.split(/[\\/]/).includes('..');
    const survey = String(jt.survey ?? '');
    if (jt.survey_enabled === true && !(survey ? !ctx.exists || ctx.exists(survey) : ctx.surveyExists))
      out.push({ severity: 'warning', message: `survey_enabled is true but ${survey || '.awxdev/survey.json'} does not exist (run "AWX: Edit Survey").`, ...find(text, survey ? 'survey:' : 'survey_enabled:') });
    if (jt.test_hosts !== undefined && typeof jt.test_hosts !== 'boolean') out.push({ severity: 'error', message: 'test_hosts must be true or false.', ...find(text, 'test_hosts:') });
    if (jt.test_hosts === true && ctx.exists && !ctx.exists(TEST_HOSTS_FILE)) out.push({ severity: 'error', message: `test_hosts is true but ${TEST_HOSTS_FILE} does not exist (run "AWX: Configure Test Hosts").`, ...find(text, 'test_hosts:') });
    if (jt.playbook) {
      const pb = normalizePlaybook(jt.playbook);
      if (!inProject(pb)) out.push({ severity: 'error', message: 'playbook must be a path inside the project.', ...find(text, 'playbook:') });
      else if (ctx.exists && !ctx.exists(pb)) out.push({ severity: 'error', message: `Playbook ${pb} does not exist.`, ...find(text, 'playbook:') });
    }
    if (jt.name && ctx.otherTemplateNames?.includes(String(jt.name)))
      out.push({ severity: 'error', message: `Another job template is also called "${jt.name}". Names must be unique, as in AWX.`, ...find(text, 'name:') });
    if (jt.extra_vars !== undefined && (jt.extra_vars === null || typeof jt.extra_vars !== 'object' || Array.isArray(jt.extra_vars)))
      out.push({ severity: 'error', message: 'extra_vars must be a mapping.', ...find(text, 'extra_vars:') });
    return out;
  }

  const parsed = jsonParse(text);
  if (parsed.problem) return [parsed.problem];
  const data = parsed.data;

  if (kind === 'survey') {
    return validateSpec(data).errors.map(message => {
      const q = message.match(/\("([^"]+)"\)/);
      return { severity: 'error' as const, message, ...find(text, q ? `"${q[1]}"` : '"spec"') };
    });
  }

  if (!Array.isArray(data)) return [{ severity: 'error', message: `${kind}.json must be a list.`, line: 0, col: 0, endLine: 0, endCol: 1 }];
  const seen = new Set<string>();
  data.forEach((item: Record<string, unknown>) => {
    const name = String(item?.name ?? '');
    const at = find(text, `"${name}"`);
    if (!name) return out.push({ severity: 'error', message: 'Every entry needs a "name".', ...find(text, '{') });
    if (seen.has(name)) out.push({ severity: 'error', message: `"${name}" is defined twice.`, ...at });
    seen.add(name);
    const fields = (item.fields ?? {}) as Record<string, unknown>;
    if (kind === 'credentials') {
      if (!CRED_TYPES.some(t => t.id === item.type)) out.push({ severity: 'error', message: `Unknown credential type "${item.type}". Use one of: ${CRED_TYPES.map(t => t.id).join(', ')}.`, ...at });
      for (const secret of ['password', 'ssh_key_data', 'become_password', 'vault_password', 'secret', 'token', 'oauth_token', 'security_token', 'ssh_key_unlock']) {
        if (typeof fields[secret] === 'string' && fields[secret]) out.push({ severity: 'warning', message: `"${secret}" is stored in plain text here. Set it in the sidebar instead (secret storage).`, ...find(text, `"${secret}"`) });
      }
      const keyFile = fields.ssh_key_file;
      if (typeof keyFile === 'string' && keyFile.trim()) {
        const where = find(text, keyFile.replace(/\\/g, '\\\\'));
        if (item.type !== 'machine') out.push({ severity: 'warning', message: 'ssh_key_file is only used by machine credentials.', ...where });
        else if (ctx.readKey) {
          try {
            if (!looksLikePrivateKey(ctx.readKey(keyFile))) out.push({ severity: 'error', message: `${keyFile} is not a private key. Use the key itself, not the .pub file.`, ...where });
          } catch (e) {
            out.push({ severity: 'error', message: `Cannot read ${keyFile}: ${(e as Error).message}`, ...where });
          }
        }
      }
    } else {
      if (!['webhook', 'slack', 'mattermost', 'email'].includes(String(item.type))) out.push({ severity: 'error', message: `Unknown notifier type "${item.type}". Use webhook, slack, mattermost or email.`, ...at });
      const events = item.events;
      if (!Array.isArray(events) || events.some(e => !['started', 'success', 'error'].includes(String(e))))
        out.push({ severity: 'error', message: 'events must be a list of "started", "success", "error".', ...at });
      if (item.type === 'webhook' && typeof fields.url === 'string' && fields.url && !/^https?:\/\//.test(fields.url))
        out.push({ severity: 'error', message: 'The webhook url must start with http:// or https://.', ...find(text, fields.url) });
    }
  });
  return out;
}
