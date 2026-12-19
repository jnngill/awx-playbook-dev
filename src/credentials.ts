import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CRED_TYPES, CredentialMeta, CustomEntry, FieldDef, contractHome, looksLikePrivateKey } from './credentialTypes';
import { ErrorRow, awxdevPath, errorTreeItem, getProjectRoot, hostFolderUri, isErrorRow, jobTemplatePath, readJobTemplate, readJobTemplateChecked, readJsonChecked, updateJobTemplate, writeJson } from './project';

/**
 * Credential metadata (name, type, non-secret fields) lives in .awxdev/credentials.json so it can be
 * committed. Secret values live only in VS Code SecretStorage (OS keychain), keyed per workspace.
 */
export class CredentialStore {
  constructor(private secrets: vscode.SecretStorage) {}

  private file(root: vscode.WorkspaceFolder) {
    return awxdevPath(root, 'credentials.json');
  }
  private key(root: vscode.WorkspaceFolder, name: string) {
    return `awxDev.credential:${hostFolderUri(root)}:${name}`;
  }

  list(root: vscode.WorkspaceFolder): CredentialMeta[] {
    const { data } = readJsonChecked<CredentialMeta[]>(this.file(root), []);
    return Array.isArray(data) ? data : [];
  }

  /** Why credentials.json cannot be used, if it cannot. */
  problem(root: vscode.WorkspaceFolder): ErrorRow | undefined {
    const { data, error } = readJsonChecked<unknown>(this.file(root), []);
    if (error) return { error, file: this.file(root) };
    if (!Array.isArray(data)) return { error: 'credentials.json: must be a list', file: this.file(root) };
    return undefined;
  }

  private assertWritable(root: vscode.WorkspaceFolder) {
    const p = this.problem(root);
    if (p) throw new Error(`${p.error}. Fix the file before changing credentials here, or its contents would be lost.`);
  }

  get(root: vscode.WorkspaceFolder, name: string) {
    return this.list(root).find(c => c.name === name);
  }

  async getSecrets(root: vscode.WorkspaceFolder, name: string): Promise<Record<string, string>> {
    const raw = await this.secrets.get(this.key(root, name));
    return raw ? (JSON.parse(raw) as Record<string, string>) : {};
  }

  async save(root: vscode.WorkspaceFolder, meta: CredentialMeta, secrets: Record<string, string>, previousName?: string) {
    this.assertWritable(root);
    const all = this.list(root).filter(c => c.name !== (previousName ?? meta.name));
    all.push(meta);
    all.sort((a, b) => a.name.localeCompare(b.name));
    writeJson(this.file(root), all);
    if (previousName && previousName !== meta.name) await this.secrets.delete(this.key(root, previousName));
    await this.secrets.store(this.key(root, meta.name), JSON.stringify(secrets));
  }

  async remove(root: vscode.WorkspaceFolder, name: string) {
    this.assertWritable(root);
    await writeJson(this.file(root), this.list(root).filter(c => c.name !== name));
    await this.secrets.delete(this.key(root, name));
  }
}

type CredItem = { meta: CredentialMeta; attached: boolean; missingSecrets: boolean };

export class CredentialsProvider implements vscode.TreeDataProvider<CredItem | ErrorRow> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(private store: CredentialStore) {}
  refresh() {
    this.emitter.fire();
  }
  getTreeItem(c: CredItem | ErrorRow): vscode.TreeItem {
    if (isErrorRow(c)) return errorTreeItem(c);
    const t = CRED_TYPES.find(x => x.id === c.meta.type);
    const item = new vscode.TreeItem(c.meta.name);
    item.description = `${t?.label ?? c.meta.type}${c.attached ? ' · attached' : ''}`;
    item.iconPath = new vscode.ThemeIcon(c.attached ? 'pass-filled' : t?.icon ?? 'key');
    item.contextValue = 'credential';
    item.tooltip = new vscode.MarkdownString(
      `**${c.meta.name}** (${t?.label ?? c.meta.type})\n\n` +
        Object.entries(c.meta.fields)
          .filter(([, v]) => v)
          .map(([k, v]) => `- ${k}: \`${v}\``)
          .join('\n') +
        `\n\n${c.attached ? 'Attached to the job template.' : 'Not attached. Use the link button to attach it to runs.'}`
    );
    item.command = { command: 'awxDev.credentials.edit', title: 'Edit', arguments: [c] };
    return item;
  }
  async getChildren(): Promise<(CredItem | ErrorRow)[]> {
    const root = getProjectRoot();
    if (!root) return [];
    const problem = this.store.problem(root);
    if (problem) return [problem];
    const jtError = readJobTemplateChecked(root).error;
    const rows: (CredItem | ErrorRow)[] = jtError ? [{ error: jtError, file: jobTemplatePath(root) }] : [];
    const attached = new Set(readJobTemplate(root).credentials);
    return [...rows, ...this.store.list(root).map(meta => ({ meta, attached: attached.has(meta.name), missingSecrets: false }))];
  }
}

/** SSH key: a file path read at each run (kept in credentials.json), the key contents in secret storage, or none. */
async function askSshKey(currentData: string | undefined, currentFile: string | undefined, isEdit: boolean): Promise<{ data: string; file: string } | undefined> {
  const opts: { label: string; detail?: string; v: string }[] = [];
  if (isEdit && currentFile) opts.push({ label: `$(check) Keep key file ${currentFile}`, v: 'keep' });
  else if (isEdit && currentData) opts.push({ label: '$(check) Keep stored key', v: 'keep' });
  opts.push(
    { label: '$(file-symlink-file) Use a key file path…', detail: 'Only the path goes in credentials.json; the key is read from that file at each run', v: 'path' },
    { label: '$(lock) Store the key contents…', detail: 'The key is copied into VS Code secret storage, like the controller stores it', v: 'store' },
    { label: '$(circle-slash) None', v: 'none' }
  );
  const pick = await vscode.window.showQuickPick(opts, { placeHolder: 'SSH private key', ignoreFocusOut: true });
  if (!pick) return undefined;
  if (pick.v === 'keep') return { data: currentFile ? '' : currentData ?? '', file: currentFile ?? '' };
  if (pick.v === 'none') return { data: '', file: '' };
  const uris = await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: vscode.Uri.file(path.join(os.homedir(), '.ssh')), openLabel: 'Use this private key' });
  if (!uris?.length) return undefined;
  const text = fs.readFileSync(uris[0].fsPath, 'utf8');
  if (!looksLikePrivateKey(text)) {
    vscode.window.showErrorMessage('That file does not look like a private key (expected "-----BEGIN ... PRIVATE KEY-----"). Pick the key itself, not the .pub file.');
    return undefined;
  }
  return pick.v === 'path' ? { data: '', file: contractHome(uris[0].fsPath, os.homedir()) } : { data: text, file: '' };
}

async function askField(f: FieldDef, current: string | undefined, isEdit: boolean): Promise<string | undefined> {
  if (f.choices) {
    const pick = await vscode.window.showQuickPick(
      f.choices.map(c => ({ label: c || '(none)', value: c, picked: c === current })),
      { placeHolder: f.label, ignoreFocusOut: true }
    );
    return pick?.value;
  }
  if (f.multiline) {
    // SSH keys: read from a file (the content is stored, like the controller does) or keep the existing one.
    const opts = [{ label: '$(file) Choose key file…', v: 'file' }];
    if (isEdit && current) opts.unshift({ label: '$(check) Keep current key', v: 'keep' });
    if (f.optional) opts.push({ label: '$(circle-slash) None', v: 'none' });
    const pick = await vscode.window.showQuickPick(opts, { placeHolder: f.label, ignoreFocusOut: true });
    if (!pick) return undefined;
    if (pick.v === 'keep') return current;
    if (pick.v === 'none') return '';
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: false,
      defaultUri: vscode.Uri.file(`${os.homedir()}/.ssh`),
      openLabel: 'Use this private key',
    });
    if (!uris?.length) return undefined;
    const text = fs.readFileSync(uris[0].fsPath, 'utf8');
    if (!/PRIVATE KEY-----/.test(text)) {
      vscode.window.showErrorMessage('That file does not look like a private key (expected "-----BEGIN ... PRIVATE KEY-----").');
      return undefined;
    }
    return text;
  }
  const keepHint = f.secret && isEdit && current ? ' (leave empty to keep the stored value)' : f.optional ? ' (optional)' : '';
  const val = await vscode.window.showInputBox({
    prompt: f.label + keepHint,
    password: !!f.secret,
    value: f.secret ? '' : current ?? '',
    placeHolder: f.placeholder,
    ignoreFocusOut: true,
    validateInput: v => (!f.optional && !v && !(f.secret && isEdit && current) ? `${f.label} is required` : undefined),
  });
  if (val === undefined) return undefined;
  if (f.secret && isEdit && !val && current) return current;
  return val;
}

async function askCustomEntries(existing: CustomEntry[] | undefined, secretsNow: Record<string, string>, fields: Record<string, string>) {
  const entries: CustomEntry[] = [...(existing ?? [])];
  const secrets: Record<string, string> = { ...secretsNow };
  const values: Record<string, string> = { ...fields };
  for (;;) {
    const pick = await vscode.window.showQuickPick(
      [
        ...entries.map((e, i) => ({ label: `$(edit) ${e.name}`, description: `${e.inject}${e.secret ? ' · secret' : ''}`, i })),
        { label: '$(add) Add entry…', i: -1 },
        { label: '$(check) Done', i: -2 },
      ],
      { placeHolder: 'Custom credential entries (injected like a custom credential type)', ignoreFocusOut: true }
    );
    if (!pick) return undefined;
    if (pick.i === -2) break;
    let entry: CustomEntry;
    if (pick.i === -1) {
      const inj = await vscode.window.showQuickPick(
        [
          { label: 'Environment variable', v: 'env' as const },
          { label: 'Extra variable', v: 'extra_var' as const },
          { label: 'File (env var receives the file path)', v: 'file' as const },
        ],
        { placeHolder: 'Inject as', ignoreFocusOut: true }
      );
      if (!inj) continue;
      const name = await vscode.window.showInputBox({ prompt: 'Variable name', ignoreFocusOut: true, validateInput: v => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? undefined : 'Invalid name') });
      if (!name) continue;
      const secret = (await vscode.window.showQuickPick(['Secret', 'Not secret'], { placeHolder: 'Is the value secret?', ignoreFocusOut: true })) === 'Secret';
      entry = { inject: inj.v, name, secret };
      entries.push(entry);
    } else {
      entry = entries[pick.i];
      const act = await vscode.window.showQuickPick(['Change value', 'Remove entry'], { ignoreFocusOut: true });
      if (act === 'Remove entry') {
        entries.splice(pick.i, 1);
        delete secrets[entry.name];
        delete values[entry.name];
        continue;
      }
      if (!act) continue;
    }
    const cur = entry.secret ? secrets[entry.name] : values[entry.name];
    const val = await vscode.window.showInputBox({
      prompt: `Value for ${entry.name}${entry.inject === 'file' ? ' (file content; paste, \\n for new lines)' : ''}`,
      password: entry.secret,
      value: entry.secret ? '' : cur ?? '',
      ignoreFocusOut: true,
    });
    if (val === undefined) continue;
    const v = entry.inject === 'file' ? val.replace(/\\n/g, '\n') : val;
    if (entry.secret) {
      if (v || !cur) secrets[entry.name] = v;
      delete values[entry.name];
    } else {
      values[entry.name] = v;
      delete secrets[entry.name];
    }
  }
  return { entries, secrets, values };
}

async function editCredential(store: CredentialStore, provider: CredentialsProvider, existing?: CredentialMeta) {
  const root = getProjectRoot();
  if (!root) return vscode.window.showWarningMessage('Open a folder first.');
  let typeId = existing?.type;
  if (!typeId) {
    const pick = await vscode.window.showQuickPick(
      CRED_TYPES.map(t => ({ label: `$(${t.icon}) ${t.label}`, id: t.id })),
      { placeHolder: 'Credential type', ignoreFocusOut: true }
    );
    if (!pick) return;
    typeId = pick.id;
  }
  const type = CRED_TYPES.find(t => t.id === typeId)!;
  const name = await vscode.window.showInputBox({
    prompt: 'Credential name',
    value: existing?.name ?? '',
    ignoreFocusOut: true,
    validateInput: v => {
      if (!v.trim()) return 'Name is required';
      if (v !== existing?.name && store.get(root, v.trim())) return 'A credential with this name exists';
      return undefined;
    },
  });
  if (!name) return;
  const oldSecrets = existing ? await store.getSecrets(root, existing.name) : {};
  const fields: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  let entries: CustomEntry[] | undefined;

  if (type.id === 'custom') {
    const res = await askCustomEntries(existing?.entries, oldSecrets, existing?.fields ?? {});
    if (!res) return;
    entries = res.entries;
    Object.assign(secrets, res.secrets);
    Object.assign(fields, res.values);
  } else {
    for (const f of type.fields) {
      if (f.id === 'ssh_key_data') {
        const key = await askSshKey(oldSecrets.ssh_key_data, existing?.fields.ssh_key_file, !!existing);
        if (!key) return;
        if (key.data) secrets.ssh_key_data = key.data;
        if (key.file) fields.ssh_key_file = key.file;
        continue;
      }
      const cur = f.secret ? oldSecrets[f.id] : existing?.fields[f.id];
      const val = await askField(f, cur, !!existing);
      if (val === undefined) return; // cancelled
      if (f.secret) {
        if (val) secrets[f.id] = val;
      } else fields[f.id] = val;
    }
    if (type.id === 'machine' && !fields.username && !secrets.password && !secrets.ssh_key_data && !fields.ssh_key_file) {
      const go = await vscode.window.showWarningMessage('This machine credential has no username, password or key.', 'Save anyway', 'Cancel');
      if (go !== 'Save anyway') return;
    }
  }
  const meta: CredentialMeta = { name: name.trim(), type: type.id, fields, entries };
  try {
    await store.save(root, meta, secrets, existing?.name);
  } catch (e) {
    vscode.window.showErrorMessage((e as Error).message);
    return;
  }
  if (existing && existing.name !== meta.name) {
    const jt = readJobTemplate(root);
    if (jt.credentials.includes(existing.name)) updateJobTemplate(root, { credentials: jt.credentials.map(c => (c === existing.name ? meta.name : c)) });
  }
  provider.refresh();
  vscode.window.showInformationMessage(`Credential "${meta.name}" saved. Secrets are in VS Code secret storage.`);
}

export function registerCredentials(context: vscode.ExtensionContext, store: CredentialStore) {
  const provider = new CredentialsProvider(store);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('awxDev.credentials', provider),
    vscode.commands.registerCommand('awxDev.credentials.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('awxDev.credentials.add', () => editCredential(store, provider)),
    vscode.commands.registerCommand('awxDev.credentials.edit', (c?: CredItem) => c?.meta && editCredential(store, provider, c.meta)),
    vscode.commands.registerCommand('awxDev.credentials.remove', async (c?: CredItem) => {
      const root = getProjectRoot();
      if (!c || !root) return;
      const ok = await vscode.window.showWarningMessage(`Delete credential "${c.meta.name}" and its stored secrets?`, { modal: true }, 'Delete');
      if (ok !== 'Delete') return;
      try {
        await store.remove(root, c.meta.name);
      } catch (e) {
        return vscode.window.showErrorMessage((e as Error).message);
      }
      const jt = readJobTemplate(root);
      if (jt.credentials.includes(c.meta.name)) updateJobTemplate(root, { credentials: jt.credentials.filter(n => n !== c.meta.name) });
      provider.refresh();
    }),
    vscode.commands.registerCommand('awxDev.credentials.toggleAttach', (c?: CredItem) => {
      const root = getProjectRoot();
      if (!c || !root) return;
      const jt = readJobTemplate(root);
      const list = jt.credentials.includes(c.meta.name) ? jt.credentials.filter(n => n !== c.meta.name) : [...jt.credentials, c.meta.name];
      updateJobTemplate(root, { credentials: list });
      provider.refresh();
    })
  );
  return provider;
}
