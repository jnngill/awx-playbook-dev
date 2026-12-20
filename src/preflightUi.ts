import * as vscode from 'vscode';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { CredentialStore } from './credentials';
import { awxdevPath, ensureDir, getProjectRoot, readText } from './project';
import { PREFLIGHT_TEMPLATE, PreflightReport, parsePreflightConfig, reportSummary, runPreflight } from './preflight';
import { defaultImage, detectEngine, requireEngine } from './runner';
import { execText } from './core';
import { saveDirtyConfig } from './watch';
import { blockedInDevContainer } from './devContainer';
import { inDevContainer } from './hostEnv';
import { HOOK_MARK, hookBody, replaceHook } from './hook';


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
    if (await blockedInDevContainer('The preflight runs every job in a new container, which the dev container cannot start.')) return;
    const root = getProjectRoot();
    if (!root) return;
    await saveDirtyConfig();
    const { config, error } = parsePreflightConfig(readText(awxdevPath(root, 'preflight.yml')));
    if (error) return void vscode.window.showErrorMessage(error);
    const dirty = vscode.workspace.textDocuments.filter(d => d.isDirty && d.uri.scheme === 'file' && d.uri.fsPath.startsWith(root.uri.fsPath));
    if (dirty.length && config.source !== 'head') await Promise.all(dirty.map(d => d.save()));

    const cfg = vscode.workspace.getConfiguration('awxDev');
    const image = defaultImage();
    // Without a working engine the report still covers the other checks, and says what is wrong.
    const engine = (await requireEngine()) ?? (await detectEngine());
    const key = crypto.createHash('sha1').update(root.uri.toString()).digest('hex').slice(0, 12);
    const storage = this.ctx.globalStorageUri.fsPath;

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
    log(`\x1b[1mAWX preflight\x1b[0m  ${root.name}  ·  source: ${config.source}  ·  default EE ${image}${engine ? ` (${engine})` : ''}\n`);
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
          eeCollections: img => {
            const cached = this.ctx.globalState.get<string[]>(`awxDev.eeCollections:${img}`);
            return cached && new Set(cached);
          },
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

  private async installHook() {
    if (await blockedInDevContainer('The pre-push hook needs a container engine.')) return;
    const root = getProjectRoot();
    if (!root) return;
    let p;
    try {
      p = await this.hookPaths(root);
    } catch {
      return void vscode.window.showErrorMessage(`${root.name} is not a git repository. Run "git init" first.`);
    }
    const image = defaultImage();
    ensureDir(p.hooks);
    fs.copyFileSync(path.join(this.ctx.extensionPath, 'dist', 'cli.js'), p.script);
    const existing = fs.existsSync(p.hook) ? fs.readFileSync(p.hook, 'utf8') : '';
    let content: string;
    if (!existing) content = `#!/bin/sh\n${hookBody(p.prefix, image)}\n`;
    else if (existing.includes(HOOK_MARK)) content = replaceHook(existing, hookBody(p.prefix, image));
    else {
      const go = await vscode.window.showWarningMessage('This repository already has a pre-push hook. Add the AWX preflight to the end of it?', { modal: true }, 'Add to Existing Hook');
      if (go !== 'Add to Existing Hook') return;
      content = `${existing.trimEnd()}\n\n${hookBody(p.prefix, image)}\n`;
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
        const rest = replaceHook(text, '').trim();
        if (!rest || rest === '#!/bin/sh') fs.rmSync(p.hook);
        else fs.writeFileSync(p.hook, rest + '\n', 'utf8');
      }
    }
    fs.rmSync(p.script, { force: true });
    vscode.window.showInformationMessage('AWX preflight pre-push hook removed.');
  }

  /** Keep an installed hook's script in step with this version of the extension. */
  private async refreshInstalledHook() {
    if (inDevContainer()) return;
    for (const wf of vscode.workspace.workspaceFolders ?? []) {
      try {
        const p = await this.hookPaths(wf);
        if (!fs.existsSync(p.script)) continue;
        fs.copyFileSync(path.join(this.ctx.extensionPath, 'dist', 'cli.js'), p.script);
        const text = fs.existsSync(p.hook) ? fs.readFileSync(p.hook, 'utf8') : '';
        const image = text.match(/--hook .*--(?:default-)?image "([^"]+)"/)?.[1];
        const next = image ? replaceHook(text, hookBody(p.prefix, image)) : text;
        if (next !== text) fs.writeFileSync(p.hook, next, 'utf8');
      } catch {
        /* not a git repo */
      }
    }
  }
}
