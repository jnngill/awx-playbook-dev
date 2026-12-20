# AWX / AAP Playbook Developer (VS Code)

Write Ansible playbooks for **AWX** or **Ansible Automation Platform 2.7+** and test them the way the controller runs them:
inside a real **execution environment (EE)** container, through **ansible-runner**, with an inventory, credentials and notifiers that behave like the controller's.

## Requirements

- VS Code 1.90+
- **Podman** (what AAP uses) or **Docker**, on PATH and running. On Windows and macOS: Podman Desktop or Docker Desktop.
- For Red Hat EEs (`registry.redhat.io/...`): run **AWX: Log In to Container Registry** once. You type the username and password in the terminal; the extension never sees them.
- Recommended alongside: the Red Hat *Ansible* extension (`redhat.ansible`) for language support and completion.

## Install

```powershell
code --install-extension awx-playbook-dev-0.1.0.vsix
```

### Container engine check
The first time the extension starts, and every time you open an AWX project, it checks in the background that jobs can run:

1. Podman or Docker is installed and on PATH.
2. It answers. On Windows and macOS that includes Podman's virtual machine.
3. A short test container of your execution environment starts, has `ansible-runner`, and can use the job and project folders.

If something is wrong, a message says what, with a button for what can be fixed from VS Code: **Start Podman**, **Set Up Podman** (creates its virtual machine), **Download** (the execution environment), or **Use Docker** if that works instead. The status bar shows the problem until it is solved. Nothing is downloaded without asking; until the execution environment is downloaded, step 3 can't be done and the message says so.

Podman's virtual machine is stopped after every restart of Windows or macOS. **Always Start It** (`awxDev.container.startAutomatically`) starts it when you open an AWX project.

**AWX: Check Container Engine** repeats the check; details are in the "AWX Container Engine" output. Jobs and the preflight also check that the engine answers before they start.

## Getting started

1. Open your playbook repository (the folder AWX would sync as a project).
2. Click the **AWX Playbook Dev** icon in the activity bar, then **Create AWX Project**. It adds what is missing:
   `.awxdev/` (inventory, job template, credential and notifier metadata), `collections/requirements.yml`, `roles/requirements.yml`, `ansible.cfg`, `execution-environment.yml` and a sample `site.yml`.
3. **Inventory** view: add groups, hosts (with `ansible_host`) and variables. It is a plain YAML inventory in `.awxdev/inventory.yml`; edit it by hand if you like.
4. **Credentials** view: add a credential, then click the link icon to attach it to the job template.
5. **Notifiers** view: add a webhook, Slack, Mattermost or email notifier, test it, and attach it.
6. Open a playbook and press ▶ in the editor title (**Run Playbook in Execution Environment**), or the second button to **prompt on launch** (job type, credentials, limit, verbosity, tags, extra vars).

Output streams to a terminal named `AWX Job #N` (Ctrl+C cancels). The **Jobs** view keeps history with host summaries; you can open the output, reveal the runner artifacts, or relaunch.

## How a run matches the controller

| Controller | This extension |
|---|---|
| Job runs `ansible-runner` in the EE image | Same: `podman/docker run <EE> … ansible-runner run /runner -p <playbook>` |
| Project copied into the job's private data dir | Workspace mounted read-only and copied in; your files are never modified, `.git` and `.awxdev` are left out |
| Project update installs `collections/requirements.yml`, `roles/requirements.yml` | Installed into `/runner/requirements_collections` / `requirements_roles` before the run. Each job gets exactly what the files list; the result is cached until they or the EE change (**AWX: Reinstall Project Requirements on Next Run** forces it) |
| Galaxy / Automation Hub credentials on the organization | *Ansible Galaxy / Automation Hub API Token* credential, used only for the requirements install |
| Machine credential: `-u`, `--ask-pass`, `--ask-become-pass`, key in ssh-agent, answers via pexpect | Same, through ansible-runner's `env/passwords`, `env/ssh_key`, `env/cmdline` |
| Vault credential (`--vault-id id@prompt`) | Same, several vault credentials allowed if their vault IDs differ |
| Cloud / platform credentials as env vars | AWS, Azure RM, VMware, Red Hat AAP (`CONTROLLER_*`, `TOWER_*`, `AAP_*`) |
| Custom credential types | *Custom* credential: values injected as env vars, extra vars, or files (env var gets the file path) |
| One credential per type per job | Checked at launch |
| `awx_*` / `tower_*` extra vars, `JOB_ID`, `PROJECT_REVISION` | Injected (`awx_job_id`, `awx_job_template_name`, `awx_user_name`, `awx_project_revision`, …) |
| Job template: job type, limit, verbosity, forks, tags, skip tags, diff, timeout, extra vars | `.awxdev/job_template.yml` (schema-validated), or prompt on launch |
| `localhost` is the EE container | Same |
| `set_stats` artifacts for workflows | Shown in the job summary and sent in notifications |
| Notification templates on start / success / failure | Notifiers with the same events, webhook body uses the controller's field names |

## Job templates

A project starts with one job template, `.awxdev/job_template.yml`, used for every playbook. Add more from the **Job Templates** view (**+**, or duplicate an existing one); they are stored in `.awxdev/job_templates/`, one file each, and have the same fields.

```yaml
# .awxdev/job_templates/deploy-staging.yml
name: Deploy staging
playbook: deploy.yml                          # the playbook this template runs
limit: staging
credentials: [staging-ssh]
survey_enabled: true
survey: .awxdev/surveys/deploy-staging.json   # empty: .awxdev/survey.json
```

- **Which template runs?** The one whose `playbook` is the playbook you run. If several name it, you are asked. Playbooks that no template names use a template without `playbook`, normally the default one.
- **Run** a template with its play button, or right-click it for prompt on launch, the idempotence check, its survey and delete. **Relaunch** uses the same template again.
- **Credentials and notifiers**: the link button asks which templates use them.
- **Execution environment**: each template can set its own `execution_environment`. Playbooks are syntax-checked in the EE of every template that runs them.
- **Surveys**: a duplicated template keeps using the same survey file until you change `survey`.
- **Inventory**: the Inventory view edits the first template's inventory, normally the default one's. If other templates use different files, edit those as text.

In `.awxdev/preflight.yml`, `idempotence` takes playbooks or template names. A playbook with several templates is not run until you list the templates by name, so that the preflight never picks production by accident:

```yaml
idempotence:
  - site.yml
  - Deploy staging
```

## Throwaway test hosts

Run a playbook against new containers that stand in for your inventory's hosts and are deleted afterwards. The playbook, inventory, groups and job template stay as they are, and the real hosts don't have to be reachable.

1. Run **AWX: Configure Test Hosts**. It creates `.awxdev/test_hosts.yml` with the hosts of your inventory. You can also right-click a host or group in the Inventory view and pick **Choose Test Host Image**.

   ```yaml
   hosts:
     web: almalinux-9            # a group: one container for each of its hosts
     db1:
       image: ubuntu-24.04
       users: [app]              # more users to create
   ```

2. Run **AWX: Run Playbook on Test Hosts** (editor "…" menu), or right-click a job template. Set `test_hosts: true` in a job template to always use them, or in `.awxdev/preflight.yml` for the preflight's idempotence runs.

**Images**: `almalinux-9`, `almalinux-10`, `rockylinux-9`, `centos-stream-9`, `centos-stream-10`, `rhel-9` and `rhel-10` (Red Hat's public UBI), `ubuntu-22.04`, `ubuntu-24.04`, `debian-12`, `debian-13`, or any image reference with `dnf` or `apt`. The first run adds systemd, sshd, sudo and Python to it and keeps the result. **AWX: Delete Test Host Images** makes the next run build it again with current packages.

**What is the same as with real hosts**: the job logs in over SSH as the user of the machine credential, or the inventory's `ansible_user`. systemd runs, so services can be installed, started and enabled. Inventory names and `ansible_host` names lead to the containers, also from one test host to another.

**What keeps real hosts out**:

- Hosts without a test host are left out of the run, and the output names them.
- SSH to any other address is refused, also through `delegate_to`, `add_host` or `host_vars`.
- The machine credential's key and passwords are not used. Each run makes its own key.

This covers SSH only. Tasks on `localhost` or with another connection type still do what they say, with the job's real cloud, vault and custom credentials.

**What a pass does not tell you**:

- whether the real credential works. `sudo` never asks for a password on a test host.
- anything about the kernel, SELinux, firewalls, disks, mounts or reboots. Containers share the kernel of the machine they run on.

Other limits: at most 10 test hosts per run, the inventory must be YAML or JSON that lists its hosts, and it doesn't work inside the dev container. If VS Code or a preflight is killed, the next run on test hosts deletes what was left. With Docker, systemd needs privileged containers; `systemd: false` avoids that (services can't be managed then). Docker has not been tested.

## Surveys

**AWX: Edit Survey** (also the checklist icon in the Jobs view) creates `.awxdev/survey.json` and sets `survey_enabled: true` in the job template. The file uses the controller's **survey_spec** format, so the same JSON can go to the AWX / AAP API or the `survey_spec` option of the `ansible.controller.job_template` module:

```json
{
  "name": "Hello survey",
  "spec": [
    { "question_name": "Your name", "variable": "your_name_override", "type": "text", "required": true, "min": 1, "max": 40, "default": "AWX developer" },
    { "question_name": "Style", "variable": "greeting_style", "type": "multiplechoice", "choices": ["casual", "formal"], "default": "casual" }
  ]
}
```

Question types: `text`, `textarea`, `password`, `integer`, `float`, `multiplechoice`, `multiselect`, with `required`, `default`, `min`/`max` (length for text, value for numbers) and `choices` (a list, or a newline-separated string). Every launch asks the questions; answers are checked with the controller's rules and become extra vars that win over the template's `extra_vars`. Password answers are masked in the output and shown as `$encrypted$` in job history and notifications.

## AWX compatibility checks

YAML playbooks and role task files get diagnostics (source `awx`):

| Code | Problem |
|---|---|
| AWX001 | `vars_prompt`: jobs cannot prompt, use a survey or extra vars |
| AWX002 | `pause` without `seconds`/`minutes` waits forever |
| AWX003 | `include` was removed in ansible-core 2.16 |
| AWX004 | module not called by FQCN (setting `awxDev.lint.requireFqcn`) |
| AWX005 | collection not in the EE image or `collections/requirements.yml` (run **AWX: Refresh Collections Available in Execution Environment** first) |
| AWX006 | `lookup('env')`: only credential-injected env vars exist in a job |
| AWX007 | file paths outside the project |
| AWX008 | writes on localhost / `fetch`: discarded with the container |
| AWX009 | connection passwords hard-coded in vars instead of a Machine credential |
| AWX010 | unknown play keyword |

**Quick fixes** (lightbulb or Ctrl+.):

| Code | Fix |
|---|---|
| AWX001 | Remove `vars_prompt` and add its variables (with their defaults) to `extra_vars` in `.awxdev/job_template.yml` |
| AWX002 | Add `seconds: 30` to the pause |
| AWX003 | Change to `ansible.builtin.include_tasks` / `import_tasks` (or `import_playbook` at play level) |
| AWX004 | Use `ansible.builtin.<module>`, or fix every built-in module in the file at once |
| AWX009 | Remove the plain-text secret and open the Add Credential dialog |
| all | Ignore on this line: appends `# awx-ignore: AWXnnn` (a bare `# awx-ignore` silences every check on that line) |

Snippets: `awx-play`, `awx-survey-assert`, `awx-set-stats`, `awx-pause`, `awx-launch-jt`.

## Where things are stored

- `.awxdev/credentials.json`, `.awxdev/notifiers.json`: names and non-secret fields only. Safe to commit.
- Secrets (passwords, keys, tokens, webhook URLs): VS Code **SecretStorage** (Windows Credential Manager, macOS Keychain, libsecret), per workspace.
- During a run, secrets are written to a private data dir under the extension's global storage, mounted read-only into the container, and deleted when the job ends. Known secret values are masked in the terminal and in saved output.

### SSH key from a file (`ssh_key_file`)

A Machine credential can point at a key file instead of storing the key:

```json
{ "name": "machine", "type": "machine", "fields": { "username": "deploy", "ssh_key_file": "~/.ssh/id_ed25519" } }
```

Only the path is in `credentials.json`; the key is read from the file at each launch (so `ssh-keygen` rotations are picked up) and injected like a stored key. `~` is your home folder, relative paths are relative to the project. When set, it wins over a key stored in secret storage. In the credential editor choose **Use a key file path…**. A passphrase, if any, still goes in the credential (secret storage).

## Ready to push

The goal: a playbook that passes here runs the first time in AWX / AAP.

### Run what AWX will get
`project_source` in `.awxdev/job_template.yml` picks the files a job sees:

| value | files |
|---|---|
| `workspace` (default) | the folder as it is; the job header warns about files that are not in git or have uncommitted changes |
| `tracked` | only git-tracked files (with their uncommitted edits) |
| `head` | the last commit, exactly what the controller's project sync gets |

### Preflight
**AWX: Preflight: Ready to Push?** (checklist icon in the Jobs view) checks the project as AWX will see it, configured by `.awxdev/preflight.yml` (**AWX: Configure Preflight**):

1. **Git**: the commit being checked, uncommitted changes and files not in git (AWX won't have them).
2. **Local AWX settings**: problems in `.awxdev`.
3. **AWX compatibility** of every playbook and role task file.
4. **Syntax check in the EE**: after the project update (requirements), `ansible-playbook --syntax-check` for every playbook inside the execution environment, so missing roles, collections, modules and files are caught. `ansible-lint` runs too if the EE has it.
5. **Idempotence** for the playbooks listed under `idempotence:`. Each runs twice with the job template's credentials, inventory and survey defaults, and the second run must change nothing. **These runs change the hosts in the inventory**, unless `test_hosts: true` runs them on [throwaway test hosts](#throwaway-test-hosts).
6. **Playbooks run**: lists every playbook as run, syntax only, failed or excluded.
7. **Secrets in files** and **Improve before pushing**: see below.

The result is **READY TO PUSH** only if every playbook really ran. If nothing failed but some playbooks were only syntax-checked, or a run was skipped (missing credentials, no matching host), it is **CHECKS PASSED, NOT FULLY TESTED**. That doesn't block a push unless `strict: true`.

Results go to a terminal and the Problems panel (`awx-preflight`, `ansible-lint`); the status bar shows **Ready to push** / **Not fully tested** / **Not ready to push**. **AWX: Run Playbook and Verify Idempotence** does the two-run check for one playbook (editor "…" menu).

### Improve before pushing
After the checks, the preflight and the pre-push hook list what works but could be better, most important first:

| Level | Rule | What it finds |
|---|---|---|
| high | `AWX101` | passwords, tokens and private keys in files (**blocks the push**) |
| high | `AWX102` | tasks that can print a secret and have no `no_log: true` |
| high | `AWX105` | `ignore_errors: true` |
| high | `AWX106` | downloads without a checksum, certificate or signature checks turned off |
| medium | `AWX103` | `command`, `shell`, `raw` and `script` without `changed_when`, `creates` or `removes` |
| medium | `AWX104` | `state: latest`, and git checkouts of whatever is newest |
| medium | `AWX107` | collections and roles without a version |
| medium | `AWX108` | an execution environment tagged `latest`, or none named |
| medium | `AWX110` | variables that nothing in the project sets |
| medium | `AWX112` | tasks that were skipped in every idempotence run |
| low | `AWX109` | survey answers no playbook uses |
| low | `AWX113` | roles nothing uses |
| low | `AWX114` | plays and tasks without a name |
| low | `AWX004`, `AWX008` | short module names, files that are lost when the job ends |

Suggestions cover the files in the commits you are about to push; if everything is pushed already, the whole project. They never block the push unless you say so in `.awxdev/preflight.yml`:

```yaml
improve: changed          # changed | all | off
improve_block: [AWX101]   # add rules to enforce them, e.g. AWX102; [] blocks nothing
improve_ignore: [AWX114, "AWX101:tests/"]   # leave out a rule, everywhere or under a path
```

`# awx-ignore: AWX103` at the end of a line silences one finding. The rules that look at a single playbook also show in the editor, with quick fixes for `no_log` and `changed_when` (turn off with `awxDev.lint.improvements`).

**Secrets** are looked for in every commit that isn't on the remote yet, not only in the last one: a password that a later commit removed is still sent by the push. Only the project folder is searched, the value is never printed, and it recognises common token formats and settings named like a password, so it can't find everything. If a secret was already pushed, changing it is the only real fix.

### Pre-push hook and command line
**AWX: Install Git Pre-push Hook** makes `git push` run the preflight on the commits being pushed and block the push when it fails (`git push --no-verify` skips it once; `AWXDEV_SKIP_PREFLIGHT=1` too). The hook needs `node` on PATH and uses the same container engine.

The same checks run anywhere, for example in CI:

```powershell
node .git/hooks/awxdev-preflight.js --project . --source head
```

Options: `--source head|tracked|workspace`, `--rev <commit>`, `--image <EE>` (for everything, whatever the job templates say), `--default-image <EE>` (for templates that name none), `--engine podman|docker`, `--no-idempotence`, `--improve changed|all|off`, `--strict` (warnings fail too, including playbooks that were not run), `--json`. Exit code 0 = no check failed (with `--strict` also: every playbook ran), 1 = not ready. Outside VS Code, credentials can't read VS Code's secret storage: machine credentials with `ssh_key_file` work, others make the idempotence check skip. With `test_hosts: true`, machine credentials need no secrets at all.

## Working in a dev container

You can open the project inside its execution environment with the [Dev Containers](https://marketplace.visualstudio.com/items?itemName=ms-vscode-remote.remote-containers) extension. Dev Containers then pulls the image and manages the container.

1. In a normal window, run **AWX: Set Up Dev Container**. It writes `.devcontainer/awx-ee/` with the job template's EE image and a copy of this extension. With Podman it offers to set `dev.containers.dockerPath` to `podman` and, on Windows, to turn off `dev.containers.executeInWSL`. Those settings apply to every project.
2. Choose **Reopen in Container**. Jobs now run directly in that container.

| | Normal window, preflight, pre-push hook | Dev container |
|---|---|---|
| Container | a new one for every job | one, kept until you rebuild it |
| Project, requirements, credentials | fresh for every job | fresh for every job |
| Other changes a playbook makes to `localhost` (`/tmp`, home folder, installed packages) | gone after the job | **stay until you rebuild** |

So use the dev container for editing and quick runs, and the preflight to decide whether to push. The preflight and the pre-push hook don't run inside the dev container: there, the hook blocks the push and asks you to push from outside.

- **SSH keys**: only the files named by `ssh_key_file` are shared, read-only, and only if written as `~/...`. After changing a key or the EE, run the setup again and rebuild.
- **Forwarded SSH agent**: jobs don't see it, so they can only use the keys of their credentials.
- **`localhost` in notifier URLs** means the container. To reach a service on your computer, it must listen on all interfaces (not only `127.0.0.1`), and the URL needs an address the container can reach:
  - Podman on Windows: `host.containers.internal` is Podman's Linux VM, not Windows. Use the address after `via` in `wsl -d podman-machine-default ip route show default`. It can change after a restart.
  - Docker Desktop: `host.docker.internal` (not tested).
- **Image**: it needs `tar` and what the VS Code server needs (glibc, libstdc++). `awx-ee` works.
- **After updating this extension**, rebuild the container to get the new version there.

## Live updates

The extension re-reads its files whenever they change: `.awxdev/*`, `collections/` and `roles/requirements.yml`, and the inventory file named in the job template. It picks up edits from the sidebar, from your editor while you type (before you save), and on disk (git checkout, other tools). Views, the EE in the status bar and the playbook checks update on their own.

- **Problems in the config files** show in the Problems panel as you type (source `awx-config`): invalid JSON/YAML, credential or notifier names in the job template that don't exist, unknown types, an `ssh_key_file` that is missing or is the `.pub` file, secrets typed into `credentials.json`, survey mistakes.
- A broken `credentials.json` or `notifiers.json` shows as a red row in its view, and the sidebar won't write to it until it is fixed, so nothing in it is lost.
- Launching a job **saves** edited config files first (listed in the job header) and **refuses to run** if one is broken, instead of running with defaults.
- After a newer version of the extension is installed, a notification offers **Reload Window**: VS Code keeps running the old version until then.

## Settings

| Setting | Default | |
|---|---|---|
| `awxDev.executionEnvironment.image` | `quay.io/ansible/awx-ee:latest` | Default EE; per project via `execution_environment` in the job template (**AWX: Select Execution Environment**) |
| `awxDev.executionEnvironment.pull` | `missing` | `missing`, `always`, `never` |
| `awxDev.container.engine` | `auto` | Prefers podman, then docker |
| `awxDev.container.startAutomatically` | `false` | Start Podman's virtual machine without asking when an AWX project opens |
| `awxDev.container.extraArgs` | `[]` | e.g. `["--network=host"]`; rootless podman on Linux: `["--userns=keep-id"]` |
| `awxDev.container.selinuxRelabel` | `false` | Adds `:Z` to mounts on SELinux hosts |
| `awxDev.run.hostKeyChecking` | `false` | Controller default is off |
| `awxDev.run.installRequirements` | `true` | Project-update step before each run |
| `awxDev.run.keepJobs` | `25` | Job history size |
| `awxDev.lint.enabled` / `awxDev.lint.requireFqcn` | `true` | Compatibility diagnostics |

## Limitations

- On Windows, containers can't read folders nested more than 16 levels below the drive (a WSL limit). Keep projects on a shorter path.
- No workflows, approvals, schedules or inventory sources (cloud/dynamic inventory plugins still work if you point `inventory` in the job template at a plugin config file in the project).
- Slack uses an incoming webhook or a bot token; email uses SMTP.

## Development

```powershell
npm install
npm run compile
npm test
npm run package
```
