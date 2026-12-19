import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { spawn, execFile, ChildProcess } from 'child_process';
import YAML from 'yaml';
import { CredentialStore } from './credentials';
import { NotifierStore, notifyJob } from './notifiers';
import { emptyInjection, expandKeyPath, injectCredential, resolveKeyFile, validateCombination } from './credentialTypes';
import { BuildInput, maskSecrets } from './jobBuilder';
import { LOCAL_ENGINE, devContainerImage, inDevContainer, keyHome } from './hostEnv';
import { ProjectSource, stopLocalJob, execText as coreExec, gitInfo, repoPrefix, runJob, snapshotProject } from './core';
import { JobResult, hostTable, summarizeStats } from './jobTypes';
import { JobTemplate, currentTemplate, awxdevPath, ensureDir, getProjectRoot, jobTemplates, readText, pickTemplate, JOB_TEMPLATE_HEADER, DEFAULT_JOB_TEMPLATE } from './project';
import { TemplateFile, templatesFor } from './templates';
import { inventoryFile, loadInventoryDoc } from './inventory';
import { allGroups, allHosts } from './inventoryModel';
import { isPlaybookText } from './lint';
import { loadSurvey, promptSurvey } from './surveyUi';
import { saveDirtyConfig } from './watch';
import { SurveySpec, redactAnswers } from './survey';
import { blockedInDevContainer } from './devContainer';
import { TEST_HOSTS_FILE, TestHostPlan, TestHostSession, startTestHosts, testHostPlan, useTestHosts, usersFor, withoutSecrets } from './testHosts';

export interface JobRecord extends JobResult {
  root: string;
  playbookFsPath: string;
  overrides: Partial<JobTemplate>;
  /** Template file; jobs from before 0.8 have none and used the default. */
  template?: string;
  /** Ran against throwaway test hosts; a relaunch does the same. */
  testHosts?: boolean;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

function execText(cmd: string, args: string[], cwd?: string, timeout = 15000): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout, windowsHide: true, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? reject(new Error((stderr || err.message).toString().trim())) : resolve(stdout.toString())
    )
  );
}

let cachedEngine: string | undefined;
export async function detectEngine(): Promise<string | undefined> {
  const setting = vscode.workspace.getConfiguration('awxDev').get<string>('container.engine', 'auto');
  const candidates = setting === 'auto' ? ['podman', 'docker'] : [setting];
  if (cachedEngine && candidates.includes(cachedEngine)) return cachedEngine;
  for (const c of candidates) {
    try {
      await execText(c, ['--version']);
      cachedEngine = c;
      return c;
    } catch {
      /* try next */
    }
  }
  return undefined;
}

export async function requireEngine(): Promise<string | undefined> {
  const engine = await detectEngine();
  if (!engine) {
    const pick = await vscode.window.showErrorMessage(
      'No container engine found. Install Podman (what AAP uses) or Docker, make sure it is on PATH and running, then try again.',
      'Get Podman Desktop',
      'Settings'
    );
    if (pick === 'Get Podman Desktop') vscode.env.openExternal(vscode.Uri.parse('https://podman-desktop.io/'));
    if (pick === 'Settings') vscode.commands.executeCommand('workbench.action.openSettings', 'awxDev.container');
  }
  return engine;
}

export function effectiveImage(root: vscode.WorkspaceFolder, jt?: JobTemplate): string {
  const t = jt ?? currentTemplate(root).data;
  return t.execution_environment || defaultImage();
}

/** EE for job templates that name none. */
export function defaultImage(): string {
  return vscode.workspace.getConfiguration('awxDev').get<string>('executionEnvironment.image', 'quay.io/ansible/awx-ee:latest');
}

function rootKey(root: vscode.WorkspaceFolder) {
  return crypto.createHash('sha1').update(root.uri.toString()).digest('hex').slice(0, 12);
}

export class JobManager implements vscode.TreeDataProvider<JobRecord> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private running: { proc?: ChildProcess; engine: string; name: string; canceled: boolean } | undefined;
  private status: vscode.StatusBarItem;
  forceRequirementsOnce = false;

  constructor(
    private ctx: vscode.ExtensionContext,
    private creds: CredentialStore,
    private notifiers: NotifierStore
  ) {
    this.status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
    ctx.subscriptions.push(this.status);
    this.showIdleStatus();
  }

  private showIdleStatus() {
    const root = getProjectRoot();
    if (!root) return this.status.hide();
    const img = effectiveImage(root);
    this.status.text = `$(package) EE: ${img.split('/').pop()}`;
    this.status.tooltip = `AWX Playbook Dev execution environment\n${img}\nClick to change`;
    this.status.command = 'awxDev.selectExecutionEnvironment';
    this.status.show();
  }
  refreshStatus() {
    if (!this.running) this.showIdleStatus();
  }

  // ---- history ----
  private historyKey(root: vscode.WorkspaceFolder) {
    return `awxDev.jobs:${root.uri.toString()}`;
  }
  history(root: vscode.WorkspaceFolder): JobRecord[] {
    return this.ctx.globalState.get<JobRecord[]>(this.historyKey(root), []);
  }
  private async saveRecord(root: vscode.WorkspaceFolder, rec: JobRecord) {
    const keep = vscode.workspace.getConfiguration('awxDev').get<number>('run.keepJobs', 25);
    let list = this.history(root).filter(j => j.id !== rec.id);
    list.unshift(rec);
    const dropped = list.slice(keep);
    list = list.slice(0, keep);
    for (const d of dropped) if (d.artifactsDir) fs.rmSync(path.dirname(d.artifactsDir), { recursive: true, force: true });
    await this.ctx.globalState.update(this.historyKey(root), list);
    this.emitter.fire();
  }
  async clearHistory() {
    const root = getProjectRoot();
    if (!root) return;
    for (const d of this.history(root)) if (d.artifactsDir) fs.rmSync(path.dirname(d.artifactsDir), { recursive: true, force: true });
    await this.ctx.globalState.update(this.historyKey(root), []);
    this.emitter.fire();
  }

  getTreeItem(j: JobRecord): vscode.TreeItem {
    const icons: Record<string, [string, string]> = {
      successful: ['pass', 'testing.iconPassed'],
      failed: ['error', 'testing.iconFailed'],
      error: ['warning', 'list.warningForeground'],
      canceled: ['circle-slash', 'disabledForeground'],
      running: ['sync~spin', 'charts.blue'],
      pending: ['clock', 'charts.blue'],
    };
    const [icon, color] = icons[j.status] ?? ['circle', 'foreground'];
    const item = new vscode.TreeItem(`#${j.id} ${j.playbook}`);
    item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
    const dur = j.finished ? ` · ${Math.round((Date.parse(j.finished) - Date.parse(j.started)) / 1000)}s` : '';
    const root = getProjectRoot();
    const several = !!root && jobTemplates(root).length > 1;
    item.description = `${several ? `${j.name} · ` : ''}${j.status}${j.jobType === 'check' ? ' (check)' : ''}${j.testHosts ? ' · test hosts' : ''}${dur}`;
    item.tooltip = new vscode.MarkdownString(
      `**Job #${j.id}** ${j.status}\n\n- Job template: ${j.name}\n- Playbook: \`${j.playbook}\`\n- EE: \`${j.image}\`\n- Started: ${new Date(j.started).toLocaleString()}\n- Credentials: ${j.credentials.join(', ') || 'none'}${j.limit ? `\n- Limit: \`${j.limit}\`` : ''}\n\n\`\`\`\n${hostTable(j)}\n\`\`\``
    );
    item.contextValue = j.status === 'running' ? 'jobRunning' : 'job';
    item.command = { command: 'awxDev.jobs.open', title: 'Open', arguments: [j] };
    return item;
  }
  getChildren(): JobRecord[] {
    const root = getProjectRoot();
    return root ? this.history(root) : [];
  }

  async cancel() {
    const r = this.running;
    if (!r) return;
    r.canceled = true;
    if (r.engine === LOCAL_ENGINE) {
      if (r.proc) stopLocalJob(r.proc);
      return;
    }
    try {
      await execText(r.engine, ['stop', '-t', '5', r.name], undefined, 30000);
    } catch {
      r.proc?.kill();
    }
  }

  // ---- launch ----
  async launch(resource?: vscode.Uri, prompt = false, relaunch?: JobRecord, opts: { idempotence?: boolean; template?: string; testHosts?: boolean } = {}) {
    if (this.running) {
      vscode.window.showWarningMessage('A job is already running. Cancel it first.');
      return;
    }
    const playbookUri = relaunch ? vscode.Uri.file(relaunch.playbookFsPath) : resource ?? vscode.window.activeTextEditor?.document.uri;
    if (!playbookUri || !/\.ya?ml$/i.test(playbookUri.fsPath)) {
      vscode.window.showWarningMessage('Open or select a playbook (.yml) to run.');
      return;
    }
    const root = getProjectRoot(playbookUri);
    if (!root) return;
    const rel = path.relative(root.uri.fsPath, playbookUri.fsPath).split(path.sep).join('/');
    if (rel.startsWith('..')) {
      vscode.window.showErrorMessage('The playbook must be inside the workspace folder (the controller only runs playbooks from the project).');
      return;
    }
    const doc = vscode.workspace.textDocuments.find(d => d.uri.fsPath === playbookUri.fsPath);
    if (doc?.isDirty) await doc.save();
    const text = fs.readFileSync(playbookUri.fsPath, 'utf8');
    if (!isPlaybookText(text)) {
      const go = await vscode.window.showWarningMessage(`${rel} does not look like a playbook (a list of plays with "hosts" or "import_playbook").`, 'Run anyway', 'Cancel');
      if (go !== 'Run anyway') return;
    }

    // Run with exactly what is in the editors: save edited .awxdev / requirements / inventory files first.
    const savedConfig = await saveDirtyConfig();
    const templates = jobTemplates(root);
    const bad = templates.find(t => t.error);
    const broken = bad ? { error: bad.error!, file: path.join(root.uri.fsPath, bad.file) } : this.creds.problem(root) ?? this.notifiers.problem(root);
    if (broken) {
      const pick = await vscode.window.showErrorMessage(`Cannot run: ${broken.error}`, 'Open File');
      if (pick) vscode.window.showTextDocument(vscode.Uri.file(broken.file));
      return;
    }
    const template = await this.chooseTemplate(root, templates, rel, relaunch ? relaunch.template ?? templates[0].file : opts.template);
    if (!template) return;
    let jt = template.data;
    let overrides: Partial<JobTemplate> = relaunch?.overrides ?? {};
    if (prompt) {
      const o = await this.promptOnLaunch(root, jt);
      if (!o) return;
      overrides = o;
    }
    jt = { ...jt, ...overrides };
    const onTestHosts = relaunch?.testHosts ?? (opts.testHosts || jt.test_hosts === true);
    if (onTestHosts && (await blockedInDevContainer('Test hosts are new containers, which the dev container cannot start.'))) return;

    // Survey: asked at every launch, answers become extra vars and win over the template's extra_vars.
    let survey: SurveySpec | undefined;
    const surveyPasswords: string[] = [];
    if (jt.survey_enabled) {
      const loaded = loadSurvey(root, jt);
      if (!loaded.spec) {
        const pick = await vscode.window.showErrorMessage(loaded.error!, 'Edit Survey');
        if (pick) vscode.commands.executeCommand('awxDev.editSurvey', template);
        return;
      }
      survey = loaded.spec;
      const answers = await promptSurvey(survey);
      if (!answers) return;
      surveyPasswords.push(...answers.passwords);
      jt = { ...jt, extra_vars: { ...(jt.extra_vars ?? {}), ...answers.vars } };
    }

    // credentials
    const metas = [];
    for (const name of jt.credentials) {
      const m = this.creds.get(root, name);
      if (!m) {
        vscode.window.showErrorMessage(`Credential "${name}" in the job template does not exist.`);
        return;
      }
      metas.push(m);
    }
    const problems = validateCombination(metas);
    if (problems.length) {
      vscode.window.showErrorMessage(problems.join(' '));
      return;
    }
    const injection = emptyInjection();
    const secretValues: string[] = [...surveyPasswords];
    const keyNotes: string[] = [];
    for (const m of metas) {
      if (onTestHosts && m.type === 'machine') {
        injectCredential(withoutSecrets(m), {}, injection); // the user name only; the key is made for the run
        continue;
      }
      let s = await this.creds.getSecrets(root, m.name);
      try {
        const r = resolveKeyFile(m, s, f => fs.readFileSync(expandKeyPath(f, keyHome(), root.uri.fsPath, path.join, path.isAbsolute), 'utf8'));
        s = r.secrets;
        if (r.keyPath) keyNotes.push(`${m.name}: SSH key from ${r.keyPath}`);
      } catch (e) {
        vscode.window.showErrorMessage((e as Error).message);
        return;
      }
      secretValues.push(...Object.values(s));
      injectCredential(m, s, injection);
    }

    // inventory
    const invFile = inventoryFile(root, jt);
    let inventoryText = 'all: {}\n';
    if (fs.existsSync(invFile)) inventoryText = fs.readFileSync(invFile, 'utf8');
    else {
      const go = await vscode.window.showWarningMessage('No inventory yet; only the implicit localhost (the EE container) will be available.', 'Run anyway', 'Add a host');
      if (go === 'Add a host') return vscode.commands.executeCommand('awxDev.inventory.addHost');
      if (go !== 'Run anyway') return;
    }
    const ext = path.extname(invFile).toLowerCase();
    const inventoryFileName = ext === '.yml' || ext === '.yaml' ? 'hosts.yml' : ext === '.json' ? 'hosts.json' : 'hosts';

    let plan: TestHostPlan | undefined;
    if (onTestHosts) {
      plan = testHostPlan(readText(awxdevPath(root, 'test_hosts.yml')), inventoryText, inventoryFileName);
      if (plan.error) {
        const pick = await vscode.window.showErrorMessage(`Cannot run on test hosts: ${plan.error}.`, 'Configure Test Hosts');
        if (pick) vscode.commands.executeCommand('awxDev.testHosts.edit');
        return;
      }
    }

    const engine = inDevContainer() ? LOCAL_ENGINE : await requireEngine();
    if (!engine) return;

    const cfg = vscode.workspace.getConfiguration('awxDev');
    const image = devContainerImage() ?? effectiveImage(root, jt);
    if (image !== effectiveImage(root, jt)) {
      const go = await vscode.window.showWarningMessage(
        `The job template uses ${effectiveImage(root, jt)}, but this dev container was built from ${image}.`,
        { modal: true, detail: 'To switch, reopen the folder locally, run "AWX: Set Up Dev Container" again and rebuild the container.' },
        'Run in This Container'
      );
      if (!go) return;
    }
    let revision = '';
    try {
      revision = (await execText('git', ['rev-parse', 'HEAD'], root.uri.fsPath)).trim();
    } catch {
      /* not a git repo */
    }
    const jobId = this.ctx.globalState.get<number>('awxDev.nextJobId', 1);
    await this.ctx.globalState.update('awxDev.nextJobId', jobId + 1);

    const input: BuildInput = {
      jobId,
      jobName: jt.name,
      jobTemplateId: template.id,
      playbook: rel,
      projectName: root.name,
      projectRevision: revision,
      inventoryText,
      inventoryFileName,
      image,
      jobType: jt.job_type === 'check' ? 'check' : 'run',
      limit: jt.limit ?? '',
      verbosity: Number(jt.verbosity) || 0,
      forks: Number(jt.forks) || 0,
      jobTags: jt.job_tags ?? '',
      skipTags: jt.skip_tags ?? '',
      diffMode: !!jt.diff_mode,
      timeout: Number(jt.timeout) || 0,
      extraVars: (jt.extra_vars ?? {}) as Record<string, unknown>,
      injection,
      credentialNames: jt.credentials,
      userName: os.userInfo().username,
      hostKeyChecking: cfg.get<boolean>('run.hostKeyChecking', false),
      installRequirements: cfg.get<boolean>('run.installRequirements', true),
      forceRequirements: this.forceRequirementsOnce,
      launchType: relaunch ? 'relaunch' : 'manual',
    };
    this.forceRequirementsOnce = false;

    const storage = this.ctx.globalStorageUri.fsPath;
    const cacheDir = path.join(storage, 'cache', rootKey(root));
    const container = {
      pull: cfg.get<'missing' | 'always' | 'never'>('executionEnvironment.pull', 'missing'),
      selinuxRelabel: cfg.get<boolean>('container.selinuxRelabel', false),
      extraArgs: cfg.get<string[]>('container.extraArgs', []),
    };

    // ---- which project files: the folder, the git-tracked files, or the last commit (what AWX will sync) ----
    const source: ProjectSource = jt.project_source ?? 'workspace';
    const git = await gitInfo(root.uri.fsPath);
    if (source !== 'workspace' && !git.isRepo) {
      vscode.window.showErrorMessage(`project_source is "${source}" but ${root.name} is not a git repository. Use "workspace", or run "git init".`);
      return;
    }
    if (source === 'head' && !git.head) {
      vscode.window.showErrorMessage('project_source is "head" but the repository has no commits yet.');
      return;
    }
    const snapDir = path.join(storage, 'snapshots', rootKey(root));
    let project: { projectDir?: string; projectTar?: string; rev?: string };
    try {
      project = await snapshotProject(root.uri.fsPath, source, snapDir);
    } catch (e) {
      vscode.window.showErrorMessage(`Could not take the project from git: ${(e as Error).message}`);
      return;
    }
    if (source === 'head') input.projectRevision = project.rev ?? input.projectRevision;
    if (source === 'head' && !(await this.playbookInCommit(root.uri.fsPath, rel))) {
      vscode.window.showErrorMessage(`${rel} is not in the last commit, so AWX would not have it. Commit it, or set project_source to "workspace" in the job template.`);
      return;
    }

    // ---- terminal ----
    const writeEmitter = new vscode.EventEmitter<string>();
    const closeEmitter = new vscode.EventEmitter<number | void>();
    let ready: () => void;
    const opened = new Promise<void>(r => (ready = r));
    let transcript = '';
    const raw = (masked: string) => {
      transcript += masked;
      writeEmitter.fire(masked.replace(/\r?\n/g, '\r\n'));
    };
    const write = (s: string) => raw(maskSecrets(s, secretValues));
    const pty: vscode.Pseudoterminal = {
      onDidWrite: writeEmitter.event,
      onDidClose: closeEmitter.event,
      open: () => ready(),
      close: () => {
        if (this.running) this.cancel();
      },
      handleInput: data => {
        if (data === '\x03' && this.running) {
          write('\n^C Canceling job…\n');
          this.cancel();
        }
      },
    };
    const passes = opts.idempotence ? 2 : 1;
    const term = vscode.window.createTerminal({ name: `AWX Job #${jobId}${passes > 1 ? ' (idempotence)' : ''}`, pty, iconPath: new vscode.ThemeIcon('play-circle') });
    term.show(true);
    await opened;

    const sourceLabel =
      source === 'head' ? `last commit ${project.rev?.slice(0, 8)}${git.branch ? ` (${git.branch})` : ''}` : source === 'tracked' ? 'git-tracked files (incl. uncommitted edits)' : 'workspace folder';
    write(`\x1b[1mJob #${jobId}\x1b[0m  ${jt.name}  ·  ${rel}  ·  ${input.jobType === 'check' ? 'CHECK MODE' : 'run'}${passes > 1 ? '  ·  idempotence check (2 runs)' : ''}\n`);
    write(`Execution environment: ${image}  (${engine === LOCAL_ENGINE ? 'this dev container; changes outside the project can stay behind between jobs' : `new container via ${engine}`})\n`);
    write(`Project: ${sourceLabel}\n`);
    write(`Credentials: ${jt.credentials.join(', ') || 'none'}${input.limit ? `   Limit: ${input.limit}` : ''}\n`);
    for (const n of keyNotes) write(`  ${n}\n`);
    if (plan) {
      write(`\x1b[1mTest hosts:\x1b[0m ${plan.standIns.map(s => `${s.name} (${s.image})`).join(', ') || 'none'}; real hosts are not touched over SSH\n`);
      if (plan.leftOut.length) write(`\x1b[33m! Left out, no test host in ${TEST_HOSTS_FILE}: ${plan.leftOut.slice(0, 10).join(', ')}${plan.leftOut.length > 10 ? ', …' : ''}\x1b[0m\n`);
      if (plan.standIns.length && !metas.some(m => m.type === 'machine')) write(`\x1b[33m! No machine credential is attached: AWX could not log in to these hosts\x1b[0m\n`);
    }
    if (savedConfig.length) write(`Saved before running: ${savedConfig.join(', ')}\n`);
    if (git.isRepo && source !== 'head') {
      const notInGit = git.untracked.filter(f => !/(^|\/)\.(awxdev|devcontainer)\//.test(f));
      const changed = git.changed.filter(f => !/(^|\/)\.(awxdev|devcontainer)\//.test(f));
      if (notInGit.length && source === 'workspace')
        write(`\x1b[33m! ${notInGit.length} file(s) are not in git, so AWX will not have them: ${notInGit.slice(0, 5).join(', ')}${notInGit.length > 5 ? ', …' : ''}\x1b[0m\n`);
      if (changed.length) write(`\x1b[33m! ${changed.length} file(s) have uncommitted changes: ${changed.slice(0, 5).join(', ')}${changed.length > 5 ? ', …' : ''}\x1b[0m\n`);
    }
    write(`Press Ctrl+C in this terminal to cancel.\n\n`);

    const log = (s: string) => write(`\x1b[2m${s}\x1b[0m\n`);
    vscode.commands.executeCommand('setContext', 'awxDev.jobRunning', true);
    this.status.tooltip = 'Click to cancel the running job';
    this.status.command = 'awxDev.stopJob';

    let session: TestHostSession | undefined;
    if (plan) {
      this.running = { proc: undefined, engine, name: '', canceled: false };
      this.status.text = '$(sync~spin) Starting test hosts';
      try {
        session = await startTestHosts({
          engine,
          plan,
          users: usersFor(input, text),
          pull: container.pull,
          onOutput: write,
          onSpawn: proc => {
            if (this.running) this.running.proc = proc;
          },
          isCanceled: () => !!this.running?.canceled,
        });
      } catch (e) {
        const message = (e as Error).message;
        write(message === 'canceled' ? '\n== Canceled\n' : `\n\x1b[31mCould not start the test hosts:\x1b[0m ${message}\n`);
        if (message !== 'canceled') vscode.window.showErrorMessage(`Could not start the test hosts: ${message.split('\n')[0]}`, 'Show Output').then(p => p && term.show());
        vscode.commands.executeCommand('setContext', 'awxDev.jobRunning', false);
        return;
      } finally {
        this.running = undefined;
        if (!session) this.showIdleStatus();
      }
      for (const h of session.hosts) write(`Test host ${h.name}: ${h.image} at ${h.address}\n`);
      write('\n');
    }

    let first: JobRecord | undefined;
    let last: JobRecord | undefined;
    let secondChanged: { host: string; task: string }[] = [];
    try {
    for (let pass = 1; pass <= passes; pass++) {
      const id = pass === 1 ? jobId : this.ctx.globalState.get<number>('awxDev.nextJobId', jobId + 1);
      if (pass > 1) {
        await this.ctx.globalState.update('awxDev.nextJobId', id + 1);
        write(`\n\x1b[1m== Second run (job #${id}): it should change nothing\x1b[0m\n`);
      }
      const passInput: BuildInput = { ...input, jobId: id, forceRequirements: pass === 1 && input.forceRequirements };
      const onTest = session && useTestHosts(passInput, session, container.extraArgs);
      const jobDir = path.join(storage, 'jobs', rootKey(root), String(id));
      const record: JobRecord = {
        id,
        name: jt.name,
        playbook: rel,
        project: root.name,
        inventory: path.relative(root.uri.fsPath, invFile).split(path.sep).join('/'),
        image,
        jobType: input.jobType,
        limit: input.limit,
        credentials: jt.credentials,
        status: 'running',
        started: new Date().toISOString(),
        hosts: {},
        artifacts: {},
        extraVars: survey ? redactAnswers(survey, input.extraVars) : input.extraVars,
        artifactsDir: path.join(jobDir, 'artifacts'),
        root: root.uri.toString(),
        playbookFsPath: playbookUri.fsPath,
        overrides,
        template: template.file,
        testHosts: onTestHosts,
      };
      await this.saveRecord(root, record);
      this.status.text = `$(sync~spin) AWX job #${id}`;
      await notifyJob(this.notifiers, root, jt.notifiers, record, log);

      const before = transcript.length;
      this.running = { proc: undefined, engine, name: '', canceled: false };
      const result = await runJob({
        engine,
        input: onTest?.input ?? passInput,
        project,
        jobDir,
        cacheDir,
        container: onTest ? { ...container, extraArgs: onTest.extraArgs } : container,
        extraFiles: onTest?.extraFiles,
        secretValues,
        onOutput: raw,
        onSpawn: (proc, name) => {
          if (this.running) Object.assign(this.running, { proc, name });
        },
        isCanceled: () => !!this.running?.canceled,
      });
      this.running = undefined;

      record.finished = new Date().toISOString();
      record.rc = result.rc;
      record.hosts = result.hosts;
      record.artifacts = result.artifacts;
      record.status = result.status;
      if (record.status === 'error') record.traceback = result.transcript.replace(ANSI, '').split('\n').slice(-30).join('\n');

      write(`\n\x1b[1m== Job #${id} ${record.status.toUpperCase()}\x1b[0m (exit ${result.rc})\n`);
      if (Object.keys(record.hosts).length) write(hostTable(record) + '\n');
      if (Object.keys(record.artifacts).length) write(`set_stats artifacts: ${JSON.stringify(record.artifacts)}\n`);
      fs.writeFileSync(path.join(jobDir, 'stdout.txt'), transcript.slice(before).replace(ANSI, ''), 'utf8');
      await notifyJob(this.notifiers, root, jt.notifiers, record, log);
      await this.saveRecord(root, record);
      if (pass === 1) first = record;
      last = record;
      if (pass === 2) secondChanged = result.changedTasks;
      if (record.status !== 'successful') break;
    }
    } finally {
      this.running = undefined;
      if (session?.hosts.length) {
        await session.remove();
        write('Test hosts deleted.\n');
      }
    }
    vscode.commands.executeCommand('setContext', 'awxDev.jobRunning', false);
    this.showIdleStatus();
    fs.writeFileSync(path.join(storage, 'jobs', rootKey(root), String(jobId), 'stdout.txt'), transcript.replace(ANSI, ''), 'utf8');

    const done = last ?? first!;
    if (passes > 1 && first?.status === 'successful' && done.status === 'successful') {
      const changed = Object.entries(done.hosts).filter(([, h]) => h.changed > 0);
      if (!changed.length) {
        write(`\n\x1b[32m\x1b[1m✔ Idempotent:\x1b[0m the second run changed nothing.\n`);
        vscode.window.showInformationMessage(`${rel} is idempotent (second run changed nothing).`);
      } else {
        write(`\n\x1b[31m\x1b[1m✖ Not idempotent:\x1b[0m the second run still changed things:\n`);
        for (const c of secondChanged) write(`   ${c.host}: ${c.task}\n`);
        vscode.window.showErrorMessage(`${rel} is not idempotent: ${changed.map(([h, s]) => `${h} changed ${s.changed}`).join(', ')}.`, 'Show Output').then(p => p && term.show());
      }
      return;
    }
    const msg = `AWX job #${done.id} ${done.status}: ${rel}`;
    if (done.status === 'successful') vscode.window.showInformationMessage(msg);
    else if (done.status !== 'canceled') vscode.window.showErrorMessage(msg, 'Show Output').then(p => p && term.show());
  }

  /** The template for a playbook: the one that names it, or a question when there is a choice. */
  private async chooseTemplate(root: vscode.WorkspaceFolder, all: TemplateFile[], playbook: string, file?: string): Promise<TemplateFile | undefined> {
    if (file) {
      const t = all.find(x => x.file === file);
      if (!t) vscode.window.showErrorMessage(`The job template ${file} no longer exists.`);
      return t;
    }
    const found = templatesFor(all, playbook);
    if (found.length) return pickTemplate(root, `Run ${playbook} with which job template?`, found);
    const pick = await vscode.window.showWarningMessage(`No job template runs ${playbook}: each one names another playbook.`, 'New Job Template', 'Use Another Template');
    if (pick === 'New Job Template') vscode.commands.executeCommand('awxDev.templates.add', playbook);
    return pick === 'Use Another Template' ? pickTemplate(root, `Run ${playbook} with which job template?`, all) : undefined;
  }

  private async playbookInCommit(root: string, rel: string): Promise<boolean> {
    try {
      const prefix = await repoPrefix(root);
      await execText('git', ['cat-file', '-e', `HEAD:${prefix}${rel}`], root);
      return true;
    } catch {
      return false;
    }
  }

  private async promptOnLaunch(root: vscode.WorkspaceFolder, jt: JobTemplate): Promise<Partial<JobTemplate> | undefined> {
    const o: Partial<JobTemplate> = {};
    const type = await vscode.window.showQuickPick(
      [
        { label: 'Run', v: 'run' as const, picked: jt.job_type !== 'check' },
        { label: 'Check', description: '--check, no changes made', v: 'check' as const, picked: jt.job_type === 'check' },
      ],
      { placeHolder: 'Job type', ignoreFocusOut: true }
    );
    if (!type) return undefined;
    o.job_type = type.v;

    const allCreds = this.creds.list(root);
    if (allCreds.length) {
      const picked = await vscode.window.showQuickPick(
        allCreds.map(c => ({ label: c.name, description: c.type, picked: jt.credentials.includes(c.name) })),
        { canPickMany: true, placeHolder: 'Credentials', ignoreFocusOut: true }
      );
      if (!picked) return undefined;
      o.credentials = picked.map(p => p.label);
    }

    let hint = '';
    try {
      const doc = loadInventoryDoc(root, jt);
      hint = `groups: ${allGroups(doc).join(', ')} · hosts: ${allHosts(doc).slice(0, 10).join(', ')}`;
    } catch {
      /* ignore */
    }
    const limit = await vscode.window.showInputBox({ prompt: 'Limit (host pattern, empty for all)', value: jt.limit, placeHolder: hint, ignoreFocusOut: true });
    if (limit === undefined) return undefined;
    o.limit = limit;

    const verb = await vscode.window.showQuickPick(
      ['0 (Normal)', '1 (Verbose)', '2 (More Verbose)', '3 (Debug)', '4 (Connection Debug)', '5 (WinRM Debug)'].map((l, i) => ({ label: l, i, picked: i === jt.verbosity })),
      { placeHolder: 'Verbosity', ignoreFocusOut: true }
    );
    if (!verb) return undefined;
    o.verbosity = verb.i;

    const tags = await vscode.window.showInputBox({ prompt: 'Job tags (comma separated, empty for all)', value: jt.job_tags, ignoreFocusOut: true });
    if (tags === undefined) return undefined;
    o.job_tags = tags;

    const ev = await vscode.window.showInputBox({
      prompt: 'Extra variables for this run as YAML/JSON (merged over the job template)',
      value: Object.keys(jt.extra_vars ?? {}).length ? JSON.stringify(jt.extra_vars) : '',
      placeHolder: '{"env": "dev", "debug": true}',
      ignoreFocusOut: true,
      validateInput: v => {
        if (!v.trim()) return undefined;
        try {
          const p = YAML.parse(v);
          return p && typeof p === 'object' && !Array.isArray(p) ? undefined : 'Must be a mapping';
        } catch (e) {
          return (e as Error).message;
        }
      },
    });
    if (ev === undefined) return undefined;
    o.extra_vars = ev.trim() ? { ...(jt.extra_vars ?? {}), ...YAML.parse(ev) } : {};
    return o;
  }
}

export async function openJobTemplate(root: vscode.WorkspaceFolder, template?: TemplateFile) {
  const t = template?.file ? template : await pickTemplate(root, 'Open which job template?');
  if (!t) return;
  const file = path.join(root.uri.fsPath, t.file);
  if (!fs.existsSync(file)) {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, JOB_TEMPLATE_HEADER + YAML.stringify(DEFAULT_JOB_TEMPLATE), 'utf8');
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}
