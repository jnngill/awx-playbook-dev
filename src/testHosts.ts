// Throwaway test hosts: containers that stand in for inventory hosts during a run and are deleted after it.
// .awxdev/test_hosts.yml says which hosts get one. The job logs in over SSH, as it would to a real host, but
// with a key made for that run, and its ssh refuses every other target. No vscode imports.
import * as crypto from 'crypto';
import * as net from 'net';
import { ChildProcess, spawn, spawnSync } from 'child_process';
import YAML from 'yaml';
import { BuildInput } from './jobBuilder';
import { CredentialMeta } from './credentialTypes';
import { execText } from './core';
import { AWXDEV_DIR } from './model';

export const TEST_HOSTS_FILE = `${AWXDEV_DIR}/test_hosts.yml`;

/** Short names for common base images. Any other image with dnf or apt works too. */
export const TEST_HOST_IMAGES: Record<string, string> = {
  'almalinux-9': 'quay.io/almalinuxorg/almalinux:9',
  'almalinux-10': 'quay.io/almalinuxorg/almalinux:10',
  'rockylinux-9': 'quay.io/rockylinux/rockylinux:9',
  'centos-stream-9': 'quay.io/centos/centos:stream9',
  'centos-stream-10': 'quay.io/centos/centos:stream10',
  'rhel-9': 'registry.access.redhat.com/ubi9/ubi:latest',
  'rhel-10': 'registry.access.redhat.com/ubi10/ubi:latest',
  'ubuntu-22.04': 'docker.io/library/ubuntu:22.04',
  'ubuntu-24.04': 'docker.io/library/ubuntu:24.04',
  'debian-12': 'docker.io/library/debian:12',
  'debian-13': 'docker.io/library/debian:13',
};
export const DEFAULT_TEST_IMAGE = 'almalinux-9';
/** More than this is almost certainly a group that covers production, not something to start on a laptop. */
export const MAX_TEST_HOSTS = 10;

export interface TestHostSpec {
  image: string;
  systemd: boolean;
  users: string[];
}

export const testHostsTemplate = (hosts: string[]) => `# Throwaway test hosts: containers that stand in for inventory hosts and are deleted after the run.
# Used by "AWX: Run Playbook on Test Hosts", by job templates with test_hosts: true, and by the
# preflight if preflight.yml has test_hosts: true. Other runs use the real hosts.
#
# Left: a host or group of the inventory. Right: an image, or a mapping:
#   web1:
#     image: ubuntu-24.04   # ${Object.keys(TEST_HOST_IMAGES).join(', ')},
#                           # or any image reference with dnf or apt
#     systemd: true         # false: only sshd runs, so services can't be managed
#     users: [deploy]       # more users to create; the credential's user always exists
hosts:${hosts.length ? '\n' + hosts.map(h => `  ${YAML.stringify(h).trim()}: ${DEFAULT_TEST_IMAGE}`).join('\n') : ' {}'}
`;

const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

export function parseTestHosts(text: string | undefined): { hosts: Record<string, TestHostSpec>; error?: string } {
  const hosts: Record<string, TestHostSpec> = {};
  try {
    const raw = (YAML.parse(text ?? '', { logLevel: 'error' }) ?? {}) as { hosts?: unknown };
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('must be a mapping with "hosts:"');
    const extra = Object.keys(raw).filter(k => k !== 'hosts');
    if (extra.length) throw new Error(`unknown field "${extra[0]}"; hosts go under "hosts:"`);
    if (raw.hosts !== undefined && raw.hosts !== null && (typeof raw.hosts !== 'object' || Array.isArray(raw.hosts))) throw new Error('hosts must be a mapping of host or group names');
    for (const [name, v] of Object.entries((raw.hosts ?? {}) as Record<string, unknown>)) {
      const o = (typeof v === 'string' ? { image: v } : v ?? {}) as Record<string, unknown>;
      if (typeof o !== 'object' || Array.isArray(o)) throw new Error(`${name}: use an image name or a mapping`);
      const unknown = Object.keys(o).find(k => !['image', 'systemd', 'users'].includes(k));
      if (unknown) throw new Error(`${name}: unknown field "${unknown}"`);
      const image = String(o.image ?? DEFAULT_TEST_IMAGE).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.\-/:@]*$/.test(image)) throw new Error(`${name}: "${image}" is not an image`);
      if (!TEST_HOST_IMAGES[image] && !/[/:@]/.test(image)) throw new Error(`${name}: unknown image "${image}". Use ${Object.keys(TEST_HOST_IMAGES).join(', ')}, or a full image reference`);
      if (o.systemd !== undefined && typeof o.systemd !== 'boolean') throw new Error(`${name}: systemd must be true or false`);
      if (o.users !== undefined && !Array.isArray(o.users)) throw new Error(`${name}: users must be a list`);
      const users = ((o.users as unknown[]) ?? []).map(String);
      const bad = users.find(u => !USER_RE.test(u));
      if (bad !== undefined) throw new Error(`${name}: "${bad}" is not a user name`);
      hosts[name] = { image, systemd: o.systemd !== false, users };
    }
    return { hosts };
  } catch (e) {
    return { hosts: {}, error: `test_hosts.yml: ${(e as Error).message.split('\n')[0]}` };
  }
}

// ---------------- which hosts ----------------

/** web[01:03].example.com -> web01..., as Ansible expands host ranges. */
export function expandRange(name: string): string[] {
  const m = name.match(/^(.*?)\[([0-9]+|[A-Za-z]):([0-9]+|[A-Za-z])(?::([0-9]+))?\](.*)$/);
  if (!m) return [name];
  const [, head, from, to, step, tail] = m;
  const by = Math.max(1, Number(step ?? 1));
  const mid: string[] = [];
  if (/^\d/.test(from)) for (let i = Number(from); i <= Number(to) && mid.length < 10000; i += by) mid.push(String(i).padStart(/^0/.test(from) ? from.length : 0, '0'));
  else for (let c = from.charCodeAt(0); c <= to.charCodeAt(0); c += by) mid.push(String.fromCharCode(c));
  return mid.flatMap(x => expandRange(tail).map(t => head + x + t));
}

interface InvHostInfo {
  name: string;
  vars: Record<string, unknown>;
  groups: string[];
}

/** Hosts of a YAML or JSON inventory, with the variables and groups the file gives them. */
export function inventoryHosts(text: string, fileName: string): { hosts: InvHostInfo[]; error?: string } {
  if (!/\.(ya?ml|json)$/i.test(fileName)) return { hosts: [], error: 'test hosts need a YAML inventory' };
  let top: unknown;
  try {
    top = YAML.parse(text, { logLevel: 'error' }) ?? {};
  } catch (e) {
    return { hosts: [], error: `the inventory is not valid YAML: ${(e as Error).message.split('\n')[0]}` };
  }
  if (typeof top !== 'object' || Array.isArray(top)) return { hosts: [], error: 'the inventory is not a mapping of groups' };
  if ('plugin' in (top as object)) return { hosts: [], error: 'test hosts do not work with an inventory plugin; they need an inventory that lists its hosts' };
  const found = new Map<string, InvHostInfo>();
  const walk = (name: string, g: unknown, vars: Record<string, unknown>, groups: string[]) => {
    const node = (g && typeof g === 'object' ? g : {}) as Record<string, Record<string, unknown> | null>;
    const mine = { ...vars, ...(node.vars ?? {}) };
    const path = [...groups, name];
    for (const [pattern, hv] of Object.entries(node.hosts ?? {}))
      for (const h of expandRange(pattern)) {
        const old = found.get(h);
        found.set(h, { name: h, vars: { ...(old?.vars ?? {}), ...mine, ...((hv as object) ?? {}) }, groups: [...new Set([...(old?.groups ?? []), ...path])] });
      }
    for (const [child, c] of Object.entries(node.children ?? {})) walk(child, c, mine, path);
  };
  for (const [name, g] of Object.entries(top as Record<string, unknown>)) walk(name, g, {}, name === 'all' ? [] : ['all']);
  return { hosts: [...found.values()] };
}

export interface StandIn extends TestHostSpec {
  name: string;
  /** Names that lead to this container on the test network: the inventory name and its real address. */
  aliases: string[];
}

export interface TestHostPlan {
  standIns: StandIn[];
  /** Hosts without a test host. They are taken out of the run. */
  leftOut: string[];
  error?: string;
}

const isLocal = (h: InvHostInfo) => h.vars.ansible_connection === 'local' || h.vars.ansible_connection === 'ansible.builtin.local' || (['localhost', '127.0.0.1', '::1'].includes(h.name) && !h.vars.ansible_connection && !h.vars.ansible_host);

const DNS_RE = /^[A-Za-z0-9_]([A-Za-z0-9_.-]*[A-Za-z0-9_])?$/;

export function planTestHosts(inventoryText: string, fileName: string, specs: Record<string, TestHostSpec>): TestHostPlan {
  const inv = inventoryHosts(inventoryText, fileName);
  if (inv.error) return { standIns: [], leftOut: [], error: inv.error };
  const standIns: StandIn[] = [];
  const leftOut: string[] = [];
  for (const h of inv.hosts) {
    // The host itself, else the first listed group it is in; "all" only if nothing else matches.
    const key = h.name in specs ? h.name : Object.keys(specs).find(k => k !== 'all' && h.groups.includes(k)) ?? ('all' in specs ? 'all' : undefined);
    if (isLocal(h) && key !== h.name) continue;
    if (!key) {
      leftOut.push(h.name);
      continue;
    }
    const aliases = [h.name, String(h.vars.ansible_host ?? h.vars.ansible_ssh_host ?? '')].filter(a => DNS_RE.test(a) && !net.isIP(a) && a !== 'localhost');
    standIns.push({ name: h.name, ...specs[key], aliases: [...new Set(aliases)] });
  }
  if (standIns.length > MAX_TEST_HOSTS) return { standIns: [], leftOut: [], error: `test_hosts.yml covers ${standIns.length} hosts of this inventory; at most ${MAX_TEST_HOSTS} test hosts can run at once` };
  return { standIns, leftOut };
}

/** Login names that plain text in the inventory and playbook asks for, so that they exist on the test hosts. */
export function usersIn(...texts: string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/^(?:[^#\n]*[\s{,])?["']?(?:ansible_user|ansible_ssh_user|remote_user)["']?\s*:\s*["']?([^\s"'#,}]+)/gm)) if (USER_RE.test(m[1])) out.add(m[1]);
  return [...out];
}

/** The job template's limit, without the hosts that have no test host. */
export function limitWithout(limit: string, leftOut: string[]): string {
  if (!leftOut.length) return limit;
  // Ansible splits on commas if there are any, else on colons. "localhost" keeps the implicit localhost in the run.
  const sep = limit.includes(',') ? ',' : ':';
  return [limit || `all${sep}localhost`, ...leftOut.map(h => `!${h}`)].join(sep);
}

/** What a machine credential gives a test host: who to log in as, never a password or the real key. */
export function withoutSecrets(m: CredentialMeta): CredentialMeta {
  const { username, become_method, become_username } = m.fields;
  return { ...m, fields: Object.fromEntries(Object.entries({ username, become_method, become_username }).filter(([, v]) => v)) as CredentialMeta['fields'] };
}

// ---------------- the job's side ----------------

/** An ECDSA key pair in formats every OpenSSH reads, also in FIPS mode. */
export function makeSshKey(): { privateKey: string; publicKey: string } {
  const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const field = (b: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length);
    return Buffer.concat([len, b]);
  };
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  const blob = Buffer.concat([field(Buffer.from('ecdsa-sha2-nistp256')), field(Buffer.from('nistp256')), field(point)]);
  return { privateKey: pair.privateKey.export({ type: 'sec1', format: 'pem' }).toString(), publicKey: `ecdsa-sha2-nistp256 ${blob.toString('base64')} awxdev-test-host` };
}

/**
 * Takes the place of ssh in the job. Names in host_vars, add_host or delegate_to could still lead to a real
 * host, so the final address is checked here, after ssh has resolved every option.
 */
export function sshGuard(addresses: string[]): string {
  return `#!/bin/bash
target=
while read -r key value; do
  [ "$key" = hostname ] && { target=$value; break; }
done < <(ssh -G "$@" 2>/dev/null </dev/null)
case "$target" in
  ''${addresses.map(a => `|${a}`).join('')}) exec ssh -o ProxyCommand=none "$@" ;;
esac
echo "Not a test host: $target. This run may only connect to test hosts (${TEST_HOSTS_FILE})." >&2
exit 255
`;
}

export interface TestHostSession {
  network?: string;
  hosts: { name: string; address: string; image: string }[];
  leftOut: string[];
  privateKey: string;
  /** Deletes the containers and their network. Safe to call twice. */
  remove: () => Promise<void>;
}

export interface TestHostJob {
  input: BuildInput;
  extraFiles: Record<string, string>;
  extraArgs: string[];
}

/** Point a job at the test hosts. */
export function useTestHosts(input: BuildInput, s: Pick<TestHostSession, 'network' | 'hosts' | 'leftOut' | 'privateKey'>, extraArgs: string[]): TestHostJob {
  const cmdline = input.injection.cmdline.includes('-u') ? input.injection.cmdline : ['-u', 'ansible', ...input.injection.cmdline];
  const hosts = Object.fromEntries(
    s.hosts.map(h => [
      h.name,
      { ansible_connection: 'ssh', ansible_host: h.address, ansible_ssh_host: h.address, ansible_port: 22, ansible_ssh_port: 22, ansible_ssh_common_args: '', ansible_ssh_extra_args: '' },
    ])
  );
  const args = s.network ? withoutNetwork(extraArgs) : extraArgs;
  return {
    input: {
      ...input,
      limit: limitWithout(input.limit, s.leftOut),
      hostKeyChecking: false, // the hosts are minutes old
      injection: { ...input.injection, cmdline, sshKey: s.privateKey, env: { ...input.injection.env, ANSIBLE_SSH_EXECUTABLE: '/runner/awxdev-ssh' } },
    },
    extraFiles: {
      'ssh-guard.sh': sshGuard(s.hosts.map(h => h.address)),
      // Read after the project's inventory file, so these values win for the same host.
      ...(s.hosts.length ? { 'inventory/zz_awxdev_test_hosts.yml': YAML.stringify({ all: { hosts } }) } : {}),
    },
    extraArgs: s.network ? [...args, `--network=${s.network}`] : args,
  };
}

/** container.extraArgs without --network: the job has to be on the test hosts' network. */
export function withoutNetwork(args: string[]): string[] {
  return args.filter((a, i) => !/^--net(work)?(=|$)/.test(a) && !/^--net(work)?$/.test(args[i - 1] ?? ''));
}

// ---------------- containers ----------------

export const TEST_HOST_CONTAINERFILE = `ARG BASE
FROM \${BASE}
LABEL awxdev.test-host-image=1
USER root
RUN set -e; \\
  if command -v dnf >/dev/null 2>&1; then \\
    dnf -y install systemd openssh-server openssh-clients sudo python3 iproute hostname procps-ng; dnf clean all; \\
  elif command -v apt-get >/dev/null 2>&1; then \\
    export DEBIAN_FRONTEND=noninteractive; apt-get update; \\
    apt-get install -y --no-install-recommends systemd systemd-sysv dbus openssh-server sudo python3 python3-apt iproute2 hostname procps ca-certificates; \\
    rm -rf /var/lib/apt/lists/*; \\
  else echo "A test host image needs dnf or apt"; exit 1; fi; \\
  sed -i 's/^\\(session.*\\)required\\(.*pam_loginuid.so\\)/\\1optional\\2/' /etc/pam.d/sshd; \\
  systemctl enable sshd 2>/dev/null || systemctl enable ssh
ENTRYPOINT []
CMD ["/sbin/init"]
`;

export function testHostImageTag(base: string): string {
  return `localhost/awxdev-test-host:${crypto.createHash('sha256').update(`${base}\n${TEST_HOST_CONTAINERFILE}`).digest('hex').slice(0, 16)}`;
}

/** Runs in the new container: users with the run's key and sudo, then waits until they can log in. */
export function setupScript(users: string[], publicKey: string, systemd: boolean): string {
  return `set -e
for u in ${users.join(' ')}; do
  id "$u" >/dev/null 2>&1 || useradd -m -s /bin/bash "$u"
  [ "$u" = root ] || { usermod -p '*' "$u"; echo "$u ALL=(ALL:ALL) NOPASSWD: ALL" >> /etc/sudoers.d/awxdev; }
  home=$(getent passwd "$u" | cut -d: -f6)
  mkdir -p "$home/.ssh"
  echo '${publicKey}' >> "$home/.ssh/authorized_keys"
  chmod 700 "$home/.ssh"; chmod 600 "$home/.ssh/authorized_keys"
  chown -R "$u:$(id -g "$u")" "$home/.ssh"
done
[ ! -f /etc/sudoers.d/awxdev ] || chmod 440 /etc/sudoers.d/awxdev
i=0
until ${systemd ? 'systemctl is-active --quiet systemd-user-sessions && ' : ''}ss -ltn | grep -q ':22 '; do
  i=$((i+1)); [ $i -lt 120 ] || { echo "sshd did not start"; exit 1; }
  sleep 0.5
done
# Ansible leaves a container's "/" out of ansible_facts.mounts, because its device is not a path. Disk space
# checks are common, so give it one. After booting, because systemd puts the link back.
rm -f /etc/mtab; sed 's#^[^/ ][^ ]* / #/dev/root / #' /proc/self/mounts > /etc/mtab
`;
}

interface Running {
  engine: string;
  containers: string[];
  network?: string;
}
const active = new Set<Running>();
let counter = 0;

/** For a process that is about to exit. */
export function removeTestHostsNow() {
  for (const r of active) {
    if (r.containers.length) spawnSync(r.engine, ['rm', '-f', ...r.containers], { windowsHide: true, timeout: 20000 });
    if (r.network) spawnSync(r.engine, ['network', 'rm', r.network], { windowsHide: true, timeout: 10000 });
  }
  active.clear();
}

const NAME_RE = /^awxdev-th-(\d+)-/;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Names left by a VS Code or preflight that ended without cleaning up. */
export function leftovers(names: string[], isAlive: (pid: number) => boolean = alive): string[] {
  return names.filter(n => NAME_RE.test(n) && !isAlive(Number(n.match(NAME_RE)![1])));
}

async function removeLeftovers(engine: string) {
  const list = async (args: string[]) => leftovers((await execText(engine, args)).split('\n').map(l => l.trim()));
  try {
    const containers = await list(['ps', '-a', '--filter', 'name=awxdev-th-', '--format', '{{.Names}}']);
    if (containers.length) await execText(engine, ['rm', '-f', ...containers], undefined, 60000);
    for (const n of await list(['network', 'ls', '--filter', 'name=awxdev-th-', '--format', '{{.Name}}'])) await execText(engine, ['network', 'rm', n]);
  } catch {
    /* tried again next time */
  }
}

export interface StartOptions {
  engine: string;
  plan: TestHostPlan;
  users: string[];
  pull: 'missing' | 'always' | 'never';
  onOutput: (text: string) => void;
  /** Leave out the output of image builds; errors still show its end. */
  quiet?: boolean;
  onSpawn?: (proc: ChildProcess) => void;
  isCanceled?: () => boolean;
}

/** Build the images if needed, start the containers and wait until SSH logins work. */
export async function startTestHosts(o: StartOptions): Promise<TestHostSession> {
  const { engine, plan } = o;
  const { privateKey, publicKey } = makeSshKey();
  const run: Running = { engine, containers: [] };
  const remove = async () => {
    if (!active.delete(run)) return;
    try {
      if (run.containers.length) await execText(engine, ['rm', '-f', ...run.containers], undefined, 60000);
      if (run.network) await execText(engine, ['network', 'rm', run.network]);
    } catch (e) {
      o.onOutput(`Could not remove the test hosts: ${(e as Error).message}\n`);
    }
  };
  const check = () => {
    if (o.isCanceled?.()) throw new Error('canceled');
  };
  const exec = (args: string[], stdin: string, show: boolean) =>
    new Promise<void>((resolve, reject) => {
      const proc = spawn(engine, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      o.onSpawn?.(proc);
      let tail = '';
      const take = (d: Buffer) => {
        tail = (tail + d.toString('utf8')).slice(-1500);
        if (show) o.onOutput(d.toString('utf8'));
      };
      proc.stdout.on('data', take);
      proc.stderr.on('data', take);
      proc.stdin.on('error', () => undefined);
      proc.stdin.end(stdin);
      proc.on('error', reject);
      proc.on('close', code => (code === 0 ? resolve() : reject(new Error(tail.trim().split('\n').slice(-4).join('\n') || `${engine} ${args[0]} failed (exit ${code})`))));
    });

  const session: TestHostSession = { hosts: [], leftOut: plan.leftOut, privateKey, remove };
  if (!plan.standIns.length) return session;
  await removeLeftovers(engine);
  active.add(run);
  try {
    for (const image of new Set(plan.standIns.map(s => s.image))) {
      check();
      const base = TEST_HOST_IMAGES[image] ?? image;
      const tag = testHostImageTag(base);
      if (o.pull !== 'always' && (await execText(engine, ['image', 'inspect', '--format', '{{.Id}}', tag]).catch(() => ''))) continue;
      o.onOutput(`Building the test host image for ${image} (only the first time)\n`);
      await exec(['build', '-t', tag, '--build-arg', `BASE=${base}`, ...(o.pull === 'always' ? ['--pull'] : []), '-'], TEST_HOST_CONTAINERFILE, !o.quiet);
    }
    check();
    const id = `awxdev-th-${process.pid}-${++counter}`;
    await execText(engine, ['network', 'create', id]);
    run.network = session.network = id;
    for (const [i, s] of plan.standIns.entries()) {
      check();
      const name = `${id}-${i + 1}`;
      // Docker has no --systemd; there, systemd needs a privileged container.
      const systemd = !s.systemd ? [] : engine === 'podman' ? ['--systemd=always'] : ['--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock'];
      run.containers.push(name);
      const hostname = s.aliases[0]?.slice(0, 63) ?? `test-host-${i + 1}`;
      await execText(
        engine,
        [
          'run', '-d', '--name', name, '--hostname', hostname, '--network', id, ...s.aliases.flatMap(a => ['--network-alias', a]), '--stop-timeout', '1', ...systemd,
          testHostImageTag(TEST_HOST_IMAGES[s.image] ?? s.image),
          ...(s.systemd ? [] : ['sh', '-c', 'mkdir -p /run/sshd && ssh-keygen -A && exec /usr/sbin/sshd -D -e']),
        ],
        undefined,
        120000
      );
    }
    for (const [i, s] of plan.standIns.entries()) {
      check();
      const name = run.containers[i];
      try {
        await exec(['exec', '-i', name, 'sh', '-s'], setupScript([...new Set(['root', ...o.users, ...s.users])], publicKey, s.systemd), false);
      } catch (e) {
        throw new Error(`${s.name}: ${(e as Error).message}`);
      }
      const address = (await execText(engine, ['inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', name])).trim();
      if (!net.isIP(address)) throw new Error(`${s.name}: the test host got no address`);
      session.hosts.push({ name: s.name, address, image: s.image });
    }
    check();
    return session;
  } catch (e) {
    await remove();
    throw o.isCanceled?.() ? new Error('canceled') : e;
  }
}

/** Delete the built images, so that the next run builds them from current base images. */
export async function removeTestHostImages(engine: string): Promise<number> {
  const ids = [...new Set((await execText(engine, ['images', '-q', '--filter', 'label=awxdev.test-host-image=1'])).split('\n').map(l => l.trim()).filter(Boolean))];
  if (ids.length) await execText(engine, ['rmi', '-f', ...ids], undefined, 120000);
  return ids.length;
}

/** The plan for a run, or why there can't be one. `text` is the content of test_hosts.yml. */
export function testHostPlan(text: string | undefined, inventoryText: string, fileName: string): TestHostPlan {
  if (text === undefined) return { standIns: [], leftOut: [], error: `${TEST_HOSTS_FILE} does not exist. Create it with "AWX: Configure Test Hosts"` };
  const { hosts, error } = parseTestHosts(text);
  return error ? { standIns: [], leftOut: [], error } : planTestHosts(inventoryText, fileName, hosts);
}

/** Who has to exist on the test hosts for this job. */
export function usersFor(input: BuildInput, playbookText: string): string[] {
  const i = input.injection.cmdline.indexOf('-u');
  const login = i >= 0 ? input.injection.cmdline[i + 1] : 'ansible';
  return [...new Set([...(USER_RE.test(login) ? [login] : []), ...usersIn(input.inventoryText, playbookText)])];
}

/** Every host and group in some inventory files; undefined when one of them can't be read as a list of hosts. */
export function namesOf(files: string[], read: (file: string) => string | undefined): string[] | undefined {
  const out = new Set<string>(['all']);
  for (const f of new Set(files)) {
    const inv = inventoryHosts(read(f) ?? '', f);
    if (inv.error) return undefined;
    for (const h of inv.hosts) for (const n of [h.name, ...h.groups]) out.add(n);
  }
  return [...out];
}
