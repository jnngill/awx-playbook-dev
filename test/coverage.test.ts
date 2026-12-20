import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ProjectView } from '../src/core';
import { ENTRY_SH } from '../src/jobBuilder';
import { coverageCheck, importedPlaybooks, PlaybookCoverage, PreflightReport, reportSummary } from '../src/preflight';

test('coverage: imported playbooks count as run, conditional and templated ones do not', async () => {
  const files: Record<string, string> = {
    'site.yml': '- import_playbook: plays/a.yml\n- ansible.builtin.import_playbook: plays/b.yml\n  when: x\n- import_playbook: "{{ y }}.yml"\n',
    'plays/a.yml': '- import_playbook: ../c.yml\n',
    'plays/b.yml': '- hosts: all\n',
    'c.yml': '- import_playbook: site.yml\n- hosts: all\n',
  };
  const view: ProjectView = { source: 'workspace', files: async () => Object.keys(files), read: async f => files[f] };
  assert.deepEqual(await importedPlaybooks(view, 'site.yml'), ['plays/a.yml', 'c.yml']);
});

test('coverage: an unrun playbook warns, names itself, and never reads as ready', () => {
  const coverage: PlaybookCoverage[] = [{ playbook: 'site.yml', level: 'run' }, { playbook: 'alma.yml', level: 'syntax', note: 'why' }];
  const c = coverageCheck(coverage, ['demo.yml'], false);
  assert.equal(c.status, 'warn');
  assert.deepEqual(c.details, ['site.yml: run', 'alma.yml: syntax only, not run (why)', 'demo.yml: excluded in preflight.yml']);
  assert.equal(coverageCheck(coverage, [], true).status, 'fail');
  assert.equal(coverageCheck(coverage.slice(0, 1), [], true).status, 'pass');
  const report: PreflightReport = { ok: true, complete: false, coverage, source: 'head', playbooks: ['site.yml', 'alma.yml'], checks: [c], diagnostics: [], suggestions: [], otherSuggestions: 0 };
  assert.match(reportSummary(report), /^CHECKS PASSED, NOT FULLY TESTED \(1 of 2 playbooks run\)/);
  assert.match(reportSummary({ ...report, complete: true }), /^READY TO PUSH/);
  assert.match(reportSummary({ ...report, ok: false }), /^NOT READY/);
});

test('requirements cache: each job gets exactly what is listed, unchanged lists are reused, failures are retried', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-cache-'));
  for (const d of ['project', 'cache']) fs.mkdirSync(path.join(dir, d));
  const fn = ENTRY_SH.slice(ENTRY_SH.indexOf('sync_reqs() {'), ENTRY_SH.indexOf('\nsync_reqs collection')).replaceAll('/runner/project', 'project');
  // The stand-in installs one folder per line of the requirements file. dest is new each time, as in a container.
  fs.writeFileSync(path.join(dir, 't.sh'), `set -uo pipefail
c() { echo "$*"; }; e() { echo "$*"; }
ansible-galaxy() { echo "INSTALL $4"; while read -r n; do [ "$n" = bad ] && return 1; mkdir -p "$6/$n"; done < "$4"; }
${fn}
rm -rf dest
sync_reqs collection cache dest one.yml two.yml; echo "rc=$?"`);
  const run = (env: Record<string, string> = {}) => execFileSync('bash', ['t.sh'], { cwd: dir, encoding: 'utf8', env: { ...process.env, AWXDEV_IMAGE: 'img1', ...env } });
  const have = () => fs.readdirSync(path.join(dir, 'dest')).sort();
  const req = (f: string, t: string) => fs.writeFileSync(path.join(dir, 'project', f), t);

  fs.mkdirSync(path.join(dir, 'cache', 'ansible_collections')); // left by 0.6.0
  req('one.yml', 'a\nb\n');
  req('two.yml', 'c\n');
  run();
  assert.deepEqual(have(), ['a', 'b', 'c']);
  assert.equal(fs.readdirSync(path.join(dir, 'cache')).length, 1);
  assert.doesNotMatch(run(), /INSTALL/);
  assert.deepEqual(have(), ['a', 'b', 'c']);
  assert.match(run({ AWXDEV_FORCE_REQS: '1' }), /INSTALL/);
  assert.match(run({ AWXDEV_IMAGE: 'img2' }), /INSTALL/);
  assert.doesNotMatch(run(), /INSTALL/); // the other EE's archive is kept
  for (const i of ['3', '4', '5']) run({ AWXDEV_IMAGE: `img${i}` });
  assert.equal(fs.readdirSync(path.join(dir, 'cache')).length, 3);
  req('one.yml', 'a\n');
  assert.match(run({ AWXDEV_INSTALL_REQS: '0' }), /turned off/);
  assert.deepEqual(have(), []);
  run();
  assert.deepEqual(have(), ['a', 'c']);
  req('one.yml', 'bad\n');
  assert.match(run(), /Project update failed: one\.yml[\s\S]*rc=1/);
  assert.match(run(), /INSTALL[\s\S]*rc=1/);
  fs.rmSync(path.join(dir, 'project', 'one.yml'));
  fs.rmSync(path.join(dir, 'project', 'two.yml'));
  assert.match(run(), /rc=0/);
  assert.deepEqual(have(), []);
});
