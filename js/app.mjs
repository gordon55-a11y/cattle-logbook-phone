import { createAuth } from "./auth.mjs";
import { clientIdIsPlaceholder } from "./config.mjs";
import { createGraphDrive } from "./graph.mjs";
import { createLocalDrive } from "./local-drive.mjs";
import { BOOK_PATH, LIVE_PATH, PRACTICE_PATH, storeNameForPath } from "./path-guard.mjs";
import {
  activeAnimals,
  categoryLabel,
  categoryOf,
  compareTags,
  escapeHtml,
  formatDay,
  localToday,
  logbookHeadcount,
} from "./rules.mjs";
import { indexPlaces, matchesPlace } from "./find-filter.mjs";
import { sampleBook } from "./sample.mjs";
import { idbStore, setAsidePracticeQueue } from "./store.mjs";
import { createSync } from "./sync.mjs";

const APP_VERSION = new URL(import.meta.url).searchParams.get("v") || "";

const main = document.querySelector("#main");
const titleEl = document.querySelector("#title");
const subtitleEl = document.querySelector("#subtitle");
const backEl = document.querySelector("#back");
const toastEl = document.querySelector("#toast");

const TITLES = {
  home: "Cattle Logbook",
  find: "Find an animal",
  animal: "Animal",
  calving: "Calving",
  treatment: "Treatment",
  movement: "Move cattle",
  count: "Paddock count",
  clash: "Needs a look",
  signin: "Cattle Logbook",
};

let mode = "practice";
let sync = null;
let auth = null;
let view = null;
let busy = false;
let asideNote = "";
let signingIn = false;
let toastTimer = 0;
const stack = [];

function book() {
  return view?.book || { cattle: [], events: [], paddockCounts: [] };
}

function animalById(id) {
  return book().cattle.find((animal) => animal.id === id) || null;
}

function place(animal) {
  return [animal?.farm, animal?.paddock].filter(Boolean).join(" · ");
}

let sortedCacheBook = null;
let sortedCache = null;
let placeCacheBook = null;
let placeCache = null;

function placesFromSnapshot(saved) {
  const farms = Array.isArray(saved?.farms) ? saved.farms : [];
  const paddocks = Array.isArray(saved?.paddocks) ? saved.paddocks : [];
  const byFarm = saved?.byFarm && typeof saved.byFarm === "object" ? saved.byFarm : {};
  return {
    farms,
    paddocks,
    paddocksFor(farm) {
      if (!farm) return paddocks;
      const list = byFarm[farm];
      return Array.isArray(list) ? list : [];
    },
  };
}

function farms() {
  const fromBook = [...new Set(book().cattle.map((animal) => String(animal.farm || "").trim()).filter(Boolean))].sort();
  if (fromBook.length) return fromBook;
  return view?.placeLists?.farms || [];
}

function paddocks() {
  const fromBook = [...new Set(book().cattle.map((animal) => String(animal.paddock || "").trim()).filter(Boolean))].sort();
  if (fromBook.length) return fromBook;
  return view?.placeLists?.paddocks || [];
}

function places() {
  const current = view?.book;
  if (current) {
    if (current !== placeCacheBook) {
      placeCacheBook = current;
      placeCache = indexPlaces(activeAnimals(current));
    }
    if (placeCache.farms.length || placeCache.paddocks.length) return placeCache;
  }
  const saved = view?.placeLists;
  if (saved && (saved.farms?.length || saved.paddocks?.length)) return placesFromSnapshot(saved);
  return placeCache || indexPlaces([]);
}

function mothers() {
  return activeAnimals(book())
    .filter((animal) => {
      const category = categoryOf(animal, book().events);
      return category === "cow" || category === "heifer";
    })
    .sort(compareTags);
}

function sortedActive() {
  const current = view?.book;
  if (!current) return [];
  if (current !== sortedCacheBook) {
    sortedCacheBook = current;
    sortedCache = activeAnimals(current).slice().sort(compareTags);
  }
  return sortedCache;
}

function matchesFind(animal, params) {
  if (!matchesPlace(animal, params.farm || "", params.paddock || "")) return false;
  const events = book().events;
  const category = categoryOf(animal, events);
  const filter = params.filter || "all";
  if (filter === "cows" && category !== "cow" && category !== "heifer") return false;
  if (filter === "calves" && category !== "calf") return false;
  if (filter === "bulls" && category !== "bull" && category !== "steer") return false;
  const q = String(params.q || "").trim().toLowerCase();
  if (!q) return true;
  return [animal.tag, animal.farm, animal.paddock, animal.breed, categoryLabel(animal, events)]
    .join(" ")
    .toLowerCase()
    .includes(q);
}

function choiceOptions(names, allLabel, selected) {
  let html = `<option value="">${allLabel}</option>`;
  for (let i = 0; i < names.length; i += 1) {
    const name = names[i];
    html += `<option value="${escapeHtml(name)}"${name === selected ? " selected" : ""}>${escapeHtml(name)}</option>`;
  }
  return html;
}

function findAnimals(params) {
  const animals = sortedActive();
  const matched = [];
  for (let i = 0; i < animals.length; i += 1) {
    if (matchesFind(animals[i], params)) matched.push(animals[i]);
  }
  return matched;
}

function updateFindList() {
  const list = document.querySelector("#find-list");
  const frame = stack[stack.length - 1];
  if (!list || !frame) return;
  list.innerHTML = animalRows(findAnimals(frame.params));
}

function refreshPlaceAnimals(frame) {
  const select = frame.name === "calving"
    ? document.querySelector('select[name="motherId"]')
    : document.querySelector('select[name="animalId"]');
  if (!select || (frame.name !== "calving" && frame.name !== "treatment")) return;
  const narrowed = animalsInPlace(frame.name === "calving" ? mothers() : sortedActive(), frame.params);
  if (!narrowed.some((animal) => animal.id === frame.params.id)) frame.params.id = "";
  select.innerHTML = animalOptions(frame.params.id, narrowed);
}

function datalists() {
  const farmOptions = farms().map((name) => `<option value="${escapeHtml(name)}"></option>`).join("");
  const paddockOptions = paddocks().map((name) => `<option value="${escapeHtml(name)}"></option>`).join("");
  return `<datalist id="farm-names">${farmOptions}</datalist><datalist id="paddock-names">${paddockOptions}</datalist>`;
}

function animalOptions(selected, list = sortedActive()) {
  const options = list
    .map((animal) => {
      const label = `${animal.tag} · ${categoryLabel(animal, book().events)} · ${place(animal)}`;
      const sel = animal.id === selected ? " selected" : "";
      return `<option value="${escapeHtml(animal.id)}"${sel}>${escapeHtml(label)}</option>`;
    })
    .join("");
  return `<option value="">Choose</option>${options}`;
}

function banner() {
  if (mode === "practice") {
    return `<p class="ribbon">Sample animals on this phone. Not your herd. Not OneDrive. <a href="./setup.html">How to connect</a></p>`;
  }
  return `<p class="ribbon live">Saves go to the live herd file.</p>`;
}

function warningBlock() {
  if (!view?.warning) return "";
  return `<p class="warn">${escapeHtml(view.warning)}</p>`;
}

function entryWord(n) {
  return n === 1 ? "entry" : "entries";
}

function isOnline() {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function statusLine() {
  if (!view) return "";
  const offline = view.offline || !isOnline();
  const n = view.pending.length;
  const lines = view.pending.map((item) => `<span class="pending-item">${escapeHtml(item.text)}</span>`).join("");
  if (offline) {
    return `<div class="sync off-banner" role="status"><i class="dot off"></i><div><b>Offline, ${n} ${entryWord(n)} saved on phone</b>${lines}</div></div>`;
  }
  if (mode !== "practice" && view.needsSignIn) {
    const label = n > 0 ? `Sign in to send ${n} saved ${entryWord(n)}` : "Sign in to check the live book";
    const waiting = n
      ? `<div class="sync"><i class="dot wait"></i><div><b>Still on this phone. Not sent yet.</b>${lines}</div></div>`
      : "";
    return `<button type="button" class="ribbon sign-in-banner" data-action="signin">${escapeHtml(label)}</button>${waiting}`;
  }
  return "";
}

function syncBlock() {
  if (!view) return "";
  const status = statusLine();
  if (status) return status;
  if (view.pending.length) {
    const lines = view.pending.map((item) => `<span class="pending-item">${escapeHtml(item.text)}</span>`).join("");
    const where = mode === "practice" ? "Still on this phone" : "Still on this phone. Not sent yet.";
    return `<div class="sync"><i class="dot wait"></i><div><b>${escapeHtml(where)}</b>${lines}</div></div>`;
  }
  const text = mode === "practice" ? "On this phone only" : "Live book is up to date.";
  return `<div class="sync"><i class="dot"></i><div><b>${escapeHtml(text)}</b></div></div>`;
}

function recentEvents() {
  const events = book().events
    .slice()
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")) || String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))
    .slice(0, 4);
  if (!events.length) return `<p class="hint empty-note">No notes yet.</p>`;
  return events
    .map((event) => {
      const animal = animalById(event.cattleId);
      const tag = animal?.tag || "—";
      let heading = String(event.type || "note");
      heading = heading.charAt(0).toUpperCase() + heading.slice(1);
      if (event.type === "calving" && event.calfTag) heading = `Calving · calf ${event.calfTag}`;
      if (event.type === "movement") heading = "Moved";
      return `<div class="row"><div class="tag">${escapeHtml(tag)}</div><div class="meta"><b>${escapeHtml(heading)}</b><span class="muted">${escapeHtml(formatDay(event.date))} · ${escapeHtml(event.details || "")}</span></div></div>`;
    })
    .join("");
}

function animalRows(list) {
  if (!list.length) return `<p class="hint">No animal matches.</p>`;
  return list
    .map((animal) => {
      const category = categoryLabel(animal, book().events);
      return `<button type="button" class="row" data-go="animal" data-id="${escapeHtml(animal.id)}" data-tag="${escapeHtml(animal.tag)}"><span class="tag">${escapeHtml(animal.tag)}</span><span class="meta"><b>${escapeHtml(category)}</b><span class="muted">${escapeHtml(place(animal))}</span></span><span class="chev" aria-hidden="true">›</span></button>`;
    })
    .join("");
}

function homeScreen() {
  const active = activeAnimals(book());
  const farmCount = new Set(active.map((animal) => animal.farm).filter(Boolean)).size;
  const clashBtn = view.clashes.length
    ? `<button type="button" class="big alt" data-go="clash"><b>Needs a look</b><span>${view.clashes.length} note${view.clashes.length === 1 ? "" : "s"} saved on the phone only</span></button>`
    : "";
  const sendLabel = view.pending.length ? "Send now" : "Check for changes";
  const sendAction = view.pending.length ? "flush" : "pull";
  return `${banner()}${warningBlock()}${syncBlock()}
    <div class="stats">
      <div class="stat"><em>Active animals</em><strong data-stat="animals">${active.length}</strong></div>
      <div class="stat"><em>Farms</em><strong data-stat="farms">${farmCount}</strong></div>
    </div>
    <div class="actions">
      <button type="button" class="big" data-go="find"><b>Find an animal</b><span>Tag, farm, or paddock</span></button>
      <button type="button" class="big" data-go="calving"><b>Log a calving</b><span>Adds the calf, same as the computer</span></button>
      <button type="button" class="big" data-go="treatment"><b>Log a treatment</b><span>What you gave, and when</span></button>
      <button type="button" class="big alt" data-go="movement"><b>Move cattle</b><span>Another farm or paddock</span></button>
      <button type="button" class="big alt" data-go="count"><b>Count a paddock</b><span>Cows, calves, bulls. Does not move anyone.</span></button>
      ${clashBtn}
    </div>
    <div class="panel" style="margin-top:12px">
      <div class="panel-h"><h2>Latest notes</h2></div>
      ${recentEvents()}
    </div>
    <button type="button" class="linkish" data-action="${sendAction}" id="send-now">${sendLabel}</button>
    <p class="app-version">${mode === "practice" ? "" : `<span class="book-label">Live book</span> `}${APP_VERSION ? `Version ${escapeHtml(APP_VERSION)}` : ""}</p>`;
}

function placeMenus(prefix, params) {
  const located = places();
  const farm = located.farms.includes(params.farm) ? params.farm : "";
  const paddockNames = located.paddocksFor(farm);
  const paddock = paddockNames.includes(params.paddock) ? params.paddock : "";
  params.farm = farm;
  params.paddock = paddock;
  return {
    farm,
    paddock,
    html: `<div class="find-filters">
      <label class="field">Farm
        <select id="${prefix}-farm" data-place="${prefix}" data-field="farm">${choiceOptions(located.farms, "All farms", farm)}</select>
      </label>
      <label class="field">Paddock
        <select id="${prefix}-paddock" data-place="${prefix}" data-field="paddock">${choiceOptions(paddockNames, "All paddocks", paddock)}</select>
      </label>
    </div>`,
  };
}

function animalsInPlace(list, params) {
  const narrowed = [];
  for (let i = 0; i < list.length; i += 1) {
    if (matchesPlace(list[i], params.farm || "", params.paddock || "")) narrowed.push(list[i]);
  }
  return narrowed;
}

function findScreen(params) {
  const filter = params.filter || "all";
  const place = placeMenus("find", params);
  const chips = [
    ["all", "All"],
    ["cows", "Cows"],
    ["calves", "Calves"],
    ["bulls", "Bulls"],
  ]
    .map(([value, label]) => `<button type="button" class="chip${filter === value ? " on" : ""}" data-chip="filter" data-value="${value}">${label}</button>`)
    .join("");
  return `${statusLine()}<label class="field">Search
      <input id="find-q" data-field="q" type="search" inputmode="text" enterkeyhint="search" placeholder="Tag, farm, or paddock" value="${escapeHtml(params.q || "")}" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
    </label>
    ${place.html}
    <div class="chips">${chips}</div>
    <p class="hint">Heifers are listed with cows. Steers are listed with bulls. Calves under 300 days show as calves.</p>
    <div class="panel" id="find-list">${animalRows(findAnimals(params))}</div>`;
}

function animalScreen(params) {
  const animal = animalById(params.id);
  if (!animal) return `<p class="warn">That animal is not on this phone.</p>`;
  const category = categoryOf(animal, book().events);
  const categoryText = categoryLabel(animal, book().events);
  const showSex = categoryText.toLowerCase() !== String(animal.sex || "").toLowerCase();
  const mother = animalById(animal.motherId);
  const canCalve = category === "cow" || category === "heifer";
  const notes = animal.notes
    ? `<div class="panel" style="padding:12px;margin-bottom:12px"><b>Notes</b><p class="hint" style="margin-top:4px">${escapeHtml(animal.notes)}</p></div>`
    : "";
  const events = book().events
    .filter((event) => event.cattleId === animal.id || event.calfId === animal.id)
    .sort((a, b) => String(b.date || "").localeCompare(String(a.date || "")))
    .slice(0, 6)
    .map((event) => `<div class="row"><div class="meta"><b>${escapeHtml(String(event.type || "note"))}</b><span class="muted">${escapeHtml(formatDay(event.date))} · ${escapeHtml(event.details || "")}</span></div></div>`)
    .join("");
  return `<article class="hero">
      <div class="tagline" data-fact="tag">${escapeHtml(animal.tag)}</div>
      <div class="pills"><span class="pill" data-fact="category">${escapeHtml(categoryText)}</span><span class="pill" data-fact="sex"${showSex ? "" : " hidden"}>${escapeHtml(animal.sex || "")}</span></div>
      <div class="facts">
        <div><span>Farm</span><b data-fact="farm">${escapeHtml(animal.farm || "—")}</b></div>
        <div><span>Paddock</span><b data-fact="paddock">${escapeHtml(animal.paddock || "—")}</b></div>
        <div><span>Breed</span><b>${escapeHtml(animal.breed || "—")}</b></div>
        <div><span>Born</span><b>${escapeHtml(formatDay(animal.dob))}</b></div>
        <div><span>Status</span><b>${escapeHtml(animal.status || "active")}</b></div>
        <div><span>Mother</span><b>${escapeHtml(mother?.tag || "—")}</b></div>
      </div>
    </article>
    ${notes}
    <div class="actions">
      ${canCalve ? `<button type="button" class="big" data-go="calving" data-id="${escapeHtml(animal.id)}"><b>Log a calving</b><span>Adds her calf to this paddock</span></button>` : ""}
      <button type="button" class="big" data-go="treatment" data-id="${escapeHtml(animal.id)}"><b>Treatment</b><span>Log what you gave</span></button>
      <button type="button" class="big alt" data-go="movement" data-id="${escapeHtml(animal.id)}"><b>Move</b><span>Change paddock</span></button>
    </div>
    <div class="panel" style="margin-top:12px"><div class="panel-h"><h2>Notes</h2></div>${events || `<p class="hint empty-note">No notes on this animal.</p>`}</div>`;
}

function formError() {
  return `<p class="form-error" id="form-error" role="alert"></p>`;
}

function calvingScreen(params) {
  const sex = params.calfSex || "heifer";
  const place = placeMenus("calving", params);
  const mothersHere = animalsInPlace(mothers(), params);
  if (params.id && !mothersHere.some((animal) => animal.id === params.id)) params.id = "";
  const chip = (value, label) =>
    `<button type="button" class="chip${sex === value ? " on" : ""}" data-chip="calfSex" data-value="${value}">${label}</button>`;
  return `<form data-form="calving">
      ${statusLine()}
      ${formError()}
      ${place.html}
      <label class="field">Mother
        <select name="motherId" required>${animalOptions(params.id, mothersHere)}</select>
      </label>
      <label class="field">Calf tag
        <span class="tag-line">
          <input id="calf-tag" name="calfTag" data-field="calfTag" type="text" inputmode="numeric" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" enterkeyhint="done" required value="${escapeHtml(params.calfTag || "")}">
          <button type="button" class="dash-key" data-dash aria-label="Type a dash">–</button>
        </span>
      </label>
      <div class="field">Calf<span class="hint"></span></div>
      <div class="chips">${chip("heifer", "Heifer calf")}${chip("bull", "Bull calf")}${chip("calf", "Calf")}</div>
      <label class="field">Date
        <input name="date" type="date" required value="${escapeHtml(params.date || localToday())}">
      </label>
      <p class="hint">The calf is added in the mother’s paddock. A heifer’s first calf makes her a cow. The same tag, sex, and paddock is refused.</p>
      <button type="submit" class="save">Save calving</button>
    </form>${datalists()}`;
}

function treatmentScreen(params) {
  const place = placeMenus("treatment", params);
  const animals = animalsInPlace(sortedActive(), params);
  if (params.id && !animals.some((animal) => animal.id === params.id)) params.id = "";
  return `<form data-form="treatment">
      ${statusLine()}
      ${formError()}
      ${place.html}
      <label class="field">Animal
        <select name="animalId" required>${animalOptions(params.id, animals)}</select>
      </label>
      <label class="field">Date
        <input name="date" type="date" required value="${escapeHtml(params.date || localToday())}">
      </label>
      <label class="field">What you gave
        <input name="what" type="text" autocomplete="off" required value="${escapeHtml(params.what || "")}" placeholder="Long-acting antibiotic">
      </label>
      <label class="field">Note <span>(optional)</span>
        <textarea name="note" maxlength="200">${escapeHtml(params.note || "")}</textarea>
      </label>
      <button type="submit" class="save">Save treatment</button>
    </form>`;
}

function movementScreen(params) {
  const animal = animalById(params.id);
  const now = animal ? `Now in ${place(animal)}.` : "Choose the animal, then where it is going.";
  return `<form data-form="movement">
      ${statusLine()}
      ${formError()}
      <label class="field">Animal
        <select name="animalId" required>${animalOptions(params.id)}</select>
      </label>
      <p class="hint" id="move-now">${escapeHtml(now)}</p>
      <label class="field">Date
        <input name="date" type="date" required value="${escapeHtml(params.date || localToday())}">
      </label>
      <label class="field">Farm it is going to
        <input name="farm" type="text" list="farm-names" autocomplete="off" required value="${escapeHtml(params.farm || "")}">
      </label>
      <label class="field">Paddock it is going to
        <input name="paddock" type="text" list="paddock-names" autocomplete="off" required value="${escapeHtml(params.paddock || "")}">
      </label>
      <p class="hint">Type a new farm or paddock if it is not in the list. Saving the same place is refused.</p>
      <button type="submit" class="save">Save move</button>
    </form>${datalists()}`;
}

function countHint(params) {
  const farm = String(params.farm || "").trim();
  const paddock = String(params.paddock || "").trim();
  if (!farm || !paddock) return "A count is a note of what you saw. It does not move animals.";
  const hint = logbookHeadcount(book(), farm, paddock);
  const named = (count, one, many) => `${count} ${count === 1 ? one : many}`;
  return `The book has ${named(hint.cows, "cow", "cows")} (heifers with the cows), ${named(hint.calves, "calf", "calves")}, and ${named(hint.bulls, "bull", "bulls")} (steers with the bulls) in ${farm} · ${paddock}. A count does not move animals.`;
}

function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function wholeCount(value) {
  const digits = digitsOnly(value);
  if (!digits) return 0;
  const number = Number(digits);
  return Number.isInteger(number) && number >= 0 ? number : 0;
}

function countTotal() {
  const frame = stack[stack.length - 1];
  if (!frame) return 0;
  return wholeCount(frame.params.cows) + wholeCount(frame.params.calves) + wholeCount(frame.params.bulls);
}

function showCountTotal() {
  const totalNode = main.querySelector('[data-count="total"]');
  if (totalNode) totalNode.textContent = String(countTotal());
}

function stepper(field, value, label) {
  return `<label class="field">${label}
      <div class="stepper">
        <button type="button" data-step="-1" data-field="${field}" aria-label="Fewer ${label}">−</button>
        <input data-digits data-count="${field}" data-field="${field}" name="${field}" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" enterkeyhint="done" aria-label="${label}" value="${value}">
        <button type="button" data-step="1" data-field="${field}" aria-label="More ${label}">+</button>
      </div>
    </label>`;
}

function countScreen(params) {
  const cows = Number(params.cows || 0);
  const calves = Number(params.calves || 0);
  const bulls = Number(params.bulls || 0);
  const place = placeMenus("count", params);
  return `<form data-form="count">
      ${statusLine()}
      ${formError()}
      ${place.html}
      <p class="hint" id="count-hint">${escapeHtml(countHint(params))}</p>
      ${stepper("cows", cows, "Cows")}
      ${stepper("calves", calves, "Calves")}
      ${stepper("bulls", bulls, "Bulls")}
      <div class="total-line"><span>Total</span><b data-count="total">${cows + calves + bulls}</b></div>
      <label class="field">Date
        <input name="date" type="date" required value="${escapeHtml(params.date || localToday())}">
      </label>
      <label class="field">Note <span>(optional)</span>
        <input name="note" data-field="note" type="text" maxlength="200" value="${escapeHtml(params.note || "")}">
      </label>
      <button type="submit" class="save">Save count</button>
    </form>`;
}

function describeClash(clash) {
  if (clash.kind === "cattle") {
    const tag = clash.local?.tag || clash.remote?.tag || "Animal";
    const mine = clash.local ? place(clash.local) || "no paddock" : "removed";
    const theirs = clash.remote ? place(clash.remote) || "no paddock" : "removed";
    return `${tag}: this phone had ${mine}. The live book has ${theirs}.`;
  }
  if (clash.kind === "count") {
    const mine = clash.local ? String(clash.local.total) : "removed";
    const theirs = clash.remote ? String(clash.remote.total) : "removed";
    const where = clash.local || clash.remote || {};
    return `${where.farm || "Count"} · ${where.paddock || ""}: this phone had ${mine}. The live book has ${theirs}.`;
  }
  const mine = clash.local?.details || "removed";
  const theirs = clash.remote?.details || "removed";
  return `This phone had “${mine}”. The live book has “${theirs}”.`;
}

function clashScreen() {
  if (!view.clashes.length) {
    return `${banner()}<p class="hint">Nothing is waiting. The live book kept the other version.</p>`;
  }
  const cards = view.clashes
    .map((group) => {
      const lines = (group.clashes || []).map((clash) => `<div class="side"><em>Both changed</em><b>${escapeHtml(describeClash(clash))}</b></div>`).join("");
      return `<article class="clash">
        <h2>${escapeHtml(group.text || "A note")}</h2>
        <p class="hint">The live book kept its version. Yours is still on this phone until you choose.</p>
        ${lines}
        <button type="button" class="save" data-clash="keep" data-id="${escapeHtml(group.id)}" style="margin-top:10px">Put my version in the live book</button>
        <button type="button" class="save ghost" data-clash="drop" data-id="${escapeHtml(group.id)}">Drop my version</button>
      </article>`;
    })
    .join("");
  return `${warningBlock()}${cards}`;
}

function signinScreen() {
  return `<div class="signin">
      <img src="./icons/icon-192.png" alt="">
      <h2>Cattle Logbook</h2>
      <p>Sign in with the same Microsoft account as the cattle computer. With no signal, the last herd on this phone opens without signing in.</p>
      <button type="button" class="ms" id="sign-in">Sign in with Microsoft</button>
      <p class="hint" style="margin-top:16px"><a href="./setup.html">Setup steps</a></p>
    </div>`;
}

function paint() {
  const frame = stack[stack.length - 1] || { name: "home", params: {} };
  const name = frame.name;
  titleEl.textContent = name === "animal" ? (animalById(frame.params.id)?.tag || "Animal") : TITLES[name] || "Cattle Logbook";
  if (name === "home") subtitleEl.textContent = mode === "practice" ? "Sample book" : "Live book";
  else if (name === "animal") subtitleEl.textContent = place(animalById(frame.params.id)) || "Animal";
  else if (name === "signin") subtitleEl.textContent = "Microsoft";
  else subtitleEl.textContent = mode === "practice" ? "Sample book" : "Live book";
  backEl.hidden = stack.length < 2;
  let html = "";
  if (name === "home") html = homeScreen();
  else if (name === "find") html = findScreen(frame.params);
  else if (name === "animal") html = animalScreen(frame.params);
  else if (name === "calving") html = calvingScreen(frame.params);
  else if (name === "treatment") html = treatmentScreen(frame.params);
  else if (name === "movement") html = movementScreen(frame.params);
  else if (name === "count") html = countScreen(frame.params);
  else if (name === "clash") html = clashScreen();
  else if (name === "signin") html = signinScreen();
  main.dataset.screen = name;
  main.innerHTML = `<div class="screen"><div class="body">${html}</div></div>`;
}

function show(name, params = {}, replace = false) {
  const frame = { name, params: { ...params } };
  if (replace && stack.length) stack[stack.length - 1] = frame;
  else stack.push(frame);
  paint();
}

function goHome() {
  stack.length = 0;
  stack.push({ name: "home", params: {} });
  paint();
}

function toast(text) {
  toastEl.hidden = false;
  toastEl.textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.hidden = true;
  }, 3400);
}

function savedMessage(waiting) {
  if (waiting) {
    return mode === "practice"
      ? "Kept on this phone until there is signal."
      : "Kept on this phone. It will go to the live book when there is signal.";
  }
  return mode === "practice" ? "Saved on this phone." : "Saved to the live book.";
}

function showClash() {
  const current = stack.at(-1)?.name;
  show("clash", {}, current === "clash" || (current !== "home" && current !== "signin"));
}

function afterWrite(beforeClashes, result) {
  view = result;
  if (!result.ok) {
    const el = document.querySelector("#form-error");
    if (el) el.textContent = result.error || "Could not save.";
    return;
  }
  if ((result.clashes || []).length > beforeClashes) {
    toast(mode === "practice" ? "One note needs a look. The rest is on this phone." : "One note needs a look. The rest went to the live book.");
    showClash();
    return;
  }
  toast(savedMessage(result.waiting));
  goHome();
}

async function onSubmit(event) {
  const form = event.target;
  if (!(form instanceof HTMLFormElement)) return;
  event.preventDefault();
  if (!sync || busy) return;
  const frame = stack[stack.length - 1];
  const data = Object.fromEntries(new FormData(form).entries());
  const before = view.clashes.length;
  busy = true;
  try {
    let result;
    if (form.dataset.form === "calving") {
      result = await sync.logCalving({
        motherId: data.motherId,
        calfTag: data.calfTag,
        calfSex: frame.params.calfSex || "heifer",
        date: data.date,
      });
    } else if (form.dataset.form === "treatment") {
      result = await sync.logTreatment({
        animalId: data.animalId,
        date: data.date,
        what: data.what,
        note: data.note,
      });
    } else if (form.dataset.form === "movement") {
      result = await sync.logMovement({
        animalId: data.animalId,
        date: data.date,
        farm: data.farm,
        paddock: data.paddock,
      });
    } else if (form.dataset.form === "count") {
      result = await sync.logCount({
        farm: frame.params.farm,
        paddock: frame.params.paddock,
        date: data.date,
        cows: Number(frame.params.cows || 0),
        calves: Number(frame.params.calves || 0),
        bulls: Number(frame.params.bulls || 0),
        note: data.note,
      });
    }
    if (result) afterWrite(before, result);
  } catch (error) {
    const el = document.querySelector("#form-error");
    if (el) el.textContent = error.message || "Could not save.";
  } finally {
    busy = false;
  }
}

function onClick(event) {
  const dash = event.target.closest("[data-dash]");
  if (dash) {
    event.preventDefault();
    const input = document.querySelector("#calf-tag");
    if (!input) return;
    const value = String(input.value || "");
    const focused = document.activeElement === input;
    const at = focused && Number.isInteger(input.selectionStart) ? input.selectionStart : value.length;
    const to = focused && Number.isInteger(input.selectionEnd) ? input.selectionEnd : value.length;
    input.value = `${value.slice(0, at)}-${value.slice(to)}`;
    const caret = at + 1;
    input.focus();
    try {
      input.setSelectionRange(caret, caret);
    } catch {
      /* The phone keypad can refuse a caret until it is open. */
    }
    input.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  const chip = event.target.closest("[data-chip]");
  if (chip) {
    const frame = stack[stack.length - 1];
    frame.params[chip.dataset.chip] = chip.dataset.value;
    paint();
    return;
  }
  const step = event.target.closest("[data-step]");
  if (step) {
    const frame = stack[stack.length - 1];
    const field = step.dataset.field;
    const next = Math.max(0, wholeCount(frame.params[field]) + Number(step.dataset.step));
    frame.params[field] = next;
    const node = main.querySelector(`[data-count="${field}"]`);
    if (node) {
      if ("value" in node) node.value = String(next);
      else node.textContent = String(next);
    }
    showCountTotal();
    return;
  }
  const clash = event.target.closest("[data-clash]");
  if (clash) {
    onClash(clash.dataset.clash, clash.dataset.id);
    return;
  }
  const action = event.target.closest("[data-action]");
  if (action) {
    onAction(action.dataset.action);
    return;
  }
  const go = event.target.closest("[data-go]");
  if (go) {
    const params = {};
    if (go.dataset.id) params.id = go.dataset.id;
    show(go.dataset.go, params);
  }
}

async function onClash(kind, id) {
  if (!sync || busy) return;
  busy = true;
  const before = view.clashes.length;
  try {
    const result = kind === "keep" ? await sync.reapplyClash(id) : await sync.dropClash(id);
    view = result;
    if (result.ok === false) {
      toast(result.error || "Could not update that note.");
      paint();
      return;
    }
    if (kind === "keep" && (result.clashes || []).length >= before) {
      toast("That note still needs a look.");
      paint();
      return;
    }
    toast(kind === "drop" ? "Your version was dropped." : savedMessage(result.waiting));
    if (!view.clashes.length) goHome();
    else paint();
  } catch (error) {
    toast(error.message || "Could not update that note.");
  } finally {
    busy = false;
  }
}

async function onAction(action) {
  if (action === "signin") {
    await askToSignIn();
    return;
  }
  if (!sync || busy) return;
  busy = true;
  const before = view.clashes.length;
  try {
    view = action === "flush" ? await sync.flush() : await sync.pull();
    if ((view.clashes || []).length > before) {
      toast("One note needs a look.");
      showClash();
      return;
    }
    if (mode !== "practice" && view.needsSignIn) {
      const n = view.pending.length;
      toast(n ? `Sign in to send ${n} saved ${entryWord(n)}` : "Sign in to check the live book");
      paint();
      return;
    }
    toast(view.pending.length ? "Still on this phone." : action === "pull" ? "Checked." : savedMessage(false));
    paint();
  } catch (error) {
    toast(error.message || "Could not reach the herd file.");
    paint();
  } finally {
    busy = false;
  }
}

function onInput(event) {
  const frame = stack[stack.length - 1];
  const el = event.target;
  if (!frame || !el) return;
  if (el.dataset?.digits != null && el.name !== "calfTag" && "value" in el) {
    const clean = digitsOnly(el.value);
    if (el.value !== clean) el.value = clean;
  }
  if (el.dataset?.field) frame.params[el.dataset.field] = el.value;
  if (el.name === "motherId" || el.name === "animalId") frame.params.id = el.value;
  if (el.name === "calfTag") frame.params.calfTag = el.value;
  if (el.name === "date") frame.params.date = el.value;
  if (el.name === "what") frame.params.what = el.value;
  if (el.name === "note") frame.params.note = el.value;
  if (el.name === "farm") frame.params.farm = el.value;
  if (el.name === "paddock") frame.params.paddock = el.value;
  if (frame.name === "find" && event.type === "input" && el.dataset?.field === "q") {
    updateFindList();
  }
  if (event.type === "change" && el.dataset?.place) {
    if (el.dataset.field === "farm") {
      frame.params.paddock = "";
      const paddockSelect = document.querySelector(`#${el.dataset.place}-paddock`);
      if (paddockSelect) {
        paddockSelect.innerHTML = choiceOptions(places().paddocksFor(frame.params.farm || ""), "All paddocks", "");
      }
    }
    if (frame.name === "find") updateFindList();
    else if (frame.name === "count") {
      const hint = document.querySelector("#count-hint");
      if (hint) hint.textContent = countHint(frame.params);
    } else refreshPlaceAnimals(frame);
  }
  if (frame.name === "count" && el.dataset?.digits != null) showCountTotal();
  if (frame.name === "movement" && el.name === "animalId") {
    const animal = animalById(el.value);
    const now = document.querySelector("#move-now");
    if (now) now.textContent = animal ? `Now in ${place(animal)}.` : "Choose the animal, then where it is going.";
  }
}

function hasCachedBook(current = view) {
  if (!current) return false;
  if (current.etag) return true;
  const herd = current.book;
  if (herd && ((herd.cattle || []).length || (herd.events || []).length || (herd.paddockCounts || []).length)) return true;
  if ((current.pending || []).length) return true;
  if ((current.placeLists?.farms || []).length || (current.placeLists?.paddocks || []).length) return true;
  return false;
}

function signInWall() {
  if (!isOnline()) return false;
  if (hasCachedBook()) return false;
  return Boolean(view?.needsSignIn);
}

function reveal() {
  if (signInWall()) {
    show("signin", {}, stack.at(-1)?.name === "signin");
    return;
  }
  if (!stack.length || stack.at(-1)?.name === "signin") {
    goHome();
    return;
  }
  paint();
}

async function quietToken() {
  if (!isOnline()) return null;
  if (!auth || typeof auth.getToken !== "function") return null;
  try {
    return await auth.getToken();
  } catch {
    return null;
  }
}

async function resumeSignIn() {
  if (signingIn || !sync || mode !== "microsoft") return;
  if (!isOnline()) return;
  signingIn = true;
  try {
    if (!auth) {
      try {
        auth = await createAuth();
      } catch {
        auth = null;
      }
    }
    const token = auth ? await auth.getToken() : null;
    if (!token) {
      view = { ...sync.view(), needsSignIn: true, offline: false };
      if (asideNote) view = { ...view, warning: asideNote };
      reveal();
      return;
    }
    const before = view?.clashes?.length || 0;
    view = await sync.flush();
    if (asideNote && !view.warning) view = { ...view, warning: asideNote };
    if ((view.clashes || []).length > before) showClash();
    else reveal();
  } catch (error) {
    if (view) {
      view = { ...sync.view(), needsSignIn: true, warning: asideNote || error.message || view.warning };
      reveal();
    }
  } finally {
    signingIn = false;
  }
}

async function askToSignIn() {
  if (!isOnline()) {
    toast("No signal. Notes stay on this phone.");
    return;
  }
  try {
    if (!auth) auth = await createAuth();
    const token = await auth.getToken();
    if (token && sync) {
      const before = view?.clashes?.length || 0;
      view = await sync.flush();
      if ((view.clashes || []).length > before) {
        showClash();
        return;
      }
      toast(view.pending.length ? "Still on this phone." : savedMessage(false));
      reveal();
      return;
    }
    await auth.signIn();
  } catch (error) {
    toast(error.message || "Could not sign in.");
  }
}

async function boot() {
  try {
    if (clientIdIsPlaceholder()) {
      mode = "practice";
      const drive = createLocalDrive({ storage: localStorage });
      const stat = await drive.stat();
      if (stat.status === 404) await drive.create(sampleBook());
      sync = createSync({
        drive,
        store: idbStore("cattle-phone-demo"),
        online: isOnline,
      });
      view = await sync.init();
      show("home");
      return;
    }
    mode = "microsoft";
    if (BOOK_PATH === LIVE_PATH) {
      try {
        const aside = await setAsidePracticeQueue(idbStore(storeNameForPath(PRACTICE_PATH)));
        if (aside.count) {
          asideNote = "Notes waiting from the practice book were kept on this phone and were not sent to the live book.";
        }
      } catch {
        asideNote = "";
      }
    }
    const drive = createGraphDrive({
      fetch: window.fetch.bind(window),
      getToken: () => quietToken(),
      path: BOOK_PATH,
    });
    sync = createSync({
      drive,
      store: idbStore(storeNameForPath(BOOK_PATH)),
      online: isOnline,
    });
    view = await sync.init();
    if (asideNote) view = { ...view, warning: asideNote };
    reveal();
    if (isOnline()) void resumeSignIn();
  } catch (error) {
    if (view && hasCachedBook()) {
      view = { ...view, warning: error.message || view.warning };
      reveal();
      return;
    }
    main.dataset.screen = "error";
    main.innerHTML = `<div class="screen"><div class="body"><p class="warn">${escapeHtml(error.message || "Could not open the book.")}</p><p class="hint"><a href="./setup.html">Setup steps</a></p></div></div>`;
    subtitleEl.textContent = "Could not open";
  }
}

backEl.addEventListener("click", () => {
  if (stack.length > 1) {
    stack.pop();
    paint();
  }
});
main.addEventListener("click", onClick);
main.addEventListener("submit", onSubmit);
main.addEventListener("input", onInput);
main.addEventListener("change", onInput);
main.addEventListener("focusin", (event) => {
  const el = event.target;
  if (!el || el.dataset?.digits == null || typeof el.select !== "function") return;
  const selectAll = () => {
    if (document.activeElement !== el) return;
    try {
      el.select();
      el.setSelectionRange(0, el.value.length);
    } catch {
      /* Some phone browsers reject a selection until the keypad is up. */
    }
  };
  selectAll();
  setTimeout(selectAll, 0);
  setTimeout(selectAll, 60);
});
main.addEventListener("focusout", (event) => {
  const el = event.target;
  const frame = stack[stack.length - 1];
  if (!el || el.dataset?.digits == null || !("value" in el)) return;
  const shown = String(wholeCount(el.value));
  el.value = shown;
  if (frame && el.dataset.field) frame.params[el.dataset.field] = shown;
  if (frame?.name === "count") showCountTotal();
});

window.addEventListener("online", () => {
  if (!sync) return;
  if (mode === "practice") {
    sync.flush().then((next) => {
      const before = view?.clashes?.length || 0;
      view = next;
      if ((view.clashes || []).length > before) showClash();
      else paint();
    }).catch((error) => {
      if (view) view.warning = error.message || view.warning;
      paint();
    });
    return;
  }
  void resumeSignIn();
});
window.addEventListener("offline", () => {
  if (!view) return;
  view = { ...view, offline: true };
  paint();
});

document.querySelector("#main").addEventListener("click", (event) => {
  if (event.target.id !== "sign-in") return;
  void askToSignIn();
});

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).then((registration) => {
    registration.update().catch(() => {});
  }).catch(() => {});
}

boot();
