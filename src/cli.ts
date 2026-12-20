// awxdev-preflight: "ready to push" checks from a terminal, CI, or the git pre-push hook.
//   node awxdev-preflight.js [--project DIR] [--source head|tracked|workspace] [--rev REV]
//                            [--image IMAGE] [--default-image IMAGE] [--engine podman|docker]
//                            [--no-idempotence] [--improve changed|all|off] [--strict] [--json] [--hook]
// Exit code 0 = no check failed (with --strict also: every playbook ran), 1 = not ready, 2 = usage / setup error.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { detectEngineHeadless, execText, ProjectSource } from './core';
import { PreflightReport, parsePreflightConfig, reportSummary, runPreflight } from './preflight';
import { AWXDEV_DIR } from './model';
import { removeTestHostsNow } from './testHosts';

for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(s, () => {
    removeTestHostsNow();
    process.exit(130);
  });

const DEFAULT_IMAGE = 'quay.io/ansible/awx-ee:latest';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise(resolve => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => (data += c));
    process.stdin.on('end', () => resolve(data));
    setTimeout(() => resolve(data), 2000);
  });
}

async function main(): Promise<number> {
  if (flag('help') || flag('h')) {
    console.log('awxdev-preflight [--project DIR] [--source head|tracked|workspace] [--rev REV] [--image IMAGE] [--default-image IMAGE] [--engine podman|docker] [--no-idempotence] [--improve changed|all|off] [--strict] [--json] [--hook]\nExit 0 = no check failed (with --strict also: every playbook ran), 1 = not ready, 2 = setup error. AWXDEV_SKIP_PREFLIGHT=1 skips.');
    return 0;
  }
  if (process.env.AWXDEV_SKIP_PREFLIGHT === '1') {
    console.log('awxdev preflight skipped (AWXDEV_SKIP_PREFLIGHT=1)');
    return 0;
  }
  const json = flag('json');
  const log = (s: string) => {
    if (!json) process.stdout.write(process.stdout.isTTY || process.env.FORCE_COLOR ? s : s.replace(/\x1b\[[0-9;]*m/g, ''));
  };
  let root = path.resolve(arg('project') ?? process.cwd());
  if (!fs.existsSync(path.join(root, AWXDEV_DIR))) {
    // From the repository top (the hook), look for the AWX project folder(s) inside it.
    const found = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && fs.existsSync(path.join(root, d.name, AWXDEV_DIR)));
    if (found.length === 1) root = path.join(root, found[0].name);
    else if (flag('hook')) return 0; // not an AWX project: nothing to check
  }

  const cfgText = fs.existsSync(path.join(root, AWXDEV_DIR, 'preflight.yml')) ? fs.readFileSync(path.join(root, AWXDEV_DIR, 'preflight.yml'), 'utf8') : undefined;
  const { config, error } = parsePreflightConfig(cfgText);
  if (error) {
    console.error(error);
    return 2;
  }
  if (arg('source')) config.source = arg('source') as ProjectSource;
  if (flag('no-idempotence')) config.idempotence = [];
  const improve = arg('improve');
  if (improve !== undefined) {
    if (!['changed', 'all', 'off'].includes(improve)) {
      console.error('--improve must be changed, all or off');
      return 2;
    }
    config.improve = improve as typeof config.improve;
  }
  if (flag('strict')) config.strict = true;

  // Job templates name their own EE; --image overrides them all, --default-image is for those that name none.
  const forceImage = arg('image') || undefined;
  const image = forceImage || arg('default-image') || process.env.AWXDEV_EE_IMAGE || DEFAULT_IMAGE;
  const engine = arg('engine') ?? (await detectEngineHeadless());

  // In the pre-push hook git passes "<local ref> <local sha> <remote ref> <remote sha>" lines: check each pushed commit.
  let revs: (string | undefined)[] = [arg('rev')];
  const remoteShas = new Map<string, string>();
  if (flag('hook')) {
    const lines = (await readStdin()).split('\n').map(l => l.trim().split(/\s+/)).filter(p => p.length >= 4);
    for (const p of lines) if (!remoteShas.has(p[1])) remoteShas.set(p[1], p[3]);
    const shas = [...new Set(lines.map(p => p[1]).filter(s => !/^0+$/.test(s)))];
    if (lines.length && !shas.length) return 0; // only branch deletions
    if (shas.length) revs = shas;
    config.source = 'head';
  }

  const key = crypto.createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 12);
  const base = path.join(os.homedir(), '.awxdev', 'preflight', key);
  let allOk = true;
  const reports: PreflightReport[] = [];
  for (const rev of revs) {
    let label = config.source === 'head' ? rev ?? 'HEAD' : config.source;
    if (config.source === 'head') {
      try {
        label = (await execText('git', ['log', '-1', '--format=%h %s', rev ?? 'HEAD'], root)).trim();
      } catch {
        /* reported by the git check */
      }
    }
    log(`\n\x1b[1mAWX preflight\x1b[0m  ${path.basename(root)}  ·  ${label}  ·  ${forceImage ? '' : 'default '}EE ${image}${engine ? ` (${engine})` : ''}\n\n`);
    const report = await runPreflight(
      {
        root,
        engine,
        image,
        forceImage,
        cacheDir: path.join(base, 'cache'),
        workDir: path.join(base, 'work'),
        container: { pull: 'missing', selinuxRelabel: process.env.AWXDEV_SELINUX === '1', extraArgs: (process.env.AWXDEV_CONTAINER_ARGS ?? '').split(' ').filter(Boolean) },
        rev,
        remote: arg('remote') || undefined,
        remoteSha: rev && remoteShas.get(rev),
        hostKeyChecking: false,
        userName: os.userInfo().username,
        getSecrets: async () => undefined,
        log,
      },
      config
    );
    reports.push(report);
    allOk &&= report.ok;
    log(`\n\x1b[1m${!report.ok ? '\x1b[31m' : report.complete ? '\x1b[32m' : '\x1b[33m'}${reportSummary(report)}\x1b[0m\n`);
  }
  if (json) console.log(JSON.stringify(reports.length === 1 ? reports[0] : reports, null, 2));
  if (allOk && flag('hook') && reports.some(r => r.suggestions.length)) log('\nThe suggestions do not block the push.\n');
  if (!allOk && flag('hook')) log('\nPush blocked by the AWX preflight. Fix the problems above, or push anyway with: git push --no-verify\n');
  return allOk ? 0 : 1;
}

main().then(
  code => process.exit(code),
  err => {
    console.error(`awxdev preflight failed: ${(err as Error).stack ?? err}`);
    process.exit(2);
  }
);
