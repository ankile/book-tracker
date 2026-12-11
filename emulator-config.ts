// The pieces of emulator-exec.ts that decide something: which ports a run
// takes, the Firebase config that binds the emulators to them, and the
// environment that tells the tests, the Vite dev client and Playwright.
import {createServer, type Server} from 'node:net';
import {EMULATOR_PORT_VARIABLES} from './src/lib/firebase/emulatorPorts.ts';

export interface RunPorts {
  firestore: number;
  firestoreWebsocket: number;
  auth: number;
  functions: number;
  hub: number;
  logging: number;
  eventarc: number;
  tasks: number;
  // The Vite dev server the browser tests load (playwright.config.ts).
  devServer: number;
}

export const HOST = '127.0.0.1';

// Every port an emulators:exec run of firestore, auth and functions may
// bind, pinned to this run's ports: the CLI fails on a taken fixed port
// (firestore, auth, functions, the Firestore websocket) and races other
// runs for the ones it would otherwise search for (hub, logging, eventarc,
// tasks). The UI never starts.
export function emulatorConfig(base: Record<string, unknown>, ports: RunPorts): Record<string, unknown> {
  const emulators = base.emulators as Record<string, unknown>;
  return {
    ...base,
    emulators: {
      ...emulators,
      firestore: {host: HOST, port: ports.firestore, websocketPort: ports.firestoreWebsocket},
      auth: {host: HOST, port: ports.auth},
      functions: {host: HOST, port: ports.functions},
      hub: {host: HOST, port: ports.hub},
      logging: {host: HOST, port: ports.logging},
      eventarc: {host: HOST, port: ports.eventarc},
      tasks: {host: HOST, port: ports.tasks},
      ui: {enabled: false},
    },
  };
}

// What the CLI does not export itself: the CLI sets FIRESTORE_EMULATOR_HOST
// and FIREBASE_AUTH_EMULATOR_HOST from the config, but nothing names the
// Functions port, and the browser client cannot read either variable.
export function emulatorEnv(ports: RunPorts): Record<string, string> {
  return {
    [EMULATOR_PORT_VARIABLES.firestore]: String(ports.firestore),
    [EMULATOR_PORT_VARIABLES.auth]: String(ports.auth),
    [EMULATOR_PORT_VARIABLES.functions]: String(ports.functions),
    E2E_DEV_PORT: String(ports.devServer),
  };
}

// Distinct ports the OS reports free on HOST. All are held open until every
// one is chosen, so no two names get the same port; another process can
// still take one before the emulators bind it, and the run then fails on
// "port taken" like any rerunnable flake.
export async function freePorts(): Promise<RunPorts> {
  const servers: Server[] = [];
  const next = async (): Promise<number> => {
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, HOST, resolve);
    });
    servers.push(server);
    return (server.address() as {port: number}).port;
  };
  const ports: RunPorts = {
    firestore: await next(),
    firestoreWebsocket: await next(),
    auth: await next(),
    functions: await next(),
    hub: await next(),
    logging: await next(),
    eventarc: await next(),
    tasks: await next(),
    devServer: await next(),
  };
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return ports;
}
