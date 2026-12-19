import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { isPlaybookText } from './lint';
import { JOB_TEMPLATE_HEADER, DEFAULT_JOB_TEMPLATE, ErrorRow, describeTemplate, ensureDir, errorTreeItem, getProjectRoot, isErrorRow, jobTemplates, readText, updateJobTemplate } from './project';
import { JobManager } from './runner';
import { DEFAULT_TEMPLATE_FILE, TEMPLATES_DIR, TemplateFile, slugFor, templatesFor } from './templates';
import YAML from 'yaml';

class TemplatesProvider implements vscode.TreeDataProvider<TemplateFile | ErrorRow> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  refresh() {
    this.emitter.fire();
  }
  getTreeItem(t: TemplateFile | ErrorRow): vscode.TreeItem {
    if (isErrorRow(t) && t.error) return errorTreeItem(t as ErrorRow);
    const { data, file } = t as TemplateFile;
    const item = new vscode.TreeItem(data.name);
    item.description = describeTemplate(t as TemplateFile);
    item.iconPath = new vscode.ThemeIcon('rocket');
    item.contextValue = 'template';
    const list = (x: string[]) => x.join(', ') || 'none';
    item.tooltip = new vscode.MarkdownString(
      [`**${data.name}**\n`, `- File: \`${file}\``, `- Playbook: ${data.playbook ? `\`${data.playbook}\`` : 'any playbook no other template names'}`, `- Credentials: ${list(data.credentials)}`, `- Notifiers: ${list(data.notifiers)}`,
        `- Survey: ${data.survey_enabled ? `\`${data.survey || '.awxdev/survey.json'}\`` : 'off'}`, `- Inventory: \`${data.inventory}\``, data.limit ? `- Limit: \`${data.limit}\`` : '', data.execution_environment ? `- EE: \`${data.execution_environment}\`` : ''].filter(Boolean).join('\n')
    );
    item.command = { command: 'awxDev.configureJobTemplate', title: 'Open', arguments: [t] };
    return item;
  }
  getChildren(): (TemplateFile | ErrorRow)[] {
    const root = getProjectRoot();
    if (!root || !fs.existsSync(path.join(root.uri.fsPath, '.awxdev'))) return [];
    return jobTemplates(root).map(t => (t.error ? { error: t.error, file: path.join(root.uri.fsPath, t.file) } : t));
  }
}

async function findPlaybookFiles(root: vscode.WorkspaceFolder): Promise<string[]> {
  const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*.{yml,yaml}'), '**/{roles,collections,group_vars,host_vars,node_modules,.awxdev,.github,molecule}/**', 500);
  return uris
    .filter(u => isPlaybookText(readText(u.fsPath) ?? ''))
    .map(u => path.relative(root.uri.fsPath, u.fsPath).split(path.sep).join('/'))
    .sort();
}

async function askName(existing: string[], value: string): Promise<string | undefined> {
  const name = await vscode.window.showInputBox({
    prompt: 'Job template name',
    value,
    ignoreFocusOut: true,
    validateInput: v => (!v.trim() ? 'A name is required' : existing.includes(v.trim()) ? 'Another job template has this name' : undefined),
  });
  return name?.trim();
}

export function registerTemplates(context: vscode.ExtensionContext, jobs: JobManager) {
  const provider = new TemplatesProvider();

  const create = async (from?: TemplateFile, playbook?: string) => {
    const root = getProjectRoot();
    if (!root) return;
    const all = jobTemplates(root);
    const names = all.map(t => t.data.name);
    const name = await askName(names, from ? `${from.data.name} copy` : playbook ? path.posix.basename(playbook).replace(/\.ya?ml$/, '') : '');
    if (!name) return;
    let target = playbook;
    if (target === undefined) {
      const none = 'Any playbook';
      const open = vscode.window.activeTextEditor?.document.uri.fsPath;
      const now = from ? from.data.playbook || none : open ? path.relative(root.uri.fsPath, open).split(path.sep).join('/') : '';
      const options = [...(await findPlaybookFiles(root)), none].map(label => ({
        label,
        description: label === none ? 'the ones no other template names' : templatesFor(all, label).filter(t => t.data.playbook).map(t => `also run by ${t.data.name}`).join(', '),
      }));
      const pick = await vscode.window.showQuickPick(options.sort((a, b) => Number(b.label === now) - Number(a.label === now)), { placeHolder: `Playbook that "${name}" runs`, ignoreFocusOut: true });
      if (!pick) return;
      target = pick.label === none ? '' : pick.label;
    }
    const dir = path.join(root.uri.fsPath, TEMPLATES_DIR);
    ensureDir(dir);
    const rel = `${TEMPLATES_DIR}/${slugFor(name, fs.readdirSync(dir))}.yml`;
    const file = path.join(root.uri.fsPath, rel);
    const base = from && readText(path.join(root.uri.fsPath, from.file));
    fs.writeFileSync(file, base || JOB_TEMPLATE_HEADER + YAML.stringify(DEFAULT_JOB_TEMPLATE), 'utf8');
    await updateJobTemplate(root, rel, { name, playbook: target });
    provider.refresh();
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  };

  const run = async (t: TemplateFile | undefined, opts: { prompt?: boolean; idempotence?: boolean; testHosts?: boolean }) => {
    const root = getProjectRoot();
    if (!t?.file || !root) return;
    let playbook = t.data.playbook;
    if (!playbook) {
      const options = (await findPlaybookFiles(root)).filter(p => templatesFor(jobTemplates(root), p).some(x => x.file === t.file));
      if (!options.length) return void vscode.window.showWarningMessage(`There is no playbook for "${t.data.name}" to run.`);
      const pick = options.length === 1 ? options[0] : await vscode.window.showQuickPick(options, { placeHolder: `Run which playbook with "${t.data.name}"?` });
      if (!pick) return;
      playbook = pick;
    }
    const uri = vscode.Uri.file(path.join(root.uri.fsPath, playbook));
    if (!fs.existsSync(uri.fsPath)) {
      const open = await vscode.window.showErrorMessage(`The playbook ${playbook} of "${t.data.name}" does not exist.`, 'Open Job Template');
      if (open) vscode.commands.executeCommand('awxDev.configureJobTemplate', t);
      return;
    }
    await jobs.launch(uri, !!opts.prompt, undefined, { template: t.file, idempotence: opts.idempotence, testHosts: opts.testHosts });
  };

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('awxDev.templates', provider),
    vscode.commands.registerCommand('awxDev.templates.add', (playbook?: unknown) => create(undefined, typeof playbook === 'string' ? playbook : undefined)),
    vscode.commands.registerCommand('awxDev.templates.duplicate', (t?: TemplateFile) => t?.file && create(t)),
    vscode.commands.registerCommand('awxDev.templates.run', (t?: TemplateFile) => run(t, {})),
    vscode.commands.registerCommand('awxDev.templates.runPrompt', (t?: TemplateFile) => run(t, { prompt: true })),
    vscode.commands.registerCommand('awxDev.templates.runIdempotence', (t?: TemplateFile) => run(t, { idempotence: true })),
    vscode.commands.registerCommand('awxDev.templates.runOnTestHosts', (t?: TemplateFile) => run(t, { testHosts: true })),
    vscode.commands.registerCommand('awxDev.templates.remove', async (t?: TemplateFile) => {
      const root = getProjectRoot();
      if (!t?.file || !root) return;
      const ok = await vscode.window.showWarningMessage(`Delete the job template "${t.data.name}"?`, { modal: true, detail: `${t.file} is moved to the trash.${t.file === DEFAULT_TEMPLATE_FILE ? ' This is the default template.' : ''}` }, 'Delete');
      if (ok !== 'Delete') return;
      try {
        await vscode.workspace.fs.delete(vscode.Uri.file(path.join(root.uri.fsPath, t.file)), { useTrash: true });
      } catch (e) {
        vscode.window.showErrorMessage(`Could not delete ${t.file}: ${(e as Error).message}`);
      }
      provider.refresh();
    })
  );
  return provider;
}
