import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import * as M from './inventoryModel';
import { testHostLabel } from './testHostsUi';
import { JobTemplate, getProjectRoot, jobTemplates, ensureDir, readText, writeText } from './project';

/** Inventory file of a job template; without one, of the project's first template (the one the sidebar edits). */
export function inventoryFile(root: vscode.WorkspaceFolder, jt = jobTemplates(root)[0].data): string {
  const rel = jt.inventory || '.awxdev/inventory.yml';
  return path.isAbsolute(rel) ? rel : path.join(root.uri.fsPath, rel);
}

function load(root: vscode.WorkspaceFolder, jt?: JobTemplate): { file: string; doc: YAML.Document } {
  const file = inventoryFile(root, jt);
  const text = readText(file) ?? M.EMPTY_INVENTORY;
  return { file, doc: M.parseInventory(text) };
}

function save(file: string, doc: YAML.Document) {
  return writeText(file, doc.toString());
}

const SECRETISH = /pass|secret|token|key_data|private_key/i;

export class InventoryProvider implements vscode.TreeDataProvider<M.InvNode> {
  private emitter = new vscode.EventEmitter<M.InvNode | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private error: string | undefined;

  refresh() {
    this.emitter.fire(undefined);
  }

  getTreeItem(n: M.InvNode): vscode.TreeItem {
    if (n.kind === 'group') {
      const item = new vscode.TreeItem(n.name, n.name === 'all' ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = new vscode.ThemeIcon('folder-library');
      item.contextValue = 'group';
      item.description = n.name === 'all' ? this.error ?? this.testHost('all') : this.testHost(n.name);
      return item;
    }
    if (n.kind === 'host') {
      const item = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.Collapsed);
      item.iconPath = new vscode.ThemeIcon('server');
      item.contextValue = 'host';
      item.description = this.testHost(n.name);
      return item;
    }
    const item = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon('symbol-variable');
    item.contextValue = 'var';
    const shown = SECRETISH.test(n.name) ? '••••••' : typeof n.value === 'string' ? n.value : JSON.stringify(n.value);
    item.description = shown;
    if (SECRETISH.test(n.name)) {
      item.tooltip = 'Looks like a secret. Prefer a credential (sidebar) or a vaulted value over plain inventory vars.';
    }
    return item;
  }

  private testHost(name: string): string {
    const root = getProjectRoot();
    const image = root && testHostLabel(root, name);
    return image ? `test host: ${image}` : '';
  }

  getChildren(n?: M.InvNode): M.InvNode[] {
    const root = getProjectRoot();
    if (!root) return [];
    const file = inventoryFile(root);
    if (readText(file) === undefined && !n) return [];
    try {
      const { doc } = load(root);
      this.error = doc.errors.length ? `YAML error: ${doc.errors[0].message.split('\n')[0]}` : undefined;
      return M.childrenOf(doc, n);
    } catch (e) {
      this.error = String(e);
      return [];
    }
  }
}

async function mutate(fn: (doc: YAML.Document) => void | Promise<void>, provider: InventoryProvider) {
  const root = getProjectRoot();
  if (!root) {
    vscode.window.showWarningMessage('Open a folder first.');
    return;
  }
  // Edits from the sidebar are written to disk, so save pending editor changes to that file first.
  const open = vscode.workspace.textDocuments.find(d => d.uri.fsPath === inventoryFile(root) && d.isDirty);
  if (open) await open.save();
  const { file, doc } = load(root);
  if (doc.errors.length) {
    vscode.window.showErrorMessage(`Fix the YAML error in the inventory first: ${doc.errors[0].message}`);
    return;
  }
  try {
    await fn(doc);
    await save(file, doc);
    provider.refresh();
  } catch (e) {
    vscode.window.showErrorMessage(String((e as Error).message ?? e));
  }
}

async function pickGroup(): Promise<M.InvGroup | undefined> {
  const root = getProjectRoot();
  if (!root) return undefined;
  const { doc } = load(root);
  const groups: M.InvGroup[] = [];
  const walk = (g: M.InvGroup) => {
    groups.push(g);
    for (const c of M.childrenOf(doc, g)) if (c.kind === 'group') walk(c);
  };
  walk({ kind: 'group', name: 'all', path: ['all'] });
  if (groups.length === 1) return groups[0];
  const picked = await vscode.window.showQuickPick(
    groups.map(g => ({ label: g.name, description: g.path.filter((_, i) => i % 2 === 0).join(' › '), g })),
    { placeHolder: 'Group' }
  );
  return picked?.g;
}

export function registerInventory(context: vscode.ExtensionContext): InventoryProvider {
  const provider = new InventoryProvider();
  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('awxDev.inventory', provider),
    vscode.commands.registerCommand('awxDev.inventory.refresh', () => provider.refresh()),
    vscode.commands.registerCommand('awxDev.inventory.openFile', async () => {
      const root = getProjectRoot();
      if (!root) return;
      const file = inventoryFile(root);
      if (!fs.existsSync(file)) {
        ensureDir(path.dirname(file));
        fs.writeFileSync(file, M.EMPTY_INVENTORY, 'utf8');
        provider.refresh();
      }
      await vscode.window.showTextDocument(vscode.Uri.file(file));
    }),
    vscode.commands.registerCommand('awxDev.inventory.addGroup', async (parent?: M.InvGroup) => {
      parent = parent?.kind === 'group' ? parent : await pickGroup();
      if (!parent) return;
      const name = await vscode.window.showInputBox({ prompt: `New group under "${parent.name}"`, validateInput: M.validateGroupName });
      if (!name) return;
      await mutate(doc => M.addGroup(doc, parent!.path, name.trim()), provider);
    }),
    vscode.commands.registerCommand('awxDev.inventory.addHost', async (group?: M.InvGroup) => {
      group = group?.kind === 'group' ? group : await pickGroup();
      if (!group) return;
      const name = await vscode.window.showInputBox({ prompt: `Host name in "${group.name}"`, placeHolder: 'web01.example.com', validateInput: M.validateHostName });
      if (!name) return;
      const addr = await vscode.window.showInputBox({ prompt: 'ansible_host (address to connect to; leave empty to use the name)', placeHolder: '192.0.2.10' });
      if (addr === undefined) return;
      const vars: Record<string, unknown> = {};
      if (addr.trim()) vars.ansible_host = addr.trim();
      await mutate(doc => M.addHost(doc, group!.path, name.trim(), vars), provider);
    }),
    vscode.commands.registerCommand('awxDev.inventory.setVar', async (owner?: M.InvGroup | M.InvHost) => {
      if (!owner || owner.kind === undefined) {
        owner = await pickGroup();
        if (!owner) return;
      }
      const text = await vscode.window.showInputBox({
        prompt: `Variable for ${owner.kind} "${owner.name}" as key=value (value is YAML)`,
        placeHolder: 'ansible_port=2222',
        validateInput: v => {
          try {
            M.parseKeyValue(v);
            return undefined;
          } catch (e) {
            return (e as Error).message;
          }
        },
      });
      if (!text) return;
      const { key, value } = M.parseKeyValue(text);
      if (SECRETISH.test(key)) {
        const go = await vscode.window.showWarningMessage(
          `"${key}" looks like a secret and would be stored in plain text in the inventory file. On the controller you would use a credential instead.`,
          'Store anyway', 'Cancel'
        );
        if (go !== 'Store anyway') return;
      }
      await mutate(doc => M.setVar(doc, owner as M.InvGroup | M.InvHost, key, value), provider);
    }),
    vscode.commands.registerCommand('awxDev.inventory.remove', async (node?: M.InvNode) => {
      if (!node) return;
      const ok = await vscode.window.showWarningMessage(`Remove ${node.kind} "${node.name}" from the inventory?`, { modal: true }, 'Remove');
      if (ok !== 'Remove') return;
      await mutate(doc => M.removeNode(doc, node), provider);
    })
  );
  return provider;
}

export function loadInventoryDoc(root: vscode.WorkspaceFolder, jt?: JobTemplate) {
  return load(root, jt).doc;
}
