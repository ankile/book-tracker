import { readFile } from "node:fs/promises";
import { initializeTestEnvironment } from "@firebase/rules-unit-testing";

export default async function setup(): Promise<void> {
  // Loopback only, on whatever ports the run chose (emulator-exec.ts).
  const firestoreHost = /^127\.0\.0\.1:(\d+)$/.exec(process.env.FIRESTORE_EMULATOR_HOST ?? "");
  if (
    firestoreHost === null ||
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "")
  )
    throw new Error(
      "Browser tests require the local Auth and Firestore emulators.",
    );
  // firebase-tools currently starts the multi-database configuration with
  // permissive default-database Rules. Browser tests must exercise the same
  // authorization boundary as production, including rejected offline batches.
  const env = await initializeTestEnvironment({
    projectId: "book-tracker-d8f24",
    firestore: {
      host: "127.0.0.1",
      port: Number(firestoreHost[1]),
      rules: await readFile(
        new URL("../../firestore.rules", import.meta.url),
        "utf8",
      ),
    },
  });
  await env.cleanup();
}
