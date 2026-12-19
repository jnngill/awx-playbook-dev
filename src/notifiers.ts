import * as vscode from 'vscode';
import * as nodemailer from 'nodemailer';
import { ErrorRow, awxdevPath, errorTreeItem, getProjectRoot, hostFolderUri, isErrorRow, readJobTemplate, readJsonChecked, updateJobTemplate, writeJson } from './project';
import { JobResult, NotifierMeta, NotifyEvent, defaultMessage, eventFor, hostTable, webhookBody } from './jobTypes';
import { inDevContainer, sendError } from './hostEnv';

interface FieldSpec {
  id: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  placeholder?: string;
  choices?: string[];
}

const TYPES: Record<NotifierMeta['type'], { label: string; icon: string; fields: FieldSpec[] }> = {
  webhook: {
    label: 'Webhook',
    icon: 'globe',
    fields: [
      { id: 'url', label: 'Target URL', placeholder: 'https://example.com/hook' },
      { id: 'http_method', label: 'HTTP method', choices: ['POST', 'PUT'] },
      { id: 'username', label: 'Basic auth username', optional: true },
      { id: 'password', label: 'Basic auth password', secret: true, optional: true },
      { id: 'headers', label: 'Extra HTTP headers as JSON', secret: true, optional: true, placeholder: '{"X-Token": "..."}' },
    ],
  },
  slack: {
    label: 'Slack',
    icon: 'comment-discussion',
    fields: [
      { id: 'url', label: 'Incoming webhook URL (or leave empty to use a bot token)', secret: true, optional: true, placeholder: 'https://hooks.slack.com/services/...' },
      { id: 'token', label: 'Bot token (xoxb-…), used when no webhook URL is set', secret: true, optional: true },
      { id: 'channels', label: 'Channels for the bot token, comma separated', optional: true, placeholder: '#automation' },
    ],
  },
  mattermost: {
    label: 'Mattermost',
    icon: 'comment-discussion',
    fields: [
      { id: 'url', label: 'Incoming webhook URL', secret: true },
      { id: 'channel', label: 'Channel', optional: true },
      { id: 'username', label: 'Post as username', optional: true },
    ],
  },
  email: {
    label: 'Email (SMTP)',
    icon: 'mail',
    fields: [
      { id: 'host', label: 'SMTP host' },
      { id: 'port', label: 'SMTP port', placeholder: '587' },
      { id: 'security', label: 'Connection security', choices: ['starttls', 'ssl', 'none'] },
      { id: 'username', label: 'SMTP username', optional: true },
      { id: 'password', label: 'SMTP password', secret: true, optional: true },
      { id: 'sender', label: 'Sender address' },
      { id: 'recipients', label: 'Recipients, comma separated' },
    ],
  },
};

export class NotifierStore {
  constructor(private secrets: vscode.SecretStorage) {}
  private file(root: vscode.WorkspaceFolder) {
    return awxdevPath(root, 'notifiers.json');
  }
  private key(root: vscode.WorkspaceFolder, name: string) {
    return `awxDev.notifier:${hostFolderUri(root)}:${name}`;
  }
  list(root: vscode.WorkspaceFolder): NotifierMeta[] {
    const { data } = readJsonChecked<NotifierMeta[]>(this.file(root), []);
    return Array.isArray(data) ? data : [];
  }
  problem(root: vscode.WorkspaceFolder): ErrorRow | undefined {
    const { data, error } = readJsonChecked<unknown>(this.file(root), []);
    if (error) return { error, file: this.file(root) };
    if (!Array.isArray(data)) return { error: 'notifiers.json: must be a list', file: this.file(root) };
    return undefined;
  }
  private assertWritable(root: vscode.WorkspaceFolder) {
    const p = this.problem(root);
    if (p) throw new Error(`${p.error}. Fix the file before changing notifiers here, or its contents would be lost.`);
  }
  async getSecrets(root: vscode.WorkspaceFolder, name: string): Promise<Record<string, string>> {
    const raw = await this.secrets.get(this.key(root, name));
    return raw ? JSON.parse(raw) : {};
  }
  async save(root: vscode.WorkspaceFolder, meta: NotifierMeta, secrets: Record<string, string>, previousName?: string) {
    this.assertWritable(root);
    const all = this.list(root).filter(n => n.name !== (previousName ?? meta.name));
    all.push(meta);
    all.sort((a, b) => a.name.localeCompare(b.name));
    writeJson(this.file(root), all);
    if (previousName && previousName !== meta.name) await this.secrets.delete(this.key(root, previousName));
    await this.secrets.store(this.key(root, meta.name), JSON.stringify(secrets));
  }
  async remove(root: vscode.WorkspaceFolder, name: string) {
    this.assertWritable(root);
    await writeJson(this.file(root), this.list(root).filter(n => n.name !== name));
    await this.secrets.delete(this.key(root, name));
  }
}

async function postJson(url: string, body: unknown, method = 'POST', headers: Record<string, string> = {}) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'User-Agent': 'awx-playbook-dev', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}: ${(await res.text()).slice(0, 300)}`);
  return res;
}

export async function sendNotification(meta: NotifierMeta, secrets: Record<string, string>, job: JobResult): Promise<void> {
  const f = (id: string) => secrets[id] ?? meta.fields[id] ?? '';
  const msg = defaultMessage(job);
  switch (meta.type) {
    case 'webhook': {
      const headers: Record<string, string> = f('headers') ? JSON.parse(f('headers')) : {};
      if (f('username') || f('password')) headers.Authorization = 'Basic ' + Buffer.from(`${f('username')}:${f('password')}`).toString('base64');
      await postJson(f('url'), webhookBody(job), f('http_method') || 'POST', headers);
      return;
    }
    case 'slack': {
      const color = job.status === 'successful' ? 'good' : job.status === 'running' ? '#439FE0' : 'danger';
      if (f('url')) {
        await postJson(f('url'), { text: msg, attachments: [{ color, text: '```' + hostTable(job) + '```' }] });
        return;
      }
      if (!f('token')) throw new Error('Slack notifier needs a webhook URL or a bot token');
      for (const ch of f('channels').split(',').map(s => s.trim()).filter(Boolean)) {
        const res = await postJson('https://slack.com/api/chat.postMessage', { channel: ch, text: msg, attachments: [{ color, text: hostTable(job) }] }, 'POST', {
          Authorization: `Bearer ${f('token')}`,
        });
        const data = (await res.json()) as { ok: boolean; error?: string };
        if (!data.ok) throw new Error(`Slack: ${data.error}`);
      }
      return;
    }
    case 'mattermost':
      await postJson(f('url'), { text: msg + '\n```\n' + hostTable(job) + '\n```', channel: f('channel') || undefined, username: f('username') || undefined });
      return;
    case 'email': {
      const security = f('security') || 'starttls';
      const transport = nodemailer.createTransport({
        host: f('host'),
        port: Number(f('port') || (security === 'ssl' ? 465 : 587)),
        secure: security === 'ssl',
        ignoreTLS: security === 'none',
        requireTLS: security === 'starttls',
        auth: f('username') ? { user: f('username'), pass: f('password') } : undefined,
      });
      await transport.sendMail({
        from: f('sender'),
        to: f('recipients'),
        subject: msg,
        text: `${msg}\n\nStarted: ${job.started}\nFinished: ${job.finished ?? '-'}\nExecution environment: ${job.image}\n\n${hostTable(job)}\n`,
      });
      return;
    }
  }
}

/** Send to every notifier attached to the job template that subscribes to this job's event. */
export async function notifyJob(store: NotifierStore, root: vscode.WorkspaceFolder, names: string[], job: JobResult, log: (s: string) => void) {
  const ev = eventFor(job);
  for (const meta of store.list(root).filter(n => names.includes(n.name) && n.events.includes(ev))) {
    try {
      await sendNotification(meta, await store.getSecrets(root, meta.name), job);
      log(`Notification "${meta.name}" (${ev}) sent.`);
    } catch (e) {
      log(`Notification "${meta.name}" (${ev}) failed: ${sendError(e, meta.fields.url, inDevContainer())}`);
    }
  }
}

type Item = { meta: NotifierMeta; attached: boolean };

class NotifiersProvider implements vscode.TreeDataProvider<Item | ErrorRow> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  constructor(private store: NotifierStore) {}
  refresh() {
    this.emitter.fire();
  }
  getTreeItem(i: Item | ErrorRow) {
    if (isErrorRow(i)) return errorTreeItem(i);
    const item = new vscode.TreeItem(i.meta.name);
    item.description = `${TYPES[i.meta.type].label} · on ${i.meta.events.join(', ') || 'nothing'}${i.attached ? ' · attached' : ''}`;
    item.iconPath = new vscode.ThemeIcon(i.attached ? 'pass-filled' : TYPES[i.meta.type].icon);
    item.contextValue = 'notifier';
    item.command = { command: 'awxDev.notifiers.edit', title: 'Edit', arguments: [i] };
    return item;
  }
  getChildren(): (Item | ErrorRow)[] {
    const root = getProjectRoot();
    if (!root) return [];
    const problem = this.store.problem(root);
    if (problem) return [problem];
    const attached = new Set(readJobTemplate(root).notifiers);
    return this.store.list(root).map(meta => ({ meta, attached: attached.has(meta.name) }));
  }
}

async function editNotifier(store: NotifierStore, provider: NotifiersProvider, existing?: NotifierMeta) {
  const root = getProjectRoot();
  if (!root) return;
  let type = existing?.type;
  if (!type) {
    const pick = await vscode.window.showQuickPick(
      (Object.keys(TYPES) as NotifierMeta['type'][]).map(t => ({ label: `$(${TYPES[t].icon}) ${TYPES[t].label}`, t })),
      { placeHolder: 'Notification type', ignoreFocusOut: true }
    );
    if (!pick) return;
    type = pick.t;
  }
  const name = await vscode.window.showInputBox({
    prompt: 'Notifier name',
    value: existing?.name,
    ignoreFocusOut: true,
    validateInput: v => (!v.trim() ? 'Required' : v !== existing?.name && store.list(root).some(n => n.name === v.trim()) ? 'Name in use' : undefined),
  });
  if (!name) return;
  const old = existing ? await store.getSecrets(root, existing.name) : {};
  const fields: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const spec of TYPES[type].fields) {
    const cur = spec.secret ? old[spec.id] : existing?.fields[spec.id];
    let val: string | undefined;
    if (spec.choices) {
      val = (await vscode.window.showQuickPick(spec.choices.map(c => ({ label: c, picked: c === cur })), { placeHolder: spec.label, ignoreFocusOut: true }))?.label;
    } else {
      val = await vscode.window.showInputBox({
        prompt: spec.label + (spec.secret && cur ? ' (leave empty to keep the stored value)' : spec.optional ? ' (optional)' : ''),
        password: !!spec.secret,
        value: spec.secret ? '' : cur ?? '',
        placeHolder: spec.placeholder,
        ignoreFocusOut: true,
        validateInput: v => {
          if (!spec.optional && !v && !(spec.secret && cur)) return `${spec.label} is required`;
          if (spec.id === 'headers' && v) {
            try {
              JSON.parse(v);
            } catch {
              return 'Must be a JSON object';
            }
          }
          return undefined;
        },
      });
      if (val !== undefined && spec.secret && !val && cur) val = cur;
    }
    if (val === undefined) return;
    if (spec.secret) {
      if (val) secrets[spec.id] = val;
    } else fields[spec.id] = val;
  }
  const evs = await vscode.window.showQuickPick(
    (['started', 'success', 'error'] as NotifyEvent[]).map(e => ({ label: e, picked: existing ? existing.events.includes(e) : e !== 'started' })),
    { canPickMany: true, placeHolder: 'Send on which job events? (same as the controller: start, success, failure)', ignoreFocusOut: true }
  );
  if (!evs) return;
  const meta: NotifierMeta = { name: name.trim(), type, events: evs.map(e => e.label as NotifyEvent), fields };
  try {
    await store.save(root, meta, secrets, existing?.name);
  } catch (e) {
    vscode.window.showErrorMessage((e as Error).message);
    return;
  }
  if (existing && existing.name !== meta.name) {
    const jt = readJobTemplate(root);
    if (jt.notifiers.includes(existing.name)) updateJobTemplate(root, { notifiers: jt.notifiers.map(n => (n === existing.name ? meta.name : n)) });
  }
  provider.refresh();
}

export function registerNotifiers(context: vscode.ExtensionContext, store: NotifierStore) {
  const provider = new NotifiersProvider(store);
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('awxDev.notifiers', provider),
    vscode.commands.registerCommand('awxDev.notifiers.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('awxDev.notifiers.add', () => editNotifier(store, provider)),
    vscode.commands.registerCommand('awxDev.notifiers.edit', (i?: Item) => i && editNotifier(store, provider, i.meta)),
    vscode.commands.registerCommand('awxDev.notifiers.remove', async (i?: Item) => {
      const root = getProjectRoot();
      if (!i || !root) return;
      if ((await vscode.window.showWarningMessage(`Delete notifier "${i.meta.name}"?`, { modal: true }, 'Delete')) !== 'Delete') return;
      try {
        await store.remove(root, i.meta.name);
      } catch (e) {
        return vscode.window.showErrorMessage((e as Error).message);
      }
      const jt = readJobTemplate(root);
      if (jt.notifiers.includes(i.meta.name)) updateJobTemplate(root, { notifiers: jt.notifiers.filter(n => n !== i.meta.name) });
      provider.refresh();
    }),
    vscode.commands.registerCommand('awxDev.notifiers.toggleAttach', (i?: Item) => {
      const root = getProjectRoot();
      if (!i || !root) return;
      const jt = readJobTemplate(root);
      updateJobTemplate(root, { notifiers: jt.notifiers.includes(i.meta.name) ? jt.notifiers.filter(n => n !== i.meta.name) : [...jt.notifiers, i.meta.name] });
      provider.refresh();
    }),
    vscode.commands.registerCommand('awxDev.notifiers.test', async (i?: Item) => {
      const root = getProjectRoot();
      if (!i || !root) return;
      const now = new Date().toISOString();
      const job: JobResult = {
        id: 0, name: 'Test notification', playbook: 'test.yml', project: root.name, inventory: 'local', image: '-', jobType: 'run',
        limit: '', credentials: [], status: 'successful', started: now, finished: now,
        hosts: { localhost: { ok: 1, changed: 0, failures: 0, dark: 0, skipped: 0, rescued: 0, ignored: 0, processed: 1, failed: false } },
        artifacts: {}, extraVars: {},
      };
      try {
        await sendNotification(i.meta, await store.getSecrets(root, i.meta.name), job);
        vscode.window.showInformationMessage(`Test notification sent via "${i.meta.name}".`);
      } catch (e) {
        vscode.window.showErrorMessage(`Test notification failed: ${sendError(e, i.meta.fields.url, inDevContainer())}`);
      }
    })
  );
  return provider;
}
