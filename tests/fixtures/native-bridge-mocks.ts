// Mocks Firebase, error reporting, and stop request stores so
// src/lib/native/bridge.ts runs directly in Node tests.
import type { StopRequest } from '../../src/lib/native/stopTarget.ts';

export interface SnapshotListener {
  path: string;
  onNext: (snap: {
    exists: () => boolean;
    id: string;
    ref: { path: string };
    metadata: { fromCache: boolean; hasPendingWrites: boolean };
    data: () => Record<string, unknown> | undefined;
  }) => void;
}

export const bridgeMockState = {
  errors: [] as string[],
  stopRequests: [] as StopRequest[],
  clearedStops: 0,
  claimViews: [] as (string | null | undefined)[],
  registrations: [] as string[],
  registerHandler: undefined as ((deviceId: string) => Promise<{ data: { secret: string } }>) | undefined,
  listeners: [] as SnapshotListener[],
};

export function resetBridgeMockState(): void {
  bridgeMockState.errors.length = 0;
  bridgeMockState.stopRequests.length = 0;
  bridgeMockState.clearedStops = 0;
  bridgeMockState.claimViews.length = 0;
  bridgeMockState.registrations.length = 0;
  bridgeMockState.registerHandler = undefined;
  bridgeMockState.listeners.length = 0;
}

export const db = {};

export class DocumentReference {}
export class Timestamp {}

export function doc(_db: unknown, ...segments: string[]): { path: string } {
  return { path: segments.join('/') };
}

export function onSnapshot(
  ref: { path: string },
  _options: unknown,
  onNext: SnapshotListener['onNext'],
): () => void {
  const entry: SnapshotListener = { path: ref.path, onNext };
  bridgeMockState.listeners.push(entry);
  return () => {
    const index = bridgeMockState.listeners.indexOf(entry);
    if (index !== -1) bridgeMockState.listeners.splice(index, 1);
  };
}

export async function registerLiveActivityDevice(
  data: { deviceId: string },
): Promise<{ data: { secret: string } }> {
  bridgeMockState.registrations.push(data.deviceId);
  if (bridgeMockState.registerHandler !== undefined) {
    return bridgeMockState.registerHandler(data.deviceId);
  }
  return { data: { secret: `secret-${data.deviceId}` } };
}

export function addError(message: string): void {
  bridgeMockState.errors.push(message);
}

export function claimShows(timerId: string | null | undefined): void {
  bridgeMockState.claimViews.push(timerId);
}

export function requestStop(request: StopRequest): void {
  bridgeMockState.stopRequests.push(request);
}

export function clearStopRequest(): void {
  bridgeMockState.clearedStops += 1;
}
