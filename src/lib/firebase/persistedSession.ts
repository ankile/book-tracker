// Where browserLocalPersistence keeps the signed-in user: Auth's
// `firebase:authUser:<apiKey>:<appName>` localStorage key
// (tests/launch-path.test.ts pins it to the SDK's own key builder).
export function persistedUserKey(apiKey: string, appName: string): string {
  return `firebase:authUser:${apiKey}:${appName}`;
}

// True when this device holds a signed-in session that Auth is restoring.
export function hasPersistedUser(
  app: { name: string; options: { apiKey?: string } },
  storage: Pick<Storage, 'getItem'>,
): boolean {
  const apiKey = app.options.apiKey;
  if (apiKey === undefined) throw new Error('Firebase app has no API key.');
  return storage.getItem(persistedUserKey(apiKey, app.name)) !== null;
}
