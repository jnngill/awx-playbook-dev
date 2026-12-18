import { test } from 'node:test';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import { lintText, TextEditSpec, Finding } from '../src/lint';

/** Apply edits (non-overlapping) to text, as VS Code would. */
function apply(text: string, edits: TextEditSpec[]): string {
  const lines = text.split('\n');
  const off = (l: number, c: number) => lines.slice(0, l).reduce((n, s) => n + s.length + 1, 0) + c;
  const sorted = [...edits].sort((a, b) => off(b.line, b.col) - off(a.line, a.col));
  let out = text;
  for (const e of sorted) out = out.slice(0, off(e.line, e.col)) + e.newText + out.slice(off(e.endLine, e.endCol));
  return out;
}
const lint = (t: string) => lintText(t, { requireFqcn: true });
const fixOf = (fs: Finding[], code: string, i = 0) => fs.find(f => f.code === code)!.fixes![i];

const DEMO = `---
- name: Things that break on the controller
  hosts: localhost
  gather_facts: false
  vars_prompt:
    - name: secret_word
      prompt: What is the secret word?
    - name: color
      prompt: Color?
      default: blue
  vars:
    keep_me: 1
    ansible_password: nope
  tasks:
    - name: Wait
      ansible.builtin.pause:
        prompt: Press Enter to continue

    - debug: msg="short module name"
    - ping:
    - include: old.yml
    - name: env
      ansible.builtin.debug:
        msg: "{{ lookup('env', 'HOME') }}"
`;

test('fix AWX001: vars_prompt removed, vars moved to job template extra_vars', () => {
  const fix = fixOf(lint(DEMO), 'AWX001');
  assert.deepEqual(fix.jobTemplateExtraVars, { secret_word: '', color: 'blue' });
  const out = apply(DEMO, fix.edits);
  assert.ok(!out.includes('vars_prompt'));
  assert.ok(out.includes('  gather_facts: false\n  vars:\n'));
  assert.ok(!lint(out).some(f => f.code === 'AWX001'));
  YAML.parse(out);
});

test('fix AWX002: seconds added inside the pause', () => {
  const out = apply(DEMO, fixOf(lint(DEMO), 'AWX002').edits);
  assert.ok(out.includes('      ansible.builtin.pause:\n        seconds: 30\n        prompt: Press Enter to continue\n'));
  assert.ok(!lint(out).some(f => f.code === 'AWX002'));
});

test('fix AWX003: include -> include_tasks', () => {
  const out = apply(DEMO, fixOf(lint(DEMO), 'AWX003').edits);
  assert.ok(out.includes('    - ansible.builtin.include_tasks: old.yml\n'));
  assert.ok(!lint(out).some(f => f.code === 'AWX003'));
});

test('fix AWX004: single and fix-all FQCN', () => {
  const fs = lint(DEMO);
  const one = apply(DEMO, fixOf(fs, 'AWX004').edits);
  assert.ok(one.includes('- ansible.builtin.debug: msg="short module name"'));
  const all = fs.find(f => f.code === 'AWX004')!.fixes!.find(x => x.title.startsWith('Use FQCN for all'))!;
  assert.match(all.title, /all 2 built-in/);
  const out = apply(DEMO, all.edits);
  assert.ok(out.includes('- ansible.builtin.ping:'));
  assert.ok(!lint(out).some(f => f.code === 'AWX004'));
});

test('fix AWX009: secret var removed, other vars kept, credential dialog runs', () => {
  const fix = fixOf(lint(DEMO), 'AWX009');
  assert.equal(fix.command, 'awxDev.credentials.add');
  const out = apply(DEMO, fix.edits);
  assert.ok(out.includes('  vars:\n    keep_me: 1\n  tasks:'));
  const only = `- hosts: all\n  vars:\n    ansible_password: x\n  tasks: []\n`;
  const out2 = apply(only, fixOf(lint(only), 'AWX009').edits);
  assert.equal(out2, '- hosts: all\n  tasks: []\n');
});

test('awx-ignore comments silence findings, and every finding offers one', () => {
  const fs = lint(DEMO);
  const env = fs.find(f => f.code === 'AWX006')!;
  const ignore = env.fixes!.at(-1)!;
  assert.equal(ignore.title, 'Ignore AWX006 on this line');
  const out = apply(DEMO, ignore.edits);
  assert.ok(out.includes(`msg: "{{ lookup('env', 'HOME') }}"  # awx-ignore: AWX006`));
  assert.ok(!lint(out).some(f => f.code === 'AWX006'));
  assert.equal(lint(out).length, fs.length - 1);
  assert.ok(fs.every(f => f.fixes!.some(x => x.title.startsWith('Ignore'))));
  // bare "# awx-ignore" silences everything on the line; a second code is appended to an existing list
  const t = '- hosts: all\n  tasks:\n    - debug: msg=x  # awx-ignore: AWX006\n';
  const f2 = lint(t).find(f => f.code === 'AWX004')!;
  assert.ok(apply(t, f2.fixes!.at(-1)!.edits).includes('# awx-ignore: AWX006, AWX004'));
  assert.equal(lint('- hosts: all\n  tasks:\n    - debug: msg=x  # awx-ignore\n').length, 0);
});
