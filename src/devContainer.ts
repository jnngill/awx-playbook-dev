import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CredentialStore } from './credentials';
import { DEVCONTAINER_DIR, VSIX_NAME, devContainerJson } from './devContainerConfig';
import { inDevContainer } from './hostEnv';
import { ensureDir, getProjectRoot } from './project';
import { detectEngine, effectiveImage } from './runner';
import { buildVsix } from './vsix';

const DEV_CONTAINERS = 'ms-vscode-remote.remote-containers';

/** Shown for what only works outside the dev container. Returns true when it was blocked. */
export async function blockedInDevContainer(what: string): Promise<boolean> {
  if (!inDevContainer()) return false;
  const pick = await vscode.window.showWarningMessage(`${what} Reopen the folder locally to do this.`, 'Reopen Locally');
  if (pick) vscode.commands.executeCommand('remote-containers.reopenLocally');
  return true;
}

/** Dev Containers looks for "docker" by default. With Podman it needs two settings, which apply to every project. */
async function configureEngine(): Promise<boolean> {
  if ((await detectEngine()) !== 'podman') return true;
  const cfg = vscode.workspace.getConfiguration('dev.containers');
  const wsl = process.platform === 'win32' && cfg.get<boolean>('executeInWSL');
  if (cfg.get<string>('dockerPath') === 'podman' && !wsl) return true;
  const pick = await vscode.window.showInformationMessage(
    'Let Dev Containers use Podman?',
    { modal: true, detail: `Sets dev.containers.dockerPath to "podman"${wsl ? ' and turns off dev.containers.executeInWSL, because Podman runs on the Windows side' : ''}. This applies to every project you open with Dev Containers.` },
    'Change Settings',
    'Leave As Is'
  );
  if (!pick) return false;
  if (pick === 'Change Settings') {
    await cfg.update('dockerPath', 'podman', vscode.ConfigurationTarget.Global);
    if (wsl) await cfg.update('executeInWSL', false, vscode.ConfigurationTarget.Global);
  }
  return true;
}

async function setUp(ctx: vscode.ExtensionContext, creds: CredentialStore) {
  if (await blockedInDevContainer('The dev container is set up from outside it.')) return;
  const root = getProjectRoot();
  if (!root) return;
  if (!vscode.extensions.getExtension(DEV_CONTAINERS)) {
    const pick = await vscode.window.showErrorMessage('The Dev Containers extension is not installed.', 'Show Extension');
    if (pick) vscode.commands.executeCommand('workbench.extensions.search', `@id:${DEV_CONTAINERS}`);
    return;
  }
  const image = effectiveImage(root);
  const keys = creds.list(root).map(c => String(c.fields?.ssh_key_file ?? '')).filter(Boolean);
  const usable = (k: string) => /^~[\\/]/.test(k) && fs.existsSync(path.join(os.homedir(), k.slice(2)));
  const keyFiles = [...new Set(keys.filter(usable))];
  const left = keys.filter(k => !usable(k));

  const dir = path.join(root.uri.fsPath, DEVCONTAINER_DIR);
  const file = path.join(dir, 'devcontainer.json');
  const text = devContainerJson({ image, keyFiles, platform: process.platform, podman: (await detectEngine()) === 'podman' });
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== text) {
    const go = await vscode.window.showWarningMessage(`Replace ${DEVCONTAINER_DIR}/devcontainer.json?`, { modal: true, detail: 'It differs from what the current job template and credentials need. Your own changes to it will be lost.' }, 'Replace');
    if (!go) return;
  }
  if (!(await configureEngine())) return;
  ensureDir(dir);
  fs.writeFileSync(file, text, 'utf8');
  fs.writeFileSync(path.join(dir, VSIX_NAME), buildVsix(ctx.extensionPath));
  fs.writeFileSync(path.join(dir, '.gitignore'), `${VSIX_NAME}\n`, 'utf8');
  const note = left.length ? ` Not shared with the container (missing, or not written as ~/…): ${left.join(', ')}.` : '';
  const pick = await vscode.window.showInformationMessage(`Dev container ready, using ${image}.${note}`, 'Reopen in Container', 'Open File');
  if (pick === 'Reopen in Container') vscode.commands.executeCommand('remote-containers.rebuildAndReopenInContainer');
  if (pick === 'Open File') vscode.window.showTextDocument(vscode.Uri.file(file));
}

export function registerDevContainer(ctx: vscode.ExtensionContext, creds: CredentialStore) {
  ctx.subscriptions.push(vscode.commands.registerCommand('awxDev.setupDevContainer', () => setUp(ctx, creds)));
  if (inDevContainer()) return;
  // Keep the packed extension in step with this version; the next container rebuild installs it.
  for (const wf of vscode.workspace.workspaceFolders ?? []) {
    const f = path.join(wf.uri.fsPath, DEVCONTAINER_DIR, VSIX_NAME);
    try {
      if (!fs.existsSync(f)) continue;
      const now = buildVsix(ctx.extensionPath);
      if (!fs.readFileSync(f).equals(now)) fs.writeFileSync(f, now);
    } catch {
      /* not writable */
    }
  }
}
