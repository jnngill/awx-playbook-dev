import * as vscode from 'vscode';
import { inDevContainer } from './hostEnv';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';

export * from './model';
import { AWXDEV_DIR, DEFAULT_JOB_TEMPLATE, JOB_TEMPLATE_HEADER, JobTemplate } from './model';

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

export function jobTemplatePath(root: vscode.WorkspaceFolder) {
  return awxdevPath(root, 'job_template.yml');
}

export function readJobTemplate(root: vscode.WorkspaceFolder): JobTemplate {
  return readJobTemplateChecked(root).data;
}

/** The job template, plus the parse error if job_template.yml is broken (then the defaults are returned). */
export function readJobTemplateChecked(root: vscode.WorkspaceFolder): { data: JobTemplate; error?: string } {
  const text = readText(jobTemplatePath(root));
  if (text === undefined) return { data: { ...DEFAULT_JOB_TEMPLATE } };
  try {
    const parsed = (YAML.parse(text) ?? {}) as Partial<JobTemplate>;
    if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('must be a mapping of job template fields');
    return { data: { ...DEFAULT_JOB_TEMPLATE, ...parsed } };
  } catch (e) {
    return { data: { ...DEFAULT_JOB_TEMPLATE }, error: `job_template.yml: ${(e as Error).message.split('\n')[0]}` };
  }
}

/** Update fields of the job template while keeping the user's comments and layout. */
export function updateJobTemplate(root: vscode.WorkspaceFolder, patch: Partial<JobTemplate>) {
  const file = jobTemplatePath(root);
  let doc: YAML.Document;
  const current = readText(file);
  if (current !== undefined) {
    doc = YAML.parseDocument(current);
    if (doc.errors.length) throw new Error(`Fix job_template.yml first: ${doc.errors[0].message.split('\n')[0]}`);
  } else {
    doc = new YAML.Document({ ...DEFAULT_JOB_TEMPLATE });
    doc.commentBefore = JOB_TEMPLATE_HEADER.replace(/^# ?/gm, '').trimEnd();
  }
  for (const [k, v] of Object.entries(patch)) doc.set(k, v);
  return writeText(file, doc.toString());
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
