import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkConfig, configKind } from '../src/configCheck';
import { hookBody } from '../src/hook';
import { prepareUnattendedJob, PreflightEnv } from '../src/preflight';
import { loadTemplates, resolveRun, slugFor, templatesFor } from '../src/templates';

const files: Record<string, string> = {
  '.awxdev/job_template.yml': 'name: Default\ncredentials:\n',
  '.awxdev/job_templates/prod.yml': 'name: Deploy prod\nplaybook: ./deploy.yml\nlimit: prod\n',
  '.awxdev/job_templates/stage.yml': 'name: Deploy stage\nplaybook: deploy.yml\n',
  '.awxdev/job_templates/db.yaml': 'playbook: db/setup.yml\n',
  '.awxdev/job_templates/bad.yml': 'name: [\n',
};
const list = loadTemplates(['stage.yml', 'prod.yml', 'db.yaml', 'bad.yml', 'notes.txt'], f => files[f]);
const names = (l: typeof list) => l.map(t => t.data.name);
const PB = ['site.yml', 'deploy.yml', 'db/setup.yml'];

test('templates: loaded with the default first, names and empty fields filled in', () => {
  assert.deepEqual(list.map(t => [t.id, t.file.split('/').pop(), !!t.error]), [[1, 'job_template.yml', false], [2, 'bad.yml', true], [3, 'db.yaml', false], [4, 'prod.yml', false], [5, 'stage.yml', false]]);
  assert.equal(list[2].data.name, 'db');
  assert.deepEqual(list[0].data.credentials, []);
  assert.equal(list[3].data.playbook, 'deploy.yml');
  assert.deepEqual(loadTemplates([], () => undefined).map(t => t.file), ['.awxdev/job_template.yml']);
  assert.deepEqual(loadTemplates(['a.yml'], f => (f.endsWith('a.yml') ? 'name: a' : undefined)).map(t => t.file), ['.awxdev/job_templates/a.yml']);
});

test('templates: a playbook gets the ones that name it, else the ones that name none', () => {
  assert.deepEqual(names(templatesFor(list, 'deploy.yml')), ['Deploy prod', 'Deploy stage']);
  assert.deepEqual(names(templatesFor(list, 'db\\setup.yml')), ['db']);
  assert.deepEqual(names(templatesFor(list, 'site.yml')), ['Default']);
  assert.deepEqual(templatesFor(list.slice(1), 'site.yml'), []);
});

test('templates: preflight never guesses between several templates of a playbook', () => {
  assert.equal(resolveRun(list, 'site.yml', PB).template?.data.name, 'Default');
  const both = resolveRun(list, 'deploy.yml', PB);
  assert.equal(both.template, undefined);
  assert.match(both.skip!, /2 job templates.*Deploy prod, Deploy stage/);
  const stage = resolveRun(list, 'Deploy stage', PB);
  assert.deepEqual([stage.playbook, stage.template?.file], ['deploy.yml', '.awxdev/job_templates/stage.yml']);
  assert.match(resolveRun(list, 'Default', PB).error!, /no playbook/);
  assert.match(resolveRun(list, 'Deploy stage', ['site.yml']).error!, /not in the project/);
  assert.match(resolveRun(list, 'typo.yml', PB).error!, /not a playbook or job template/);
  assert.match(resolveRun(list.slice(1), 'site.yml', PB).skip!, /no job template/);
});

test('templates: file kinds, checks, file names and hook', () => {
  assert.equal(configKind('C:\\p\\.awxdev\\job_templates\\x.yml'), 'job_template');
  assert.equal(configKind('/p/.awxdev/surveys/x.json'), 'survey');
  const ctx = { credentialNames: [], notifierNames: [], surveyExists: true, exists: (f: string) => f === 'deploy.yml', otherTemplateNames: ['A'] };
  const msgs = (t: string) => checkConfig('job_template', t, ctx).map(p => p.message).join(' ');
  assert.equal(msgs('name: B\nplaybook: deploy.yml\nsurvey_enabled: true\n'), '');
  assert.match(msgs('name: A\nplaybook: nope.yml\nsurvey_enabled: true\nsurvey: .awxdev/surveys/a.json\n'), /surveys\/a\.json does not exist.*nope\.yml does not exist.*also called "A"/);
  assert.match(msgs('playbook: ../x.yml\n'), /inside the project/);
  assert.equal(slugFor('Deploy: Prod!', ['deploy-prod.yml']), 'deploy-prod-2');
  assert.match(hookBody('', 'img'), /--default-image "img"/);
});

test('templates: a preflight run looks like a normal run of the template', async () => {
  const stage = list.find(t => t.data.name === 'Deploy stage')!;
  const env = { root: process.cwd(), image: 'img', hostKeyChecking: false, userName: 'u', getSecrets: async () => ({}) } as unknown as PreflightEnv;
  const { input } = await prepareUnattendedJob(env, stage, 'deploy.yml', 1, '');
  assert.equal(input?.jobName, 'Deploy stage');
  assert.equal(input?.jobTemplateId, stage.id);
});
