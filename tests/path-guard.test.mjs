import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as pathGuard from "../js/path-guard.mjs";
import { SignInNeededError, UnreadableBookError, createGraphDrive } from "../js/graph.mjs";
import { memoryStore, setAsidePracticeQueue } from "../js/store.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("assertBookFile accepts only BOOK_PATH and rejects practice, traversal, and other files", () => {
  assert.equal(pathGuard.assertBookFile(pathGuard.BOOK_PATH), pathGuard.BOOK_PATH);
  assert.equal(
    pathGuard.assertBookFile("/cattle logbook/cattle-logbook-data.json"),
    pathGuard.BOOK_PATH
  );

  const forbidden = [
    pathGuard.PRACTICE_PATH,
    "/Cattle Logbook/other.json",
    "/Cattle Logbook/../secret.json",
    "/Cattle Logbook/%252e%252e/secret.json",
    "\\Cattle Logbook\\phone-practice\\cattle-logbook-data.json",
    "",
  ];
  for (const bad of forbidden) {
    assert.throws(
      () => pathGuard.assertBookFile(bad),
      pathGuard.PracticeOnlyError,
      `Expected assertBookFile to reject "${bad}".`
    );
  }
});

test("assertGraphUrl allows only bookItemUrl and bookContentUrl and blocks Graph URL smuggling", () => {
  const itemUrl = pathGuard.bookItemUrl();
  const contentUrl = pathGuard.bookContentUrl();
  assert.equal(pathGuard.assertGraphUrl(itemUrl), itemUrl);
  assert.equal(pathGuard.assertGraphUrl(contentUrl), contentUrl);

  const forbidden = [
    "https://graph.microsoft.com/v1.0/me/drive/root:/Cattle%20Logbook/phone-practice/cattle-logbook-data.json",
    "https://graph.microsoft.com/v1.0/me/drive/items/other?x=root:/Cattle%20Logbook/cattle-logbook-data.json",
    "https://graph.microsoft.com/v1.0/users/other/drive/root:/Cattle%20Logbook/cattle-logbook-data.json",
    `${itemUrl}:/children`,
    `${itemUrl}:/delete`,
    `${itemUrl}:/permissions`,
    `${contentUrl}?select=id`,
    `${itemUrl}#frag`,
    "https://graph.microsoft.com.evil.com/v1.0/me/drive/root:/Cattle%20Logbook/cattle-logbook-data.json",
    "http://graph.microsoft.com/v1.0/me/drive/root:/Cattle%20Logbook/cattle-logbook-data.json",
    "https://graph.microsoft.com/v1.0/me/drive/root:/Cattle%20Logbook/cattle-logbook-data.json%3A%2Fdelete",
  ];

  for (const bad of forbidden) {
    assert.throws(
      () => pathGuard.assertGraphUrl(bad),
      pathGuard.PracticeOnlyError,
      `Expected assertGraphUrl to reject "${bad}".`
    );
  }
});

test("createGraphDrive enforces path, etag, non-create, readable JSON, and auth guards", async () => {
  assert.throws(
    () => createGraphDrive({ fetch: () => {}, getToken: async () => "t", path: pathGuard.PRACTICE_PATH }),
    pathGuard.PracticeOnlyError
  );

  const seen = [];
  const drive = createGraphDrive({
    path: pathGuard.BOOK_PATH,
    getToken: async () => "tok-1",
    fetch: async (url, init) => {
      seen.push({ url, method: init.method });
      if (url.endsWith(":/content") && init.method === "GET") {
        return { ok: true, status: 200, headers: new Headers({ ETag: '"e1"' }), text: async () => "not-json" };
      }
      return { ok: true, status: 200, json: async () => ({ eTag: '"e1"' }) };
    },
  });

  await drive.stat();
  assert.deepEqual(seen, [{ url: pathGuard.bookItemUrl(), method: "GET" }]);

  await assert.rejects(() => drive.get(), UnreadableBookError);
  await assert.rejects(() => drive.put({ cattle: [] }, ""), pathGuard.PracticeOnlyError);
  await assert.rejects(() => drive.create({ cattle: [] }), pathGuard.PracticeOnlyError);

  const unauthed = createGraphDrive({
    path: pathGuard.BOOK_PATH,
    getToken: async () => null,
    fetch: async () => {
      throw new Error("fetch must not run without a token");
    },
  });
  await assert.rejects(() => unauthed.stat(), SignInNeededError);
});

test("live and practice paths map to isolated IndexedDB stores and app.mjs derives store from BOOK_PATH", async () => {
  assert.equal(
    typeof pathGuard.storeNameForPath,
    "function",
    "js/path-guard.mjs must export storeNameForPath() so switching BOOK_PATH isolates queued notes."
  );

  const liveStore = pathGuard.storeNameForPath(pathGuard.LIVE_PATH);
  const practiceStore = pathGuard.storeNameForPath(pathGuard.PRACTICE_PATH);
  assert.notEqual(liveStore, practiceStore);
  assert.throws(() => pathGuard.storeNameForPath("/Cattle Logbook/other.json"), pathGuard.PracticeOnlyError);

  const appSource = fs.readFileSync(path.join(ROOT, "js/app.mjs"), "utf8");
  assert.equal(
    /idbStore\(["']cattle-phone-live["']\)/.test(appSource),
    false,
    "Do not hardcode idbStore('cattle-phone-live') in js/app.mjs; call idbStore(storeNameForPath(BOOK_PATH))."
  );
  assert.equal(
    /storeNameForPath\(BOOK_PATH\)/.test(appSource),
    true,
    "js/app.mjs must pass storeNameForPath(BOOK_PATH) to idbStore()."
  );

  const store = memoryStore({
    etag: '"old"',
    pending: [{ id: "p1", text: "Practice calving" }],
    clashes: [{ id: "c1", text: "Practice clash" }],
  });
  const aside = await setAsidePracticeQueue(store);
  assert.equal(aside.count, 2);
  const after = await store.load();
  assert.deepEqual(after.pending, []);
  assert.deepEqual(after.clashes, []);
  assert.equal(after.etag, null);
  assert.equal(after.setAside.pending.length, 1);
  assert.equal(after.setAside.clashes.length, 1);
});
