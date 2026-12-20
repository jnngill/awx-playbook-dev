import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Exec, ExecResult, checkEngine, engineAdvice, verifyEngine } from '../src/engineCheck';

const ok = (out = ''): ExecResult => ({ code: 0, out, err: '' });
const fail = (err: string, code = 125): ExecResult => ({ code, out: '', err });
const none: ExecResult = { code: -1, out: '', err: 'spawn ENOENT', notFound: true };

/** Answers by the start of the command line; anything else is not found. */
const fake = (answers: Record<string, ExecResult | ((args: string[]) => ExecResult)>, log: string[] = []): Exec => async (cmd, args) => {
  const line = [cmd, ...args].join(' ');
  log.push(line);
  const key = Object.keys(answers).filter(k => line.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  const a = key ? answers[key] : none;
  return typeof a === 'function' ? a(args) : a;
};
const podman = { 'podman --version': ok('podman version 5.8.1'), 'podman info': ok('{"host":{}}') };
const down = { ...podman, 'podman info': fail('Error: unable to connect to Podman socket: connection refused') };
const engines = ['podman', 'docker'];
const base = { engines, platform: 'win32' as const, exists: () => false };

test('engine: installed or not', async () => {
  let s = await checkEngine({ ...base, exec: fake({}) });
  assert.equal(s.problem, 'missing');
  s = await checkEngine({ ...base, exec: fake({}), exists: f => /RedHat/.test(f) });
  assert.equal(s.problem, 'not-on-path');
  s = await checkEngine({ ...base, exec: fake(podman) });
  assert.deepEqual([s.ok, s.verified, s.engine, s.version], [true, false, 'podman', '5.8.1']);
  s = await checkEngine({ ...base, exec: fake({ 'docker --version': ok('Docker version 29.1.0, build x'), 'docker info': ok('{"OSType":"linux"}') }) });
  assert.deepEqual([s.ok, s.engine, s.version], [true, 'docker', '29.1.0']);
});

test('engine: Podman machine missing, stopped, starting, or running without an answer', async () => {
  const machines = (list: unknown) => checkEngine({ ...base, exec: fake({ ...down, 'podman machine list': ok(JSON.stringify(list)) }) });
  let s = await machines([]);
  assert.equal(s.problem, 'no-machine');
  assert.deepEqual(s.fix!.args, ['machine', 'init', '--now']);
  s = await machines([{ Name: 'other', Running: false }, { Name: 'main*', Default: true, Running: false }]);
  assert.equal(s.problem, 'stopped');
  assert.deepEqual(s.fix!.args, ['machine', 'start', 'main']);
  assert.match(engineAdvice(s), /Fix: podman machine start main$/);
  s = await machines([{ Name: 'main', Default: true, Running: false, Starting: true }]);
  assert.deepEqual([s.problem, s.fix], ['stopped', undefined]);
  s = await machines([{ Name: 'main', Default: true, Running: true }]);
  assert.deepEqual([s.problem, s.detail], ['no-answer', 'Error: unable to connect to Podman socket: connection refused']);
  s = await checkEngine({ ...base, platform: 'linux', exec: fake(down) });
  assert.equal(s.problem, 'no-answer'); // no machines on Linux
});

test('engine: Docker stopped, forbidden, Windows containers', async () => {
  const docker = (info: ExecResult, platform: NodeJS.Platform = 'linux') => checkEngine({ ...base, platform, engines: ['docker'], exec: fake({ 'docker --version': ok('Docker version 29.1.0'), 'docker info': info }) });
  assert.equal((await docker(fail('Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?', 1))).problem, 'stopped');
  assert.equal((await docker(ok('{"ServerErrors":["error during connect: open //./pipe/dockerDesktopLinuxEngine"]}'), 'win32')).problem, 'stopped');
  assert.equal((await docker(fail('permission denied while trying to connect to the Docker daemon socket', 1))).problem, 'permission');
  assert.equal((await docker(ok('{"OSType":"windows"}'), 'win32')).problem, 'windows-containers');
  assert.equal((await docker({ code: -1, out: '', err: '', timedOut: true })).problem, 'stopped');
});

test('engine: the test container', async () => {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'awxdev-eng-'));
  const mount = (args: string[]) => args.find(a => a.includes(':/awxdev-check:'))!.split(':/awxdev-check')[0];
  const works = (args: string[]) => {
    fs.copyFileSync(path.join(mount(args), 'in'), path.join(mount(args), 'out'));
    return ok();
  };
  const image = { ...podman, 'podman image inspect': ok('abc') };
  const log: string[] = [];
  const verify = (answers: Parameters<typeof fake>[0], project?: string) => verifyEngine({ ...base, exec: fake(answers, log), image: 'ee:1', storage, project, extraArgs: ['--network=host'] });
  try {
    let s = await verify({ ...image, 'podman run': works }, 'C:\\p');
    assert.deepEqual([s.ok, s.verified], [true, true]);
    const run = log.find(l => l.startsWith('podman run'))!;
    assert.match(run, /--pull=never .*C:\\p:\/awxdev-project:ro --network=host ee:1 -c /);

    log.length = 0;
    s = await verify({ ...podman, 'podman image inspect': fail('no such image') });
    assert.deepEqual([s.ok, s.verified, s.imageMissing, s.fix!.args.join(' ')], [true, false, true, 'pull ee:1']);
    assert.ok(!log.some(l => /podman (run|pull)/.test(l))); // never downloads by itself

    assert.equal((await verify({ ...image, 'podman run': fail('Error: crun: exec format error') })).problem, 'run');
    assert.equal((await verify({ ...image, 'podman run': ok() })).problem, 'storage'); // nothing was written
    assert.equal((await verify({ ...image, 'podman run': fail('', 43) })).problem, 'not-an-ee');
    assert.equal((await verify({ ...image, 'podman run': a => (a.some(x => x.includes(':/awxdev-project:')) ? fail('statfs /p: no such file or directory') : works(a)) }, 'C:\\p')).problem, 'project');
    assert.equal((await verify({ ...image, 'podman run': works }, 'C:\\' + Array(18).fill('d').join('\\'))).problem, 'project');

    log.length = 0;
    s = await verify({ ...image, 'podman run': { code: -1, out: '', err: '', timedOut: true }, 'podman rm': ok() });
    assert.equal(s.problem, 'run');
    assert.ok(log.some(l => /^podman rm -f awxdev-check-/.test(l)));
    assert.deepEqual(fs.readdirSync(path.join(storage, 'check')), []);
  } finally {
    fs.rmSync(storage, { recursive: true, force: true });
  }
});
