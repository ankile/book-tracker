// `node emulator-exec.ts <emulators:exec arguments>`: run `firebase
// emulators:exec` from the pinned CLI on free ports, so the emulator suites
// of several checkouts on one machine can run at once instead of failing on
// firebase.json's fixed ports. It writes a copy of firebase.json with this
// run's ports next to it (the CLI resolves rules files and the functions
// source against the config's directory, and loads the config from the
// project root only), runs the CLI with that config and the port
// environment (emulator-config.ts), deletes the copy and exits with the
// CLI's status. firebase.json and its ports stay the default for
// `npm --prefix functions run serve` and the README's dev loop.
import {spawnSync} from 'node:child_process';
import {readFile, rm, writeFile} from 'node:fs/promises';
import {emulatorConfig, emulatorEnv, freePorts} from './emulator-config.ts';

const root = new URL('./', import.meta.url);
const base = JSON.parse(await readFile(new URL('firebase.json', root), 'utf8')) as Record<string, unknown>;
const ports = await freePorts();
const configName = `.firebase-exec-${process.pid}.json`;
const configFile = new URL(configName, root);
await writeFile(configFile, `${JSON.stringify(emulatorConfig(base, ports), null, 2)}\n`);
console.log(`emulator-exec: ${JSON.stringify(ports)}`);

const result = spawnSync(
  'npm',
  ['exec', '--yes', '--package', 'firebase-tools@15.24.0', '--', 'firebase', '--config', configName, 'emulators:exec', ...process.argv.slice(2)],
  {cwd: root, stdio: 'inherit', env: {...process.env, ...emulatorEnv(ports)}},
);
await rm(configFile);
if (result.error !== undefined) throw result.error;
process.exitCode = result.status ?? 1;
