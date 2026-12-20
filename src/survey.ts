// Job template surveys in the controller's survey_spec format, so the same JSON can be
// sent to the AWX / AAP API or the awx.awx / ansible.controller job_template module (survey_spec).
// Pure module: no vscode imports.

export type QuestionType = 'text' | 'textarea' | 'password' | 'integer' | 'float' | 'multiplechoice' | 'multiselect';

export interface SurveyQuestion {
  question_name: string;
  question_description?: string;
  variable: string;
  type: QuestionType;
  required?: boolean;
  default?: string | number | string[];
  min?: number | null;
  max?: number | null;
  /** List, or a newline-separated string as older controller versions store it. */
  choices?: string[] | string;
}

export interface SurveySpec {
  name: string;
  description?: string;
  spec: SurveyQuestion[];
}

export const QUESTION_TYPES: QuestionType[] = ['text', 'textarea', 'password', 'integer', 'float', 'multiplechoice', 'multiselect'];

export const SAMPLE_SURVEY: SurveySpec = {
  name: 'Survey',
  description: 'Questions asked when the job template is launched. Same format as survey_spec in AWX / AAP.',
  spec: [
    { question_name: 'Environment', question_description: 'Where to run', variable: 'target_env', type: 'multiplechoice', required: true, choices: ['dev', 'test', 'prod'], default: 'dev' },
    { question_name: 'Message', variable: 'message', type: 'text', required: false, min: 0, max: 200, default: 'Hello' },
  ],
};

export function choicesOf(q: SurveyQuestion): string[] {
  if (Array.isArray(q.choices)) return q.choices.map(String);
  if (typeof q.choices === 'string') return q.choices.split('\n').map(s => s.trim()).filter(Boolean);
  return [];
}

/** Defaults for multiselect are a list, or a newline-separated string. */
export function defaultList(q: SurveyQuestion): string[] {
  if (Array.isArray(q.default)) return q.default.map(String);
  if (typeof q.default === 'string') return q.default.split('\n').map(s => s.trim()).filter(Boolean);
  return [];
}

/** Check a survey file the way the controller would reject it on save. */
export function validateSpec(data: unknown): { spec?: SurveySpec; errors: string[] } {
  const errors: string[] = [];
  const s = data as SurveySpec;
  if (!s || typeof s !== 'object' || !Array.isArray(s.spec)) return { errors: ['The survey must be an object with a "spec" list of questions.'] };
  const seen = new Set<string>();
  s.spec.forEach((q, i) => {
    const where = `Question ${i + 1}${q?.question_name ? ` ("${q.question_name}")` : ''}`;
    if (!q || typeof q !== 'object') return errors.push(`${where} is not an object.`);
    if (!q.question_name) errors.push(`${where}: question_name is required.`);
    if (!q.variable || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(q.variable)) errors.push(`${where}: variable must be a valid variable name.`);
    else if (seen.has(q.variable)) errors.push(`${where}: variable "${q.variable}" is used twice.`);
    else seen.add(q.variable);
    if (!QUESTION_TYPES.includes(q.type)) errors.push(`${where}: type must be one of ${QUESTION_TYPES.join(', ')}.`);
    if ((q.type === 'multiplechoice' || q.type === 'multiselect') && !choicesOf(q).length) errors.push(`${where}: ${q.type} needs choices.`);
    if (q.type === 'multiplechoice' && q.default !== undefined && q.default !== '' && !choicesOf(q).includes(String(q.default)))
      errors.push(`${where}: default "${q.default}" is not one of the choices.`);
    if (q.type === 'multiselect') for (const d of defaultList(q)) if (!choicesOf(q).includes(d)) errors.push(`${where}: default "${d}" is not one of the choices.`);
    if (q.min != null && q.max != null && Number(q.min) > Number(q.max)) errors.push(`${where}: min is greater than max.`);
  });
  return errors.length ? { errors } : { spec: s, errors };
}

/** Validate one answer with the controller's rules. Returns an error message or undefined. */
export function validateAnswer(q: SurveyQuestion, raw: string | string[]): string | undefined {
  const empty = Array.isArray(raw) ? raw.length === 0 : raw === '';
  if (empty) return q.required ? `${q.question_name} is required` : undefined;
  const min = q.min ?? null;
  const max = q.max ?? null;
  switch (q.type) {
    case 'text':
    case 'textarea':
    case 'password': {
      const s = raw as string;
      if (min !== null && s.length < min) return `Must be at least ${min} characters`;
      if (max !== null && s.length > max) return `Must be at most ${max} characters`;
      return undefined;
    }
    case 'integer':
    case 'float': {
      const s = (raw as string).trim();
      const ok = q.type === 'integer' ? /^-?\d+$/.test(s) : /^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s);
      if (!ok) return q.type === 'integer' ? 'Enter a whole number' : 'Enter a number';
      const n = Number(s);
      if (min !== null && n < min) return `Must be at least ${min}`;
      if (max !== null && n > max) return `Must be at most ${max}`;
      return undefined;
    }
    case 'multiplechoice':
      return choicesOf(q).includes(raw as string) ? undefined : 'Pick one of the choices';
    case 'multiselect':
      return (raw as string[]).every(r => choicesOf(q).includes(r)) ? undefined : 'Pick from the choices';
  }
}

/** Convert a validated answer to the extra var value the controller passes to the playbook. */
export function coerceAnswer(q: SurveyQuestion, raw: string | string[]): unknown {
  if (q.type === 'integer') return raw === '' ? '' : parseInt(raw as string, 10);
  if (q.type === 'float') return raw === '' ? '' : Number(raw);
  if (q.type === 'multiselect') return raw as string[];
  return raw;
}

/** Answers as shown in job history and notifications: passwords become $encrypted$, as on the controller. */
export function redactAnswers(spec: SurveySpec, vars: Record<string, unknown>): Record<string, unknown> {
  const out = { ...vars };
  for (const q of spec.spec) if (q.type === 'password' && q.variable in out && out[q.variable] !== '') out[q.variable] = '$encrypted$';
  return out;
}

/** Extra vars from the survey's defaults, for unattended runs (preflight, CI). Lists required questions with no default. */
export function surveyDefaults(spec: SurveySpec): { vars: Record<string, unknown>; missing: string[] } {
  const vars: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const q of spec.spec) {
    const hasDefault = q.default !== undefined && q.default !== '' && !(Array.isArray(q.default) && !q.default.length);
    if (!hasDefault) {
      if (q.required) missing.push(q.question_name);
      continue;
    }
    vars[q.variable] = q.type === 'multiselect' ? defaultList(q) : coerceAnswer(q, String(q.default));
  }
  return { vars, missing };
}

/** Variables of the password questions in a survey file, however incomplete the file is. */
export function secretQuestions(data: unknown): string[] {
  const spec = (data as SurveySpec | undefined)?.spec;
  return Array.isArray(spec) ? spec.filter(q => q?.type === 'password' && q.variable).map(q => String(q.variable)) : [];
}
