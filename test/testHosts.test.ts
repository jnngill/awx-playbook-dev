import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import YAML from 'yaml';
import { checkConfig, configKind } from '../src/configCheck';
import { emptyInjection, injectCredential } from '../src/credentialTypes';
import { BuildInput, buildPrivateDir } from '../src/jobBuilder';
import { parsePreflightConfig } from '../src/preflight';
import { expandRange, inventoryHosts, leftovers, limitWithout, makeSshKey, namesOf, parseTestHosts, planTestHosts, sshGuard, testHostPlan, testHostsTemplate, useTestHosts, usersFor, withoutNetwork, withoutSecrets } from '../src/testHosts';

const INV = `all:
  vars: { ansible_user: deploy }
  hosts:
    localhost: { ansible_connection: local }
    bastion: { ansible_host: 192.0.2.1 }
  children:
    web:
      hosts:
        web[01:02].example.com: {}
    db:
      hosts:
        db1: { ansible_host: db1.internal.example.com, ansible_port: 2222 }
    api:
      vars: { ansible_connection: local }
      hosts: { gateway: {} }
`;

test('test hosts: the file is read with short and long forms, and mistakes are named', () => {
  const { hosts, error } = parseTestHosts('hosts:\n  web: ubuntu-24.04\n  db1:\n    image: registry.example.com/x/y:1\n    systemd: false\n    users: [app]\n  any:\n');
  assert.equal(error, undefined);
  assert.deepEqual(hosts.web, { image: 'ubuntu-24.04', systemd: true, users: [] });
  assert.deepEqual(hosts.db1, { image: 'registry.example.com/x/y:1', systemd: false, users: ['app'] });
  assert.equal(hosts.any.image, 'almalinux-9');
  for (const [text, want] of [
    ['hosts: { a: windows }', /a: unknown image "windows"/],
    ['hosts: { a: { image: ubuntu-24.04, user: x } }', /a: unknown field "user"/],
    ['hosts: { a: { users: ["x; rm -rf /"] } }', /not a user name/],
    ['hosts: { a: "--privileged" }', /not an image/],
    ['web: almalinux-9', /unknown field "web"/],
    ['hosts: [a]', /mapping/],
  ] as const) assert.match(parseTestHosts(text).error ?? '', want);
  assert.deepEqual(Object.keys(parseTestHosts(testHostsTemplate(['db1', '10.0.0.1'])).hosts), ['db1', '10.0.0.1']);
  assert.deepEqual(parseTestHosts(testHostsTemplate([])), { hosts: {} });
});

test('test hosts: ranges expand as in Ansible', () => {
  assert.deepEqual(expandRange('w[08:10]'), ['w08', 'w09', 'w10']);
  assert.deepEqual(expandRange('w[1:5:2]-[a:b]'), ['w1-a', 'w1-b', 'w3-a', 'w3-b', 'w5-a', 'w5-b']);
  assert.deepEqual(expandRange('plain'), ['plain']);
});

test('test hosts: hosts and groups get containers, everything else is left out except local connections', () => {
  const plan = planTestHosts(INV, 'hosts.yml', parseTestHosts('hosts: { web: ubuntu-24.04, db1: almalinux-9 }').hosts);
  assert.deepEqual(plan.standIns.map(s => [s.name, s.image]), [['web01.example.com', 'ubuntu-24.04'], ['web02.example.com', 'ubuntu-24.04'], ['db1', 'almalinux-9']]);
  assert.deepEqual(plan.standIns[2].aliases, ['db1', 'db1.internal.example.com']);
  assert.deepEqual(plan.leftOut, ['bastion']);
  const all = planTestHosts(INV, 'hosts.yml', parseTestHosts('hosts: { all: debian-12, db1: almalinux-9 }').hosts);
  assert.deepEqual(all.leftOut, []);
  assert.deepEqual(all.standIns.map(s => s.name), ['bastion', 'web01.example.com', 'web02.example.com', 'db1']);
  assert.equal(all.standIns[3].image, 'almalinux-9');
  assert.match(planTestHosts('all: { hosts: { "n[1:500]": {} } }', 'hosts.yml', parseTestHosts('hosts: { all: debian-12 }').hosts).error!, /covers 500 hosts/);
  assert.match(inventoryHosts('[web]\na\n', 'hosts').error!, /YAML/);
  assert.match(inventoryHosts('plugin: amazon.aws.aws_ec2\n', 'hosts.yml').error!, /plugin/);
  assert.match(testHostPlan(undefined, INV, 'hosts.yml').error!, /does not exist/);
  assert.deepEqual(namesOf(['a.yml'], () => INV)!.sort(), ['all', 'api', 'bastion', 'db', 'db1', 'gateway', 'localhost', 'web', 'web01.example.com', 'web02.example.com']);
});

test('test hosts: the limit drops hosts without a container and keeps the template limit', () => {
  assert.equal(limitWithout('web', []), 'web');
  assert.equal(limitWithout('', ['a', 'b']), 'all:localhost:!a:!b');
  assert.equal(limitWithout('web:db', ['a']), 'web:db:!a');
  assert.equal(limitWithout('web,db', ['a']), 'web,db,!a');
});

function job(): BuildInput {
  const injection = emptyInjection();
  injectCredential(withoutSecrets({ name: 'm', type: 'machine', fields: { username: 'jo', ssh_key_file: '~/.ssh/id', password: 'hunter22', become_method: 'sudo' } } as never), {}, injection);
  return {
    jobId: 1, jobName: 't', playbook: 'a.yml', projectName: 'p', projectRevision: '', inventoryText: INV, inventoryFileName: 'hosts.yml', image: 'ee', jobType: 'run', limit: '', verbosity: 0, forks: 0,
    jobTags: '', skipTags: '', diffMode: false, timeout: 0, extraVars: {}, injection, credentialNames: ['m'], userName: 'u', hostKeyChecking: true, installRequirements: true, forceRequirements: false, launchType: 'manual',
  };
}

test('test hosts: the job gets the container addresses and a new key, never the credential secrets', () => {
  const session = { network: 'net1', hosts: [{ name: 'db1', address: '10.89.0.2', image: 'almalinux-9' }], leftOut: ['bastion'], privateKey: 'KEY\n' };
  const input = job();
  const t = useTestHosts(input, session, ['--network=host', '--net', 'x', '--dns=1.1.1.1']);
  const files = { ...buildPrivateDir(t.input), ...t.extraFiles };
  assert.equal(files['env/ssh_key'], 'KEY\n');
  assert.equal(files['env/cmdline'], "-u jo --become-method sudo --limit 'all:localhost:!bastion'");
  assert.doesNotMatch(JSON.stringify(files), /hunter22|\.ssh\/id/);
  assert.equal(JSON.parse(files['env/envvars']).ANSIBLE_SSH_EXECUTABLE, '/runner/awxdev-ssh');
  assert.equal(JSON.parse(files['env/envvars']).ANSIBLE_HOST_KEY_CHECKING, 'False');
  const over = YAML.parse(files['inventory/zz_awxdev_test_hosts.yml']).all.hosts.db1;
  assert.equal(over.ansible_host, '10.89.0.2');
  assert.equal(over.ansible_port, 22);
  assert.deepEqual(t.extraArgs, ['--dns=1.1.1.1', '--network=net1']);
  assert.equal(input.injection.sshKey, undefined, 'the original job is not changed');
  assert.deepEqual(withoutNetwork(['--network', 'host', '-e', 'A=1']), ['-e', 'A=1']);
  assert.deepEqual(usersFor(input, '- hosts: web\n  remote_user: root\n  vars: { x: 1 }\n- hosts: db\n  remote_user: "{{ who }}"\n'), ['jo', 'deploy', 'root']);
});

test('test hosts: the key pair is valid OpenSSH', t => {
  const { privateKey, publicKey } = makeSshKey();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-key-'));
  const file = path.join(dir, 'k');
  fs.writeFileSync(file, privateKey, { mode: 0o600 });
  const r = spawnSync('ssh-keygen', ['-y', '-f', file], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  if (r.error) return t.skip('no ssh-keygen here');
  assert.equal(r.stdout.trim().split(' ')[1], publicKey.split(' ')[1], r.stderr);
});

test('test hosts: ssh connects to test hosts only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-guard-'));
  fs.writeFileSync(path.join(dir, 'guard.sh'), sshGuard(['10.89.0.2', '10.89.0.3']).replace('exec ssh', 'echo CONNECT ssh').replace('#!/bin/bash', 'ssh() { [ "$1" = -G ] && [ $# -gt 1 ] && { echo "user x"; echo "hostname ${@: -1}"; }; }'));
  const run = (...args: string[]) => spawnSync('bash', ['guard.sh', ...args], { cwd: dir, encoding: 'utf8' });
  assert.match(run('-o', 'ProxyCommand=ssh bastion', '10.89.0.3').stdout, /CONNECT ssh -o ProxyCommand=none -o ProxyCommand=ssh bastion 10\.89\.0\.3/);
  const no = run('db1.internal.example.com');
  assert.equal(no.status, 255);
  assert.match(no.stderr, /Not a test host: db1\.internal/);
  assert.equal(run('10.89.0.20').status, 255);
  assert.match(run().stdout, /CONNECT/); // "ssh -V" and the like have no target
  execFileSync('bash', ['-n', 'guard.sh'], { cwd: dir });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('test hosts: leftovers of ended processes are found, others are not touched', () => {
  assert.deepEqual(leftovers(['awxdev-th-10-1-1', 'awxdev-th-20-1', 'awxdev-job-1-10', 'mine', ''], pid => pid === 20), ['awxdev-th-10-1-1']);
});

test('test hosts: config checks', () => {
  assert.equal(configKind('/p/.awxdev/test_hosts.yml'), 'test_hosts');
  const ctx = { credentialNames: [], notifierNames: [], surveyExists: false, inventoryNames: ['web'], exists: () => false };
  assert.match(checkConfig('test_hosts', 'hosts:\n  web: ubuntu-24.04\n  wbe: ubuntu-24.04\n', ctx)[0].message, /"wbe"/);
  const bad = checkConfig('test_hosts', 'hosts:\n  web: ubunut\n', ctx)[0];
  assert.deepEqual([bad.severity, bad.line], ['error', 1]);
  assert.match(checkConfig('job_template', 'test_hosts: true\n', ctx)[0].message, /does not exist/);
  assert.match(checkConfig('preflight', 'test_hosts: true\nidempotence: [a.yml]\n', { ...ctx, exists: () => true }).map(p => p.message).join(), /^$/);
  assert.match(checkConfig('preflight', 'idempotence: [a.yml]\n', ctx)[0].message, /changes those hosts/);
  assert.equal(parsePreflightConfig('test_hosts: true').config.test_hosts, true);
  assert.match(parsePreflightConfig('test_hosts: maybe').error!, /true or false/);
});
