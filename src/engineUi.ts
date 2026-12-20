// Checks the container engine when the extension starts, before jobs, and on request.
import * as vscode from 'vscode';
import * as fs from 'fs';
import { EngineState, checkEngine, engineName, realExec, verifyEngine } from './engineCheck';
import { getProjectRoot } from './project';
import { inDevContainer } from './hostEnv';
import { defaultImage, effectiveImage } from './image';

const CHECKED = 'awxDev.engine.checkedOnce';

export const engineSetting = () => vscode.workspace.getConfiguration('awxDev').get<string>('container.engine', 'auto');
export const engineCandidates = () => (engineSetting() === 'auto' ? ['podman', 'docker'] : [engineSetting()]);

export class EngineUi {
  private static current: EngineUi | undefined;
  private log = vscode.window.createOutputChannel('AWX Container Engine');
  private emitter = new vscode.EventEmitter<EngineState>();
  readonly onDidChange = this.emitter.event;
  state: EngineState | undefined;
  private busy: Promise<EngineState> | undefined;

  constructor(private ctx: vscode.ExtensionContext) {
    EngineUi.current = this;
    ctx.subscriptions.push(
      this.log,
      this.emitter,
      vscode.commands.registerCommand('awxDev.checkEngine', () => this.checkNow()),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (['engine', 'extraArgs', 'selinuxRelabel'].some(k => e.affectsConfiguration(`awxDev.container.${k}`)) && this.relevant()) this.check();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.atStart())
    );
  }

  /** Is this window about an AWX project? Others are left alone after the first check. */
  private relevant(): boolean {
    return !inDevContainer() && (vscode.workspace.workspaceFolders ?? []).some(f => fs.existsSync(vscode.Uri.joinPath(f.uri, '.awxdev').fsPath));
  }

  async atStart() {
    if (inDevContainer()) return;
    const first = !this.ctx.globalState.get<boolean>(CHECKED);
    if (!first && !this.relevant()) return;
    let s = await this.check();
    if (first) await this.ctx.globalState.update(CHECKED, true);
    if (s.problem === 'stopped' && s.fix && vscode.workspace.getConfiguration('awxDev').get<boolean>('container.startAutomatically', false)) s = await this.applyFix(s);
    else if (!s.ok || s.imageMissing) return this.offer(s);
    if (!s.ok) return this.offer(s);
    if (first) vscode.window.showInformationMessage(`AWX Playbook Dev is ready. ${s.message}`);
  }

  private async checkNow() {
    if (inDevContainer()) return void vscode.window.showInformationMessage('In the dev container, jobs run in the container you are in; no container engine is needed.');
    const s = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Checking the container engine…' }, () => this.check());
    if (s.verified) {
      const pick = await vscode.window.showInformationMessage(s.message, 'Show Details');
      if (pick) this.log.show(true);
    } else await this.offer(s);
  }

  /** The whole check, with a test container. Calls while one runs share its result. */
  check(): Promise<EngineState> {
    return (this.busy ??= this.doCheck().finally(() => (this.busy = undefined)));
  }

  private async doCheck(): Promise<EngineState> {
    const cfg = vscode.workspace.getConfiguration('awxDev');
    const open = vscode.workspace.workspaceFolders?.length ? getProjectRoot() : undefined;
    const root = open && fs.existsSync(vscode.Uri.joinPath(open.uri, '.awxdev').fsPath) ? open : undefined;
    const s = await verifyEngine({
      engines: engineCandidates(),
      image: root ? effectiveImage(root) : defaultImage(),
      storage: this.ctx.globalStorageUri.fsPath,
      project: root?.uri.fsPath,
      selinuxRelabel: cfg.get<boolean>('container.selinuxRelabel', false),
      extraArgs: cfg.get<string[]>('container.extraArgs', []),
    });
    this.log.appendLine(`[${new Date().toLocaleTimeString()}] ${s.ok ? (s.verified ? 'OK' : 'Not fully checked') : 'Problem'}: ${s.message}`);
    for (const l of s.steps) this.log.appendLine(`  - ${l.replace(/\n/g, '\n    ')}`);
    if (s.detail && !s.steps.some(x => x.includes(s.detail!))) this.log.appendLine(`  ${s.detail.replace(/\n/g, '\n  ')}`);
    this.set(s);
    return s;
  }

  private set(s: EngineState) {
    this.state = s;
    this.emitter.fire(s);
  }

  /** Say what is wrong and offer what can be done about it. Returns the state afterwards. */
  private async offer(s: EngineState): Promise<EngineState> {
    const buttons: string[] = [];
    if (s.fix) buttons.push(s.fix.label);
    if (s.problem === 'stopped' && s.fix) buttons.push('Always Start It');
    if (s.problem === 'missing') buttons.push('Get Podman');
    // Only offered when the other engine really answers.
    const others = s.ok || engineSetting() !== 'auto' || s.engine !== 'podman' ? undefined : await checkEngine({ engines: ['docker'] });
    if (others?.ok) buttons.push('Use Docker');
    if (!s.ok && !s.fix) buttons.push('Check Again');
    if (s.problem !== 'missing') buttons.push('Show Details');
    const pick = await (s.ok ? vscode.window.showInformationMessage(s.message, ...buttons) : vscode.window.showErrorMessage(s.message, ...buttons));
    if (!pick) return s;
    if (pick === 'Show Details') this.log.show(true);
    else if (pick === 'Get Podman') vscode.env.openExternal(vscode.Uri.parse('https://podman-desktop.io/'));
    else if (pick === 'Check Again') await this.checkNow();
    else if (pick === 'Use Docker') {
      await vscode.workspace.getConfiguration('awxDev').update('container.engine', 'docker', vscode.ConfigurationTarget.Global);
      await this.checkNow();
    } else {
      if (pick === 'Always Start It') await vscode.workspace.getConfiguration('awxDev').update('container.startAutomatically', true, vscode.ConfigurationTarget.Global);
      const after = await this.applyFix(s);
      if (after.verified) vscode.window.showInformationMessage(after.message);
      else if (after.problem !== s.problem || after.imageMissing !== s.imageMissing) return this.offer(after);
      else vscode.window.showErrorMessage(`That did not help. ${after.message}`, 'Show Details').then(p => p && this.log.show(true));
    }
    return this.state ?? s;
  }

  private async applyFix(s: EngineState): Promise<EngineState> {
    const { command, args, label, long } = s.fix!;
    this.log.appendLine(`> ${command} ${args.join(' ')}`);
    if (long) {
      // In a terminal, so that the download's progress and any question it asks can be seen.
      const task = new vscode.Task({ type: 'process' }, vscode.TaskScope.Global, label, 'AWX', new vscode.ProcessExecution(command, args));
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated };
      const run = await vscode.tasks.executeTask(task);
      const code = await new Promise<number | undefined>(resolve => {
        const subs = [
          vscode.tasks.onDidEndTaskProcess(e => e.execution === run && done(e.exitCode)),
          vscode.tasks.onDidEndTask(e => e.execution === run && setTimeout(() => done(undefined), 500)),
        ];
        const done = (c: number | undefined) => {
          subs.forEach(x => x.dispose());
          resolve(c);
        };
      });
      this.log.appendLine(`  exit code ${code ?? 'unknown'}`);
    } else {
      const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${label}…` }, () => realExec(command, args, 180000));
      this.log.appendLine(`  ${(r.err || r.out).trim().replace(/\r?\n/g, '\n  ') || `exit code ${r.code}`}`);
    }
    await this.busy; // a check from before the fix does not count
    return this.check();
  }

  /** The engine for a job, once it answers; otherwise says why not and offers the fix. */
  static async require(): Promise<string | undefined> {
    const ui = EngineUi.current;
    const s = await checkEngine({ engines: engineCandidates() });
    if (s.ok || !ui) {
      // A problem with the engine itself is over; one with a container is only cleared by a whole check.
      if (ui?.state && !ui.state.ok && ['missing', 'not-on-path', 'no-machine', 'stopped', 'permission', 'windows-containers', 'no-answer'].includes(ui.state.problem!)) ui.set(s);
      return s.engine;
    }
    ui.set(s);
    const after = await ui.offer(s);
    return after.ok ? after.engine : undefined;
  }
}

export const shortProblem = (s: EngineState) => `${s.engine ? engineName(s.engine) : 'Container engine'} ${s.problem === 'stopped' ? 'stopped' : s.problem === 'missing' ? 'missing' : 'problem'}`;
