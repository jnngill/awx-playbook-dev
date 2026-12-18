import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as M from '../src/inventoryModel';
import { emptyInjection, injectCredential, validateCombination, CredentialMeta } from '../src/credentialTypes';
import { BuildInput, buildCmdline, buildContainerArgs, buildPrivateDir, maskSecrets, shq, ENTRY_SH } from '../src/jobBuilder';
import { lintText, isPlaybookText, parseGalaxyList, parseRequirementCollections } from '../src/lint';
import { summarizeStats, webhookBody, eventFor, JobResult } from '../src/jobTypes';

test('inventory: add group, host, vars, keep comments, remove', () => {
  const doc = M.parseInventory(M.EMPTY_INVENTORY);
  M.addGroup(doc, ['all'], 'web');
  M.addHost(doc, ['all', 'children', 'web'], 'web1', { ansible_host: '10.0.0.1' });
  M.setVar(doc, { kind: 'group', name: 'web', path: ['all', 'children', 'web'] }, 'http_port', 8080);
  M.setVar(doc, { kind: 'host', name: 'web1', path: ['all', 'children', 'web', 'hosts', 'web1'] }, 'ansible_port', 2222);
  const text = doc.toString();
  assert.match(text, /# Simple inventory/);
  const again = M.parseInventory(text);
  assert.deepEqual(M.allHosts(again), ['web1']);
  assert.deepEqual(M.allGroups(again), ['all', 'web']);
  assert.equal(again.getIn(['all', 'children', 'web', 'vars', 'http_port']), 8080);
  assert.equal(again.getIn(['all', 'children', 'web', 'hosts', 'web1', 'ansible_port']), 2222);
  assert.throws(() => M.addHost(again, ['all', 'children', 'web'], 'web1'));
  M.removeNode(again, { kind: 'host', name: 'web1', path: ['all', 'children', 'web', 'hosts', 'web1'] });
  assert.deepEqual(M.allHosts(again), []);
  assert.throws(() => M.removeNode(again, { kind: 'group', name: 'all', path: ['all'] }));
});

test('inventory: null "hosts:" is upgraded to a map; key=value parses YAML', () => {
  const doc = M.parseInventory('all:\n  children:\n    db:\n      hosts:\n');
  M.addHost(doc, ['all', 'children', 'db'], 'db1');
  assert.deepEqual(M.allHosts(doc), ['db1']);
  assert.deepEqual(M.parseKeyValue('ports=[1, 2]'), { key: 'ports', value: [1, 2] });
  assert.deepEqual(M.parseKeyValue('flag=true'), { key: 'flag', value: true });
  assert.throws(() => M.parseKeyValue('1bad=x'));
  assert.equal(M.validateGroupName('all') !== undefined, true);
});

const machine: CredentialMeta = { name: 'm', type: 'machine', fields: { username: 'deploy', become_method: 'sudo', become_username: '' } };

test('credentials: machine + vault injected like the controller (cmdline + pexpect passwords)', () => {
  const inj = emptyInjection();
  injectCredential(machine, { password: 'sshpw', become_password: 'bpw', ssh_key_data: '-----BEGIN OPENSSH PRIVATE KEY-----\r\nabc\r\n-----END OPENSSH PRIVATE KEY-----' }, inj);
  injectCredential({ name: 'v', type: 'vault', fields: { vault_id: 'prod' } }, { vault_password: 'vpw' }, inj);
  assert.deepEqual(inj.cmdline, ['-u', 'deploy', '--ask-pass', '--become-method', 'sudo', '--ask-become-pass', '--vault-id', 'prod@prompt']);
  assert.equal(inj.passwords['^SSH [pP]assword:\\s*?$'], 'sshpw');
  assert.equal(inj.passwords['^BECOME [pP]assword.*:\\s*?$'], 'bpw');
  assert.equal(inj.passwords['^Vault password \\(prod\\):\\s*?$'], 'vpw');
  assert.ok(new RegExp(Object.keys(inj.passwords).find(k => k.includes('prod'))!).test('Vault password (prod): '));
  assert.ok(!inj.sshKey!.includes('\r'));
  assert.ok(inj.sshKey!.endsWith('\n'));
});

test('credentials: cloud, platform, custom and galaxy', () => {
  const inj = emptyInjection();
  injectCredential({ name: 'a', type: 'aws', fields: { username: 'AK' } }, { password: 'SK' }, inj);
  injectCredential({ name: 'c', type: 'controller', fields: { host: 'https://aap', username: 'admin', verify_ssl: 'false' } }, { password: 'p' }, inj);
  injectCredential(
    { name: 'k8s', type: 'custom', fields: { NS: 'dev' }, entries: [{ inject: 'env', name: 'NS', secret: false }, { inject: 'extra_var', name: 'api_token', secret: true }, { inject: 'file', name: 'K8S_AUTH_KUBECONFIG', secret: true }] },
    { api_token: 't0k', K8S_AUTH_KUBECONFIG: 'apiVersion: v1' },
    inj
  );
  injectCredential({ name: 'hub', type: 'galaxy', fields: { url: 'https://hub/api/' } }, { token: 'gt' }, inj);
  assert.equal(inj.env.AWS_SECRET_ACCESS_KEY, 'SK');
  assert.equal(inj.env.CONTROLLER_HOST, 'https://aap');
  assert.equal(inj.env.AAP_HOSTNAME, 'https://aap');
  assert.equal(inj.env.AAP_VALIDATE_CERTS, 'false');
  assert.equal(inj.env.NS, 'dev');
  assert.equal(inj.extraVars.api_token, 't0k');
  assert.match(inj.env.K8S_AUTH_KUBECONFIG, /^\/runner\/env\/cred_file_k8s_0$/);
  assert.equal(inj.files.cred_file_k8s_0, 'apiVersion: v1');
  assert.deepEqual(inj.galaxyServers, [{ url: 'https://hub/api/', authUrl: undefined, token: 'gt' }]);
});

test('credentials: controller combination rules', () => {
  assert.equal(validateCombination([machine, { ...machine, name: 'm2' }]).length, 1);
  assert.equal(validateCombination([{ name: 'a', type: 'vault', fields: { vault_id: 'x' } }, { name: 'b', type: 'vault', fields: { vault_id: 'y' } }]).length, 0);
  assert.equal(validateCombination([{ name: 'a', type: 'vault', fields: {} }, { name: 'b', type: 'vault', fields: {} }]).length, 1);
});

function input(over: Partial<BuildInput> = {}): BuildInput {
  return {
    jobId: 7, jobName: 'JT', playbook: 'site.yml', projectName: 'p', projectRevision: 'abc', inventoryText: 'all: {}\n', inventoryFileName: 'hosts.yml',
    image: 'quay.io/ansible/awx-ee:latest', jobType: 'check', limit: 'web', verbosity: 2, forks: 0, jobTags: 'a,b', skipTags: '', diffMode: true, timeout: 60,
    extraVars: { env: 'dev', awx_job_id: 999 }, injection: emptyInjection(), credentialNames: [], userName: 'me', hostKeyChecking: false,
    installRequirements: true, forceRequirements: false, launchType: 'manual', ...over,
  };
}

test('job builder: runner private data dir', () => {
  const i = input();
  injectCredential(machine, { password: "it's secret" }, i.injection);
  const files = buildPrivateDir(i);
  const extra = JSON.parse(files['env/extravars']);
  assert.equal(extra.awx_job_template_name, 'JT');
  assert.equal(extra.tower_job_id, 7);
  assert.equal(extra.awx_job_id, 999, 'job template extra_vars win, as on the controller');
  assert.equal(extra.env, 'dev');
  const env = JSON.parse(files['env/envvars']);
  assert.match(env.ANSIBLE_COLLECTIONS_PATH, /^\/runner\/requirements_collections:/);
  assert.equal(env.JOB_ID, '7');
  assert.equal(files['env/cmdline'], '-u deploy --ask-pass --become-method sudo --limit web --tags a,b --check --diff -vv');
  assert.equal(JSON.parse(files['env/settings']).job_timeout, 60);
  assert.equal(files['inventory/hosts.yml'], 'all: {}\n');
  assert.ok(!files['env/cmdline'].includes('secret'));
  assert.ok(files['entry.sh'].startsWith('#!/bin/bash'));
  assert.equal(shq("a b'c"), `'a b'"'"'c'`);
  assert.equal(buildCmdline(input({ limit: 'web:&prod', verbosity: 9, jobType: 'run', jobTags: '', diffMode: false })), "--limit 'web:&prod' -vvvvv");
});

test('job builder: container args mount project read-only and use bash entry', () => {
  const args = buildContainerArgs(input(), { privateDir: 'C:\\x\\private', projectDir: 'C:\\proj', outputDir: 'C:\\x\\out', collectionsCache: 'C:\\c\\col', rolesCache: 'C:\\c\\roles' }, { engine: 'podman', pull: 'missing', selinuxRelabel: true, extraArgs: ['--network=host'] });
  assert.ok(args.includes('C:\\proj:/input/project:ro,Z'));
  assert.ok(args.includes('C:\\x\\private:/input/private:ro,Z'));
  assert.ok(args.includes('--pull=missing'));
  assert.deepEqual(args.slice(-3), ['--network=host', 'quay.io/ansible/awx-ee:latest', '/input/private/entry.sh']);
});

test('job builder: entry.sh is valid bash', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-')), 'entry.sh');
  fs.writeFileSync(f, ENTRY_SH);
  execFileSync('bash', ['-n', f]);
});

test('job builder: secrets masked in output', () => {
  assert.equal(maskSecrets('pw is hunter22 ok', ['hunter22']), 'pw is ******** ok');
  assert.equal(maskSecrets('abc', ['ab']), 'abc');
});

test('lint: AWX incompatibilities', () => {
  const pb = `
- name: p
  hosts: all
  vars_prompt:
    - name: x
  vars:
    ansible_password: nope
  tasks:
    - name: wait
      ansible.builtin.pause:
        prompt: press enter
    - name: ok pause
      ansible.builtin.pause:
        seconds: 3
    - include: old.yml
    - debug: msg=hi
    - name: env
      ansible.builtin.debug:
        msg: "{{ lookup('env', 'HOME') }}"
    - name: local copy
      ansible.builtin.copy:
        src: /home/me/file.txt
        dest: /tmp/x
      delegate_to: localhost
    - name: missing collection
      community.general.timezone:
        name: UTC
    - name: present collection
      ansible.posix.sysctl:
        name: x
        value: 1
`;
  const f = lintText(pb, { requireFqcn: true, eeCollections: new Set(['ansible.posix']), requirementCollections: new Set() });
  const codes = f.map(x => x.code).sort();
  assert.deepEqual(codes, ['AWX001', 'AWX002', 'AWX003', 'AWX004', 'AWX005', 'AWX006', 'AWX007', 'AWX008', 'AWX009'].sort());
  const pause = f.find(x => x.code === 'AWX002')!;
  assert.equal(pause.line, 9);
  assert.equal(lintText(pb, { requireFqcn: false }).some(x => x.code === 'AWX004' || x.code === 'AWX005'), false);
});

test('lint: clean playbook, non-playbook YAML, helpers', () => {
  const clean = `- name: ok\n  hosts: all\n  tasks:\n    - name: x\n      ansible.builtin.ping:\n`;
  assert.deepEqual(lintText(clean, { requireFqcn: true }), []);
  assert.deepEqual(lintText('foo: bar\n', { requireFqcn: true }), []);
  assert.equal(isPlaybookText(clean), true);
  assert.equal(isPlaybookText('- import_playbook: a.yml\n'), true);
  assert.equal(isPlaybookText('foo: 1'), false);
  assert.deepEqual([...parseRequirementCollections('collections:\n  - name: community.general\n  - ansible.utils\n')], ['community.general', 'ansible.utils']);
  assert.deepEqual([...parseGalaxyList('{"/usr/share/ansible/collections/ansible_collections": {"ansible.posix": {"version": "1.5.4"}}}')], ['ansible.posix']);
});

test('job results: stats summary and webhook body', () => {
  const hosts = summarizeStats({ ok: { a: 3 }, changed: { a: 1 }, failures: { b: 1 }, dark: {}, skipped: {}, rescued: {}, ignored: {}, processed: { a: 1, b: 1 } });
  assert.equal(hosts.a.ok, 3);
  assert.equal(hosts.b.failed, true);
  const job = { id: 1, name: 'n', playbook: 'p.yml', project: 'x', inventory: 'i', image: 'img', jobType: 'run', limit: '', credentials: ['m'], status: 'failed', started: 's', hosts, artifacts: {}, extraVars: { a: 1 } } as JobResult;
  const body = webhookBody(job);
  assert.equal(body.status, 'failed');
  assert.equal(body.extra_vars, '{"a":1}');
  assert.equal(eventFor(job), 'error');
  assert.equal(eventFor({ ...job, status: 'running' }), 'started');
});
