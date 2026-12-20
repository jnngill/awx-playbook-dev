import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import YAML from 'yaml';
import { AdviceProject, RULES, adviseProject, adviseText, formatSuggestions, isIgnored, secretsShown, variablesIn } from '../src/advice';
import { gitView, readFiles, readRunnerResults } from '../src/core';
import { parseLog, scanPush, scanSecrets } from '../src/secrets';
import { PREFLIGHT_TEMPLATE, DEFAULT_PREFLIGHT, PreflightEnv, parsePreflightConfig, runPreflight } from '../src/preflight';
import { checkConfig } from '../src/configCheck';

// Built at run time, so that this file does not look like it holds tokens itself.
const AWS = 'AKIA' + 'QWERTYUIOPASDFGH';
const GITHUB = 'ghp_' + 'a1B2'.repeat(10);
const KEY = ['-----BEGIN OPENSSH ' + 'PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAA'];

const codes = (text: string, opts = {}) => adviseText(text, 'auto', opts).map(f => f.code);
const task = (body: string) => `- name: Play\n  hosts: all\n  tasks:\n    - name: Task\n${body.split('\n').map(l => '      ' + l).join('\n')}\n`;

test('secrets: finds values, and leaves references, placeholders and vaulted text alone', () => {
  const hit = (file: string, text: string) => scanSecrets(file, text).map(h => h.what);
  for (const line of ['db_password: Hunter22', 'ansible_become_pass: "s3cr3t!"', '  "password": "Hunter22",', 'web1 ansible_host=x ansible_password=Hunter22', 'domino_password: Hunter22', 'api_token: 0a1b2c3d4e5f', 'dbPassword: Hunter22', '    ansible.builtin.user: name=x password=Hunter22'])
    assert.equal(hit('a.yml', line).length, 1, line);
  for (const line of ['db_password: "{{ vault_db_password }}"', 'db_password: ""', 'db_password: changeme', 'password: !vault |', 'update_password: on_create', '# password: Hunter22', 'ssh_private_key: ~/.ssh/id_ed25519', 'secret: my-secret', 'id-token: write', '"type": "password"', 'password: ${DB_PASSWORD}', 'db_password: # see the vault', 'no_password: true1', 'password_hint: the usual one', "  + [{'dest_password': item[x ~ '_password']}]"])
    assert.deepEqual(hit('a.yml', line), [], line);
  assert.deepEqual(hit('run.py', 'password = get_password()'), []); // program code: only known formats
  assert.deepEqual(hit('run.py', `x = "${AWS}"`), ['an AWS access key']);
  assert.deepEqual(hit('notes.md', GITHUB), ['a GitHub token']);
  assert.deepEqual(hit('.env', 'DB_PASSWORD=Hunter22'), ['"DB_PASSWORD" in plain text']);
  assert.deepEqual(hit('x.txt', 'https://bob:Hunter22@example.com/x.git'), ['a password in a URL']);
  assert.deepEqual(hit('x.txt', 'https://{{ user }}:{{ pass }}@example.com'), []);
  assert.deepEqual(hit('id', KEY.join('\n')), ['a private key']);
  assert.deepEqual(hit('c.json', `{"k": "${KEY.join('\\n')}"}`), ['a private key']);
  assert.deepEqual(hit('check.sh', `grep -q "${KEY[0]}" "$1"\necho ok`), []);
  assert.deepEqual(hit('v.yml', '$ANSIBLE_VAULT;1.1;AES256\npassword: Hunter22'), []);
  assert.equal(scanSecrets('a.yml', 'password: Hunter22  # awx-ignore: AWX101')[0].ignored, true);
  assert.ok(!scanSecrets('a.yml', 'password: Hunter22')[0].what.includes('Hunter22'));
});

test('secrets: git log parsing follows hunk sizes, not text that looks like a header', () => {
  const log = ['\x01c1', '', 'diff --git a/x y.yml b/x y.yml', '--- a/x y.yml', '+++ b/x y.yml\t', '@@ -3,0 +4,2 @@ foo', '+++ b/fake', '+two', '@@ -9 +11 @@', '-old', '+new', '\\ No newline at end of file', 'diff --git a/gone b/gone', '--- a/gone', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye', ''].join('\n');
  const r = parseLog(log);
  assert.deepEqual(r.blocks, [{ commit: 'c1', file: 'x y.yml', line: 3, text: '++ b/fake\ntwo' }, { commit: 'c1', file: 'x y.yml', line: 10, text: 'new' }]);
  assert.deepEqual([...r.files], ['x y.yml']);
});

test('advice: secrets in job output', () => {
  assert.deepEqual(secretsShown("vault.db_password ~ 'x'"), ['db_password']);
  assert.deepEqual(secretsShown("hostvars['a']['db_password']"), ['db_password']);
  assert.deepEqual(secretsShown("db_password | length"), []);
  assert.deepEqual(secretsShown("secret_word | hash('sha256')", new Set(['secret_word'])), []);
  assert.deepEqual(secretsShown('secret_word', new Set(['secret_word'])), ['secret_word']);
  assert.deepEqual(secretsShown('stored_secret.stat.exists'), []);
  assert.deepEqual(secretsShown("'password'"), []);
  assert.deepEqual(codes(task('ansible.builtin.debug:\n  msg: "{{ db_password }}"')), ['AWX102']);
  assert.deepEqual(codes(task('ansible.builtin.debug:\n  msg: "{{ db_password }}"\nno_log: true')), []);
  assert.deepEqual(codes(task('ansible.builtin.user:\n  name: x\n  password: "{{ user_password }}"')), []); // Ansible hides it itself
});

test('advice: commands, versions, errors, downloads and names', () => {
  assert.deepEqual(codes(task('ansible.builtin.command: uptime')), ['AWX103']);
  for (const ok of ['ansible.builtin.command: uptime\nchanged_when: false', 'ansible.builtin.command:\n  cmd: make\n  creates: /x', 'ansible.builtin.shell: make creates=/x', 'ansible.builtin.shell: make\nargs:\n  creates: /x']) assert.deepEqual(codes(task(ok)), [], ok);
  assert.deepEqual(codes(task('ansible.builtin.dnf:\n  name: x\n  state: latest\nignore_errors: true')), ['AWX105', 'AWX104']);
  assert.deepEqual(codes(task('ansible.builtin.get_url:\n  url: https://x/y\n  dest: /y\n  validate_certs: false')), ['AWX106', 'AWX106']);
  assert.deepEqual(codes(task('ansible.builtin.git:\n  repo: https://x\n  dest: /y')), ['AWX104']);
  assert.deepEqual(codes(task('ansible.builtin.git:\n  repo: https://x\n  dest: /y\n  version: v1.2')), []);
  assert.deepEqual(codes('- hosts: all\n  tasks:\n    - ansible.builtin.ping:\n    - ansible.builtin.import_tasks: x.yml\n'), ['AWX114', 'AWX114']);
  assert.deepEqual(codes('- name: P\n  hosts: all\n  tasks: []\n  handlers:\n    - name: H\n      ansible.builtin.command: x\n'), []);
  assert.deepEqual(codes(task('no_log: true\nblock:\n  - name: in\n    ansible.builtin.debug:\n      msg: "{{ db_password }}"')), []);
  assert.deepEqual(codes(task('ansible.builtin.command: uptime  # awx-ignore: AWX103')), []);
  assert.deepEqual(codes('a: 1\n'), []);
});

test('advice: quick fixes give valid YAML with the new key on the task', () => {
  const bodies = ['ansible.builtin.shell: echo {{ db_password }}  # note\nregister: r', 'ansible.builtin.shell: |\n  echo {{ db_password }}\n  echo done\n\nregister: r', 'ansible.builtin.shell:\n  cmd: echo {{ db_password }}'];
  for (const body of bodies)
    for (const eol of ['\n', '\r\n']) {
      const text = task(body).replace(/\n/g, eol);
      for (const [code, key, value] of [['AWX102', 'no_log', true], ['AWX103', 'changed_when', false]] as const) {
        const edit = adviseText(text).find(f => f.code === code)!.fixes![0].edits[0];
        const lines = text.split('\n');
        const at = lines.slice(0, edit.line).reduce((n, l) => n + l.length + 1, 0) + edit.col;
        const fixed = text.slice(0, at) + edit.newText + text.slice(at);
        const before = YAML.parse(text)[0].tasks[0];
        assert.deepEqual(YAML.parse(fixed)[0].tasks[0], { ...before, [key]: value }, `${code}: ${fixed}`);
      }
    }
});

const project = (files: Record<string, string>, more: Partial<AdviceProject> = {}): AdviceProject => ({ files: new Map(Object.entries(files)), playbooks: Object.keys(files).filter(f => !f.includes('/') && f !== 'requirements.yml'), taskFiles: Object.keys(files).filter(f => /\/tasks\//.test(f)), templates: [], surveys: [], tasks: [], ...more });

test('advice: variables that nothing sets', () => {
  assert.deepEqual(variablesIn("a + b.c | join(d, e=f) if g is defined else 'h'").used, ['a', 'b', 'd', 'f']);
  const unset = (files: Record<string, string>) => adviseProject(project(files)).filter(s => s.code === 'AWX110').map(s => `${s.message.match(/"(\w+)"/)![1]}@${s.file}:${s.line + 1}`);
  const pb = task('ansible.builtin.debug:\n  msg: "{{ app_port }} {{ inventory_hostname }} {{ ansible_facts.os }} {{ maybe | default(1) }} {{ r.rc }}"\nregister: r');
  assert.deepEqual(unset({ 'site.yml': pb }), ['app_port@site.yml:6']);
  assert.deepEqual(unset({ 'site.yml': pb, 'group_vars/all.yml': 'app_port: 80\n' }), []);
  assert.deepEqual(unset({ 'site.yml': pb, 'group_vars/all.yml': '$ANSIBLE_VAULT;1.1;AES256\n6162' }), []);
  assert.deepEqual(unset({ 'templates/a.j2': '{% for h, v in things.items() %}{{ h }}{{ v }}{% endfor %}{{ motd }}', 'site.yml': '- name: x\n  hosts: all\n  vars: {things: {}}\n' }), ['motd@templates/a.j2:1']);
});

test('advice: requirements, image, survey answers, roles and untested tasks', () => {
  const survey = { name: 's', spec: [{ question_name: 'Port', variable: 'port', type: 'text' as const }, { question_name: 'Old', variable: 'old_one', type: 'text' as const }] };
  const list = adviseProject(
    project(
      {
        'site.yml': '- name: x\n  hosts: all\n  roles: [web]\n  tasks:\n    - name: t\n      ansible.builtin.debug:\n        msg: "{{ port }}"\n',
        'roles/web/tasks/main.yml': '[]\n',
        'roles/dead/tasks/main.yml': '- name: again\n  ansible.builtin.include_role:\n    name: dead\n',
        'collections/requirements.yml': 'collections:\n  - community.general\n  - name: ansible.posix\n    version: 2.1.0\n  - name: ansible.utils\n    version: ">=5.0"\n',
      },
      {
        surveys: [{ file: '.awxdev/survey.json', text: JSON.stringify(survey, null, 2), spec: survey }],
        templates: [
          { file: '.awxdev/job_template.yml', text: 'name: a\nexecution_environment: ""\n', name: 'a', image: 'quay.io/x/ee:latest', ownImage: false, extraVars: [] },
          { file: '.awxdev/job_templates/b.yml', text: 'name: b\n', name: 'b', image: 'registry:5000/x/ee:1.2', ownImage: true, extraVars: [] },
        ],
        tasks: [{ file: 'site.yml', line: 5, name: 't', ran: false }, { file: 'site.yml', line: 6, name: 'u', ran: true }],
      }
    )
  );
  assert.deepEqual(list.map(s => `${s.code} ${s.file}:${s.line + 1}`), ['AWX107 collections/requirements.yml:2', 'AWX108 .awxdev/job_template.yml:2', 'AWX112 site.yml:5', 'AWX109 .awxdev/survey.json:11', 'AWX113 roles/dead/tasks/main.yml:1']);
  assert.ok(list.every(s => RULES[s.code]));
  const many = Array.from({ length: 6 }, (_, i) => ({ ...list[0], line: i }));
  const out = formatSuggestions(many, 'the project', 2);
  assert.match(out, /6 suggestions in the project, 2 more in other files/);
  assert.match(out, /… 3 more: collections\/requirements\.yml:4/);
});

test('advice: which tasks ran, from the job events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-ev-'));
  try {
    const ev = path.join(dir, 'job', 'job_events');
    fs.mkdirSync(ev, { recursive: true });
    const put = (n: number, event: string, host: string, line: number) => fs.writeFileSync(path.join(ev, `${n}-x.json`), JSON.stringify({ event, event_data: { host, task: `t${line}`, task_path: `/runner/project/a b/site.yml:${line}` } }));
    put(1, 'runner_on_skipped', 'a', 4);
    put(2, 'runner_on_ok', 'b', 4);
    put(3, 'runner_on_skipped', 'a', 9);
    assert.deepEqual(readRunnerResults(dir).tasks, [{ file: 'a b/site.yml', line: 4, name: 't4', ran: true }, { file: 'a b/site.yml', line: 9, name: 't9', ran: false }]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('preflight: improve settings', () => {
  assert.deepEqual(parsePreflightConfig(PREFLIGHT_TEMPLATE).config, DEFAULT_PREFLIGHT);
  assert.equal(parsePreflightConfig('improve: off\n').config.improve, 'off');
  assert.deepEqual(parsePreflightConfig('improve_block: []\n').config.improve_block, []);
  assert.match(parsePreflightConfig('improve: some\n').error!, /changed, all or off/);
  assert.match(parsePreflightConfig('improve_block: [AWX11]\n').error!, /Unknown rule "AWX11"/);
  const ctx = { credentialNames: [], notifierNames: [], surveyExists: false };
  assert.equal(checkConfig('preflight', 'improve_block: [AWX11]\nimprove_ignore: ["AWX101:tests/"]\n', ctx).length, 1);
  assert.ok(isIgnored({ code: 'AWX101', file: 'tests/a.yml' }, ['AWX101:tests/']) && !isIgnored({ code: 'AWX101', file: 'a.yml' }, ['AWX101:tests/']));
});

test('preflight: secrets block only when the push would send them', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-push-'));
  const repo = path.join(dir, 'repo');
  const root = path.join(repo, 'ansible'); // the project is a subfolder of the repository
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (f: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  };
  const commit = (m: string) => (git('add', '-A'), git('commit', '-q', '-m', m), git('rev-parse', 'HEAD'));
  let log = '';
  const env: PreflightEnv = { root, image: 'ee:1', cacheDir: path.join(dir, 'c'), workDir: path.join(dir, 'w'), container: { pull: 'missing', selinuxRelabel: false, extraArgs: [] }, hostKeyChecking: false, userName: 't', getSecrets: async () => undefined, log: s => (log += s) };
  const run = (extra = {}) => runPreflight(env, { ...DEFAULT_PREFLIGHT, syntax_check: false, ...extra });
  const secrets = (r: Awaited<ReturnType<typeof run>>) => r.checks.find(c => c.name === 'Secrets in files')!;
  try {
    fs.mkdirSync(root, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('init', '-q', '--bare', path.join(dir, 'remote.git'));
    git('remote', 'add', 'origin', path.join(dir, 'remote.git'));
    write('site.yml', task('ansible.builtin.command: uptime'));
    write('other.yml', task('ansible.builtin.command: uptime'));
    commit('one');
    const clean = await run();
    assert.equal(secrets(clean).status, 'pass');
    assert.ok(clean.ok && clean.suggestions.some(s => s.code === 'AWX103'));
    assert.equal((await run({ improve_block: ['AWX101', 'AWX103'] })).ok, false);

    // Added and removed again before the push: still sent.
    write('group_vars/all.yml', 'db_password: Hunter22\n');
    const leaked = commit('oops');
    let r = await run();
    assert.equal(secrets(r).status, 'fail');
    assert.ok(!r.ok && !log.includes('Hunter22') && !JSON.stringify(r).includes('Hunter22'));
    assert.equal(r.diagnostics.find(d => d.message.startsWith('AWX101'))!.file, 'group_vars/all.yml');
    write('group_vars/all.yml', 'db_password: "{{ vault }}"\n');
    commit('fix');
    r = await run();
    assert.match(secrets(r).details.join(), new RegExp(`group_vars/all.yml:1: .* in commit ${leaked.slice(0, 8)}`));
    assert.equal(r.ok, false);

    // Silenced in a later commit: the older commit is silenced as well.
    write('group_vars/all.yml', 'db_password: Hunter22  # awx-ignore: AWX101\n');
    commit('not a secret');
    assert.equal(secrets(await run()).status, 'pass');

    // On the remote already: a warning, and only changed files get suggestions.
    write('group_vars/all.yml', 'db_password: Hunter22\n');
    commit('back');
    git('push', '-q', 'origin', 'main');
    write('site.yml', task('ansible.builtin.command: date'));
    const tip = commit('two');
    r = await run();
    assert.equal(secrets(r).status, 'warn');
    assert.ok(r.ok && r.otherSuggestions > 0 && r.suggestions.every(s => s.file === 'site.yml'));
    assert.equal((await scanPush(root, tip)).commits.length, 1);
    assert.ok((await scanPush(root, tip, 'elsewhere')).commits.length > 1); // another remote has none of it

    // Uncommitted edits count when they are what is checked; ignored files do not.
    write('.gitignore', '.env\n');
    write('.env', 'DB_PASSWORD=Hunter33\n');
    write('new.yml', 'x_password: Hunter33\n');
    r = await run({ source: 'workspace' });
    assert.deepEqual(secrets(r).details.filter(d => /new\.yml|\.env/.test(d)).length, 1);
    assert.equal(r.ok, false);

    const view = await gitView(root, 'head');
    const texts = await readFiles(view, ['site.yml', 'missing.yml', 'other.yml']);
    assert.deepEqual([...texts.keys()], ['site.yml', 'other.yml']);
    assert.equal(texts.get('other.yml'), await view.read('other.yml'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
