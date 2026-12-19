import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import YAML from 'yaml';
import { EMPTY_INVENTORY } from './inventoryModel';
import { AWXDEV_DIR, DEFAULT_JOB_TEMPLATE, JOB_TEMPLATE_HEADER, getProjectRoot } from './project';

export const EE_PRESETS = [
  { label: 'AWX EE (latest)', image: 'quay.io/ansible/awx-ee:latest', detail: 'Default EE of AWX. Public, no login needed.' },
  {
    label: 'AAP 2.7 Supported EE (RHEL 9)',
    image: 'registry.redhat.io/ansible-automation-platform-27/ee-supported-rhel9:latest',
    detail: 'Red Hat certified collections. Needs "Log In to Container Registry" for registry.redhat.io first.',
  },
  {
    label: 'AAP 2.7 Minimal EE (RHEL 9)',
    image: 'registry.redhat.io/ansible-automation-platform-27/ee-minimal-rhel9:latest',
    detail: 'ansible-core only. Base for custom EEs built with ansible-builder.',
  },
];

const FILES: Record<string, string> = {
  'site.yml': `---
# Runs in AWX / AAP 2.7+: no prompts (use a survey or extra_vars), FQCN modules,
# and anything that needs a secret comes from an attached credential.
- name: Example play
  hosts: all
  gather_facts: true
  vars:
    greeting: "{{ greeting_override | default('Hello from the execution environment') }}"
  tasks:
    - name: Show where we are running
      ansible.builtin.debug:
        msg: "{{ greeting }} on {{ inventory_hostname }} (job {{ awx_job_id | default('local') }})"

    - name: Pass data to the next workflow node
      ansible.builtin.set_stats:
        data:
          last_greeting: "{{ greeting }}"
`,
  'collections/requirements.yml': `---
# Installed by the controller during a project update, and by AWX Playbook Dev before each run.
collections: []
#  - name: community.general
#    version: ">=9.0.0"
`,
  'roles/requirements.yml': `---
roles: []
`,
  'ansible.cfg': `# The controller uses ansible.cfg from the project root.
[defaults]
interpreter_python = auto_silent
`,
  'execution-environment.yml': `---
# Build a custom execution environment with:  ansible-builder build -t my-ee:1.0
# then push it to your registry, add it to AWX / AAP, and pick it here with "AWX: Select Execution Environment".
version: 3
images:
  base_image:
    name: registry.redhat.io/ansible-automation-platform-27/ee-minimal-rhel9:latest
dependencies:
  galaxy: collections/requirements.yml
  python: []
  system: []
`,
  [`${AWXDEV_DIR}/inventory.yml`]: EMPTY_INVENTORY,
  [`${AWXDEV_DIR}/job_template.yml`]: JOB_TEMPLATE_HEADER + YAML.stringify(DEFAULT_JOB_TEMPLATE),
  [`${AWXDEV_DIR}/credentials.json`]: '[]\n',
  [`${AWXDEV_DIR}/notifiers.json`]: '[]\n',
  [`${AWXDEV_DIR}/README.md`]: `This folder holds the local stand-ins for controller objects used by the AWX Playbook Dev extension:

- inventory.yml: the simple inventory (edit in the sidebar or by hand)
- job_template.yml: job type, EE image, attached credentials and notifiers, limit, extra vars
- job_templates/*.yml: more job templates; each can name the playbook it runs
- survey.json, surveys/*.json: survey questions
- test_hosts.yml: containers that stand in for inventory hosts in test runs
- credentials.json / notifiers.json: names and non-secret fields only. Secrets are in VS Code secret storage.

It is safe to commit this folder.
`,
};

export async function newProject() {
  const root = getProjectRoot();
  if (!root) {
    vscode.window.showWarningMessage('Open a folder first (File > Open Folder), then run "AWX: Create AWX Project".');
    return;
  }
  const created: string[] = [];
  for (const [rel, content] of Object.entries(FILES)) {
    const p = path.join(root.uri.fsPath, rel);
    if (fs.existsSync(p)) continue;
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, 'utf8');
    created.push(rel);
  }
  vscode.commands.executeCommand('awxDev.refreshAll');
  if (!created.length) {
    vscode.window.showInformationMessage('This folder already has all AWX project files.');
    return;
  }
  if (created.includes('site.yml')) await vscode.window.showTextDocument(vscode.Uri.file(path.join(root.uri.fsPath, 'site.yml')));
  vscode.window.showInformationMessage(`Created ${created.length} files: ${created.join(', ')}`);
}
