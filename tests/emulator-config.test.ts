import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:net';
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
