import * as vscode from 'vscode';
import { inDevContainer } from './hostEnv';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';

export * from './model';
import { AWXDEV_DIR, DEFAULT_JOB_TEMPLATE, JOB_TEMPLATE_HEADER, JobTemplate } from './model';
import { TEMPLATES_DIR, TemplateFile, loadTemplates, templatesFor } from './templates';

/** Pick the workspace folder that contains (or should contain) the .awxdev directory. */
export function getProjectRoot(resource?: vscode.Uri): vscode.WorkspaceFolder | undefined {
  if (resource) {
    const wf = vscode.workspace.getWorkspaceFolder(resource);
    if (wf) return wf;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active) {
    const wf = vscode.workspace.getWorkspaceFolder(active);
    if (wf) return wf;
  }
  const folders = vscode.workspace.workspaceFolders ?? [];
  return folders.find(f => fs.existsSync(path.join(f.uri.fsPath, AWXDEV_DIR))) ?? folders[0];
}

export function awxdevPath(root: vscode.WorkspaceFolder, ...parts: string[]): string {
  return path.join(root.uri.fsPath, AWXDEV_DIR, ...parts);
}

export function ensureDir(p: string) {
  fs.mkdirSync(p, { recursive: true });
}

/** File text, taken from an open editor when there is one (so unsaved edits count), else from disk. */
export function readText(file: string): string | undefined {
  const doc = openDoc(file);
  if (doc) return doc.getText();
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

function openDoc(file: string) {
  const target = path.resolve(file).toLowerCase();
  return vscode.workspace.textDocuments.find(d => d.uri.scheme === 'file' && path.resolve(d.uri.fsPath).toLowerCase() === target);
}

/**
 * Write a config file. When it is open in an editor the change goes through the editor and is saved,
 * so there is never a "file changed on disk" conflict with unsaved edits.
 */
export function writeText(file: string, content: string): Thenable<unknown> | void {
  const doc = openDoc(file);
  if (doc) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length)), content);
    return vscode.workspace.applyEdit(edit).then(() => doc.save());
  }
  ensureDir(path.dirname(file));
  fs.writeFileSync(file, content, 'utf8');
}

/** A row shown in a sidebar view when its file cannot be read. Clicking it opens the file. */
export interface ErrorRow {
  error: string;
  file: string;
}
export function errorTreeItem(e: ErrorRow): vscode.TreeItem {
  const item = new vscode.TreeItem(e.error);
  item.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('list.errorForeground'));
  item.tooltip = `${e.error}\nThe extension ignores this file until it is fixed. Click to open it.`;
  item.contextValue = 'configError';
  item.command = { command: 'vscode.open', title: 'Open', arguments: [vscode.Uri.file(e.file)] };
  return item;
}
export function isErrorRow(x: unknown): x is ErrorRow {
  return !!x && typeof x === 'object' && 'error' in x && 'file' in x;
}

/** Parse a JSON config file; a parse error is reported instead of silently becoming the fallback. */
export function readJsonChecked<T>(file: string, fallback: T): { data: T; error?: string } {
  const text = readText(file);
  if (text === undefined || !text.trim()) return { data: fallback };
  try {
    return { data: JSON.parse(text) as T };
  } catch (e) {
    return { data: fallback, error: `${path.basename(file)}: ${(e as Error).message}` };
  }
}

export function readJson<T>(file: string, fallback: T): T {
  return readJsonChecked(file, fallback).data;
}

export function writeJson(file: string, data: unknown) {
  return writeText(file, JSON.stringify(data, null, 2) + '\n');
}

/** Every job template of the project, the default first. */
export function jobTemplates(root: vscode.WorkspaceFolder): TemplateFile[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(root.uri.fsPath, TEMPLATES_DIR));
  } catch {
    /* only the default template */
  }
  return loadTemplates(names, rel => readText(path.join(root.uri.fsPath, rel)));
}

/** The template that goes with the open playbook, else the first one. For the status bar and as a default choice. */
export function currentTemplate(root: vscode.WorkspaceFolder, file = vscode.window.activeTextEditor?.document.uri): TemplateFile {
  const all = jobTemplates(root);
  if (file?.scheme !== 'file') return all[0];
  const own = all.find(t => path.join(root.uri.fsPath, t.file) === file.fsPath);
  return own ?? templatesFor(all, path.relative(root.uri.fsPath, file.fsPath))[0] ?? all[0];
}

/** Ask which template is meant; no question when there is only one. */
export async function pickTemplate(root: vscode.WorkspaceFolder, placeHolder: string, list = jobTemplates(root)): Promise<TemplateFile | undefined> {
  if (list.length <= 1) return list[0];
  const pick = await vscode.window.showQuickPick(
    list.map(t => ({ label: t.data.name, description: describeTemplate(t), detail: t.file, t })),
    { placeHolder, matchOnDescription: true, ignoreFocusOut: true }
  );
  return pick?.t;
}

export function describeTemplate(t: TemplateFile): string {
  const d = t.data;
  return [d.playbook || 'any other playbook', d.job_type === 'check' ? 'check' : '', d.limit ? `limit ${d.limit}` : '', d.test_hosts === true ? 'test hosts' : ''].filter(Boolean).join(' · ');
}

/** Update fields of a job template while keeping the user's comments and layout. */
export function updateJobTemplate(root: vscode.WorkspaceFolder, file: string, patch: Partial<JobTemplate>) {
  const full = path.join(root.uri.fsPath, file);
  let doc: YAML.Document;
  const current = readText(full);
  if (current !== undefined) {
    doc = YAML.parseDocument(current);
    if (doc.errors.length) throw new Error(`Fix ${path.basename(file)} first: ${doc.errors[0].message.split('\n')[0]}`);
    if (!doc.contents) doc.contents = new YAML.YAMLMap() as never;
  } else {
    doc = new YAML.Document({ ...DEFAULT_JOB_TEMPLATE });
    doc.commentBefore = JOB_TEMPLATE_HEADER.replace(/^# ?/gm, '').trimEnd();
  }
  for (const [k, v] of Object.entries(patch)) doc.set(k, v);
  return writeText(full, doc.toString());
}

type ListField = 'credentials' | 'notifiers';

/** Names of the templates that use a credential or notifier. */
export function usedBy(list: TemplateFile[], field: ListField, name: string): string[] {
  return list.filter(t => t.data[field].includes(name)).map(t => t.data.name);
}

/** Rename (or with undefined remove) a credential or notifier in every template that uses it. */
export async function renameInTemplates(root: vscode.WorkspaceFolder, field: ListField, from: string, to?: string) {
  for (const t of jobTemplates(root)) {
    if (t.error || !t.data[field].includes(from)) continue;
    await updateJobTemplate(root, t.file, { [field]: t.data[field].flatMap(n => (n !== from ? [n] : to ? [to] : [])) });
  }
}

/** Attach to or detach from the template, or choose the templates when there are several. */
export async function toggleInTemplates(root: vscode.WorkspaceFolder, field: ListField, name: string) {
  const list = jobTemplates(root).filter(t => !t.error);
  let chosen: TemplateFile[];
  if (list.length === 1) chosen = list[0].data[field].includes(name) ? [] : list;
  else {
    const picks = await vscode.window.showQuickPick(
      list.map(t => ({ label: t.data.name, description: describeTemplate(t), picked: t.data[field].includes(name), t })),
      { canPickMany: true, placeHolder: `Job templates that use "${name}"`, ignoreFocusOut: true }
    );
    if (!picks) return;
    chosen = picks.map(p => p.t);
  }
  for (const t of list) {
    const has = t.data[field].includes(name);
    if (has === chosen.includes(t)) continue;
    await updateJobTemplate(root, t.file, { [field]: has ? t.data[field].filter(n => n !== name) : [...t.data[field], name] });
  }
}

/**
 * The folder's address on the user's machine, also when it is open in its dev container (devcontainer.json passes
 * the local path). Stored secrets are keyed by it, so they work in both windows.
 */
export function hostFolderUri(root: vscode.WorkspaceFolder): string {
  const local = process.env.AWXDEV_HOST_FOLDER;
  if (!inDevContainer() || !local || (vscode.workspace.workspaceFolders?.length ?? 0) !== 1) return root.uri.toString();
  return vscode.Uri.from({ scheme: 'file', path: /^[a-zA-Z]:/.test(local) ? `/${local.replace(/\\/g, '/')}` : local }).toString();
}
