import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { registerInventory } from './inventory';
import { CredentialStore, registerCredentials } from './credentials';
import { NotifierStore, registerNotifiers } from './notifiers';
import { JobManager, JobRecord, effectiveImage, openJobTemplate, requireEngine } from './runner';
import { AwxDiagnostics } from './diagnostics';
import { EE_PRESETS, newProject } from './scaffold';
import { currentTemplate, getProjectRoot, jobTemplates, updateJobTemplate } from './project';
import { TemplateFile } from './templates';
import { registerTemplates } from './templatesView';
import { editSurvey } from './surveyUi';
import { watchConfig } from './watch';
import { EngineUi } from './engineUi';
import { PreflightUi } from './preflightUi';
import { registerTestHosts } from './testHostsUi';
import { removeTestHostsNow } from './testHosts';
import { blockedInDevContainer, registerDevContainer } from './devContainer';

export function activate(context: vscode.ExtensionContext) {
  const credStore = new CredentialStore(context.secrets);
  const notifierStore = new NotifierStore(context.secrets);
  const inventory = registerInventory(context);
  const credentials = registerCredentials(context, credStore);
  const notifiers = registerNotifiers(context, notifierStore);
  const jobs = new JobManager(context, credStore, notifierStore);
  const engine = new EngineUi(context);
  engine.onDidChange(s => {
    jobs.engineState = s;
    jobs.refreshStatus();
  });
  const templates = registerTemplates(context, jobs);
  const diagnostics = new AwxDiagnostics(context);
  new PreflightUi(context, credStore);
  registerDevContainer(context, credStore);
  registerTestHosts(context);

  const refreshAll = () => {
    inventory.refresh();
    credentials.refresh();
    notifiers.refresh();
    templates.refresh();
    jobs.refreshStatus();
    diagnostics.updateAll();
  };

  // Re-read the .awxdev files (and requirements / inventory) whenever they change, saved or not.
  watchConfig(context, refreshAll);

  const runInTerminal = async (name: string, cmd: string) => {
    const t = vscode.window.createTerminal({ name });
    t.show();
    t.sendText(cmd);
  };

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider('awxDev.jobs', jobs),
    vscode.window.onDidChangeActiveTextEditor(() => jobs.refreshStatus()),
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('awxDev') && refreshAll()),
    vscode.commands.registerCommand('awxDev.refreshAll', refreshAll),
    vscode.commands.registerCommand('awxDev.newProject', async () => {
      await newProject();
      if (!engine.state) engine.atStart();
    }),
    vscode.commands.registerCommand('awxDev.editSurvey', (t?: TemplateFile) => editSurvey(t)),
    vscode.commands.registerCommand('awxDev.runPlaybook', (uri?: vscode.Uri) => jobs.launch(uri, false)),
    vscode.commands.registerCommand('awxDev.runPlaybookPrompt', (uri?: vscode.Uri) => jobs.launch(uri, true)),
    vscode.commands.registerCommand('awxDev.runIdempotence', (uri?: vscode.Uri) => jobs.launch(uri, false, undefined, { idempotence: true })),
    vscode.commands.registerCommand('awxDev.runOnTestHosts', (uri?: vscode.Uri) => jobs.launch(uri, false, undefined, { testHosts: true })),
    vscode.commands.registerCommand('awxDev.stopJob', () => jobs.cancel()),
    vscode.commands.registerCommand('awxDev.configureJobTemplate', async (t?: TemplateFile) => {
      const root = getProjectRoot();
      if (root) await openJobTemplate(root, t);
    }),
    vscode.commands.registerCommand('awxDev.selectExecutionEnvironment', async () => {
      const root = getProjectRoot();
      const current = root ? effectiveImage(root) : '';
      const pick = await vscode.window.showQuickPick(
        [
          ...EE_PRESETS.map(p => ({ label: p.label, description: p.image === current ? `${p.image} (current)` : p.image, detail: p.detail, image: p.image })),
          { label: '$(edit) Other image…', description: '', detail: 'Any execution environment, e.g. a custom one built with ansible-builder', image: '' },
        ],
        { placeHolder: `Execution environment (current: ${current})`, matchOnDescription: true }
      );
      if (!pick) return;
      let image = pick.image;
      if (!image) {
        image = (await vscode.window.showInputBox({ prompt: 'Image reference', value: current, placeHolder: 'registry.example.com/org/my-ee:1.0' })) ?? '';
        if (!image) return;
      }
      const scope = root
        ? await vscode.window.showQuickPick(
            [
              ...jobTemplates(root).filter(t => !t.error).map(t => ({ label: `Job template: ${t.data.name}`, detail: `Saved as execution_environment in ${t.file}`, v: t.file })),
              { label: 'All projects', detail: 'Saved in the awxDev.executionEnvironment.image user setting', v: 'user' },
            ],
            { placeHolder: 'Where should this be saved?' }
          )
        : { v: 'user' };
      if (!scope) return;
      if (scope.v !== 'user' && root) await updateJobTemplate(root, scope.v, { execution_environment: image });
      else {
        await vscode.workspace.getConfiguration('awxDev').update('executionEnvironment.image', image, vscode.ConfigurationTarget.Global);
        // The setting only applies where the template names no EE of its own.
        const t = root && currentTemplate(root);
        if (t && !t.error && t.data.execution_environment) await updateJobTemplate(root, t.file, { execution_environment: '' });
      }
      refreshAll();
      const next = await vscode.window.showInformationMessage(`Execution environment set to ${image}.`, 'Pull Now', 'Read Its Collections');
      if (next === 'Pull Now') vscode.commands.executeCommand('awxDev.pullExecutionEnvironment');
      if (next === 'Read Its Collections') diagnostics.refreshEeCollections();
    }),
    vscode.commands.registerCommand('awxDev.pullExecutionEnvironment', async () => {
      if (await blockedInDevContainer('Dev Containers manages the image here.')) return;
      const root = getProjectRoot();
      const engine = await requireEngine();
      if (!root || !engine) return;
      runInTerminal('AWX: pull EE', `${engine} pull ${effectiveImage(root)}`);
    }),
    vscode.commands.registerCommand('awxDev.registryLogin', async () => {
      if (await blockedInDevContainer('There is no container engine in the dev container.')) return;
      const engine = await requireEngine();
      if (!engine) return;
      const root = getProjectRoot();
      const fromImage = root ? effectiveImage(root).split('/')[0] : 'registry.redhat.io';
      const registry = await vscode.window.showInputBox({
        prompt: 'Registry to log in to. You type the username and password in the terminal; they are not seen or stored by this extension.',
        value: fromImage.includes('.') ? fromImage : 'registry.redhat.io',
      });
      if (registry) runInTerminal('AWX: registry login', `${engine} login ${registry}`);
    }),
    vscode.commands.registerCommand('awxDev.refreshEeCollections', () => diagnostics.refreshEeCollections()),
    vscode.commands.registerCommand('awxDev.reinstallRequirements', () => {
      jobs.forceRequirementsOnce = true;
      vscode.window.showInformationMessage('Collections and roles from the requirements files will be reinstalled on the next run.');
    }),
    vscode.commands.registerCommand('awxDev.jobs.open', async (j?: JobRecord) => {
      if (!j?.artifactsDir) return;
      const f = path.join(path.dirname(j.artifactsDir), 'stdout.txt');
      if (fs.existsSync(f)) await vscode.window.showTextDocument(vscode.Uri.file(f), { preview: true });
      else vscode.window.showInformationMessage(j.status === 'running' ? 'The job is still running; see its terminal.' : 'No output was kept for this job.');
    }),
    vscode.commands.registerCommand('awxDev.jobs.openArtifacts', (j?: JobRecord) => {
      if (j?.artifactsDir && fs.existsSync(j.artifactsDir)) vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(j.artifactsDir));
    }),
    vscode.commands.registerCommand('awxDev.jobs.relaunch', (j?: JobRecord) => j && jobs.launch(undefined, false, j)),
    vscode.commands.registerCommand('awxDev.jobs.clear', () => jobs.clearHistory())
  );
  vscode.commands.executeCommand('setContext', 'awxDev.jobRunning', false);
  watchForUpdate(context);
  engine.atStart(); // in the background: a slow or broken engine must not hold up VS Code
}

/** A new version of this extension does not run until the window reloads; offer that as soon as one is installed. */
function watchForUpdate(context: vscode.ExtensionContext) {
  const running = String(context.extension.packageJSON.version);
  const id = context.extension.id.toLowerCase();
  const newer = (a: string, b: string) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0);
    return false;
  };
  let offered = '';
  const check = () => {
    let installed = '';
    try {
      // Sibling folders are "<publisher>.<name>-<version>"; the registered one may still point at the old copy.
      for (const dir of fs.readdirSync(path.dirname(context.extensionPath))) {
        const m = dir.toLowerCase().match(/^(.+)-(\d+\.\d+\.\d+)$/);
        if (m && m[1] === id && newer(m[2], installed || '0.0.0')) installed = m[2];
      }
    } catch {
      return;
    }
    if (installed && newer(installed, running) && installed !== offered) {
      offered = installed;
      vscode.window
        .showInformationMessage(`AWX Playbook Dev ${installed} is installed; this window is still running ${running}. Reload to use it.`, 'Reload Window')
        .then(pick => pick && vscode.commands.executeCommand('workbench.action.reloadWindow'));
    }
  };
  context.subscriptions.push(vscode.extensions.onDidChange(check));
  const timer = setInterval(check, 60_000);
  context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

export function deactivate() {
  removeTestHostsNow();
}
