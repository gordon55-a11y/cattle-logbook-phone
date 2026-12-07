import test from "node:test";
import assert from "node:assert/strict";
import { createAuth } from "../js/auth.mjs";
import { SignInNeededError } from "../js/graph.mjs";
import { createLocalDrive, memoryStorage } from "../js/local-drive.mjs";
import { PracticeOnlyError } from "../js/path-guard.mjs";
import { memoryStore } from "../js/store.mjs";
import { createSync } from "../js/sync.mjs";

function seedBook() {
  return {
    app: "Cattle Logbook",
    version: 1,
    cattle: [
      { id: "cow-1", tag: "101", sex: "cow", breed: "Angus", farm: "Palmyra", paddock: "River", status: "active" },
      { id: "cow-2", tag: "102", sex: "cow", breed: "Angus", farm: "Sandveld", paddock: "Hill", status: "active" },
    ],
    events: [],
    paddockCounts: [],
  };
}

test("concurrent flush and user write never lose the new note", async () => {
  const baseDrive = createLocalDrive({ storage: memoryStorage() });
  await baseDrive.create(seedBook());

  let releaseFirstPut;
  let putCount = 0;
  const pausedDrive = {
    stat: () => baseDrive.stat(),
    get: () => baseDrive.get(),
    async put(body, etag) {
      putCount += 1;
      const result = await baseDrive.put(body, etag);
      if (putCount === 1) {
        await new Promise((resolve) => {
          releaseFirstPut = resolve;
        });
      }
      return result;
    },
  };

  let online = true;
  const sync = createSync({ drive: pausedDrive, store: memoryStore(), online: () => online });
  await sync.init();

  online = false;
  const noteA = await sync.logTreatment({ animalId: "cow-1", date: "2026-10-26", what: "Dose A", note: "" });
  assert.equal(noteA.ok, true);

  online = true;
  const inflightFlush = sync.flush();
  // Yield until flush's drive.put() has written Dose A to OneDrive and its HTTP 200 response is in flight
  while (!releaseFirstPut) await new Promise((r) => setTimeout(r, 1));

  // Signal drops / user saves Dose B while flush's response is still returning
  online = false;
  const noteBPromise = sync.logTreatment({ animalId: "cow-2", date: "2026-10-26", what: "Dose B", note: "" });
  await new Promise((r) => setTimeout(r, 10));

  releaseFirstPut();
  await inflightFlush;
  const afterB = await noteBPromise;
  assert.equal(afterB.ok, true);

  online = true;
  const finalView = await sync.flush();
  assert.equal(finalView.pending.length, 0);

  const remote = (await baseDrive.get()).body;
  const remoteDetails = remote.events.map((e) => e.details).sort();
  assert.deepEqual(
    remoteDetails,
    ["Dose A", "Dose B"],
    "A user write submitted while flush() is in flight must not be wiped out by takeSaved()."
  );
  assert.deepEqual(
    finalView.book.events.map((e) => e.details).sort(),
    ["Dose A", "Dose B"]
  );
});

test("merge flush falls back to stat.etag when Graph GET /content omits ETag header", async () => {
  const baseDrive = createLocalDrive({ storage: memoryStorage() });
  await baseDrive.create(seedBook());

  const graphLikeDrive = {
    stat: () => baseDrive.stat(),
    async get() {
      const res = await baseDrive.get();
      return { ...res, etag: "" };
    },
    async put(body, etag) {
      if (!etag) throw new PracticeOnlyError("Refusing to save without a version check.");
      return baseDrive.put(body, etag);
    },
  };

  let online = true;
  const sync = createSync({ drive: graphLikeDrive, store: memoryStore(), online: () => online });
  await sync.init();

  // Remote adds a non-conflicting event so stat.etag !== state.etag on flush
  const remote = await baseDrive.get();
  remote.body.events.push({ id: "remote-ev", cattleId: "cow-2", date: "2026-10-25", type: "treatment", details: "Desktop" });
  await baseDrive.put(remote.body, remote.etag);

  const saved = await sync.logTreatment({ animalId: "cow-1", date: "2026-10-26", what: "Phone", note: "" });
  assert.equal(saved.ok, true);
  assert.equal(saved.waiting, false);
  assert.equal(saved.pending.length, 0);

  const finalRemote = (await baseDrive.get()).body;
  assert.equal(finalRemote.events.length, 2);
});

test("reapplyClash reports waiting=true when flush fails with expired sign-in", async () => {
  const baseDrive = createLocalDrive({ storage: memoryStorage() });
  await baseDrive.create(seedBook());

  let authExpired = false;
  const drive = {
    async stat() {
      if (authExpired) throw new SignInNeededError();
      return baseDrive.stat();
    },
    async get() {
      if (authExpired) throw new SignInNeededError();
      return baseDrive.get();
    },
    async put(body, etag) {
      if (authExpired) throw new SignInNeededError();
      return baseDrive.put(body, etag);
    },
  };

  let online = true;
  const sync = createSync({ drive, store: memoryStore(), online: () => online });
  await sync.init();

  online = false;
  await sync.logMovement({ animalId: "cow-1", date: "2026-10-26", farm: "Aberfield", paddock: "East" });

  const remote = await baseDrive.get();
  remote.body.cattle[0].paddock = "West";
  await baseDrive.put(remote.body, remote.etag);

  online = true;
  const flushed = await sync.flush();
  assert.equal(flushed.clashes.length, 1);

  authExpired = true;
  const reapplied = await sync.reapplyClash(flushed.clashes[0].id);
  assert.equal(reapplied.ok, true);
  assert.equal(reapplied.needsSignIn, true);
  assert.equal(reapplied.pending.length, 1);
  assert.equal(
    reapplied.waiting,
    true,
    "reapplyClash must report waiting=true when the reapplied note is still pending after flush."
  );
});

test("sync state-machine trace preserves every acknowledged event across retries, offline flaps, and auth expiry", async () => {
  const baseDrive = createLocalDrive({ storage: memoryStorage(), hooks: { failPuts: 0 } });
  await baseDrive.create(seedBook());

  let online = true;
  let authExpired = false;
  let failNextPut412 = false;
  let transient500 = false;

  const drive = {
    async stat() {
      if (authExpired) throw new SignInNeededError();
      if (transient500) return { ok: false, status: 500 };
      return baseDrive.stat();
    },
    async get() {
      if (authExpired) throw new SignInNeededError();
      const res = await baseDrive.get();
      return { ...res, etag: "" };
    },
    async put(body, etag) {
      if (authExpired) throw new SignInNeededError();
      if (!etag) throw new PracticeOnlyError("Refusing to save without a version check.");
      if (failNextPut412) {
        failNextPut412 = false;
        return { ok: false, status: 412 };
      }
      return baseDrive.put(body, etag);
    },
  };

  const sync = createSync({ drive, store: memoryStore(), online: () => online });
  await sync.init();

  const expectedEventDetails = new Set();

  async function checkInvariant(stepName) {
    const v = sync.view();
    const remote = (await baseDrive.get()).body;
    const accounted = new Set([
      ...remote.events.map((e) => e.details),
      ...v.pending.flatMap((p) => (p.localEvents || []).map((e) => e.details)),
      ...v.clashes.flatMap((c) => (c.localEvents || []).map((e) => e.details)),
    ]);
    for (const detail of expectedEventDetails) {
      assert.ok(accounted.has(detail), `Lost acknowledged event "${detail}" after step: ${stepName}`);
    }
  }

  // Step 1: offline save
  online = false;
  await sync.logTreatment({ animalId: "cow-1", date: "2026-10-26", what: "Step1", note: "" });
  expectedEventDetails.add("Step1");
  await checkInvariant("offline save");

  // Step 2: online but auth expired -> stays pending, needsSignIn=true
  online = true;
  authExpired = true;
  await sync.flush();
  assert.equal(sync.view().needsSignIn, true);
  await checkInvariant("auth expired flush");

  // Step 3: transient 500 while saving another note -> stays pending
  authExpired = false;
  transient500 = true;
  await sync.logTreatment({ animalId: "cow-2", date: "2026-10-26", what: "Step3", note: "" });
  expectedEventDetails.add("Step3");
  await checkInvariant("transient 500 save");

  // Step 4: remote changes + 412 conflict retry + overlapping flush and save
  transient500 = false;
  failNextPut412 = true;
  const remote = await baseDrive.get();
  remote.body.events.push({ id: "desk-1", cattleId: "cow-1", date: "2026-10-25", type: "treatment", details: "Desktop1" });
  await baseDrive.put(remote.body, remote.etag);

  const [r1, r2] = await Promise.all([
    sync.flush(),
    sync.logTreatment({ animalId: "cow-1", date: "2026-10-26", what: "Step4", note: "" }),
  ]);
  expectedEventDetails.add("Step4");
  assert.equal(r1.clashes.length, 0);
  assert.equal(r2.ok, true);
  await checkInvariant("concurrent flush + save with 412 retry");

  // Final flush commits everything cleanly
  const done = await sync.flush();
  assert.equal(done.pending.length, 0);
  assert.equal(done.needsSignIn, false);
  const finalRemote = (await baseDrive.get()).body;
  for (const detail of expectedEventDetails) {
    assert.ok(finalRemote.events.some((e) => e.details === detail), `Expected ${detail} in final remote book`);
  }
});

test("auth.getToken never redirects when offline or when silent token acquisition expires", async () => {
  const prevWindow = globalThis.window;
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  let silentCalls = 0;
  let redirectCalls = 0;
  let loginCalls = 0;

  class FakeMsalApp {
    async initialize() {}
    async handleRedirectPromise() {
      return null;
    }
    getAllAccounts() {
      return [{ username: "gordon@example.com" }];
    }
    async acquireTokenSilent() {
      silentCalls += 1;
      const err = new Error("Interaction required");
      err.name = "InteractionRequiredAuthError";
      err.errorCode = "interaction_required";
      throw err;
    }
    async acquireTokenRedirect() {
      redirectCalls += 1;
    }
    async loginRedirect() {
      loginCalls += 1;
    }
  }

  let isOnline = false;
  globalThis.window = {
    location: { href: "https://gordon55-a11y.github.io/cattle-logbook-phone/index.html" },
    msal: { PublicClientApplication: FakeMsalApp },
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    get: () => ({ onLine: isOnline }),
  });

  try {
    const auth = await createAuth("f19bbd77-5a5c-4c7b-b101-325509b786f6");

    // Offline: returns null without touching MSAL
    assert.equal(await auth.getToken(), null);
    assert.equal(silentCalls, 0);
    assert.equal(redirectCalls, 0);

    // Online with expired token: returns null without redirecting
    isOnline = true;
    assert.equal(await auth.getToken(), null);
    assert.equal(silentCalls, 1);
    assert.equal(redirectCalls, 0, "Expired token must never trigger acquireTokenRedirect during getToken().");
    assert.equal(loginCalls, 0);
  } finally {
    globalThis.window = prevWindow;
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete globalThis.navigator;
  }
});
