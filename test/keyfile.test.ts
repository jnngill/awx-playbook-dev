import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { CredentialMeta, contractHome, emptyInjection, expandKeyPath, injectCredential, resolveKeyFile } from '../src/credentialTypes';

const KEY = '-----BEGIN OPENSSH PRIVATE KEY-----\r\nAAAA\r\n-----END OPENSSH PRIVATE KEY-----\r\n';
const W = path.win32;

test('ssh_key_file: path expansion', () => {
  assert.equal(expandKeyPath('~/.ssh/id_ed25519', 'C:\\Users\\me', 'C:\\proj', W.join, W.isAbsolute), 'C:\\Users\\me\\.ssh\\id_ed25519');
  assert.equal(expandKeyPath('~\\.ssh\\id_rsa', 'C:\\Users\\me', 'C:\\proj', W.join, W.isAbsolute), 'C:\\Users\\me\\.ssh\\id_rsa');
  assert.equal(expandKeyPath('D:\\keys\\k', 'C:\\Users\\me', 'C:\\proj', W.join, W.isAbsolute), 'D:\\keys\\k');
  assert.equal(expandKeyPath('keys/dev', 'C:\\Users\\me', 'C:\\proj', W.join, W.isAbsolute), 'C:\\proj\\keys\\dev');
  assert.equal(expandKeyPath('~/.ssh/k', '/home/me', '/p', path.posix.join, path.posix.isAbsolute), '/home/me/.ssh/k');
  assert.equal(contractHome('C:\\Users\\me\\.ssh\\id_ed25519', 'C:\\Users\\me'), '~/.ssh/id_ed25519');
  assert.equal(contractHome('D:\\keys\\k', 'C:\\Users\\me'), 'D:/keys/k');
});

test('ssh_key_file: read at launch, wins over stored key, injected like a stored key', () => {
  const meta: CredentialMeta = { name: 'machine', type: 'machine', fields: { username: 'deploy', ssh_key_file: '~/.ssh/id_ed25519' } };
  let asked = '';
  const r = resolveKeyFile(meta, { ssh_key_data: 'OLD', become_password: 'b' }, f => ((asked = f), KEY));
  assert.equal(asked, '~/.ssh/id_ed25519');
  assert.equal(r.keyPath, '~/.ssh/id_ed25519');
  assert.equal(r.secrets.ssh_key_data, KEY);
  assert.equal(r.secrets.become_password, 'b');
  const inj = emptyInjection();
  injectCredential(meta, r.secrets, inj);
  assert.equal(inj.sshKey, '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n');
});

test('ssh_key_file: clear errors, and no-op without the field', () => {
  const meta: CredentialMeta = { name: 'm', type: 'machine', fields: { ssh_key_file: 'nope' } };
  assert.throws(() => resolveKeyFile(meta, {}, () => { throw new Error('ENOENT'); }), /cannot read ssh_key_file "nope": ENOENT/);
  assert.throws(() => resolveKeyFile(meta, {}, () => 'ssh-ed25519 AAAA me@pc'), /not a private key.*\.pub/);
  const plain = resolveKeyFile({ name: 'm', type: 'machine', fields: {} }, { x: '1' }, () => { throw new Error('should not read'); });
  assert.deepEqual(plain, { secrets: { x: '1' } });
  assert.deepEqual(resolveKeyFile({ name: 'v', type: 'vault', fields: { ssh_key_file: 'x' } }, {}, () => KEY).secrets, {});
});
