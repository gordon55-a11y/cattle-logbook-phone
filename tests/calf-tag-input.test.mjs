import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { logCalving } from "../js/book.mjs";
import { findDuplicateTag, normalizeTag } from "../js/rules.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

test("calf tag keeps its dash through logCalving and duplicate detection", () => {
  const book = {
    cattle: [
      { id: "cow-1", tag: "1842", sex: "cow", breed: "Angus", farm: "Palmyra", paddock: "River", status: "active" },
    ],
    events: [],
    paddockCounts: [],
  };
  let seq = 0;
  const ctx = { id: () => `id-${++seq}`, now: new Date("2026-10-22T08:00:00Z") };

  const res = logCalving(book, { motherId: "cow-1", calfTag: " 26-149 ", calfSex: "heifer", date: "2026-10-22" }, ctx);
  assert.equal(res.ok, true);

  const calf = res.book.cattle.find((a) => a.motherId === "cow-1");
  assert.equal(calf.tag, "26-149");
  assert.equal(res.book.events[0].calfTag, "26-149");
  assert.equal(normalizeTag("26-149"), "26-149");
  assert.ok(findDuplicateTag(res.book.cattle, "26-149", "River", "Palmyra", "heifer"));

  const dup = logCalving(res.book, { motherId: "cow-1", calfTag: "26-149", calfSex: "heifer", date: "2026-10-22" }, ctx);
  assert.equal(dup.ok, false);
});

test("calvingScreen pairs numeric keypad #calf-tag with [data-dash] and omits data-digits", () => {
  const appSource = read("js/app.mjs");
  const calvingBody = appSource.match(/function calvingScreen\([\s\S]*?\n\}/)?.[0] || "";
  assert.ok(calvingBody, "calvingScreen must exist in js/app.mjs");

  const inputTag = calvingBody.match(/<input\b[^>]*name="calfTag"[^>]*>/)?.[0] || "";
  assert.ok(inputTag, "calvingScreen must render <input name=\"calfTag\">");
  assert.equal(/\btype="text"/.test(inputTag), true, "calfTag input must be type=\"text\" so hyphens are allowed.");
  assert.equal(
    /\binputmode="numeric"/.test(inputTag),
    true,
    "calfTag input must use inputmode=\"numeric\" so iPhone opens the number keypad."
  );
  assert.equal(
    /\bdata-digits\b/.test(inputTag),
    false,
    "calfTag input must not carry data-digits, which strips hyphens."
  );
  assert.equal(
    /<button\b[^>]*\bdata-dash\b[^>]*>/.test(calvingBody),
    true,
    "calvingScreen must include the [data-dash] button next to #calf-tag."
  );
  assert.equal(
    /`\$\{value\.slice\(0,\s*at\)\}-\$\{value\.slice\(to\)\}`/.test(appSource),
    true,
    "[data-dash] click handler must insert an ASCII hyphen '-'."
  );
});

test("paddock count steppers keep data-digits and onInput does not special-case calfTag", () => {
  const appSource = read("js/app.mjs");
  const stepperBody = appSource.match(/function stepper\([\s\S]*?\n\}/)?.[0] || "";
  assert.ok(stepperBody, "stepper must exist in js/app.mjs");
  assert.equal(
    /<input\b[^>]*\bdata-digits\b[^>]*\binputmode="numeric"/.test(stepperBody),
    true,
    "Count stepper inputs must carry data-digits and inputmode=\"numeric\"."
  );
  assert.equal(
    /el\.name\s*!==\s*["']calfTag["']/.test(appSource),
    false,
    "Remove dead el.name !== 'calfTag' special-case in onInput; data-digits already distinguishes count inputs from calfTag."
  );
});
