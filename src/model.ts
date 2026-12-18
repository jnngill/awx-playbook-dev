// Job template model shared by the extension and the command-line preflight. No vscode imports.
export const AWXDEV_DIR = '.awxdev';

/** Mirrors the fields of an AWX / AAP job template that matter for a local run. */
export interface JobTemplate {
  name: string;
  job_type: 'run' | 'check';
  execution_environment: string;
  inventory: string;
  credentials: string[];
  notifiers: string[];
  limit: string;
  verbosity: number;
  forks: number;
  job_tags: string;
  skip_tags: string;
  diff_mode: boolean;
  timeout: number;
  extra_vars: Record<string, unknown>;
  /** Ask the questions in .awxdev/survey.json at launch (survey_spec format). */
  survey_enabled: boolean;
  /** Which files the job sees: the folder, git-tracked files, or the last commit (what AWX will sync). */
  project_source: 'workspace' | 'tracked' | 'head';
}

export const DEFAULT_JOB_TEMPLATE: JobTemplate = {
  name: 'Local test',
  job_type: 'run',
  execution_environment: '',
  inventory: `${AWXDEV_DIR}/inventory.yml`,
  credentials: [],
  notifiers: [],
  limit: '',
  verbosity: 0,
  forks: 0,
  job_tags: '',
  skip_tags: '',
  diff_mode: false,
  timeout: 0,
  extra_vars: {},
  survey_enabled: false,
  project_source: 'workspace',
};

export const JOB_TEMPLATE_HEADER = `# Local stand-in for an AWX / AAP job template.
# job_type: run | check            -> --check when "check"
# execution_environment: ""        -> empty uses the awxDev.executionEnvironment.image setting
# inventory: path in the project   -> the simple inventory managed in the AWX sidebar by default
# credentials / notifiers: names from the sidebar (one machine credential, vault credentials need distinct vault_id)
# extra_vars: extra variables on the template
# survey_enabled: true asks the questions in .awxdev/survey.json at launch; answers override extra_vars
# project_source: workspace (the folder) | tracked (git-tracked files) | head (last commit, what AWX syncs)
`;

