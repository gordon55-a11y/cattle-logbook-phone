import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as bookMod from "../js/book.mjs";
import { createLocalDrive, memoryStorage } from "../js/local-drive.mjs";
import { memoryStore } from "../js/store.mjs";
import { createSync } from "../js/sync.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function seedBook() {
  return {
    app: "Cattle Logbook",
    version: 1,
    cattle: [
      { id: "cow-1", tag: "101", sex: "cow", breed: "Angus", farm: "Palmyra", paddock: "River", status: "active", source: "desktop" },
      { id: "heifer-1", tag: "202", sex: "heifer", breed: "Angus", farm: "Palmyra", paddock: "River", status: "active", source: "bot" },
      { id: "bull-1", tag: "303", sex: "bull", breed: "Angus", farm: "Sandveld", paddock: "Hill", status: "active" },
    ],
    events: [
      { id: "ev-old", cattleId: "cow-1", date: "2026-10-01", type: "treatment", details: "Vitamin", source: "desktop" },
    ],
    paddockCounts: [
      { id: "cnt-old", farm: "Palmyra", paddock: "River", date: "2026-10-01", total: 2, breakdown: { cows: 2, calves: 0, bulls: 0 }, note: "", by: "Gordon", at: "2026-10-01T08:00:00.000Z", source: "desktop" },
    ],
  };
}

function assertOnlyTouchedStamped(before, result) {
  assert.equal(result.ok, true);
  const touched = new Set(result.recordIds);
  for (const key of ["cattle", "events", "paddockCounts"]) {
    const prevById = new Map(before[key].map((r) => [r.id, r]));
    for (const rec of result.book[key]) {
      if (touched.has(rec.id)) {
        assert.equal(rec.source, "phone", `Expected touched ${key} record ${rec.id} to have source="phone".`);
      } else {
        assert.deepEqual(rec, prevById.get(rec.id), `Untouched ${key} record ${rec.id} must not be modified.`);
      }
    }
  }
}

test("every book.mjs write stamps touched records with source='phone' and leaves all others untouched", () => {
  let seq = 0;
  const ctx = () => ({ id: () => `new-${++seq}`, now: new Date("2026-10-22T09:00:00.000Z") });

  const b1 = seedBook();
  assertOnlyTouchedStamped(
    b1,
    bookMod.logCalving(b1, { motherId: "cow-1", calfTag: "26-101", calfSex: "heifer", date: "2026-10-22" }, ctx())
  );

  const b2 = seedBook();
  const promoted = bookMod.logCalving(b2, { motherId: "heifer-1", calfTag: "26-202", calfSex: "bull", date: "2026-10-22" }, ctx());
  assertOnlyTouchedStamped(b2, promoted);
  assert.equal(promoted.book.cattle.find((a) => a.id === "heifer-1").sex, "cow");
  assert.equal(promoted.book.cattle.find((a) => a.id === "heifer-1").source, "phone");

  const b3 = seedBook();
  assertOnlyTouchedStamped(
    b3,
    bookMod.logTreatment(b3, { animalId: "bull-1", date: "2026-10-22", what: "Antibiotic", note: "" }, ctx())
  );

  const b4 = seedBook();
  assertOnlyTouchedStamped(
    b4,
    bookMod.logMovement(b4, { animalId: "cow-1", date: "2026-10-22", farm: "Aberfield", paddock: "Dam" }, ctx())
  );

  const b5 = seedBook();
  assertOnlyTouchedStamped(
    b5,
    bookMod.logCount(b5, { farm: "Palmyra", paddock: "River", date: "2026-10-22", cows: 2, calves: 1, bulls: 0, note: "" }, ctx())
  );
});

test("reapplyClash stamps reapplied records with source='phone' and leaves untouched records alone", async () => {
  const storage = memoryStorage();
  const drive = createLocalDrive({ storage });
  const initial = seedBook();
  await drive.create(initial);

  let isOnline = true;
  const sync = createSync({
    drive,
    store: memoryStore(),
    online: () => isOnline,
    now: () => new Date("2026-10-22T10:00:00.000Z"),
  });
  await sync.init();

  isOnline = false;
  await sync.logMovement({ animalId: "cow-1", date: "2026-10-22", farm: "Aberfield", paddock: "East" });

  // Concurrent remote edit to the same cow creates a clash
  const remote = await drive.get();
  remote.body.cattle[0].paddock = "West";
  remote.body.cattle[0].source = "desktop";
  await drive.put(remote.body, remote.etag);

  isOnline = true;
  const flushed = await sync.flush();
  assert.equal(flushed.clashes.length, 1);

  const reapplied = await sync.reapplyClash(flushed.clashes[0].id);
  assert.equal(reapplied.ok, true);
  assert.equal(reapplied.clashes.length, 0);

  const finalBook = (await drive.get()).body;
  assert.equal(finalBook.cattle.find((a) => a.id === "cow-1").source, "phone");
  assert.equal(finalBook.cattle.find((a) => a.id === "heifer-1").source, "bot");
  assert.equal("source" in finalBook.cattle.find((a) => a.id === "bull-1"), false);
  assert.equal(finalBook.events.find((e) => e.id === "ev-old").source, "desktop");
  assert.equal(finalBook.paddockCounts.find((c) => c.id === "cnt-old").source, "desktop");
});

test("phone source stamping goes through exported markPhone helper instead of scattered literals", () => {
  assert.equal(
    typeof bookMod.markPhone,
    "function",
    "js/book.mjs must export markPhone() so book.mjs and sync.mjs share one phone-stamping helper."
  );

  const bookSource = fs.readFileSync(path.join(ROOT, "js/book.mjs"), "utf8");
  const syncSource = fs.readFileSync(path.join(ROOT, "js/sync.mjs"), "utf8");

  const bookLiterals = [...bookSource.matchAll(/source:\s*"phone"/g)];
  assert.equal(
    bookLiterals.length,
    0,
    `Do not hardcode source: "phone" in js/book.mjs (${bookLiterals.length} found); route all writes through markPhone().`
  );

  const syncLiterals = [...syncSource.matchAll(/source:\s*"phone"/g)];
  assert.equal(
    syncLiterals.length,
    0,
    `Do not hardcode source: "phone" in js/sync.mjs (${syncLiterals.length} found); import and call markPhone() from js/book.mjs.`
  );
});
