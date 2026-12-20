import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { Finding, Fix, lintText, parseGalaxyList, parseRequirementCollections, Severity } from './lint';
import * as os from 'os';
import { adviseText } from './advice';
import { secretQuestions } from './survey';
import { awxdevPath, getProjectRoot, currentTemplate, jobTemplates, pickTemplate, readJson, readText, updateJobTemplate } from './project';
import { checkConfig, configKind, ConfigKind } from './configCheck';
import { expandKeyPath } from './credentialTypes';
import { DEFAULT_SURVEY_FILE, templatesFor } from './templates';
import { effectiveImage, requireEngine } from './runner';
import { inDevContainer, keyHome, localJobEnv } from './hostEnv';
import { inventoryNames } from './testHostsUi';
import { spawn } from 'child_process';

const SEV: Record<Severity, vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

const SKIP_DIRS = /[\\/](\.awxdev|collections|\.github|molecule|group_vars|host_vars|vars|defaults|meta|\.vscode)[\\/]/;
const SKIP_FILES = /(requirements|execution-environment|galaxy|\.ansible-lint|docker-compose|\.pre-commit-config)\.ya?ml$/i;

export class AwxDiagnostics implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];
  private collection = vscode.languages.createDiagnosticCollection('awx');
  private findings = new Map<string, Finding[]>();
  constructor(private ctx: vscode.ExtensionContext) {
    ctx.subscriptions.push(
      this.collection,
      vscode.languages.registerCodeActionsProvider([{ language: 'yaml' }, { language: 'ansible' }], this, { providedCodeActionKinds: AwxDiagnostics.kinds }),
      vscode.commands.registerCommand('awxDev.applyJobTemplateExtraVars', async (rootUri: string, vars: Record<string, unknown>, playbook: string) => {
        const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(rootUri));
        if (!root) return;
        const found = templatesFor(jobTemplates(root), path.relative(root.uri.fsPath, playbook));
        const t = await pickTemplate(root, 'Add the variables to which job template?', found.length ? found : undefined);
        if (!t) return;
        await updateJobTemplate(root, t.file, { extra_vars: { ...vars, ...(t.data.extra_vars ?? {}) } });
        const names = Object.keys(vars);
        if (names.length)
          vscode.window
            .showInformationMessage(`Added ${names.join(', ')} to extra_vars in ${t.file}. Set the values there; on the controller use a survey.`, 'Open Job Template')
            .then(p => p && vscode.commands.executeCommand('awxDev.configureJobTemplate', t));
      }),
      vscode.workspace.onDidOpenTextDocument(d => this.update(d)),
      vscode.workspace.onDidChangeTextDocument(e => this.update(e.document)),
      vscode.workspace.onDidCloseTextDocument(d => {
        this.collection.delete(d.uri);
        this.findings.delete(d.uri.toString());
      }),
      vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('awxDev') && this.updateAll())
    );
    this.updateAll();
  }

  private eeKey(image: string) {
    return `awxDev.eeCollections:${image}`;
  }

  updateAll() {
    for (const d of vscode.workspace.textDocuments) this.update(d);
  }

  /** Problems in the .awxdev files themselves (syntax, unknown names, unreadable key files). */
  private updateConfig(doc: vscode.TextDocument, kind: ConfigKind) {
    const root = getProjectRoot(doc.uri);
    const names = (file: string) => readJson<{ name?: string }[]>(file, []).map(x => String(x?.name ?? ''));
    const problems = checkConfig(kind, doc.getText(), {
      credentialNames: root ? names(awxdevPath(root, 'credentials.json')) : [],
      notifierNames: root ? names(awxdevPath(root, 'notifiers.json')) : [],
      inventoryNames: root && kind === 'test_hosts' ? inventoryNames(root) : undefined,
      exists: root ? rel => fs.existsSync(path.join(root.uri.fsPath, rel)) : undefined,
      otherTemplateNames: root && kind === 'job_template' ? jobTemplates(root).filter(t => path.join(root.uri.fsPath, t.file) !== doc.uri.fsPath).map(t => t.data.name) : undefined,
      surveyExists: root ? readText(awxdevPath(root, 'survey.json')) !== undefined : false,
      readKey: root ? p => fs.readFileSync(expandKeyPath(p, keyHome(), root.uri.fsPath, path.join, path.isAbsolute), 'utf8') : undefined,
    });
    this.findings.delete(doc.uri.toString());
    this.collection.set(
      doc.uri,
      problems.map(p => {
        const d = new vscode.Diagnostic(new vscode.Range(p.line, p.col, p.endLine, p.endCol), p.message, SEV[p.severity]);
        d.source = 'awx-config';
        return d;
      })
    );
  }

  update(doc: vscode.TextDocument) {
    const cfgKind = doc.uri.scheme === 'file' ? configKind(doc.fileName) : undefined;
    if (cfgKind) return this.updateConfig(doc, cfgKind);
    if (doc.uri.scheme !== 'file' || !/\.ya?ml$/i.test(doc.fileName) || SKIP_DIRS.test(doc.fileName) || SKIP_FILES.test(doc.fileName)) return;
    const cfg = vscode.workspace.getConfiguration('awxDev');
    if (!cfg.get<boolean>('lint.enabled', true)) {
      this.collection.delete(doc.uri);
      return;
    }
    const root = getProjectRoot(doc.uri);
    let image: string | undefined;
    let ee: Set<string> | undefined;
    let reqs = new Set<string>();
    if (root) {
      image = effectiveImage(root, currentTemplate(root, doc.uri).data);
      const cached = this.ctx.globalState.get<string[]>(this.eeKey(image));
      if (cached) ee = new Set(cached);
      for (const f of ['collections/requirements.yml', 'collections/requirements.yaml']) {
        const p = path.join(root.uri.fsPath, f);
        if (fs.existsSync(p)) reqs = new Set([...reqs, ...parseRequirementCollections(fs.readFileSync(p, 'utf8'))]);
      }
    }
    const kind = /[\\/](tasks|handlers)[\\/]/.test(doc.fileName) ? 'tasks' : 'auto';
    const findings = this.lint(doc, cfg, ee, reqs, image, kind);
    if (cfg.get<boolean>('lint.improvements', true)) findings.push(...adviseText(doc.getText(), kind, { secretVars: root && this.surveySecrets(root), handlers: /[\\/]handlers[\\/]/.test(doc.fileName) }));
    this.findings.set(doc.uri.toString(), findings);
    this.collection.set(
      doc.uri,
      findings.map(f => {
        const d = new vscode.Diagnostic(new vscode.Range(f.line, f.col, f.endLine, f.endCol), f.message, SEV[f.severity]);
        d.source = 'awx';
        d.code = f.code;
        return d;
      })
    );
  }

  /** Variables of the password questions in the project's surveys. */
  private surveySecrets(root: vscode.WorkspaceFolder): Set<string> {
    const files = new Set(jobTemplates(root).filter(t => t.data.survey_enabled).map(t => t.data.survey || DEFAULT_SURVEY_FILE));
    return new Set([...files].flatMap(f => secretQuestions(readJson<unknown>(path.resolve(root.uri.fsPath, f), undefined))));
  }

  private lint(doc: vscode.TextDocument, cfg: vscode.WorkspaceConfiguration, ee: Set<string> | undefined, reqs: Set<string>, image: string | undefined, kind: 'tasks' | 'auto') {
    return lintText(doc.getText(), { requireFqcn: cfg.get<boolean>('lint.requireFqcn', true), eeCollections: ee, requirementCollections: reqs, eeImage: image }, kind);
  }

  provideCodeActions(doc: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
    const all = this.findings.get(doc.uri.toString()) ?? [];
    const actions: vscode.CodeAction[] = [];
    for (const diag of context.diagnostics) {
      if (diag.source !== 'awx') continue;
      const f = all.find(x => x.code === diag.code && x.line === diag.range.start.line && x.col === diag.range.start.character);
      for (const fix of f?.fixes ?? []) actions.push(this.toAction(doc, fix, diag));
    }
    return actions;
  }

  private toAction(doc: vscode.TextDocument, fix: Fix, diag: vscode.Diagnostic): vscode.CodeAction {
    const a = new vscode.CodeAction(fix.title, vscode.CodeActionKind.QuickFix);
    a.diagnostics = [diag];
    a.isPreferred = !!fix.preferred;
    a.edit = new vscode.WorkspaceEdit();
    for (const e of fix.edits) a.edit.replace(doc.uri, new vscode.Range(e.line, e.col, e.endLine, e.endCol), e.newText);
    const root = getProjectRoot(doc.uri);
    if (fix.jobTemplateExtraVars && root) {
      a.command = { command: 'awxDev.applyJobTemplateExtraVars', title: fix.title, arguments: [root.uri.toString(), fix.jobTemplateExtraVars, doc.uri.fsPath] };
    } else if (fix.command) {
      a.command = { command: fix.command, title: fix.title };
    }
    return a;
  }

  /** Ask the EE image which collections it ships, as the controller would see them. */
  async refreshEeCollections(silent = false) {
    const root = getProjectRoot();
    if (!root) return;
    const engine = inDevContainer() ? 'ansible-galaxy' : await requireEngine();
    if (!engine) return;
    const image = effectiveImage(root);
    const pull = vscode.workspace.getConfiguration('awxDev').get<string>('executionEnvironment.pull', 'missing');
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Reading collections in ${image}` , cancellable: false },
      () =>
        new Promise<void>(resolve => {
          let out = '';
          let err = '';
          const list = ['collection', 'list', '--format', 'json'];
          const p = inDevContainer()
            ? spawn(engine, list, { env: localJobEnv(process.env) })
            : spawn(engine, ['run', '--rm', `--pull=${pull}`, '--entrypoint', 'ansible-galaxy', image, ...list], { windowsHide: true });
          p.stdout.on('data', d => (out += d));
          p.stderr.on('data', d => (err += d));
          p.on('error', e => {
            vscode.window.showErrorMessage(`Could not start ${engine}: ${e.message}`);
            resolve();
          });
          p.on('close', async code => {
            try {
              if (code !== 0) throw new Error(err.trim().split('\n').slice(-3).join(' ') || `exit ${code}`);
              const set = parseGalaxyList(out.slice(out.indexOf('{')));
              await this.ctx.globalState.update(this.eeKey(image), [...set]);
              if (!silent) vscode.window.showInformationMessage(`${set.size} collections found in ${image}. Playbooks are now checked against them.`);
              this.updateAll();
            } catch (e) {
              vscode.window.showErrorMessage(`Reading collections from the EE failed: ${(e as Error).message}`);
            }
            resolve();
          });
        })
    );
  }
}
