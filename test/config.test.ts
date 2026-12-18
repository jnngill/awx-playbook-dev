import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkConfig, configKind, ConfigContext } from '../src/configCheck';

const ctx: ConfigContext = { credentialNames: ['machine'], notifierNames: ['local-webhook'], surveyExists: true };
const msgs = (p: { message: string }[]) => p.map(x => x.message).join(' | ');

test('config: file kinds', () => {
  assert.equal(configKind('C:\\p\\.awxdev\\job_template.yml'), 'job_template');
  assert.equal(configKind('/p/.awxdev/credentials.json'), 'credentials');
  assert.equal(configKind('/p/.awxdev/survey.json'), 'survey');
  assert.equal(configKind('/p/.awxdev/inventory.yml'), 'inventory');
  assert.equal(configKind('/p/site.yml'), undefined);
});

test('config: job template', () => {
  assert.deepEqual(checkConfig('job_template', 'name: x\ncredentials:\n  - machine\nnotifiers: [local-webhook]\n', ctx), []);
  const p = checkConfig('job_template', 'job_type: deploy\ncredentials:\n  - machine\n  - prod-ssh\nnotifiers: [slack]\nsurvey_enabled: true\nextra_vars: [1]\n', { ...ctx, surveyExists: false });
  const m = msgs(p);
  for (const re of [/job_type must be/, /No credential named "prod-ssh"/, /No notifier named "slack"/, /survey.json does not exist/, /extra_vars must be a mapping/]) assert.match(m, re);
  assert.equal(p.find(x => x.message.includes('prod-ssh'))!.line, 3);
  const y = checkConfig('job_template', 'name: x\n  bad: indent\n', ctx);
  assert.match(y[0].message, /YAML error/);
});

test('config: credentials.json', () => {
  const bad = checkConfig('credentials', '[\n  { "name": "m", "type": "machine", "fields": {} },\n]', ctx);
  assert.match(bad[0].message, /Not valid JSON/);
  assert.equal(bad[0].line, 2);
  const text = JSON.stringify([
    { name: 'm', type: 'machine', fields: { username: 'u', password: 'oops', ssh_key_file: '~/.ssh/id_ed25519.pub' } },
    { name: 'm', type: 'sshkey', fields: {} },
    { name: 'v', type: 'vault', fields: { ssh_key_file: 'x' } },
  ], null, 2);
  const m = msgs(checkConfig('credentials', text, { ...ctx, readKey: p => (p.endsWith('.pub') ? 'ssh-ed25519 AAAA' : '-----BEGIN OPENSSH PRIVATE KEY-----') }));
  for (const re of [/"password" is stored in plain text/, /not a private key/, /defined twice/, /Unknown credential type "sshkey"/, /only used by machine/]) assert.match(m, re);
  const missing = checkConfig('credentials', JSON.stringify([{ name: 'm', type: 'machine', fields: { ssh_key_file: '~/.ssh/nope' } }]), { ...ctx, readKey: () => { throw new Error('ENOENT: no such file'); } });
  assert.match(missing[0].message, /Cannot read ~\/\.ssh\/nope: ENOENT/);
});

test('config: notifiers.json and survey.json', () => {
  const m = msgs(checkConfig('notifiers', JSON.stringify([{ name: 'w', type: 'webhook', events: ['done'], fields: { url: 'localhost:8099' } }, { name: 'x', type: 'teams', events: [] }]), ctx));
  for (const re of [/events must be/, /must start with http/, /Unknown notifier type "teams"/]) assert.match(m, re);
  assert.deepEqual(checkConfig('notifiers', JSON.stringify([{ name: 'w', type: 'webhook', events: ['success'], fields: { url: 'http://localhost:8099/awx' } }]), ctx), []);
  const s = checkConfig('survey', JSON.stringify({ spec: [{ question_name: 'Style', variable: 'style', type: 'multiplechoice' }] }, null, 2), ctx);
  assert.match(s[0].message, /needs choices/);
  assert.equal(s[0].line, 3);
});
