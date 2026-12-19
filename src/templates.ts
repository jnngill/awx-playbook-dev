// Job templates of a project: .awxdev/job_template.yml (the default) and .awxdev/job_templates/*.yml. No vscode imports.
import YAML from 'yaml';
import { AWXDEV_DIR, DEFAULT_JOB_TEMPLATE, JobTemplate } from './model';

export const DEFAULT_TEMPLATE_FILE = `${AWXDEV_DIR}/job_template.yml`;
export const TEMPLATES_DIR = `${AWXDEV_DIR}/job_templates`;
export const SURVEYS_DIR = `${AWXDEV_DIR}/surveys`;
export const DEFAULT_SURVEY_FILE = `${AWXDEV_DIR}/survey.json`;
export const DEFAULT_INVENTORY_FILE = `${AWXDEV_DIR}/inventory.yml`;

export interface TemplateFile {
  /** Project-relative, with forward slashes. */
  file: string;
  /** Position in the project, from 1; used as awx_job_template_id. */
  id: number;
  data: JobTemplate;
  error?: string;
}

export function normalizePlaybook(p: unknown): string {
  return String(p ?? '').trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
}

const baseName = (file: string) => file.split('/').pop()!;

export function parseTemplate(text: string | undefined, file: string): { data: JobTemplate; error?: string } {
  const fallbackName = file === DEFAULT_TEMPLATE_FILE ? DEFAULT_JOB_TEMPLATE.name : baseName(file).replace(/\.ya?ml$/, '');
  const defaults: JobTemplate = { ...DEFAULT_JOB_TEMPLATE, name: fallbackName };
  if (text === undefined) return { data: defaults };
  try {
    const parsed = (YAML.parse(text, { logLevel: 'error' }) ?? {}) as Partial<JobTemplate>;
    if (typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('must be a mapping of job template fields');
    // "credentials:" with nothing after it is null in YAML; treat any empty field as not set.
    const set = Object.fromEntries(Object.entries(parsed).filter(([, v]) => v !== null && v !== undefined)) as Partial<JobTemplate>;
    const data = { ...defaults, ...set };
    return { data: { ...data, name: String(data.name || fallbackName), playbook: normalizePlaybook(data.playbook) } };
  } catch (e) {
    return { data: defaults, error: `${baseName(file)}: ${(e as Error).message.split('\n')[0]}` };
  }
}

/** All templates, the default first. `names` are the file names in .awxdev/job_templates. */
export function loadTemplates(names: string[], read: (rel: string) => string | undefined): TemplateFile[] {
  const extra = names.filter(n => /\.ya?ml$/i.test(n)).sort().map(n => `${TEMPLATES_DIR}/${n}`);
  const def = read(DEFAULT_TEMPLATE_FILE);
  // Without a default file its built-in values still apply, unless the project has other templates.
  const files = def === undefined && extra.length ? extra : [DEFAULT_TEMPLATE_FILE, ...extra];
  return files.map((file, i) => ({ file, id: i + 1, ...parseTemplate(read(file), file) }));
}

/** Templates that can run a playbook: those that name it, else those that name none. */
export function templatesFor(list: TemplateFile[], playbook: string): TemplateFile[] {
  const pb = normalizePlaybook(playbook);
  const named = list.filter(t => !t.error && t.data.playbook === pb);
  return named.length ? named : list.filter(t => !t.error && !t.data.playbook);
}

/**
 * What an entry of preflight.yml's idempotence list runs: a playbook with its one template, or a template by name.
 * A playbook with several templates is refused: one of them may be production.
 */
export function resolveRun(list: TemplateFile[], entry: string, playbooks: string[]): { playbook?: string; template?: TemplateFile; error?: string; skip?: string } {
  const pb = normalizePlaybook(entry);
  if (playbooks.includes(pb)) {
    const found = templatesFor(list, pb);
    if (found.length === 1) return { playbook: pb, template: found[0] };
    if (!found.length) return { playbook: pb, skip: 'no job template runs this playbook' };
    return { playbook: pb, skip: `has ${found.length} job templates; list the ones to run by name: ${found.map(t => t.data.name).join(', ')}` };
  }
  const named = list.filter(t => !t.error && t.data.name === entry.trim());
  if (named.length > 1) return { error: `${named.length} job templates are called "${entry}"` };
  if (!named.length) return { error: 'not a playbook or job template of this project' };
  const target = named[0].data.playbook;
  if (!target) return { error: 'this job template has no playbook: set, so there is nothing to run' };
  if (!playbooks.includes(target)) return { error: `its playbook ${target} is not in the project, or is excluded` };
  return { playbook: target, template: named[0] };
}

/** File name for a new template or survey, not used yet. */
export function slugFor(name: string, taken: string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'template';
  const used = new Set(taken.map(t => t.toLowerCase().replace(/\.[^.]+$/, '')));
  let slug = base;
  for (let i = 2; used.has(slug); i++) slug = `${base}-${i}`;
  return slug;
}
