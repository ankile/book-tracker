import assert from 'node:assert/strict';
import {execFileSync, spawn, spawnSync} from 'node:child_process';
import {copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

import {emulatorConfig, emulatorEnv, freePorts, HOST, type RunPorts} from '../emulator-config.ts';
import {DEFAULT_EMULATOR_PORTS, EMULATOR_PORT_VARIABLES, emulatorPorts, portFrom} from '../src/lib/firebase/emulatorPorts.ts';

const PORTS: RunPorts = {
  firestore: 41001, firestoreWebsocket: 41002, auth: 41003, functions: 41004,
  hub: 41005, logging: 41006, eventarc: 41007, tasks: 41008, devServer: 41009,
};

async function firebaseJson(): Promise<Record<string, unknown> & {emulators: Record<string, {port?: number}>}> {
  return JSON.parse(await readFile('firebase.json', 'utf8')) as Record<string, unknown> & {emulators: Record<string, {port?: number}>};
}

test('without a run\'s variables every side dials firebase.json\'s ports', async () => {
  const {emulators} = await firebaseJson();
  assert.deepEqual(DEFAULT_EMULATOR_PORTS, {
    firestore: emulators.firestore.port,
    auth: emulators.auth.port,
    functions: emulators.functions.port,
  });
  assert.deepEqual(emulatorPorts({}), DEFAULT_EMULATOR_PORTS);
});

test('a run\'s variables move every port, and a malformed one throws', () => {
  assert.deepEqual(emulatorPorts(emulatorEnv(PORTS)), {firestore: 41001, auth: 41003, functions: 41004});
  assert.deepEqual(emulatorEnv(PORTS), {
    VITE_FIRESTORE_EMULATOR_PORT: '41001',
    VITE_AUTH_EMULATOR_PORT: '41003',
    VITE_FUNCTIONS_EMULATOR_PORT: '41004',
    E2E_DEV_PORT: '41009',
  });
  assert.equal(portFrom({}, 'E2E_DEV_PORT', 5176), 5176);
  for (const bad of ['', '0', '65536', '80a', ' 8080', '123456']) {
    assert.throws(() => emulatorPorts({[EMULATOR_PORT_VARIABLES.auth]: bad}), /VITE_AUTH_EMULATOR_PORT must be a TCP port/, bad);
  }
});

test('the run\'s config pins every emulator port to the run and keeps the rest of firebase.json', async () => {
  const base = await firebaseJson();
  const config = emulatorConfig(base, PORTS) as typeof base;
  for (const key of Object.keys(base)) {
    if (key !== 'emulators') assert.deepEqual(config[key], base[key], key);
  }
  assert.deepEqual(config.emulators, {
    ...base.emulators,
    firestore: {host: HOST, port: 41001, websocketPort: 41002},
    auth: {host: HOST, port: 41003},
    functions: {host: HOST, port: 41004},
    hub: {host: HOST, port: 41005},
    logging: {host: HOST, port: 41006},
    eventarc: {host: HOST, port: 41007},
    tasks: {host: HOST, port: 41008},
    ui: {enabled: false},
  });
  assert.equal((config.emulators as Record<string, unknown>).singleProjectMode, true);
  // firebase.json itself still names the fixed defaults.
  assert.equal(base.emulators.firestore.port, 8080);
});

test('freePorts hands out distinct ports nothing is listening on', async () => {
  const ports = Object.values(await freePorts());
  assert.equal(ports.length, 9);
  assert.equal(new Set(ports).size, 9);
  for (const port of ports) {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, HOST, resolve);
    });
    await new Promise((resolve) => server.close(resolve));
  }
});

function importedJson(module: string, expression: string, env: Record<string, string>): unknown {
  const script = `const m = await import(${JSON.stringify(module)}); console.log(JSON.stringify(${expression}));`;
  const clean = {...process.env};
  for (const name of [...Object.values(EMULATOR_PORT_VARIABLES), 'E2E_DEV_PORT', 'VITE_EMULATOR']) delete clean[name];
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {env: {...clean, ...env}, encoding: 'utf8'}));
}

test('the dev-mode CSP admits the run\'s emulator ports, and production admits none', () => {
  const connect = (env: Record<string, string>) =>
    importedJson('./svelte.config.ts', 'm.default.kit.csp.directives["connect-src"].filter((s) => s.includes("127.0.0.1"))', env);
  assert.deepEqual(connect({VITE_EMULATOR: '1', ...emulatorEnv(PORTS)}), [
    'http://127.0.0.1:41003', 'http://127.0.0.1:41001', 'http://127.0.0.1:41004', 'ws://127.0.0.1:41001',
  ]);
  assert.deepEqual(connect({VITE_EMULATOR: '1'}), [
    'http://127.0.0.1:9099', 'http://127.0.0.1:8080', 'http://127.0.0.1:5001', 'ws://127.0.0.1:8080',
  ]);
  assert.deepEqual(connect(emulatorEnv(PORTS)), []);
});

test('Playwright loads the dev server on the run\'s port, 5176 by default', () => {
  const server = (env: Record<string, string>) =>
    importedJson('./playwright.config.ts', '[m.default.use.baseURL, m.default.webServer.command, m.default.webServer.url]', env);
  assert.deepEqual(server(emulatorEnv(PORTS)), [
    'http://127.0.0.1:41009',
    'VITE_EMULATOR=1 npm run dev -- --host 127.0.0.1 --port 41009 --strictPort',
    'http://127.0.0.1:41009/',
  ]);
  assert.deepEqual(server({}), [
    'http://127.0.0.1:5176',
    'VITE_EMULATOR=1 npm run dev -- --host 127.0.0.1 --port 5176 --strictPort',
    'http://127.0.0.1:5176/',
  ]);
});

test('the emulator suites run through emulator-exec.ts, and the dev client dials the run\'s ports', async () => {
  const scripts = (JSON.parse(await readFile('package.json', 'utf8')) as {scripts: Record<string, string>}).scripts;
  for (const name of ['test:rules', 'test:e2e', 'test:catalog-emulator']) {
    assert.match(scripts[name], / node emulator-exec\.ts --only [a-z,]+ --project [a-z0-9-]+ "/, name);
  }
  for (const [name, script] of Object.entries(scripts)) {
    assert.doesNotMatch(script, /emulators:exec/, `${name} runs the emulators on firebase.json's fixed ports`);
  }
  const runner = await readFile('emulator-exec.ts', 'utf8');
  assert.ok(runner.includes("'firebase-tools@15.24.0', '--', 'firebase', '--config', configName, 'emulators:exec'"));
  for (const [file, call] of [
    ['db.ts', "connectFirestoreEmulator(db, '127.0.0.1', emulatorPorts(import.meta.env).firestore)"],
    ['auth.ts', 'connectAuthEmulator(auth, `http://127.0.0.1:${emulatorPorts(import.meta.env).auth}`'],
    ['functions.ts', "connectFunctionsEmulator(fns, '127.0.0.1', emulatorPorts(import.meta.env).functions)"],
  ] as const) {
    assert.ok((await readFile(`src/lib/firebase/${file}`, 'utf8')).includes(call), file);
  }
});

// The runner in a scratch copy, with a stub `npm` first on PATH standing in
// for the CLI: it starts a grandchild that outlives it unless the signal
// reaches the whole group, records both pids, and runs until the
// grandchild exits (or exits at once with STUB_EXIT).
// A node script, not sh: sh starts a background job with SIGINT ignored.
const STUB_NPM = `#!${process.execPath}
const {spawn} = require('node:child_process');
const {renameSync, writeFileSync} = require('node:fs');
if (process.env.STUB_EXIT) process.exit(Number(process.env.STUB_EXIT));
const grandchild = spawn('sleep', ['300'], {stdio: 'ignore'});
writeFileSync(process.env.STUB_PIDS + '.tmp', process.pid + ' ' + grandchild.pid);
renameSync(process.env.STUB_PIDS + '.tmp', process.env.STUB_PIDS);
`;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function scratchRunner(): Promise<{dir: string; env: NodeJS.ProcessEnv; pidsFile: string}> {
  const dir = await mkdtemp(join(tmpdir(), 'emulator-exec-'));
  await mkdir(join(dir, 'src/lib/firebase'), {recursive: true});
  await mkdir(join(dir, 'bin'));
  for (const file of ['emulator-exec.ts', 'emulator-config.ts', 'firebase.json', 'src/lib/firebase/emulatorPorts.ts']) {
    await copyFile(file, join(dir, file));
  }
  await writeFile(join(dir, 'bin/npm'), STUB_NPM, {mode: 0o755});
  const pidsFile = join(dir, 'stub.pids');
  return {dir, pidsFile, env: {...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, STUB_PIDS: pidsFile}};
}

const execConfigs = async (dir: string) => (await readdir(dir)).filter((name) => /^\.firebase-exec-\d+\.json$/.test(name));

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`a ${signal} to emulator-exec reaches the CLI's whole process group and removes the run's config`, async () => {
    const {dir, env, pidsFile} = await scratchRunner();
    let pids: number[] = [];
    try {
      const runner = spawn(process.execPath, ['emulator-exec.ts', '--only', 'firestore', 'true'], {cwd: dir, env, stdio: 'ignore'});
      const exited = new Promise<{code: number | null; signal: NodeJS.Signals | null}>((resolve) => {
        runner.once('exit', (code, exitSignal) => resolve({code, signal: exitSignal}));
      });
      await until(async () => (await readdir(dir)).includes('stub.pids'), 'the stub CLI to start');
      pids = (await readFile(pidsFile, 'utf8')).trim().split(' ').map(Number);
      assert.equal(pids.length, 2);
      assert.ok(pids.every(alive));
      assert.deepEqual(await execConfigs(dir), [`.firebase-exec-${runner.pid}.json`]);

      runner.kill(signal);
      // A runner whose signal never reaches the CLI waits on it forever.
      const ended = await Promise.race([exited, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 15_000).unref())]);
      if (ended === 'hung') {
        runner.kill('SIGKILL');
        assert.fail(`emulator-exec still runs 15 s after ${signal}`);
      }
      // The runner ends by the signal it was sent, after the CLI is gone.
      assert.deepEqual(ended, {code: null, signal});
      assert.ok(!alive(pids[0]), 'the CLI outlived the runner');
      assert.deepEqual(await execConfigs(dir), []);
      // The CLI's own children (emulators, the test command) got it too.
      await until(() => !alive(pids[1]), 'the grandchild to exit');
    } finally {
      for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
      await rm(dir, {recursive: true, force: true});
    }
  });
}

test('emulator-exec exits with the CLI\'s status and removes the run\'s config', async () => {
  const {dir, env} = await scratchRunner();
  try {
    const result = spawnSync(process.execPath, ['emulator-exec.ts', '--only', 'firestore', 'true'], {cwd: dir, env: {...env, STUB_EXIT: '3'}, encoding: 'utf8'});
    assert.equal(result.status, 3, result.stderr);
    assert.deepEqual(await execConfigs(dir), []);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
