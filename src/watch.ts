import * as vscode from 'vscode';
import * as path from 'path';
import { AWXDEV_DIR, jobTemplates } from './project';
import { inventoryFile } from './inventory';

/** Is this file one the extension reads its settings from? */
export function isConfigFile(fsPath: string): boolean {
  const norm = fsPath.split(path.sep).join('/');
  if (norm.includes(`/${AWXDEV_DIR}/`)) return true;
  if (/\/(collections|roles)\/requirements\.ya?ml$/.test(norm)) return true;
  for (const wf of vscode.workspace.workspaceFolders ?? []) {
    try {
      if (jobTemplates(wf).some(t => path.resolve(inventoryFile(wf, t.data)) === path.resolve(fsPath))) return true;
    } catch {
      /* no job template yet */
    }
  }
  return false;
}

/**
 * Re-read the extension's files whenever they change: on disk (saves, git checkouts, other tools)
 * and while they are being edited, before they are saved. Bursts of events are collapsed.
 */
export function watchConfig(context: vscode.ExtensionContext, refresh: () => void) {
  let timer: NodeJS.Timeout | undefined;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      refresh();
      rewatchInventory();
    }, 150);
  };

  // One watcher set per workspace folder; RelativePattern watchers are reliable for dot-folders.
  const folderWatchers = new Map<string, vscode.Disposable[]>();
  const watchFolder = (wf: vscode.WorkspaceFolder) => {
    const subs: vscode.Disposable[] = [];
    for (const glob of [`${AWXDEV_DIR}/**`, '{collections,roles}/requirements.{yml,yaml}']) {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(wf, glob));
      subs.push(w, w.onDidChange(schedule), w.onDidCreate(schedule), w.onDidDelete(schedule));
    }
    folderWatchers.set(wf.uri.toString(), subs);
  };
  const unwatchFolder = (wf: vscode.WorkspaceFolder) => {
    folderWatchers.get(wf.uri.toString())?.forEach(d => d.dispose());
    folderWatchers.delete(wf.uri.toString());
  };
  (vscode.workspace.workspaceFolders ?? []).forEach(watchFolder);

  // The inventory can live anywhere in the project (job_template.yml "inventory"); watch that file too.
  let inventoryWatchers: vscode.Disposable[] = [];
  const rewatchInventory = () => {
    inventoryWatchers.forEach(d => d.dispose());
    inventoryWatchers = [];
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      const rels = new Set(jobTemplates(wf).map(t => path.relative(wf.uri.fsPath, inventoryFile(wf, t.data))));
      for (const rel of rels) {
      if (rel.startsWith('..') || path.isAbsolute(rel) || rel.split(path.sep)[0] === AWXDEV_DIR) continue;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(wf, rel.split(path.sep).join('/')));
      inventoryWatchers.push(w, w.onDidChange(schedule), w.onDidCreate(schedule), w.onDidDelete(schedule));
      }
    }
  };
  rewatchInventory();

  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(e => {
      e.removed.forEach(unwatchFolder);
      e.added.forEach(watchFolder);
      schedule();
    }),
    // Live: unsaved edits in an open editor (views read open documents before the disk).
    vscode.workspace.onDidChangeTextDocument(e => e.contentChanges.length && isConfigFile(e.document.uri.fsPath) && schedule()),
    vscode.workspace.onDidSaveTextDocument(d => isConfigFile(d.uri.fsPath) && schedule()),
    // Reverting or closing a dirty editor changes what the views should show.
    vscode.workspace.onDidCloseTextDocument(d => isConfigFile(d.uri.fsPath) && schedule()),
    { dispose: () => { folderWatchers.forEach(s => s.forEach(d => d.dispose())); inventoryWatchers.forEach(d => d.dispose()); if (timer) clearTimeout(timer); } }
  );
}

/** Save edited (unsaved) config files, so a run uses exactly what is in the editors. Returns their names. */
export async function saveDirtyConfig(): Promise<string[]> {
  const saved: string[] = [];
  for (const d of vscode.workspace.textDocuments) {
    if (d.isDirty && d.uri.scheme === 'file' && isConfigFile(d.uri.fsPath) && (await d.save())) saved.push(path.basename(d.uri.fsPath));
  }
  return saved;
}
