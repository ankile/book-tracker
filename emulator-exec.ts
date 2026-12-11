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
//
// The CLI runs in its own process group, with the emulators and the test
// command it starts. SIGINT, SIGTERM and SIGHUP sent to this runner are
// forwarded to that whole group (the CLI shuts the emulators down on the
// first and stops at once on the second), and the runner waits for the CLI
// to exit and deletes the copy before it exits itself, by the same signal.
// A runner killed outright (SIGKILL) still leaves both behind.
import {spawn, type ChildProcess} from 'node:child_process';
import {readFile, rm, writeFile} from 'node:fs/promises';
import {emulatorConfig, emulatorEnv, freePorts} from './emulator-config.ts';

const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;

const root = new URL('./', import.meta.url);
const base = JSON.parse(await readFile(new URL('firebase.json', root), 'utf8')) as Record<string, unknown>;
const ports = await freePorts();
const configName = `.firebase-exec-${process.pid}.json`;
const configFile = new URL(configName, root);

// Installed before the copy exists, so no signal can end the runner
// between writing and deleting it.
let received: NodeJS.Signals | null = null;
let cli: ChildProcess | undefined;
const forward = (signal: NodeJS.Signals) => {
  received = signal;
  if (cli?.pid === undefined) return;
  try {
    // The CLI and everything it started share its process group (its pid).
    process.kill(-cli.pid, signal);
  } catch (error) {
    // The group exited before its exit event reached this runner.
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
};
for (const signal of FORWARDED_SIGNALS) process.on(signal, forward);

await writeFile(configFile, `${JSON.stringify(emulatorConfig(base, ports), null, 2)}\n`);
let exit: {code: number | null; signal: NodeJS.Signals | null} = {code: null, signal: null};
try {
  console.log(`emulator-exec: ${JSON.stringify(ports)}`);
  if (received === null) {
    const child = spawn(
      'npm',
      ['exec', '--yes', '--package', 'firebase-tools@15.24.0', '--', 'firebase', '--config', configName, 'emulators:exec', ...process.argv.slice(2)],
      {cwd: root, stdio: 'inherit', env: {...process.env, ...emulatorEnv(ports)}, detached: true},
    );
    cli = child;
    exit = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({code, signal}));
    });
  }
} finally {
  await rm(configFile);
}
for (const signal of FORWARDED_SIGNALS) process.off(signal, forward);
// Exit the way the run ended: by the signal this runner was sent, by the
// signal that ended the CLI, or with the CLI's status.
const endedBy: NodeJS.Signals | null = received ?? exit.signal;
if (endedBy !== null) process.kill(process.pid, endedBy);
process.exitCode = exit.code ?? 1;
