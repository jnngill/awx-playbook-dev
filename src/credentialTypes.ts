// Credential types and how they are injected into a job, modelled on the controller's built-in
// credential types (machine, vault, cloud) and custom credential type injectors.
// Pure module: no vscode imports so it can be unit-tested.

export interface FieldDef {
  id: string;
  label: string;
  secret?: boolean;
  optional?: boolean;
  multiline?: boolean;
  choices?: string[];
  placeholder?: string;
}

export interface CredTypeDef {
  id: string;
  label: string;
  icon: string;
  fields: FieldDef[];
}

export const BECOME_METHODS = ['', 'sudo', 'su', 'pbrun', 'pfexec', 'doas', 'dzdo', 'pmrun', 'runas', 'enable', 'machinectl', 'ksu'];

export const CRED_TYPES: CredTypeDef[] = [
  {
    id: 'machine',
    label: 'Machine (SSH)',
    icon: 'key',
    fields: [
      { id: 'username', label: 'Username', optional: true },
      { id: 'password', label: 'Password', secret: true, optional: true },
      { id: 'ssh_key_data', label: 'SSH private key', secret: true, optional: true, multiline: true },
      { id: 'ssh_key_unlock', label: 'Private key passphrase', secret: true, optional: true },
      { id: 'become_method', label: 'Privilege escalation method', optional: true, choices: BECOME_METHODS },
      { id: 'become_username', label: 'Privilege escalation username', optional: true },
      { id: 'become_password', label: 'Privilege escalation password', secret: true, optional: true },
    ],
  },
  {
    id: 'vault',
    label: 'Vault',
    icon: 'lock',
    fields: [
      { id: 'vault_password', label: 'Vault password', secret: true },
      { id: 'vault_id', label: 'Vault identifier (optional)', optional: true, placeholder: 'prod' },
    ],
  },
  {
    id: 'aws',
    label: 'Amazon Web Services',
    icon: 'cloud',
    fields: [
      { id: 'username', label: 'Access key' },
      { id: 'password', label: 'Secret key', secret: true },
      { id: 'security_token', label: 'STS token', secret: true, optional: true },
    ],
  },
  {
    id: 'azure_rm',
    label: 'Microsoft Azure Resource Manager',
    icon: 'cloud',
    fields: [
      { id: 'subscription', label: 'Subscription ID' },
      { id: 'client', label: 'Client ID' },
      { id: 'secret', label: 'Client secret', secret: true },
      { id: 'tenant', label: 'Tenant ID' },
    ],
  },
  {
    id: 'vmware',
    label: 'VMware vCenter',
    icon: 'vm',
    fields: [
      { id: 'host', label: 'vCenter host' },
      { id: 'username', label: 'Username' },
      { id: 'password', label: 'Password', secret: true },
    ],
  },
  {
    id: 'controller',
    label: 'Red Hat Ansible Automation Platform',
    icon: 'server-environment',
    fields: [
      { id: 'host', label: 'Platform gateway / controller URL', placeholder: 'https://aap.example.com' },
      { id: 'username', label: 'Username', optional: true },
      { id: 'password', label: 'Password', secret: true, optional: true },
      { id: 'oauth_token', label: 'OAuth token', secret: true, optional: true },
      { id: 'verify_ssl', label: 'Verify SSL', choices: ['true', 'false'] },
    ],
  },
  {
    id: 'galaxy',
    label: 'Ansible Galaxy / Automation Hub API Token',
    icon: 'package',
    fields: [
      { id: 'url', label: 'Galaxy server URL', placeholder: 'https://console.redhat.com/api/automation-hub/content/published/' },
      { id: 'auth_url', label: 'Auth server URL (optional)', optional: true, placeholder: 'https://sso.redhat.com/auth/realms/redhat-external/protocol/openid-connect/token' },
      { id: 'token', label: 'API token', secret: true, optional: true },
    ],
  },
  {
    id: 'custom',
    label: 'Custom (env vars / extra vars / files)',
    icon: 'symbol-property',
    fields: [],
  },
];

/** A custom credential entry, like one input + injector pair of a custom credential type. */
export interface CustomEntry {
  inject: 'env' | 'extra_var' | 'file';
  /** env var or extra var name. For 'file' the env var that receives the file path. */
  name: string;
  secret: boolean;
}

export interface CredentialMeta {
  name: string;
  type: string;
  description?: string;
  /** Non-secret field values. */
  fields: Record<string, string>;
  /** Only for type 'custom'. */
  entries?: CustomEntry[];
}

export interface Injection {
  env: Record<string, string>;
  extraVars: Record<string, unknown>;
  /** regex -> answer, written to ansible-runner env/passwords (pexpect, as the controller does). */
  passwords: Record<string, string>;
  cmdline: string[];
  sshKey?: string;
  /** Files written next to the runner env (name -> content). */
  files: Record<string, string>;
  /** Galaxy / Automation Hub servers, used only for the requirements install ("project update"). */
  galaxyServers: { url: string; authUrl?: string; token?: string }[];
}

export const CONTAINER_ENV_DIR = '/runner/env';

export function emptyInjection(): Injection {
  return { env: {}, extraVars: {}, passwords: {}, cmdline: [], files: {}, galaxyServers: [] };
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Check the controller's rules on which credentials can be combined on one job. */
export function validateCombination(creds: CredentialMeta[]): string[] {
  const problems: string[] = [];
  const count = new Map<string, number>();
  const vaultIds = new Map<string, number>();
  for (const c of creds) {
    if (c.type === 'vault') {
      const id = c.fields.vault_id ?? '';
      vaultIds.set(id, (vaultIds.get(id) ?? 0) + 1);
    } else if (c.type !== 'custom' && c.type !== 'galaxy') {
      count.set(c.type, (count.get(c.type) ?? 0) + 1);
    }
  }
  for (const [t, n] of count) if (n > 1) problems.push(`Only one ${CRED_TYPES.find(x => x.id === t)?.label ?? t} credential can be attached to a job (found ${n}).`);
  for (const [id, n] of vaultIds) if (n > 1) problems.push(`Vault credentials need distinct vault IDs; ${n} use "${id || '(none)'}".`);
  return problems;
}

export function injectCredential(meta: CredentialMeta, secrets: Record<string, string>, into: Injection) {
  const v = (id: string) => (secrets[id] ?? meta.fields[id] ?? '').toString();
  switch (meta.type) {
    case 'machine': {
      if (v('username')) into.cmdline.push('-u', v('username'));
      if (v('password')) {
        into.cmdline.push('--ask-pass');
        into.passwords['^SSH [pP]assword:\\s*?$'] = v('password');
      }
      if (v('ssh_key_data')) {
        const key = v('ssh_key_data').replace(/\r\n/g, '\n');
        into.sshKey = key.endsWith('\n') ? key : key + '\n';
      }
      if (v('ssh_key_unlock')) into.passwords['^Enter passphrase for .*:\\s*?$'] = v('ssh_key_unlock');
      if (v('become_method')) into.cmdline.push('--become-method', v('become_method'));
      if (v('become_username')) into.cmdline.push('--become-user', v('become_username'));
      if (v('become_password')) {
        into.cmdline.push('--ask-become-pass');
        into.passwords['^BECOME [pP]assword.*:\\s*?$'] = v('become_password');
      }
      break;
    }
    case 'vault': {
      const id = v('vault_id');
      if (id) {
        into.cmdline.push('--vault-id', `${id}@prompt`);
        into.passwords[`^Vault password \\(${escapeRe(id)}\\):\\s*?$`] = v('vault_password');
      } else {
        into.cmdline.push('--ask-vault-pass');
        into.passwords['^Vault password:\\s*?$'] = v('vault_password');
      }
      break;
    }
    case 'aws':
      into.env.AWS_ACCESS_KEY_ID = v('username');
      into.env.AWS_ACCESS_KEY = v('username');
      into.env.AWS_SECRET_ACCESS_KEY = v('password');
      into.env.AWS_SECRET_KEY = v('password');
      if (v('security_token')) {
        into.env.AWS_SECURITY_TOKEN = v('security_token');
        into.env.AWS_SESSION_TOKEN = v('security_token');
      }
      break;
    case 'azure_rm':
      into.env.AZURE_SUBSCRIPTION_ID = v('subscription');
      into.env.AZURE_CLIENT_ID = v('client');
      into.env.AZURE_SECRET = v('secret');
      into.env.AZURE_TENANT = v('tenant');
      break;
    case 'vmware':
      into.env.VMWARE_HOST = v('host');
      into.env.VMWARE_USER = v('username');
      into.env.VMWARE_PASSWORD = v('password');
      break;
    case 'controller': {
      const verify = v('verify_ssl') || 'true';
      const set = (prefixes: string[], suffix: string, val: string) => {
        if (val) for (const p of prefixes) into.env[p + suffix] = val;
      };
      // CONTROLLER_* (ansible.controller / awx.awx), TOWER_* (legacy), AAP_* (ansible.platform, AAP 2.5+)
      set(['CONTROLLER_', 'TOWER_'], 'HOST', v('host'));
      set(['AAP_'], 'HOSTNAME', v('host'));
      set(['CONTROLLER_', 'TOWER_', 'AAP_'], 'USERNAME', v('username'));
      set(['CONTROLLER_', 'TOWER_', 'AAP_'], 'PASSWORD', v('password'));
      set(['CONTROLLER_', 'TOWER_'], 'OAUTH_TOKEN', v('oauth_token'));
      set(['AAP_'], 'TOKEN', v('oauth_token'));
      set(['CONTROLLER_', 'TOWER_'], 'VERIFY_SSL', verify);
      set(['AAP_'], 'VALIDATE_CERTS', verify);
      break;
    }
    case 'galaxy':
      into.galaxyServers.push({ url: v('url'), authUrl: v('auth_url') || undefined, token: v('token') || undefined });
      break;
    case 'custom': {
      let fileNo = 0;
      for (const e of meta.entries ?? []) {
        const val = v(e.name);
        if (e.inject === 'env') into.env[e.name] = val;
        else if (e.inject === 'extra_var') into.extraVars[e.name] = val;
        else {
          const fname = `cred_file_${safe(meta.name)}_${fileNo++}`;
          into.files[fname] = val;
          into.env[e.name] = `${CONTAINER_ENV_DIR}/${fname}`;
        }
      }
      break;
    }
  }
}

export function looksLikePrivateKey(text: string): boolean {
  return /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
}

/** Expand "~" to the home folder; resolve relative paths against the project root. */
export function expandKeyPath(p: string, home: string, root: string, join: (...parts: string[]) => string, isAbsolute: (p: string) => boolean): string {
  const t = p.trim();
  if (t === '~') return home;
  if (/^~[\\/]/.test(t)) return join(home, t.slice(2));
  return isAbsolute(t) ? t : join(root, t);
}

/** Show a path under the home folder as ~/..., so the JSON works for anyone with the same layout. */
export function contractHome(p: string, home: string): string {
  const norm = (s: string) => s.replace(/\\/g, '/');
  const np = norm(p);
  const nh = norm(home).replace(/\/$/, '');
  return np.toLowerCase().startsWith(nh.toLowerCase() + '/') ? '~/' + np.slice(nh.length + 1) : np;
}

/**
 * For a machine credential with "ssh_key_file" in credentials.json, read the key at launch.
 * The file wins over a key stored in secret storage. Returns the secrets to inject.
 */
export function resolveKeyFile(
  meta: CredentialMeta,
  secrets: Record<string, string>,
  readKey: (file: string) => string
): { secrets: Record<string, string>; keyPath?: string } {
  const file = meta.type === 'machine' ? (meta.fields.ssh_key_file ?? '').trim() : '';
  if (!file) return { secrets };
  let text: string;
  try {
    text = readKey(file);
  } catch (e) {
    throw new Error(`Credential "${meta.name}": cannot read ssh_key_file "${file}": ${(e as Error).message}`);
  }
  if (!looksLikePrivateKey(text)) throw new Error(`Credential "${meta.name}": ssh_key_file "${file}" is not a private key (expected "-----BEGIN ... PRIVATE KEY-----"). Use the private key, not the .pub file.`);
  return { secrets: { ...secrets, ssh_key_data: text }, keyPath: file };
}

function safe(s: string) {
  return s.replace(/[^A-Za-z0-9_]/g, '_');
}

/** Values that must never show up in output we display or keep. */
export function secretValues(inj: Injection): string[] {
  const vals = [...Object.values(inj.passwords)];
  if (inj.sshKey) vals.push(inj.sshKey.trim());
  return vals.filter(v => v && v.length >= 4);
}
