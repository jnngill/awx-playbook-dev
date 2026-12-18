export type JobStatus = 'pending' | 'running' | 'successful' | 'failed' | 'canceled' | 'error';

export interface HostSummary {
  ok: number;
  changed: number;
  failures: number;
  dark: number; // unreachable
  skipped: number;
  rescued: number;
  ignored: number;
  processed: number;
  failed: boolean;
}

export interface JobResult {
  id: number;
  name: string;
  playbook: string;
  project: string;
  inventory: string;
  image: string;
  jobType: 'run' | 'check';
  limit: string;
  credentials: string[];
  status: JobStatus;
  started: string;
  finished?: string;
  rc?: number;
  hosts: Record<string, HostSummary>;
  /** set_stats data (artifacts passed to later workflow nodes on the controller). */
  artifacts: Record<string, unknown>;
  extraVars: Record<string, unknown>;
  traceback?: string;
  artifactsDir?: string;
}

export type NotifyEvent = 'started' | 'success' | 'error';

export interface NotifierMeta {
  name: string;
  type: 'webhook' | 'slack' | 'mattermost' | 'email';
  events: NotifyEvent[];
  fields: Record<string, string>;
}

/** Map a job to the AWX notification event it triggers. */
export function eventFor(job: JobResult): NotifyEvent {
  if (job.status === 'running' || job.status === 'pending') return 'started';
  return job.status === 'successful' ? 'success' : 'error';
}

/** Same shape as the controller's default message: "Job #12 'name' successful: url". */
export function defaultMessage(job: JobResult): string {
  return `Playbook Run #${job.id} '${job.name}' ${job.status}: ${job.playbook} (local AWX dev run)`;
}

/** Same field names as the controller's default webhook body. */
export function webhookBody(job: JobResult) {
  return {
    id: job.id,
    name: job.name,
    url: `local://awx-playbook-dev/jobs/${job.id}`,
    created_by: 'local',
    started: job.started,
    finished: job.finished ?? null,
    status: job.status,
    traceback: job.traceback ?? '',
    inventory: job.inventory,
    project: job.project,
    playbook: job.playbook,
    credential: job.credentials[0] ?? null,
    credentials: job.credentials,
    limit: job.limit,
    extra_vars: JSON.stringify(job.extraVars),
    execution_environment: job.image,
    job_type: job.jobType,
    hosts: job.hosts,
    artifacts: job.artifacts,
  };
}

export function hostTable(job: JobResult): string {
  const rows = Object.entries(job.hosts);
  if (!rows.length) return '(no host results)';
  const w = Math.max(4, ...rows.map(([h]) => h.length));
  const head = `${'HOST'.padEnd(w)}  ok  changed  unreachable  failed  skipped  rescued  ignored`;
  return [
    head,
    ...rows.map(
      ([h, s]) =>
        `${h.padEnd(w)}  ${String(s.ok).padStart(2)}  ${String(s.changed).padStart(7)}  ${String(s.dark).padStart(11)}  ${String(s.failures).padStart(6)}  ${String(s.skipped).padStart(7)}  ${String(s.rescued).padStart(7)}  ${String(s.ignored).padStart(7)}`
    ),
  ].join('\n');
}

/** Build per-host summary from the ansible-runner playbook_on_stats event data. */
export function summarizeStats(stats: Record<string, unknown> | undefined): Record<string, HostSummary> {
  const out: Record<string, HostSummary> = {};
  if (!stats) return out;
  const keys = ['ok', 'changed', 'failures', 'dark', 'skipped', 'rescued', 'ignored', 'processed'] as const;
  for (const k of keys) {
    const m = (stats[k] ?? {}) as Record<string, number | boolean>;
    for (const [host, n] of Object.entries(m)) {
      out[host] ??= { ok: 0, changed: 0, failures: 0, dark: 0, skipped: 0, rescued: 0, ignored: 0, processed: 0, failed: false };
      out[host][k] = typeof n === 'number' ? n : n ? 1 : 0;
    }
  }
  for (const h of Object.values(out)) h.failed = h.failures > 0 || h.dark > 0;
  return out;
}
