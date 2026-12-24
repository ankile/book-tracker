import {defineSecret} from "firebase-functions/params";
import {env} from "node:process";
import {setTimeout as delay} from "node:timers/promises";
import {emulatorApnsTransport, http2ApnsTransport} from "./liveActivityApns";
import type {ApnsTransport} from "./liveActivityApns";
import type {LiveActivityDeps} from "./liveActivityDevices";

// The .p8 key (PEM text), its key id and the Apple team id.
const apnsAuthKey = defineSecret("APNS_AUTH_KEY");
const apnsKeyId = defineSecret("APNS_KEY_ID");
const apnsTeamId = defineSecret("APNS_TEAM_ID");
export const APNS_SECRETS = [apnsAuthKey, apnsKeyId, apnsTeamId];

let transport: ApnsTransport | null = null;
export function liveActivityDeps(): LiveActivityDeps {
  const emulator = env.FUNCTIONS_EMULATOR === "true";
  // Created on first use, inside a handler, where the secrets are bound;
  // one per instance so its HTTP/2 sessions and signed token are reused.
  transport ??= emulator ?
    emulatorApnsTransport :
    http2ApnsTransport(() => ({
      key: apnsAuthKey.value(),
      keyId: apnsKeyId.value(),
      teamId: apnsTeamId.value(),
    }));
  return {
    transport,
    // The emulator runs triggers one at a time and has no phone to wait
    // for: a real wait there only holds every other trigger up behind it.
    wait: (ms) => delay(emulator ? 0 : ms),
    now: Date.now,
  };
}
