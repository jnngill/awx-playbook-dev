// Finds passwords, tokens and private keys in files, and in the commits a push would send. No vscode imports.
// Messages never contain the value that was found.
import { execText } from './core';
import { ignoredOnLine } from './lint';

export interface SecretHit {
  file: string; // project-relative
  line: number; // 0-based
  what: string;
  /** The trimmed line, to recognise the same secret elsewhere. Never shown. */
  text: string;
  /** Commit that added it, when it was found in the history. */
  commit?: string;
  /** Silenced with "# awx-ignore". Kept, so that the same line in an older commit is silenced too. */
  ignored?: boolean;
}

const TOKENS: [RegExp, string][] = [
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/, 'a GitHub token'],
  [/\bglpat-[A-Za-z0-9_-]{20,}/, 'a GitLab token'],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{20,}/, 'a Slack token'],
  [/hooks\.slack\.com\/services\/T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{16,}/, 'a Slack webhook URL'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/, 'an API key'],
];
const URL_LOGIN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"{}$<>]+:([^\s/@'"{}$<>]{3,})@/i;
const KEY_HEADER = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/;

const SECRET_NAME = /(?:^|[_.-])(?:password|passwd|passphrase|passwort|pass|pwd|secret|token|api_?key|secret_?key|access_?key|private_?key|auth_?key)$|[a-z](?:Password|Passphrase|Secret|Token|ApiKey|SecretKey|AccessKey|PrivateKey)$/i;
/** Names whose value is often just the name of something else ("secret: my-secret"). */
const WEAK_NAME = /(?:secret|token)$/i;
const NOT_SECRET_NAME = /^(?:update_password|id-token|(?:.*_)?(?:no|generate|require|expire|change|reset|ask|use|has|prompt|lock)_?(?:pass(?:word)?|secret|token))$/i;
const PLACEHOLDER = /^(?:change_?-?me.*|example.*|.*example$|your[-_ ].*|my[-_ ]?(?:password|secret|token)|x{3,}|\*+|\.{3,}|<.*>|\[.*\]|\(.*\)|todo|tbd|dummy|placeholder|redacted|replace.*|insert.*|true|false|yes|no|on|off|null|none|nil|undefined|always|never|on_create|present|absent|latest|read|write|required|optional|omit|string|str|text|password|encrypted|\$encrypted\$)$/i;

/** Does this name usually hold a secret? */
export const isSecretName = (name: string) => SECRET_NAME.test(name) && !NOT_SECRET_NAME.test(name);

/** Files where "name: value" and "name=value" are settings rather than program code. */
const SETTINGS_FILE = /(?:\.(?:ya?ml|json|ini|cfg|conf|env|properties|toml|tfvars)|(?:^|\/)(?:hosts|inventory|\.env[^/]*))$/i;
const BINARY_FILE = /\.(?:png|jpe?g|gif|ico|webp|bmp|pdf|zip|gz|tgz|bz2|xz|zst|7z|tar|rpm|deb|whl|jar|war|exe|dll|so|bin|iso|img|qcow2|woff2?|ttf|otf|eot|mp[34]|mov|class|pyc)$/i;

export const isTextFile = (file: string) => !BINARY_FILE.test(file);

function isLiteralSecret(name: string, raw: string): boolean {
  let v = raw.trim();
  const quoted = v.match(/^(["'])(.*?)\1/);
  v = quoted ? quoted[2] : v.replace(/\s+#.*$/, '').replace(/[,;]+$/, '').trim();
  if (v.length < 4 || PLACEHOLDER.test(v)) return false;
  if (/\{\{|\{%|\$\{|\$\(/.test(v)) return false; // a template or shell expression
  if (/^(?:!|[|>][+-]?\d*$|&|\*|\{|\[)/.test(v) && !quoted) return false; // vaulted, block text, anchors, nested
  if (/^\$ANSIBLE_VAULT/.test(v) || /^\$[A-Za-z_]\w*$/.test(v) || /^%\w+%$/.test(v)) return false;
  if (/^(?:~|\.{0,2}\/|[A-Za-z]:\\)/.test(v) && /[\\/]/.test(v)) return false; // the path of a file
  if (!quoted && /\s/.test(v)) return false; // prose
  if (!quoted && /^[A-Za-z_]\w*[[(]/.test(v)) return false; // part of an expression: item['x'], get(...)
  if (WEAK_NAME.test(name) && !(v.length >= 8 && /\d/.test(v) && /[A-Za-z]/.test(v))) return false;
  return true;
}

function secretOnLine(file: string, line: string, next: string | undefined): string | undefined {
  if (line.length > 20000) return undefined; // minified or data
  const key = line.match(KEY_HEADER);
  if (key) {
    // Only with key material after it: scripts and docs mention the header alone.
    const rest = line.slice(key.index! + key[0].length).replace(/\\n/g, ' ').trim() || (next ?? '').trim();
    if (/^(?:Proc-Type:|Version:|[A-Za-z0-9+/=]{30,})/.test(rest)) return 'a private key';
  }
  for (const [re, what] of TOKENS) {
    const m = line.match(re);
    if (m && !/EXAMPLE|x{6,}|0{10,}/i.test(m[0])) return what;
  }
  const url = line.match(URL_LOGIN);
  if (url && !PLACEHOLDER.test(url[1]) && !/^pass(?:word)?$/i.test(url[1])) return 'a password in a URL';
  if (!SETTINGS_FILE.test(file) || /^\s*(?:#|;|\/\/)/.test(line)) return undefined;
  const pair = line.match(/^\s*(?:-\s+)?(?:export\s+)?["']?([\w.-]+)["']?\s*[:=]\s*(\S.*)$/);
  if (pair && isSecretName(pair[1]) && isLiteralSecret(pair[1], pair[2])) return `"${pair[1]}" in plain text`;
  for (const m of line.matchAll(/(?:^|[\s,{])["']?([A-Za-z_][\w.-]*)["']?(?:=|:\s+)("[^"]*"|'[^']*'|[^\s,}]+)/g))
    if (isSecretName(m[1]) && isLiteralSecret(m[1], m[2])) return `"${m[1]}" in plain text`;
  return undefined;
}

export function scanSecrets(file: string, text: string, firstLine = 0): SecretHit[] {
  if (!isTextFile(file) || text.includes('\0') || /^\$ANSIBLE_VAULT;/.test(text)) return [];
  const out: SecretHit[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, i) => {
    const what = secretOnLine(file, line, lines[i + 1]);
    if (what) out.push({ file, line: firstLine + i, what, text: line.replace(/\s*#\s*awx-ignore.*$/, '').trim(), ignored: ignoredOnLine(line, 'AWX101') || undefined });
  });
  return out;
}

export interface AddedBlock {
  commit: string;
  file: string;
  line: number; // 0-based, in that commit
  text: string;
}

/** Added lines in `git log -p -U0` output, and every file it touches. */
export function parseLog(out: string): { blocks: AddedBlock[]; files: Set<string>; commits: string[] } {
  const blocks: AddedBlock[] = [];
  const files = new Set<string>();
  const commits: string[] = [];
  let commit = '';
  let file = '';
  let minus = 0;
  let plus = 0;
  let block: { line: number; lines: string[] } | undefined;
  const flush = () => {
    if (block?.lines.length && file) blocks.push({ commit, file, line: block.line, text: block.lines.join('\n') });
    block = undefined;
  };
  for (const l of out.split('\n')) {
    // Inside a hunk the counts say what is content, so that a line like "+++ b/x" in a file is not taken for a header.
    if (minus > 0 && l[0] === '-') minus--;
    else if (plus > 0 && l[0] === '+') {
      plus--;
      block?.lines.push(l.slice(1).replace(/\r$/, ''));
    } else if (l.startsWith('@@ ')) {
      flush();
      const m = l.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      if (!m) continue;
      minus = m[1] === undefined ? 1 : Number(m[1]);
      plus = m[3] === undefined ? 1 : Number(m[3]);
      block = { line: Math.max(0, Number(m[2]) - 1), lines: [] };
    } else if (l.startsWith('\x01')) {
      flush();
      commit = l.slice(1).trim();
      commits.push(commit);
      file = '';
    } else if (l.startsWith('diff --git ')) {
      flush();
      file = '';
    } else if (l.startsWith('+++ ')) {
      const name = l.slice(4).replace(/[\t\r]+$/, '').replace(/^"(.*)"$/, '$1');
      file = name === '/dev/null' ? '' : name.replace(/^b\//, '');
      if (file) files.add(file);
    }
  }
  flush();
  return { blocks, files, commits };
}

export interface PushRange {
  /** The commits no remote has yet: what a push would send. Newest first. */
  commits: string[];
  /** Files those commits touch. */
  files: Set<string>;
  hits: SecretHit[];
}

/** Look through every commit that is not on the remote yet, so a secret that a later commit removed is found too. */
export async function scanPush(root: string, rev: string, remote?: string, remoteSha?: string): Promise<PushRange> {
  const not = ['--not', remote ? `--remotes=${remote}` : '--remotes'];
  if (remoteSha && /^[0-9a-f]{7,64}$/.test(remoteSha) && !/^0+$/.test(remoteSha)) {
    const known = await execText('git', ['cat-file', '-e', `${remoteSha}^{commit}`], root).then(() => true, () => false);
    if (known) not.push(remoteSha);
  }
  const out = await execText(
    'git',
    ['-c', 'core.quotepath=off', 'log', '-p', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-show-signature', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '--format=%x01%H', rev, ...not, '--', '.'],
    root,
    120000
  );
  const { blocks, files, commits } = parseLog(out);
  const hits = blocks.flatMap(b => scanSecrets(b.file, b.text, b.line).map(h => ({ ...h, commit: b.commit })));
  return { commits, files, hits };
}
