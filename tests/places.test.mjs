import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as findFilter from "../js/find-filter.mjs";
import { createLocalDrive, memoryStorage } from "../js/local-drive.mjs";
import { memoryStore } from "../js/store.mjs";
import { createSync } from "../js/sync.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("compareNames sorts naturally (2 before 10, case-insensitive)", () => {
  const names = ["Camp 10", "Camp 2", "camp 1", "Dam", "Camp 20"];
  assert.deepEqual(names.slice().sort(findFilter.compareNames), [
    "camp 1",
    "Camp 2",
    "Camp 10",
    "Camp 20",
    "Dam",
  ]);
});

test("indexPlaces, snapshotPlaces, and placesFromSnapshot produce identical natural-ordered menus", () => {
  assert.equal(
    typeof findFilter.snapshotPlaces,
    "function",
    "js/find-filter.mjs must export snapshotPlaces so sync.mjs does not duplicate place serialization."
  );
  assert.equal(
    typeof findFilter.placesFromSnapshot,
    "function",
    "js/find-filter.mjs must export placesFromSnapshot so app.mjs does not duplicate snapshot hydration."
  );

  const animals = [
    { farm: "Palmyra", paddock: "Camp 10" },
    { farm: "Palmyra", paddock: "Camp 2" },
    { farm: "Aberfield", paddock: "River" },
    { farm: "Sandveld", paddock: "Hill 12" },
    { farm: "Sandveld", paddock: "Hill 3" },
    { farm: "  Palmyra  ", paddock: "  Camp 2  " },
    { farm: "", paddock: "Stray" },
  ];

  const indexed = findFilter.indexPlaces(animals);
  const snapshot = findFilter.snapshotPlaces(animals);
  const hydrated = findFilter.placesFromSnapshot(snapshot);

  assert.deepEqual(indexed.farms, ["Aberfield", "Palmyra", "Sandveld"]);
  assert.deepEqual(hydrated.farms, indexed.farms);
  assert.deepEqual(hydrated.paddocks, indexed.paddocks);
  assert.deepEqual(indexed.paddocksFor("Palmyra"), ["Camp 2", "Camp 10"]);
  assert.deepEqual(hydrated.paddocksFor("Palmyra"), ["Camp 2", "Camp 10"]);
  assert.deepEqual(hydrated.paddocksFor("Sandveld"), ["Hill 3", "Hill 12"]);
  assert.deepEqual(hydrated.paddocksFor(""), indexed.paddocks);
  assert.deepEqual(hydrated.paddocksFor("Unknown"), []);
});

test("matchesPlace trims farm and paddock values", () => {
  const cow = { farm: " Palmyra ", paddock: " Camp 2 " };
  assert.equal(findFilter.matchesPlace(cow, "Palmyra", "Camp 2"), true);
  assert.equal(findFilter.matchesPlace(cow, "Palmyra", ""), true);
  assert.equal(findFilter.matchesPlace(cow, "Sandveld", ""), false);
  assert.equal(findFilter.matchesPlace(cow, "Palmyra", "Camp 10"), false);
});

test("sync persists naturally sorted active placeLists via snapshotPlaces", async () => {
  const drive = createLocalDrive({ storage: memoryStorage() });
  await drive.create({
    cattle: [
      { id: "1", tag: "101", sex: "cow", farm: "Palmyra", paddock: "Camp 10", status: "active" },
      { id: "2", tag: "102", sex: "cow", farm: "Palmyra", paddock: "Camp 2", status: "active" },
      { id: "3", tag: "103", sex: "cow", farm: "Old Farm", paddock: "Sold Camp", status: "sold" },
    ],
    events: [],
    paddockCounts: [],
  });
  const sync = createSync({ drive, store: memoryStore() });
  const state = await sync.init();

  assert.deepEqual(state.placeLists, {
    farms: ["Palmyra"],
    paddocks: ["Camp 2", "Camp 10"],
    byFarm: { Palmyra: ["Camp 2", "Camp 10"] },
  });
});

test("app.mjs and sync.mjs do not duplicate place indexing or leave dead datalists", () => {
  const appSource = read("js/app.mjs");
  const syncSource = read("js/sync.mjs");

  assert.equal(
    /\bfunction\s+(farms|paddocks|placesFromSnapshot)\s*\(/.test(appSource),
    false,
    "Do not redefine farms(), paddocks(), or placesFromSnapshot() in js/app.mjs; use places() and js/find-filter.mjs."
  );

  assert.equal(
    /\bsnapshotPlaces\s*\(/.test(syncSource),
    true,
    "js/sync.mjs should call snapshotPlaces() from js/find-filter.mjs instead of building byFarm manually."
  );

  const calvingBody = appSource.match(/function calvingScreen\([\s\S]*?\n\}/)?.[0] || "";
  assert.equal(
    calvingBody.includes("datalists()"),
    false,
    "calvingScreen does not have datalist inputs; remove unused datalists()."
  );

  const prefixes = [...appSource.matchAll(/placeMenus\("([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(prefixes.sort(), ["calving", "count", "find", "treatment"]);
});
