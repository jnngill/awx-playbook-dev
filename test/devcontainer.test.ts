import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { devContainerJson } from '../src/devContainerConfig';
import { HOOK_MARK, hookBody, replaceHook } from '../src/hook';
import { devContainerImage, inDevContainer, keyHome, localJobEnv } from '../src/hostEnv';
import { buildVsix, crc32 } from '../src/vsix';

test('dev container: config shares only the named key files', () => {
  const parse = (s: string) => JSON.parse(s.split('\n').filter(l => !l.startsWith('//')).join('\n'));
  const win = parse(devContainerJson({ image: 'img', keyFiles: ['~/.ssh/id_ed25519'], platform: 'win32', podman: true }));
  assert.deepEqual(win.mounts, ['source=${localEnv:USERPROFILE}/.ssh/id_ed25519,target=/awxdev/home/.ssh/id_ed25519,type=bind,readonly']);
  assert.equal(win.runArgs, undefined);
  const linux = parse(devContainerJson({ image: 'img', keyFiles: [], platform: 'linux', podman: true }));
  assert.equal(linux.mounts, undefined);
  assert.equal(linux.runArgs.length, 2);
});

test('dev container: job environment drops the forwarded SSH agent and VS Code variables', () => {
  const env = { PATH: '/runner/.vscode-server/bin/x/bin:/usr/bin', SSH_AUTH_SOCK: '/tmp/a', VSCODE_PID: '1', GIT_ASKPASS: 'x', HOME: '/runner', ANSIBLE_X: 'kept', AWXDEV_DEVCONTAINER: '1' };
  assert.deepEqual(localJobEnv(env), { PATH: '/usr/bin', HOME: '/runner', ANSIBLE_X: 'kept' });
  assert.equal(inDevContainer({}), false);
  assert.equal(keyHome({}), os.homedir());
  assert.equal(keyHome({ AWXDEV_DEVCONTAINER: '1' }), '/awxdev/home');
  assert.equal(devContainerImage({ AWXDEV_DEVCONTAINER_IMAGE: 'x' }), undefined);
});

test('hook: replaced and removed cleanly, and blocks inside the dev container', () => {
  const mine = `#!/bin/sh\necho before\n\n${hookBody('', 'img')}\necho after\n`;
  assert.equal(replaceHook(mine, 'NEW'), '#!/bin/sh\necho before\n\nNEW\necho after\n');
  assert.doesNotMatch(replaceHook(mine, ''), /awxdev/);
  const old = `#!/bin/sh\n${HOOK_MARK}\nif x; then\n  y\nfi\n`; // as 0.6 wrote it
  assert.equal(replaceHook(old, 'NEW'), '#!/bin/sh\nNEW\n');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-')), 'pre-push');
  fs.writeFileSync(f, mine);
  assert.throws(() => execFileSync('bash', [f], { env: { ...process.env, AWXDEV_DEVCONTAINER: '1' }, stdio: 'pipe' }), /outside the dev container|Command failed/);
});

test('vsix: packs the extension as a readable zip', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-')), 'x.vsix');
  const data = buildVsix(process.cwd());
  fs.writeFileSync(f, data);
  assert.ok(data.equals(buildVsix(process.cwd())));
  assert.ok(data.includes('extension/package.json'));
});
