require("./setup.cts");

// The legacy Toggl credential callables. The v1 timer functions they once
// shared this file with (start, stop, clearstopping, syncqueue) are retired.

const assert: typeof import("node:assert/strict") = require("node:assert/strict");
const test: typeof import("node:test").test = require("node:test");
const {FieldValue, getFirestore, Timestamp}: typeof import("firebase-admin/firestore") = require("firebase-admin/firestore");

type TestContext = import("node:test").TestContext;
interface Snapshot {
  exists: boolean;
  data(): unknown;
  get(field: string): unknown;
}
interface Deployed {
  toggl: {
    savetoken: {run(data: unknown, context: unknown): Promise<{workspaceId: number; projectId: number}>};
    cleartoken: {run(data: unknown, context: unknown): Promise<unknown>};
  };
}

const deployed: Deployed = require("../lib/functions/src");
const db = getFirestore();
const secretsDb = getFirestore("secrets");
const authContext = {auth: {uid: "owner", token: {}}};

function snapshot(data: unknown, exists = true): Snapshot {
  return {exists, data: () => data, get: (field: string) => {
    if (typeof data !== "object" || data === null) return undefined;
    return Object.fromEntries(Object.entries(data))[field];
  }};
}

function enableFunctionsEmulator(t: TestContext): void {
  const previous = process.env.FUNCTIONS_EMULATOR;
  process.env.FUNCTIONS_EMULATOR = "true";
  t.after(() => {
    if (previous === undefined) {
      delete process.env.FUNCTIONS_EMULATOR;
    } else {
      process.env.FUNCTIONS_EMULATOR = previous;
    }
  });
  t.mock.method(global, "fetch", async () => {
    throw new Error("The Functions emulator must not make an outbound fetch.");
  });
}

function hasError(error: unknown, code: string, message?: RegExp): boolean {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code &&
    (message === undefined ||
      ("message" in error && typeof error.message === "string" && message.test(error.message)));
}

function recordValue(value: unknown): Record<string, unknown> {
  assert.ok(typeof value === "object" && value !== null);
  return Object.fromEntries(Object.entries(value));
}

const verifiedContext = {auth: {uid: "owner", token: {email_verified: true}}};

// savetoken meters itself through users/owner/functionQuotas/togglToken
// (consumeQuota's own transaction); the mock serves that document and
// records what the quota transaction writes.
interface ConnectionRef {path:string;id:string;get():Promise<Snapshot & {ref:ConnectionRef}>;set(value:Record<string,unknown>):Promise<void>;delete():Promise<void>}
function installConnectionStore(t: TestContext) {
  const values=new Map<string,Record<string,unknown>>([
    ['users/owner',{uid:'owner',email:'owner@example.test'}],
    ['users/owner/timerLifecycle/current',{version:1,state:'idle',cleared:null}],
  ]);
  const credentials=new Map<string,Record<string,unknown>>();
  const writes:string[]=[];
  let staged:()=>void=()=>{};
  function reference(path:string, secret=false):ConnectionRef {
    const map=secret ? credentials : values;
    const ref:ConnectionRef={path,id:path.split('/').at(-1) ?? path,
      get:async()=>({...snapshot(map.get(path),map.has(path)),ref}),
      set:async(value)=>{map.set(path,value);writes.push(`${secret ? 'secret:' : ''}${path}`);if(secret) staged();},
      delete:async()=>{map.delete(path);writes.push(`delete:${secret ? 'secret:' : ''}${path}`);},
    };
    return ref;
  }
  t.mock.method(db,'doc',(path:string)=>reference(path));
  t.mock.method(secretsDb,'doc',(path:string)=>reference(path,true));
  t.mock.method(db,'collection',(path:string)=>{
    const queryRef={where:()=>queryRef,limit:()=>queryRef,get:async()=>({size:0,empty:true,docs:[]}),path};return queryRef;
  });
  t.mock.method(db,'runTransaction',async(work:(tx:unknown)=>Promise<unknown>)=>{
    const changes:Array<()=>void>=[];
    const result=await work({get:async(ref:{get():Promise<unknown>})=>ref.get(),
      set:(ref:ConnectionRef,value:Record<string,unknown>)=>changes.push(()=>{values.set(ref.path,value);writes.push(ref.path);}),
      update:(ref:ConnectionRef,patch:Record<string,unknown>)=>changes.push(()=>{
        const value={...values.get(ref.path)};
        for(const [key,next] of Object.entries(patch)) {if(next instanceof FieldValue && next.isEqual(FieldValue.delete())) delete value[key];else value[key]=next;}
        values.set(ref.path,value);writes.push(ref.path);
      }),
    });
    changes.forEach(apply=>apply());return result;
  });
  return {values,credentials,writes,onStage(callback:()=>void){staged=callback;}};
}
function mockConnectionResponses(t:TestContext) {
  t.mock.method(global,'fetch',async(url:string|URL|Request)=>String(url).endsWith('/me') ? new Response(JSON.stringify({id:9}),{status:200}) : new Response(JSON.stringify([{id:7,workspace_id:6,name:'Reading'}]),{status:200}));
}
test('savetoken initializes one revision with credentials staged before activation',async t=>{
  const store=installConnectionStore(t);mockConnectionResponses(t);
  assert.deepEqual(await deployed.toggl.savetoken.run({token:'valid-token'},verifiedContext),{workspaceId:6,projectId:7});
  const user=store.values.get('users/owner');assert.ok(user);
  const config=recordValue(user.timeTracking);assert.equal(config.provider,'toggl');assert.equal(config.accountId,'9');
  assert.equal(store.credentials.get(`timeTrackingTokens/owner/revisions/${config.revision}`)?.apiToken,'valid-token');
  assert.ok(store.writes.findIndex(path=>path.startsWith('secret:'))<store.writes.lastIndexOf('users/owner'));
  assert.equal(JSON.stringify(user).includes('valid-token'),false);
});
test('legacy savetoken refuses an explicit destination and never overwrites it',async t=>{
  const store=installConnectionStore(t);mockConnectionResponses(t);
  const selected={provider:'none',revision:'chosen'};store.values.set('users/owner',{uid:'owner',timeTracking:selected});
  await assert.rejects(deployed.toggl.savetoken.run({token:'valid-token'},verifiedContext),error=>hasError(error,'failed-precondition'));
  assert.deepEqual(store.values.get('users/owner')?.timeTracking,selected);assert.equal(store.credentials.size,0);
});
test('savetoken refuses unverified accounts before a credential or quota is touched',async t=>{
  const store=installConnectionStore(t);
  await assert.rejects(deployed.toggl.savetoken.run({token:'valid-token'},authContext),error=>hasError(error,'failed-precondition',/Verify your email/));assert.equal(store.writes.length,0);
});
test('connection validation is rate limited before making outbound calls',async t=>{
  const store=installConnectionStore(t);store.values.set('users/owner/functionQuotas/timeTrackingConnection',{windowStartedAt:Timestamp.now(),count:10});
  await assert.rejects(deployed.toggl.savetoken.run({token:'valid-token'},verifiedContext),error=>hasError(error,'resource-exhausted'));
  assert.equal(store.credentials.size,0);
});
test('the emulator initializes a deterministic Toggl project without outbound fetch',async t=>{
  enableFunctionsEmulator(t);const store=installConnectionStore(t);
  assert.deepEqual(await deployed.toggl.savetoken.run({token:'snapshot-token'},verifiedContext),{workspaceId:900001,projectId:900002});assert.equal(store.credentials.size,1);
});
test('cleartoken changes the default database revision before removing the credential',async t=>{
  const store=installConnectionStore(t);
  store.values.set('users/owner',{uid:'owner',toggl:{workspaceId:3,projectId:4},timeTracking:{provider:'toggl',revision:'old',accountId:'9',workspaceId:3,projectId:4}});
  store.credentials.set('timeTrackingTokens/owner/revisions/old',{apiToken:'token'});
  assert.deepEqual(await deployed.toggl.cleartoken.run({},verifiedContext),{cleared:true});
  assert.equal(recordValue(store.values.get('users/owner')?.timeTracking).provider,'none');assert.equal(store.credentials.size,0);
  assert.ok(store.writes.indexOf('users/owner')<store.writes.indexOf('delete:secret:timeTrackingTokens/owner/revisions/old'));
});
test('a token staged during account deletion is removed without activating it',async t=>{
  const store=installConnectionStore(t);mockConnectionResponses(t);store.onStage(()=>store.values.set('users/owner',{uid:'owner',deletedAt:Timestamp.now()}));
  await assert.rejects(deployed.toggl.savetoken.run({token:'valid-token'},verifiedContext),error=>hasError(error,'failed-precondition',/deleted/));assert.equal(store.credentials.size,0);
});
test('a running timer prevents disconnect and retains the only credential',async t=>{
  const store=installConnectionStore(t);store.values.set('users/owner',{uid:'owner',toggl:{workspaceId:3,projectId:4}});store.values.set('users/owner/timerLifecycle/current',{version:1,state:'starting'});store.credentials.set('togglTokens/owner',{apiToken:'token'});
  await assert.rejects(deployed.toggl.cleartoken.run({},verifiedContext),error=>hasError(error,'failed-precondition',/Stop your timer/));assert.equal(store.credentials.size,1);
});
