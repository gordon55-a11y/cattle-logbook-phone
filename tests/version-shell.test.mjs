import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8");
}

function loadServiceWorker(source) {
  const ctx = {
    self: { addEventListener() {} },
    caches: {},
    fetch() {},
    Request: class {},
    Response: class {},
    URL,
  };
  vm.runInNewContext(`${source}\nglobalThis.__sw = { CACHE, SHELL };`, ctx);
  return ctx.__sw;
}

function runtimeAssetPaths(rootDir) {
  const files = [];
  for (const top of ["index.html", "setup.html", "manifest.webmanifest"]) {
    if (fs.existsSync(path.join(rootDir, top))) files.push(`./${top}`);
  }
  for (const dir of ["css", "js", "vendor", "icons"]) {
    const full = path.join(rootDir, dir);
    if (!fs.existsSync(full)) continue;
    for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
      if (entry.isFile()) files.push(`./${dir}/${entry.name}`);
    }
  }
  return files.sort();
}

function versionedIndexAssets(html) {
  const matches = [...html.matchAll(/(?:href|src)="(\.\/[^"?]+\?v=([^"]+))"/g)];
  return matches.map((m) => ({ asset: m[1], version: m[2] }));
}

test("index.html and sw.js share one exact asset and cache version", () => {
  const html = read("index.html");
  const swSource = read("sw.js");
  const sw = loadServiceWorker(swSource);

  const versioned = versionedIndexAssets(html);
  assert.ok(
    versioned.length >= 2,
    "index.html must cache-bust ./css/app.css?v=<N> and ./js/app.mjs?v=<N> with ?v=<N>."
  );

  const versions = new Set(versioned.map((entry) => entry.version));
  assert.equal(
    versions.size,
    1,
    `index.html has mismatched ?v= versions (${[...versions].join(", ")}). Update all ?v= queries in index.html together.`
  );

  const [version] = versions;
  assert.match(version, /^\d+$/, `Expected numeric version in index.html ?v=, got "${version}".`);
  assert.equal(
    sw.CACHE,
    `cattle-phone-shell-v${version}`,
    `sw.js CACHE (${sw.CACHE}) does not match index.html ?v=${version}. Update VERSION in sw.js and ?v= in index.html together.`
  );

  for (const { asset } of versioned) {
    assert.ok(
      sw.SHELL.includes(asset),
      `sw.js SHELL is missing "${asset}" referenced by index.html. Keep sw.js VERSION in lockstep with index.html.`
    );
  }

  assert.equal(
    /\?v=\d+/.test(swSource),
    false,
    "Do not hardcode ?v=<N> literals in sw.js SHELL; interpolate VERSION so sw.js has only one version string."
  );
});

test("sw.js SHELL covers every runtime asset, has no stale entries, and never caches herd data", () => {
  const sw = loadServiceWorker(read("sw.js"));
  const shellBare = sw.SHELL.map((entry) => entry.split("?")[0]);

  assert.equal(
    new Set(shellBare).size,
    shellBare.length,
    `sw.js SHELL contains duplicate entries: ${sw.SHELL.join(", ")}`
  );

  for (const entry of sw.SHELL) {
    assert.equal(
      /cattle-logbook-data\.json/i.test(entry),
      false,
      `sw.js SHELL must never cache the herd data file (${entry}).`
    );
    const rel = entry.split("?")[0].replace(/^\.\//, "");
    assert.ok(
      fs.existsSync(path.join(ROOT, rel)),
      `sw.js SHELL lists "${entry}", which does not exist on disk. Remove or fix it in sw.js.`
    );
  }

  const onDisk = runtimeAssetPaths(ROOT);
  const missing = onDisk.filter((file) => !shellBare.includes(file));
  assert.deepEqual(
    missing,
    [],
    `Runtime assets missing from sw.js SHELL (will fail offline): ${missing.join(", ")}. Add them to SHELL in sw.js.`
  );
});

test("js/app.mjs derives APP_VERSION from its script URL instead of hardcoding a duplicate copy", () => {
  const appSource = read("js/app.mjs");
  assert.equal(
    /\bconst\s+APP_VERSION\s*=\s*["'`]\d+["'`]/.test(appSource),
    false,
    "Do not hardcode APP_VERSION in js/app.mjs; read ?v= from import.meta.url so index.html and sw.js are the only version sites."
  );
  assert.equal(
    /new URL\(import\.meta\.url\)\.searchParams\.get\(["']v["']\)/.test(appSource),
    true,
    "js/app.mjs should derive APP_VERSION from new URL(import.meta.url).searchParams.get('v')."
  );
});
