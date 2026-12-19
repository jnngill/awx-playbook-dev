import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { awxdevPath, ensureDir, getProjectRoot, jobTemplates, readText, writeText } from './project';
import { inventoryFile } from './inventory';
import { InvGroup, InvHost } from './inventoryModel';
import { MAX_TEST_HOSTS, TEST_HOST_IMAGES, namesOf, parseTestHosts, planTestHosts, removeTestHostImages, testHostsTemplate } from './testHosts';
import { requireEngine } from './runner';
import { blockedInDevContainer } from './devContainer';

const file = (root: vscode.WorkspaceFolder) => awxdevPath(root, 'test_hosts.yml');

/** New test_hosts.yml, with the hosts of the inventory the sidebar shows. */
function create(root: vscode.WorkspaceFolder, withHosts: boolean) {
  const inv = inventoryFile(root);
  const all = withHosts ? planTestHosts(readText(inv) ?? '', path.basename(inv), {}).leftOut : [];
  ensureDir(path.dirname(file(root)));
  fs.writeFileSync(file(root), testHostsTemplate(all.slice(0, MAX_TEST_HOSTS)), 'utf8');
}

async function edit() {
  const root = getProjectRoot();
  if (!root) return;
  if (readText(file(root)) === undefined) create(root, true);
  await vscode.window.showTextDocument(vscode.Uri.file(file(root)));
}

/** Choose the image that stands in for a host or group of the Inventory view. */
async function choose(node?: InvHost | InvGroup) {
  const root = getProjectRoot();
  if (!root || !node?.name) return;
  const text = readText(file(root));
  const now = parseTestHosts(text);
  if (now.error) {
    const pick = await vscode.window.showErrorMessage(`Fix ${now.error}`, 'Open File');
    if (pick) await edit();
    return;
  }
  const current = now.hosts[node.name]?.image;
  const other = 'Other image…';
  const none = 'No test host';
  const pick = await vscode.window.showQuickPick(
    [
      ...Object.entries(TEST_HOST_IMAGES).map(([label, ref]) => ({ label, description: label === current ? `${ref} (current)` : ref })),
      { label: other, description: 'Any image with dnf or apt' },
      ...(current ? [{ label: none, description: 'Leave it out of runs on test hosts' }] : []),
    ],
    { placeHolder: `Throwaway container that stands in for ${node.kind} "${node.name}"` }
  );
  if (!pick) return;
  let image = pick.label;
  if (image === other) {
    image = (await vscode.window.showInputBox({ prompt: 'Image reference', value: current && !TEST_HOST_IMAGES[current] ? current : '', placeHolder: 'registry.example.com/base/rhel9:latest' }))?.trim() ?? '';
    if (!image) return;
  }
  if (text === undefined) create(root, false);
  const doc = YAML.parseDocument(readText(file(root)) ?? '');
  if (image === none) doc.deleteIn(['hosts', node.name]);
  else {
    const hosts = doc.get('hosts', true);
    if (!YAML.isMap(hosts)) doc.set('hosts', doc.createNode({ [node.name]: image }));
    else {
      hosts.flow = false;
      // Keep systemd: and users: of a host that has them.
      if (YAML.isMap(hosts.get(node.name, true))) doc.setIn(['hosts', node.name, 'image'], image);
      else doc.setIn(['hosts', node.name], image);
    }
  }
  const out = doc.toString();
  const problem = parseTestHosts(out).error;
  if (problem) return void vscode.window.showErrorMessage(problem);
  await writeText(file(root), out);
  vscode.commands.executeCommand('awxDev.refreshAll');
}

/** Image of the test host an inventory entry has of its own, for the Inventory view. */
export function testHostLabel(root: vscode.WorkspaceFolder, name: string): string | undefined {
  return parseTestHosts(readText(file(root))).hosts[name]?.image;
}

async function rebuild() {
  if (await blockedInDevContainer('There is no container engine in the dev container.')) return;
  const engine = await requireEngine();
  if (!engine) return;
  const go = await vscode.window.showWarningMessage(
    'Delete the test host images this extension built?',
    { modal: true, detail: 'The next run on test hosts builds them again, with current packages. Base images are kept.' },
    'Delete'
  );
  if (!go) return;
  try {
    const n = await removeTestHostImages(engine);
    vscode.window.showInformationMessage(n ? `Deleted ${n} test host image(s).` : 'There are no test host images.');
  } catch (e) {
    vscode.window.showErrorMessage(`Could not delete the test host images: ${(e as Error).message}`);
  }
}

export function registerTestHosts(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.commands.registerCommand('awxDev.testHosts.edit', edit),
    vscode.commands.registerCommand('awxDev.testHosts.choose', choose),
    vscode.commands.registerCommand('awxDev.testHosts.rebuild', rebuild)
  );
}

/** Every host and group of the project's inventories, to check the names in test_hosts.yml. */
export function inventoryNames(root: vscode.WorkspaceFolder): string[] | undefined {
  return namesOf(jobTemplates(root).map(t => inventoryFile(root, t.data)), readText);
}
