// Ports of the local Firestore, Auth and Functions emulators, for every
// side that dials them by number: the VITE_EMULATOR dev client (db.ts,
// auth.ts, functions.ts), its dev-mode CSP (svelte.config.ts) and the
// emulator tests. The defaults are firebase.json's, which `npm --prefix
// functions run serve` uses. emulator-exec.ts runs a test suite's emulators
// on free ports instead, so suites in several checkouts can run at once,
// and passes those ports down in these variables (VITE_-prefixed so Vite
// exposes them to the client).
export const DEFAULT_EMULATOR_PORTS = {firestore: 8080, auth: 9099, functions: 5001} as const;

export const EMULATOR_PORT_VARIABLES = {
  firestore: 'VITE_FIRESTORE_EMULATOR_PORT',
  auth: 'VITE_AUTH_EMULATOR_PORT',
  functions: 'VITE_FUNCTIONS_EMULATOR_PORT',
} as const;

export type EmulatorPorts = {firestore: number; auth: number; functions: number};

// A TCP port from the environment, or the fallback when the variable is
// unset. Anything else is a misconfigured run and throws.
export function portFrom(env: Record<string, unknown>, name: string, fallback: number): number {
  const value = env[name];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    throw new Error(`${name} must be a TCP port, not ${JSON.stringify(value)}`);
  }
  return Number(value);
}

export function emulatorPorts(env: Record<string, unknown>): EmulatorPorts {
  return {
    firestore: portFrom(env, EMULATOR_PORT_VARIABLES.firestore, DEFAULT_EMULATOR_PORTS.firestore),
    auth: portFrom(env, EMULATOR_PORT_VARIABLES.auth, DEFAULT_EMULATOR_PORTS.auth),
    functions: portFrom(env, EMULATOR_PORT_VARIABLES.functions, DEFAULT_EMULATOR_PORTS.functions),
  };
}
