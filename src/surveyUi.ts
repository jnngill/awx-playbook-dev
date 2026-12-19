import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { ensureDir, pickTemplate, updateJobTemplate, getProjectRoot } from './project';
import { JobTemplate } from './model';
import { DEFAULT_SURVEY_FILE, DEFAULT_TEMPLATE_FILE, SURVEYS_DIR, TemplateFile, slugFor } from './templates';
import { SAMPLE_SURVEY, SurveySpec, choicesOf, coerceAnswer, defaultList, validateAnswer, validateSpec } from './survey';

export function surveyPath(root: vscode.WorkspaceFolder, jt: JobTemplate) {
  const rel = jt.survey || DEFAULT_SURVEY_FILE;
  return path.isAbsolute(rel) ? rel : path.join(root.uri.fsPath, rel);
}

export function loadSurvey(root: vscode.WorkspaceFolder, jt: JobTemplate): { spec?: SurveySpec; error?: string } {
  const file = surveyPath(root, jt);
  const shown = jt.survey || DEFAULT_SURVEY_FILE;
  if (!fs.existsSync(file)) return { error: `survey_enabled is true in the job template "${jt.name}", but ${shown} does not exist. Run "AWX: Edit Survey".` };
  let data: unknown;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    return { error: `${shown} is not valid JSON: ${(e as Error).message}` };
  }
  const { spec, errors } = validateSpec(data);
  return spec ? { spec } : { error: `Survey problems: ${errors.join(' ')}` };
}

/** Ask every survey question like the controller's launch dialog. Undefined when cancelled. */
export async function promptSurvey(spec: SurveySpec): Promise<{ vars: Record<string, unknown>; passwords: string[] } | undefined> {
  const vars: Record<string, unknown> = {};
  const passwords: string[] = [];
  const n = spec.spec.length;
  for (const [i, q] of spec.spec.entries()) {
    const title = `${spec.name || 'Survey'} (${i + 1}/${n})${q.required ? '' : ' · optional'}`;
    const prompt = q.question_description ? `${q.question_name}: ${q.question_description}` : q.question_name;
    if (q.type === 'multiplechoice') {
      const items = choicesOf(q).map(c => ({ label: c, description: c === String(q.default ?? '') ? 'default' : '' }));
      if (!q.required) items.push({ label: '(no answer)', description: '' });
      const qp = vscode.window.createQuickPick<{ label: string; description: string }>();
      qp.title = title;
      qp.placeholder = prompt;
      qp.items = items;
      qp.ignoreFocusOut = true;
      const def = items.find(it => it.label === String(q.default ?? ''));
      if (def) qp.activeItems = [def];
      const picked = await new Promise<string | undefined>(resolve => {
        qp.onDidAccept(() => resolve(qp.selectedItems[0]?.label));
        qp.onDidHide(() => resolve(undefined));
        qp.show();
      });
      qp.dispose();
      if (picked === undefined) return undefined;
      vars[q.variable] = picked === '(no answer)' ? '' : picked;
      continue;
    }
    if (q.type === 'multiselect') {
      const defaults = defaultList(q);
      for (;;) {
        const picked = await vscode.window.showQuickPick(
          choicesOf(q).map(c => ({ label: c, picked: defaults.includes(c) })),
          { title, placeHolder: prompt, canPickMany: true, ignoreFocusOut: true }
        );
        if (!picked) return undefined;
        const err = validateAnswer(q, picked.map(p => p.label));
        if (!err) {
          vars[q.variable] = picked.map(p => p.label);
          break;
        }
        vscode.window.showWarningMessage(err);
      }
      continue;
    }
    const raw = await vscode.window.showInputBox({
      title,
      prompt: prompt + (q.type === 'textarea' ? ' (use \\n for new lines)' : ''),
      value: q.type === 'password' || q.default === undefined ? '' : String(q.default),
      password: q.type === 'password',
      ignoreFocusOut: true,
      validateInput: v => validateAnswer(q, v),
    });
    if (raw === undefined) return undefined;
    // A password question with a default and an empty answer keeps the default, as on the controller.
    const answer = q.type === 'password' && raw === '' && q.default !== undefined ? String(q.default) : q.type === 'textarea' ? raw.replace(/\\n/g, '\n') : raw;
    if (q.type === 'password' && answer) passwords.push(answer);
    vars[q.variable] = coerceAnswer(q, answer);
  }
  return { vars, passwords };
}

export async function editSurvey(template?: TemplateFile) {
  const root = getProjectRoot();
  if (!root) return;
  const t = template?.data ? template : await pickTemplate(root, 'Edit the survey of which job template?');
  if (!t) return;
  const patch: Partial<JobTemplate> = {};
  if (!t.data.survey && !t.data.survey_enabled && t.file !== DEFAULT_TEMPLATE_FILE) {
    // A template other than the default gets its own questions instead of sharing the default survey.
    const dir = path.join(root.uri.fsPath, SURVEYS_DIR);
    patch.survey = `${SURVEYS_DIR}/${slugFor(t.data.name, fs.existsSync(dir) ? fs.readdirSync(dir) : [])}.json`;
  }
  const file = surveyPath(root, { ...t.data, ...patch });
  if (!fs.existsSync(file)) {
    ensureDir(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify(SAMPLE_SURVEY, null, 2) + '\n', 'utf8');
  }
  if (!t.data.survey_enabled) {
    await updateJobTemplate(root, t.file, { ...patch, survey_enabled: true });
    vscode.window.showInformationMessage(`Survey enabled for "${t.data.name}" (survey_enabled: true in ${t.file}). Each run now asks the survey questions.`);
  }
  await vscode.window.showTextDocument(vscode.Uri.file(file));
}
