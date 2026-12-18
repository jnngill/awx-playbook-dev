import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePorcelain, ProjectView } from '../src/core';
import { findPlaybooks, parseLintJson, parsePreflightConfig, parseSyntaxError, DEFAULT_PREFLIGHT } from '../src/preflight';
import { surveyDefaults } from '../src/survey';
import { checkConfig } from '../src/configCheck';

test('git: porcelain parsing (changed, untracked, renames)', () => {
  const out = [' M site.yml', 'A  roles/x/tasks/main.yml', '?? notes.txt', 'R  new.yml', 'old.yml', '?? .awxdev/survey.json', ''].join('\0');
  assert.deepEqual(parsePorcelain(out), { changed: ['site.yml', 'roles/x/tasks/main.yml', 'new.yml'], untracked: ['notes.txt', '.awxdev/survey.json'] });
});

test('preflight: playbook discovery skips roles, vars, requirements and non-playbooks', async () => {
  const files: Record<string, string> = {
    'site.yml': '- hosts: all\n  tasks: []\n',
    'deploy/web.yaml': '- name: x\n  hosts: web\n',
    'all.yml': '- import_playbook: site.yml\n',
    'roles/r/tasks/main.yml': '- hosts: all\n',
    'group_vars/all.yml': 'a: 1\n',
    'collections/requirements.yml': 'collections: []\n',
    'execution-environment.yml': 'version: 3\n',
    'notes.yml': 'foo: bar\n',
    '.awxdev/job_template.yml': 'name: x\n',
  };
  const view: ProjectView = { source: 'workspace', files: async () => Object.keys(files), read: async f => files[f] };
  assert.deepEqual(await findPlaybooks(view), ['all.yml', 'deploy/web.yaml', 'site.yml']);
  assert.deepEqual(await findPlaybooks(view, ['all.yml']), ['deploy/web.yaml', 'site.yml']);
});

test('preflight: config parsing and validation', () => {
  assert.deepEqual(parsePreflightConfig(undefined).config, DEFAULT_PREFLIGHT);
  const c = parsePreflightConfig('source: tracked\nansible_lint: false\nidempotence: [site.yml]\n').config;
  assert.equal(c.source, 'tracked');
  assert.equal(c.ansible_lint, 'off');
  assert.deepEqual(c.idempotence, ['site.yml']);
  assert.match(parsePreflightConfig('source: main\n').error!, /source must be/);
  const p = checkConfig('preflight', 'source: x\nidempotence: [site.yml]\n', { credentialNames: [], notifierNames: [], surveyExists: false });
  assert.match(p.map(x => x.message).join(' '), /source must be.*changes those hosts/);
});

test('preflight: syntax error location and ansible-lint codeclimate', () => {
  const log = `[WARNING]: something\nERROR! conflicting action statements: ansible.builtin.debug, ansible.builtin.copy\n\nThe error appears to be in '/runner/project/roles/web/tasks/main.yml': line 12, column 7, but may\nbe elsewhere`;
  assert.deepEqual(parseSyntaxError(log, 'site.yml'), { file: 'roles/web/tasks/main.yml', line: 11, col: 6, severity: 'error', message: 'conflicting action statements: ansible.builtin.debug, ansible.builtin.copy', source: 'awx-preflight' });
  assert.equal(parseSyntaxError('ERROR! the playbook: x.yml could not be found', 'x.yml').file, 'x.yml');
  const missing = parseSyntaxError("[WARNING]: x\nERROR! Unable to retrieve file contents\nCould not find or access '/runner/project/plays/extra.yml' on the Ansible Controller.\nIf you are using a module", 'deploy.yml');
  assert.equal(missing.message, "Unable to retrieve file contents: Could not find or access 'plays/extra.yml' (is it committed to git?)");
  const lint = parseLintJson(JSON.stringify([{ check_name: 'name[missing]', description: 'All tasks should be named.', location: { path: 'site.yml', lines: { begin: 9 } } }, { check_name: 'yaml[truthy]', location: { path: '/runner/project/a.yml', positions: { begin: { line: 3, column: 5 } } } }]));
  assert.deepEqual(lint.map(l => [l.file, l.line, l.col, l.message]), [['site.yml', 8, 0, 'name[missing]: All tasks should be named.'], ['a.yml', 2, 4, 'yaml[truthy]:']]);
  assert.deepEqual(parseLintJson('not json'), []);
});

test('survey defaults for unattended runs', () => {
  const spec = { name: 's', spec: [
    { question_name: 'Name', variable: 'n', type: 'text' as const, required: true, default: 'x' },
    { question_name: 'Times', variable: 't', type: 'integer' as const, required: true, default: 2 },
    { question_name: 'Pick', variable: 'p', type: 'multiselect' as const, choices: ['a', 'b'], default: 'a\nb' },
    { question_name: 'Secret', variable: 's', type: 'password' as const, required: false },
    { question_name: 'Must', variable: 'm', type: 'text' as const, required: true },
  ] };
  assert.deepEqual(surveyDefaults(spec), { vars: { n: 'x', t: 2, p: ['a', 'b'] }, missing: ['Must'] });
});
