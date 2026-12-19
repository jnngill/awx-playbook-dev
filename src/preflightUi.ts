import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { CredentialStore } from './credentials';
import { awxdevPath, ensureDir, getProjectRoot, readText } from './project';
import { PREFLIGHT_TEMPLATE, PreflightReport, parsePreflightConfig, reportSummary, runPreflight } from './preflight';
import { detectEngine, effectiveImage } from './runner';
import { execText } from './core';
import { saveDirtyConfig } from './watch';

const HOOK_MARK = '# awxdev-preflight (installed by the AWX Playbook Dev extension)';

export class PreflightUi {
  private diags = vscode.languages.createDiagnosticCollection('awx-preflight');
  private running = false;
  private status: vscode.StatusBarItem;

  constructor(private ctx: vscode.ExtensionContext, private creds: CredentialStore) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
    this.status.command = 'awxDev.preflight';
    ctx.subscriptions.push(
      this.diags,
      this.status,
      vscode.commands.registerCommand('awxDev.preflight', () => this.run()),
      vscode.commands.registerCommand('awxDev.editPreflight', () => this.editConfig()),
      vscode.commands.registerCommand('awxDev.installHook', () => this.installHook()),
      vscode.commands.registerCommand('awxDev.removeHook', () => this.removeHook())
    );
    this.refreshInstalledHook();
  }

  private async editConfig() {
    const root = getProjectRoot();
    if (!root) return;
    const file = awxdevPath(root, 'preflight.yml');
    if (!fs.existsSync(file)) {
      ensureDir(path.dirname(file));
      fs.writeFileSync(file, PREFLIGHT_TEMPLATE, 'utf8');
    }
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }

  async run(): Promise<PreflightReport | undefined> {
    if (this.running) return void vscode.window.showWarningMessage('A preflight is already running.');
    const root = getProjectRoot();
    if (!root) return;
    await saveDirtyConfig();
    const { config, error } = parsePreflightConfig(readText(awxdevPath(root, 'preflight.yml')));
    if (error) return void vscode.window.showErrorMessage(error);
    const dirty = vscode.workspace.textDocuments.filter(d => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath.startsWith(root.uri.fsPath));
    if (dirty.length && config.source !== 'head') await Promise.all(dirty.map(d => d.save()));

    const cfg = vscode.workspace.getConfiguration('awxDev');
    const image = effectiveImage(root);
    const engine = await detectEngine();
    const key = crypto.createHash('sha1').update(root.uri.toString()).digest('hex').slice(0, 12);
    const storage = this.ctx.globalStorageUri.fsPath;
    const cached = this.ctx.globalState.get<string[]>(`awxDev.eeCollections:${image}`);

    const write = new vscode.EventEmitter<string>();
    let ready: () => void;
    const opened = new Promise<void>(r => (ready = r));
    const term = vscode.window.createTerminal({
      name: 'AWX Preflight',
      iconPath: new vscode.ThemeIcon('checklist'),
      pty: { onDidWrite: write.event, open: () => ready(), close: () => undefined },
    });
    term.show(true);
    await opened;
    const log = (s: string) => write.fire(s.replace(/\r?\n/g, '\r\n'));
    log(`\x1b[1mAWX preflight\x1b[0m  ${root.name}  ·  source: ${config.source}  ·  EE ${image}${engine ? ` (${engine})` : ''}\n`);
    if (dirty.length && config.source === 'head') log(`\x1b[33m! ${dirty.length} unsaved editor(s); the preflight checks the last commit.\x1b[0m\n`);
    log('\n');

    this.running = true;
    this.status.text = '$(sync~spin) AWX preflight';
    this.status.show();
    let report: PreflightReport | undefined;
    try {
      report = await runPreflight(
        {
          root: root.uri.fsPath,
          engine,
          image,
          // Not shared with normal jobs: a preflight may rebuild it while a job is running.
          cacheDir: path.join(storage, 'preflight', key, 'cache'),
          workDir: path.join(storage, 'preflight', key),
          container: {
            pull: cfg.get('executionEnvironment.pull', 'missing'),
            selinuxRelabel: cfg.get<boolean>('container.selinuxRelabel', false),
            extraArgs: cfg.get<string[]>('container.extraArgs', []),
          },
          eeCollections: cached ? new Set(cached) : undefined,
          hostKeyChecking: cfg.get<boolean>('run.hostKeyChecking', false),
          userName: os.userInfo().username,
          getSecrets: async name => (this.creds.get(root, name) ? this.creds.getSecrets(root, name) : undefined),
          log,
        },
        config
      );
    } catch (e) {
      log(`\n\x1b[31mPreflight failed: ${(e as Error).message}\x1b[0m\n`);
    } finally {
      this.running = false;
    }
    if (!report) {
      this.status.text = '$(error) AWX preflight';
      return;
    }

    // Findings in the Problems panel, on the workspace files.
    const byFile = new Map<string, vscode.Diagnostic[]>();
    for (const d of report.diagnostics) {
      const diag = new vscode.Diagnostic(
        new vscode.Range(d.line, d.col, d.line, d.col + 200),
        d.message,
        d.severity === 'error' ? vscode.DiagnosticSeverity.Error : d.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information
      );
      diag.source = d.source;
      const f = path.join(root.uri.fsPath, d.file);
      byFile.set(f, [...(byFile.get(f) ?? []), diag]);
    }
    this.diags.clear();
    for (const [f, list] of byFile) this.diags.set(vscode.Uri.file(f), list.filter(d => d.source !== 'awx-config'));

    const summary = reportSummary(report);
    log(`\n\x1b[1m${!report.ok ? '\x1b[31m' : report.complete ? '\x1b[32m' : '\x1b[33m'}${summary}\x1b[0m\n`);
    this.status.text = !report.ok ? '$(error) Not ready to push' : report.complete ? '$(pass) Ready to push' : '$(warning) Not fully tested';
    this.status.tooltip = `${summary}\nClick to run the AWX preflight again`;
    if (report.ok && report.complete) vscode.window.showInformationMessage(`AWX preflight: ${summary}`);
    else if (report.ok) vscode.window.showWarningMessage(`AWX preflight: ${summary}`, 'Show Report').then(p => p && term.show());
    else vscode.window.showErrorMessage(`AWX preflight: ${summary}`, 'Show Report').then(p => p && term.show());
    return report;
  }

  // ---------------- git pre-push hook ----------------

  private async hookPaths(root: vscode.WorkspaceFolder) {
    const cwd = root.uri.fsPath;
    const hooksRel = (await execText('git', ['rev-parse', '--git-path', 'hooks'], cwd)).trim();
    const hooks = path.isAbsolute(hooksRel) ? hooksRel : path.join(cwd, hooksRel);
    const prefix = (await execText('git', ['rev-parse', '--show-prefix'], cwd)).trim().replace(/\/$/, '');
    return { hooks, hook: path.join(hooks, 'pre-push'), script: path.join(hooks, 'awxdev-preflight.js'), prefix };
  }

  private hookBody(prefix: string, image: string) {
    const project = prefix ? `"$(git rev-parse --show-toplevel)/${prefix}"` : '"$(git rev-parse --show-toplevel)"';
    return [
      HOOK_MARK,
      '# Checks the commits being pushed in the execution environment. Skip once with: git push --no-verify',
      'if command -v node >/dev/null 2>&1; then',
      `  node "$(git rev-parse --git-path hooks)/awxdev-preflight.js" --hook --project ${project} --image "${image}" || exit 1`,
      'else',
      '  echo "awxdev preflight: node is not on PATH, skipping"',
      'fi',
    ].join('\n');
  }

  private async installHook() {
    const root = getProjectRoot();
    if (!root) return;
    let p;
    try {
      p = await this.hookPaths(root);
    } catch {
      return void vscode.window.showErrorMessage(`${root.name} is not a git repository. Run "git init" first.`);
    }
    const image = effectiveImage(root);
    ensureDir(p.hooks);
    fs.copyFileSync(path.join(this.ctx.extensionPath, 'dist', 'cli.js'), p.script);
    const existing = fs.existsSync(p.hook) ? fs.readFileSync(p.hook, 'utf8') : '';
    let content: string;
    if (!existing) content = `#!/bin/sh\n${this.hookBody(p.prefix, image)}\n`;
    else if (existing.includes(HOOK_MARK)) content = existing.replace(new RegExp(`${HOOK_MARK}[\\s\\S]*?\\nfi`), this.hookBody(p.prefix, image));
    else {
      const go = await vscode.window.showWarningMessage('This repository already has a pre-push hook. Add the AWX preflight to the end of it?', { modal: true }, 'Add to Existing Hook');
      if (go !== 'Add to Existing Hook') return;
      content = `${existing.trimEnd()}\n\n${this.hookBody(p.prefix, image)}\n`;
    }
    fs.writeFileSync(p.hook, content.replace(/\r\n/g, '\n'), { encoding: 'utf8', mode: 0o755 });
    try {
      fs.chmodSync(p.hook, 0o755);
    } catch {
      /* Windows */
    }
    vscode.window.showInformationMessage(`Pre-push hook installed. "git push" now runs the AWX preflight on the commits being pushed (skip once with --no-verify).`);
  }

  private async removeHook() {
    const root = getProjectRoot();
    if (!root) return;
    let p;
    try {
      p = await this.hookPaths(root);
    } catch {
      return;
    }
    if (fs.existsSync(p.hook)) {
      const text = fs.readFileSync(p.hook, 'utf8');
      if (text.includes(HOOK_MARK)) {
        const rest = text.replace(new RegExp(`\\n*${HOOK_MARK}[\\s\\S]*?\\nfi\\n?`), '\n').trim();
        if (!rest || rest === '#!/bin/sh') fs.rmSync(p.hook);
        else fs.writeFileSync(p.hook, rest + '\n', 'utf8');
      }
    }
    fs.rmSync(p.script, { force: true });
    vscode.window.showInformationMessage('AWX preflight pre-push hook removed.');
  }

  /** Keep an installed hook's script in step with this version of the extension. */
  private async refreshInstalledHook() {
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      try {
        const p = await this.hookPaths(wf);
        if (fs.existsSync(p.script)) fs.copyFileSync(path.join(this.ctx.extensionPath, 'dist', 'cli.js'), p.script);
      } catch {
        /* not a git repo */
      }
    }
  }
}
