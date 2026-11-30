/* Experimental v1 photo recognition, loaded only from the Scan page.
   Kept in an IIFE so it cannot overwrite the v2 app. */
(function (global) {
/* ============================================================
   Binder Catalog
   Photograph a binder page, read the cards, and remember
   exactly which binder, page, and pocket each one lives in.
   Everything is stored in this browser unless you export a backup.
   ============================================================ */

"use strict";

const DB_NAME = "mtg-binder-catalog";
const DB_VERSION = 3;
const SCRYFALL = "https://api.scryfall.com";
const SCRYFALL_GAP_MS = 120; // stay comfortably under 10 requests/second
const MAX_IMAGE_EDGE = 2400;
const TITLE_STRIP = 0.12;
const TITLE_WIDTH = 0.8; // mana symbols sit on the right of the name bar
const CARD_ASPECT = 63 / 88;
const CARD_W = 360;
const TESSERACT_SRC = "https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js";
const DEFAULT_INSET = 0.03;
const DEFAULT_MARGIN = 0.06;

// ---------- Tiny helpers ----------

function $(sel, root) {
  return (root || document).querySelector(sel);
}

function $$(sel, root) {
  return Array.from((root || document).querySelectorAll(sel));
}

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return "id-" + Math.random().toString(16).slice(2) + Date.now().toString(16);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, function (ch) {
    return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
  });
}

function sleep(ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
}

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch (err) {
    return iso || "";
  }
}

function layoutFor(slotsPerPage) {
  // Vault X style pages are portrait: 3 cards across, 3 or 4 down.
  if (Number(slotsPerPage) === 12) return { rows: 4, cols: 3 };
  return { rows: 3, cols: 3 };
}

function expectedPages(binder) {
  return Math.max(1, Math.ceil(binder.capacity / binder.slotsPerPage));
}

function csvCell(value) {
  const s = String(value ?? "");
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

// ---------- IndexedDB (the collection lives here) ----------

let db = null;

function openDb() {
  return new Promise(function (resolve, reject) {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = function (event) {
      const d = event.target.result;
      const tx = event.target.transaction;
      if (!d.objectStoreNames.contains("binders")) {
        d.createObjectStore("binders", { keyPath: "id" });
      }
      if (!d.objectStoreNames.contains("pages")) {
        const pages = d.createObjectStore("pages", { keyPath: "id" });
        pages.createIndex("binderId", "binderId", { unique: false });
      }
      if (!d.objectStoreNames.contains("cards")) {
        const cards = d.createObjectStore("cards", { keyPath: "id" });
        cards.createIndex("binderId", "binderId", { unique: false });
        cards.createIndex("pageId", "pageId", { unique: false });
        cards.createIndex("name", "name", { unique: false });
      }
      if (!d.objectStoreNames.contains("kv")) {
        d.createObjectStore("kv", { keyPath: "key" });
      }
      // v1.2: older cards have no foil flag. Treat them as non-foil.
      if (event.oldVersion < 3 && d.objectStoreNames.contains("cards")) {
        const store = tx.objectStore("cards");
        store.openCursor().onsuccess = function (e) {
          const cursor = e.target.result;
          if (!cursor) return;
          const rec = cursor.value;
          if (typeof rec.foil !== "boolean") {
            rec.foil = false;
            cursor.update(rec);
          }
          cursor.continue();
        };
      }
    };
    req.onsuccess = function () {
      db = req.result;
      resolve(db);
    };
    req.onerror = function () { reject(req.error); };
  });
}

function storeGetAll(name) {
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(name, "readonly");
    const req = tx.objectStore(name).getAll();
    req.onsuccess = function () { resolve(req.result || []); };
    req.onerror = function () { reject(req.error); };
  });
}

function storePut(name, value) {
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(name, "readwrite");
    tx.objectStore(name).put(value);
    tx.oncomplete = function () { resolve(value); };
    tx.onerror = function () { reject(tx.error); };
  });
}

function storeDelete(name, id) {
  return new Promise(function (resolve, reject) {
    const tx = db.transaction(name, "readwrite");
    tx.objectStore(name).delete(id);
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error); };
  });
}

async function reloadCollection() {
  const [binders, pages, cards] = await Promise.all([
    storeGetAll("binders"),
    storeGetAll("pages"),
    storeGetAll("cards"),
  ]);
  binders.sort(function (a, b) { return a.name.localeCompare(b.name); });
  pages.sort(function (a, b) {
    if (a.binderId !== b.binderId) return a.binderId.localeCompare(b.binderId);
    return a.pageNumber - b.pageNumber;
  });
  state.binders = binders;
  state.pages = pages;
  state.cards = cards;
}

async function migrateMissingFoil() {
  let changed = 0;
  for (const c of state.cards) {
    if (typeof c.foil !== "boolean") {
      c.foil = false;
      await storePut("cards", c);
      changed++;
    }
  }
  if (changed) {
    state.cards = await storeGetAll("cards");
  }
}

function normalizeImportedCard(c) {
  const rec = Object.assign({}, c);
  if (typeof rec.foil !== "boolean") rec.foil = false;
  return rec;
}

async function deleteBinder(id) {
  const pages = state.pages.filter(function (p) { return p.binderId === id; });
  const cards = state.cards.filter(function (c) { return c.binderId === id; });
  for (const card of cards) await storeDelete("cards", card.id);
  for (const page of pages) await storeDelete("pages", page.id);
  await storeDelete("binders", id);
  await reloadCollection();
}

async function deletePage(id) {
  const cards = state.cards.filter(function (c) { return c.pageId === id; });
  for (const card of cards) await storeDelete("cards", card.id);
  await storeDelete("pages", id);
  await reloadCollection();
}

// ---------- Scryfall lookups (with a polite rate limit) ----------

let scryfallQueue = Promise.resolve();
let lastScryfallAt = 0;

function scryfallGet(pathOrUrl) {
  const url = pathOrUrl.indexOf("http") === 0 ? pathOrUrl : SCRYFALL + pathOrUrl;
  const job = scryfallQueue.then(async function () {
    const wait = SCRYFALL_GAP_MS - (Date.now() - lastScryfallAt);
    if (wait > 0) await sleep(wait);
    lastScryfallAt = Date.now();
    let res;
    try {
      res = await fetch(url);
    } catch (err) {
      throw new Error("Could not reach Scryfall. Check your internet connection.");
    }
    if (res.status === 429) {
      await sleep(600);
      lastScryfallAt = 0;
      return scryfallGet(url);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error("Scryfall returned status " + res.status);
    return res.json();
  });
  scryfallQueue = job.then(function () {}, function () {});
  return job;
}

function normalizeCard(c) {
  const face = (c.card_faces && c.card_faces[0]) || c;
  const images = c.image_uris || face.image_uris || {};
  const fullName = c.name || face.name || "";
  const prices = c.prices || {};
  return {
    scryfallId: c.id,
    name: fullName.split(" // ")[0],
    set: String(c.set || "").toUpperCase(),
    setName: c.set_name || "",
    collectorNumber: c.collector_number || "",
    imageUrl: images.normal || images.large || images.small || "",
    imageSmall: images.small || images.normal || "",
    finishes: Array.isArray(c.finishes) ? c.finishes.slice() : [],
    prices: {
      usd: prices.usd || null,
      usd_foil: prices.usd_foil || null,
    },
  };
}

function defaultFoilFor(card) {
  const finishes = (card && card.finishes) || [];
  if (!finishes.length) return false;
  const hasNonfoil = finishes.indexOf("nonfoil") !== -1;
  const hasFoil = finishes.indexOf("foil") !== -1 || finishes.indexOf("etched") !== -1;
  if (hasFoil && !hasNonfoil) return true;
  return false;
}

function foilAfterPrintChange(currentFoil, print) {
  const finishes = (print && print.finishes) || [];
  if (!finishes.length) return !!currentFoil;
  const hasNonfoil = finishes.indexOf("nonfoil") !== -1;
  const hasFoil = finishes.indexOf("foil") !== -1 || finishes.indexOf("etched") !== -1;
  if (hasFoil && !hasNonfoil) return true;
  return !!currentFoil;
}

function displayPrice(card, foil) {
  if (!card || !card.prices) return null;
  const raw = foil ? card.prices.usd_foil : card.prices.usd;
  if (raw == null || raw === "") return null;
  return "$" + raw;
}

function foilBadgeHtml(isFoil, extraClass) {
  if (!isFoil) return "";
  return '<span class="foil-badge' + (extraClass ? " " + extraClass : "") + '" title="Foil">Foil</span>';
}

async function lookupNamed(name, mode) {
  const q = String(name || "").trim();
  if (!q) return null;
  if (mode === "exact") {
    try {
      const exact = await scryfallGet("/cards/named?exact=" + encodeURIComponent(q));
      if (exact) return normalizeCard(exact);
    } catch (err) {}
  }
  try {
    const fuzzy = await scryfallGet("/cards/named?fuzzy=" + encodeURIComponent(q));
    if (fuzzy) return normalizeCard(fuzzy);
  } catch (err) {}
  return null;
}

function suggestListHtml(names, slot, scope) {
  if (!names || !names.length) return "";
  const slotAttr = slot != null ? ' data-slot="' + slot + '"' : "";
  const scopeAttr = scope ? ' data-scope="' + scope + '"' : "";
  return '<div class="suggest-list" role="listbox">' + names.map(function (name) {
    return '<button type="button" role="option" data-action="pick-suggestion"' +
      slotAttr + scopeAttr + ' data-name="' + escapeHtml(name) + '">' + escapeHtml(name) + "</button>";
  }).join("") + "</div>";
}

function refreshSuggestionsList(root, names, slot, scope) {
  if (!root) return;
  const existing = root.querySelector(".suggest-list");
  if (!names || !names.length) {
    if (existing) existing.remove();
    const input = root.querySelector("input");
    if (input) input.setAttribute("aria-expanded", "false");
    return;
  }
  const html = suggestListHtml(names, slot, scope);
  if (existing) existing.outerHTML = html;
  else root.insertAdjacentHTML("beforeend", html);
  const input = root.querySelector("input");
  if (input) input.setAttribute("aria-expanded", "true");
}

function nameFieldHtml(opts) {
  const role = opts.role || "correct-name";
  const slotAttr = opts.slot != null ? ' data-slot="' + opts.slot + '"' : "";
  const scope = opts.scope || "review";
  const inputId = opts.inputId || "";
  const value = opts.value || "";
  const suggestions = suggestListHtml(opts.suggestions, opts.slot, scope);
  const expanded = suggestions ? "true" : "false";
  return (
    '<div class="field suggest" data-scope="' + scope + '">' +
      (inputId ? '<label class="label" for="' + escapeHtml(inputId) + '">Card name</label>' : '<span class="label">Card name</span>') +
      '<input type="text"' + (inputId ? ' id="' + escapeHtml(inputId) + '"' : "") +
        ' data-role="' + role + '"' + slotAttr + ' data-scope="' + scope + '"' +
        ' placeholder="Type the card name…" value="' + escapeHtml(value) + '"' +
        ' autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false"' +
        ' inputmode="text" enterkeyhint="search" aria-autocomplete="list" aria-expanded="' + expanded + '">' +
      '<p class="hint">Type a name and pick a suggestion, or press Enter to search.</p>' +
      suggestions +
    "</div>"
  );
}

function foilToggleHtml(opts) {
  const foil = !!opts.foil;
  const slotAttr = opts.slot != null ? ' data-slot="' + opts.slot + '"' : "";
  const scope = opts.scope || "review";
  const legendId = opts.legendId || "foil-label-" + (opts.slot != null ? opts.slot : "card");
  return (
    '<div class="field">' +
      '<span class="label" id="' + legendId + '">Finish</span>' +
      '<div class="foil-toggle" role="group" aria-labelledby="' + legendId + '">' +
        '<button type="button" class="foil-opt' + (!foil ? " is-on" : "") +
          '" data-action="set-foil" data-foil="false"' + slotAttr + ' data-scope="' + scope +
          '" aria-pressed="' + (!foil ? "true" : "false") + '">Non-foil</button>' +
        '<button type="button" class="foil-opt' + (foil ? " is-on" : "") +
          '" data-action="set-foil" data-foil="true"' + slotAttr + ' data-scope="' + scope +
          '" aria-pressed="' + (foil ? "true" : "false") + '">Foil</button>' +
      "</div>" +
    "</div>"
  );
}

function printGridHtml(prints, selectedId, slot, scope) {
  if (!prints || !prints.length) return "";
  const slotAttr = slot != null ? ' data-slot="' + slot + '"' : "";
  const scopeAttr = ' data-scope="' + (scope || "review") + '"';
  return '<div class="print-grid">' + prints.map(function (p) {
    const sel = selectedId && p.scryfallId === selectedId ? " is-selected" : "";
    return '<button type="button" class="print-opt' + sel + '" data-action="pick-print"' +
      slotAttr + scopeAttr + ' data-id="' + p.scryfallId + '">' +
      (p.imageSmall ? '<img src="' + escapeHtml(p.imageSmall) + '" alt="">' : "") +
      "<small>" + escapeHtml(p.set + " #" + p.collectorNumber) + "</small></button>";
  }).join("") + "</div>";
}

async function lookupCandidate(q) {
  let card = null;
  try {
    card = await scryfallGet("/cards/named?fuzzy=" + encodeURIComponent(q));
  } catch (err) {
    card = null;
  }
  if (card && namesLookAlike(q, card.name)) return normalizeCard(card);
  try {
    const ac = await scryfallGet("/cards/autocomplete?q=" + encodeURIComponent(q));
    const options = (ac && ac.data) || [];
    for (let i = 0; i < options.length && i < 5; i++) {
      if (!namesLookAlike(q, options[i]) && compactName(options[i]).indexOf(compactName(q).slice(0, 5)) === -1) {
        // still allow the first autocomplete hit when it is clearly close
        if (!namesLookAlike(q, options[i])) continue;
      }
      const exact = await scryfallGet("/cards/named?exact=" + encodeURIComponent(options[i]));
      if (exact && namesLookAlike(q, exact.name)) return normalizeCard(exact);
    }
    // If nothing passed the strict check, accept a very close autocomplete hit.
    for (let i = 0; i < options.length && i < 5; i++) {
      if (namesLookAlike(q, options[i])) {
        const exact = await scryfallGet("/cards/named?exact=" + encodeURIComponent(options[i]));
        if (exact) return normalizeCard(exact);
      }
    }
  } catch (err) {
    return null;
  }
  return null;
}

async function identifyName(rawText) {
  const variants = queryVariants(rawText);
  const ocrText = variants[0] || cleanOcr(rawText);
  if (ocrText.length < 3) return { ocrText: ocrText, card: null };
  for (let i = 0; i < variants.length; i++) {
    const card = await lookupCandidate(variants[i]);
    if (card) return { ocrText: ocrText, card: card };
  }
  return { ocrText: ocrText, card: null };
}

async function fetchPrints(name) {
  const path = "/cards/search?q=" + encodeURIComponent('!"' + name + '"') + "&unique=prints&order=released";
  const first = await scryfallGet(path);
  if (!first || !first.data) return [];
  const out = first.data.map(normalizeCard);
  let next = first.has_more ? first.next_page : null;
  while (next && out.length < 250) {
    const page = await scryfallGet(next);
    if (!page || !page.data) break;
    out.push.apply(out, page.data.map(normalizeCard));
    next = page.has_more ? page.next_page : null;
  }
  return out;
}

async function autocompleteNames(q) {
  if (!q || q.trim().length < 2) return [];
  const ac = await scryfallGet("/cards/autocomplete?q=" + encodeURIComponent(q.trim()));
  return (ac && ac.data) || [];
}

// ---------- Photo warp, grid math, and OCR ----------

function findHomography(src, dst) {
  // 4-point perspective: maps src (x,y) to dst (u,v).
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const x = src[i].x, y = src[i].y;
    const u = dst[i].x, v = dst[i].y;
    A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -x * v, -y * v]);
    b.push(v);
  }
  const h = solveLinear(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function solveLinear(A, b) {
  const n = b.length;
  const M = A.map(function (row, i) { return row.concat([b[i]]); });
  for (let i = 0; i < n; i++) {
    let max = i;
    for (let r = i + 1; r < n; r++) {
      if (Math.abs(M[r][i]) > Math.abs(M[max][i])) max = r;
    }
    const tmp = M[i];
    M[i] = M[max];
    M[max] = tmp;
    const pivot = M[i][i];
    if (Math.abs(pivot) < 1e-12) throw new Error("Could not line up the page grid.");
    for (let c = i; c <= n; c++) M[i][c] /= pivot;
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const f = M[r][i];
      for (let c = i; c <= n; c++) M[r][c] -= f * M[i][c];
    }
  }
  return M.map(function (row) { return row[n]; });
}

function applyH(h, x, y) {
  const w = h[6] * x + h[7] * y + h[8];
  return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
}

function defaultCorners(width, height, margin) {
  const m = margin == null ? DEFAULT_MARGIN : margin;
  return [
    { x: width * m, y: height * m },
    { x: width * (1 - m), y: height * m },
    { x: width * (1 - m), y: height * (1 - m) },
    { x: width * m, y: height * (1 - m) },
  ];
}

function kvGet(key) {
  return new Promise(function (resolve, reject) {
    if (!db || !db.objectStoreNames.contains("kv")) return resolve(null);
    const tx = db.transaction("kv", "readonly");
    const req = tx.objectStore("kv").get(key);
    req.onsuccess = function () { resolve(req.result ? req.result.value : null); };
    req.onerror = function () { reject(req.error); };
  });
}

function kvSet(key, value) {
  return new Promise(function (resolve, reject) {
    if (!db || !db.objectStoreNames.contains("kv")) return resolve();
    const tx = db.transaction("kv", "readwrite");
    tx.objectStore("kv").put({ key: key, value: value });
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error); };
  });
}

let nameCatalog = null;
let nameCatalogPromise = null;

async function getNameCatalog() {
  if (nameCatalog) return nameCatalog;
  if (nameCatalogPromise) return nameCatalogPromise;
  nameCatalogPromise = (async function () {
    try {
      const cached = await kvGet("card-names");
      if (cached && cached.names && cached.names.length > 1000 && cached.savedAt &&
          Date.now() - cached.savedAt < 14 * 24 * 3600 * 1000) {
        nameCatalog = cached.names;
        return nameCatalog;
      }
    } catch (err) { /* ignore cache errors */ }
    const data = await scryfallGet("/catalog/card-names");
    const names = (data && data.data) || [];
    if (names.length) {
      nameCatalog = names;
      try { await kvSet("card-names", { names: names, savedAt: Date.now() }); } catch (err) {}
    }
    return names;
  })();
  try {
    return await nameCatalogPromise;
  } finally {
    nameCatalogPromise = null;
  }
}

function smooth1d(arr, radius) {
  const n = arr.length;
  const out = new Float32Array(n);
  const r = radius || 8;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    let c = 0;
    const a = Math.max(0, i - r);
    const b = Math.min(n - 1, i + r);
    for (let j = a; j <= b; j++) { sum += arr[j]; c++; }
    out[i] = sum / c;
  }
  return out;
}

function medianOf(values) {
  const a = values.slice().sort(function (x, y) { return x - y; });
  if (!a.length) return 0;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function sampleImage(canvas, step) {
  step = step || Math.max(1, Math.round(Math.max(canvas.width, canvas.height) / 900));
  const w = canvas.width;
  const h = canvas.height;
  const sw = Math.max(1, Math.floor(w / step));
  const sh = Math.max(1, Math.floor(h / step));
  const src = canvas.getContext("2d").getImageData(0, 0, w, h).data;
  const lum = new Float32Array(sw * sh);
  const cf = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < sw; x++) {
      const sx = Math.min(w - 1, x * step);
      const sy = Math.min(h - 1, y * step);
      const i = (sy * w + sx) * 4;
      const r = src[i], g = src[i + 1], b = src[i + 2];
      lum[y * sw + x] = 0.299 * r + 0.587 * g + 0.114 * b;
      cf[y * sw + x] = (Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b)) / 3;
    }
  }
  return { lum: lum, cf: cf, sw: sw, sh: sh, step: step, width: w, height: h };
}

function colPercentile(map, sw, sh, x, p, y0, y1) {
  const vals = [];
  for (let y = y0; y < y1; y++) vals.push(map[y * sw + x]);
  vals.sort(function (a, b) { return a - b; });
  const i = Math.max(0, Math.min(vals.length - 1, Math.floor(p * (vals.length - 1))));
  return vals[i];
}

function rowPercentile(map, sw, sh, y, p, x0, x1) {
  const vals = [];
  for (let x = x0; x < x1; x++) vals.push(map[y * sw + x]);
  vals.sort(function (a, b) { return a - b; });
  const i = Math.max(0, Math.min(vals.length - 1, Math.floor(p * (vals.length - 1))));
  return vals[i];
}

function findValleys(score, count, minSep, lowThresh) {
  const n = score.length;
  const border = Math.max(8, Math.round(n * 0.06));
  const cands = [];
  for (let i = border; i < n - border; i++) {
    let isMin = true;
    const a = Math.max(border, i - 10);
    const b = Math.min(n - border, i + 10);
    for (let j = a; j <= b; j++) {
      if (j !== i && score[j] < score[i]) { isMin = false; break; }
    }
    if (!isMin) continue;
    let left = score[i], right = score[i];
    for (let j = Math.max(0, i - 50); j < i; j++) if (score[j] > left) left = score[j];
    for (let j = i; j < Math.min(n, i + 50); j++) if (score[j] > right) right = score[j];
    const prom = Math.min(left, right) - score[i];
    if (prom > 8 || score[i] < lowThresh) cands.push({ i: i, prom: prom, v: score[i] });
  }
  cands.sort(function (a, b) { return b.prom - a.prom; });
  const picked = [];
  for (let c = 0; c < cands.length; c++) {
    if (picked.every(function (j) { return Math.abs(cands[c].i - j) >= minSep; })) {
      picked.push(cands[c].i);
    }
    if (picked.length === count) break;
  }
  picked.sort(function (a, b) { return a - b; });
  return picked;
}

function detectPageGrid(canvas, slotsPerPage) {
  try {
    const layout = layoutFor(slotsPerPage || 9);
    const rows = layout.rows;
    const cols = layout.cols;
    const sampled = sampleImage(canvas);
    const sw = sampled.sw, sh = sampled.sh, lum = sampled.lum, cf = sampled.cf, step = sampled.step;
    const midY0 = Math.round(sh * 0.08);
    const midY1 = Math.round(sh * 0.82);
    const midX0 = Math.round(sw * 0.08);
    const midX1 = Math.round(sw * 0.92);

    const colScore = new Float32Array(sw);
    for (let x = 0; x < sw; x++) {
      colScore[x] = colPercentile(lum, sw, sh, x, 0.7, midY0, midY1) +
        0.6 * colPercentile(cf, sw, sh, x, 0.6, midY0, midY1);
    }
    const colS = smooth1d(colScore, 10);
    const vGaps = findValleys(colS, cols - 1, Math.round(sw * 0.12), 55);
    if (vGaps.length !== cols - 1) return null;

    const rowScore = new Float32Array(sh);
    for (let y = 0; y < sh; y++) {
      rowScore[y] = rowPercentile(lum, sw, sh, y, 0.75, midX0, midX1) +
        0.6 * rowPercentile(cf, sw, sh, y, 0.6, midX0, midX1);
    }
    const rowS = smooth1d(rowScore, 10);

    // Bedspread / wall in the background is bright across almost the whole width,
    // including the margins. Card rows are bright only in the pocket columns.
    const isBg = new Uint8Array(sh);
    for (let y = 0; y < sh; y++) {
      const margin = (rowPercentile(lum, sw, sh, y, 0.7, 0, Math.round(sw * 0.08)) +
        rowPercentile(lum, sw, sh, y, 0.7, Math.round(sw * 0.92), sw)) / 2;
      const full = rowPercentile(lum, sw, sh, y, 0.7, 0, sw);
      if (full > 140 && margin > 120) isBg[y] = 1;
    }

    const hGaps = findValleys(rowS, rows - 1, Math.round(sh * 0.1), 60);
    if (hGaps.length !== rows - 1) return null;

    // Left/right outer edges: estimate from gutter spacing so a shiny zipper
    // or binder rail is not treated as the start of the first card.
    const firstGap = vGaps[0];
    const lastGap = vGaps[vGaps.length - 1];
    const gapSpan = Math.max(8, (lastGap - firstGap) / Math.max(1, cols - 2));
    const expectedLeft = Math.round(firstGap - gapSpan);
    const expectedRight = Math.round(lastGap + gapSpan);
    // Brightness of a real card column (midway between the two inner gutters).
    const midCol = Math.round((firstGap + lastGap) / 2);
    const cardLevel = Math.max(colS[midCol], 120);
    const cardT = cardLevel * 0.86;
    let left = firstGap;
    while (left > 0 && colS[left] < cardT) left--;
    while (left > 0 && colS[left] >= cardT) left--;
    left = Math.min(firstGap - Math.round(gapSpan * 0.5), Math.max(0, left + 1));
    let right = lastGap;
    while (right < sw - 1 && colS[right] < cardT) right++;
    while (right < sw - 1 && colS[right] >= cardT) right++;
    right = Math.max(lastGap + Math.round(gapSpan * 0.5), Math.min(sw - 1, right - 1));
    if (left < 2 && expectedLeft > 4) left = Math.max(0, expectedLeft);
    if (right > sw - 3 && expectedRight < sw - 4) right = Math.min(sw - 1, expectedRight);

    const edgesX = [left].concat(vGaps).concat([right]);
    const tops = [];
    const bottoms = [];
    for (let c = 0; c < cols; c++) {
      const x0 = Math.round(edgesX[c] + 0.12 * (edgesX[c + 1] - edgesX[c]));
      const x1 = Math.round(edgesX[c + 1] - 0.12 * (edgesX[c + 1] - edgesX[c]));
      const p75 = new Float32Array(sh);
      for (let y = 0; y < sh; y++) p75[y] = rowPercentile(lum, sw, sh, y, 0.75, x0, Math.max(x0 + 1, x1));
      const sm = smooth1d(p75, 4);
      let y = 0;
      // Skip a bright table/blanket at the top, then the dark binder, then
      // the first light strip in this column is the title bar.
      while (y < Math.round(sh * 0.3)) {
        const mid = rowPercentile(lum, sw, sh, y, 0.5, 0, sw);
        if (isBg[y] || mid > 65) y++;
        else break;
      }
      while (y < sh && sm[y] < 100) y++;
      const top = Math.max(0, y - Math.round(8 / step));
      y = sh - 1;
      while (y > top && sm[y] < 85) y--;
      const bottom = Math.min(sh - 1, y + Math.round(6 / step));
      tops.push(top);
      bottoms.push(bottom);
    }
    const maxB = Math.max.apply(null, bottoms);
    const fullBottoms = bottoms.filter(function (b) { return b >= maxB * 0.82; });
    const useBottom = Math.round(medianOf(fullBottoms.length ? fullBottoms : bottoms));
    const useTop = Math.round(medianOf(tops));
    // Per-column tops keep perspective; bottoms of short (empty) columns are extrapolated.
    for (let c = 0; c < cols; c++) {
      if (bottoms[c] < useBottom * 0.82) bottoms[c] = useBottom;
      if (Math.abs(tops[c] - useTop) > sh * 0.12) tops[c] = useTop;
    }

    // Slight outward pad so titles are not sitting on the line.
    const padX = Math.max(2, Math.round(4 / step));
    const padY = Math.max(2, Math.round(6 / step));
    const corners = [
      { x: Math.max(0, (left - padX) * step), y: Math.max(0, (tops[0] - padY) * step) },
      { x: Math.min(sampled.width, (right + padX) * step), y: Math.max(0, (tops[tops.length - 1] - padY) * step) },
      { x: Math.min(sampled.width, (right + padX) * step), y: Math.min(sampled.height, (bottoms[bottoms.length - 1] + padY) * step) },
      { x: Math.max(0, (left - padX) * step), y: Math.min(sampled.height, (bottoms[0] + padY) * step) },
    ];

    // Confidence: cells should look roughly card-shaped.
    const cellW = (corners[1].x - corners[0].x) / cols;
    const cellH = (corners[3].y - corners[0].y) / rows;
    const aspect = cellW / cellH;
    if (aspect < 0.45 || aspect > 1.05) return null;
    if (cellW < 40 || cellH < 50) return null;
    return corners;
  } catch (err) {
    return null;
  }
}

function cropCanvas(src, rect) {
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(rect.w));
  c.height = Math.max(1, Math.round(rect.h));
  c.getContext("2d").drawImage(src, rect.x, rect.y, rect.w, rect.h, 0, 0, c.width, c.height);
  return c;
}

function innerCardBounds(cardCanvas) {
  const w = cardCanvas.width;
  const h = cardCanvas.height;
  const step = Math.max(1, Math.round(Math.min(w, h) / 120));
  const ctx = cardCanvas.getContext("2d");
  const img = ctx.getImageData(0, 0, w, h);
  const colCard = new Float32Array(Math.ceil(w / step));
  const rowCard = new Float32Array(Math.ceil(h / step));
  const nw = colCard.length, nh = rowCard.length;
  const colN = new Float32Array(nw);
  const rowN = new Float32Array(nh);
  for (let y = 0; y < h; y += step) {
    const ry = Math.floor(y / step);
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = (Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b)) / 3;
      // Binder vinyl is dark and grey. A bright bedspread is light but greyish
      // and sits at the crop edge — we trim it separately.
      const isCard = (lum > 72 && sat > 10) || sat > 20 || (lum > 90 && lum < 200);
      const cx = Math.floor(x / step);
      if (isCard) { colCard[cx]++; rowCard[ry]++; }
      colN[cx]++; rowN[ry]++;
    }
  }
  function span(frac, n, minKeep) {
    let a = 0, b = n - 1;
    while (a < n && frac[a] < minKeep) a++;
    while (b > a && frac[b] < minKeep) b--;
    return { a: a, b: b };
  }
  const colF = new Float32Array(nw);
  const rowF = new Float32Array(nh);
  for (let i = 0; i < nw; i++) colF[i] = colN[i] ? colCard[i] / colN[i] : 0;
  for (let i = 0; i < nh; i++) rowF[i] = rowN[i] ? rowCard[i] / rowN[i] : 0;
  const cs = span(colF, nw, 0.28);
  const rs = span(rowF, nh, 0.28);
  if (cs.b - cs.a < nw * 0.45 || rs.b - rs.a < nh * 0.45) return null;
  let rect = {
    x: cs.a * step,
    y: rs.a * step,
    w: Math.min(w, (cs.b + 1) * step) - cs.a * step,
    h: Math.min(h, (rs.b + 1) * step) - rs.a * step,
  };
  // Trim a bright blanket/table that spans the whole top of the crop.
  const img2 = cardCanvas.getContext("2d").getImageData(rect.x, rect.y, rect.w, Math.min(rect.h, Math.round(h * 0.25)));
  let trimY = 0;
  const rowW = rect.w;
  const maxTrim = Math.round(rect.h * 0.22);
  for (let y = 0; y < maxTrim; y += 2) {
    let left = 0, right = 0, n = 0;
    const edge = Math.max(4, Math.round(rowW * 0.12));
    for (let x = 0; x < rowW; x += 2) {
      const i = (y * rowW + x) * 4;
      if (i + 2 >= img2.data.length) continue;
      const lum = 0.299 * img2.data[i] + 0.587 * img2.data[i + 1] + 0.114 * img2.data[i + 2];
      if (x < edge) left += lum;
      else if (x > rowW - edge) right += lum;
      n++;
    }
    const leftM = left / Math.max(1, edge / 2);
    const rightM = right / Math.max(1, edge / 2);
    if (leftM > 90 || rightM > 110) trimY = y + 2;
    else break;
  }
  const maxTopTrim = Math.round(h * 0.08);
  if (rs.a * step > maxTopTrim) {
    rect.y = 0;
    rect.h = Math.min(h, (rs.b + 1) * step);
  }
  if (trimY > 4) {
    const typ = Math.min(trimY, maxTopTrim);
    rect.y += typ;
    rect.h -= typ;
  }
  if (rect.w < w * 0.55 || rect.h < h * 0.5) return null;
  // If the pocket crop still contains a neighbor card, a dark vertical gutter
  // sits between them. Keep the larger side.
  rect = trimVerticalGutters(cardCanvas, rect);
  if (rect.w < w * 0.45 || rect.h < h * 0.45) return null;
  return rect;
}

function trimVerticalGutters(cardCanvas, rect) {
  const w = cardCanvas.width;
  const h = cardCanvas.height;
  const ctx = cardCanvas.getContext("2d");
  const img = ctx.getImageData(0, 0, w, h);
  const col = new Float32Array(w);
  const y0 = Math.round(h * 0.18);
  const y1 = Math.round(h * 0.82);
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = y0; y < y1; y += 2) {
      const i = (y * w + x) * 4;
      s += 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
      n++;
    }
    col[x] = n ? s / n : 0;
  }
  const sm = new Float32Array(w);
  const k = 5;
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let i = x - k; i <= x + k; i++) {
      if (i >= 0 && i < w) { s += col[i]; n++; }
    }
    sm[x] = s / n;
  }
  function valley(x0, x1, lookRight) {
    let best = -1, bestV = 1e9;
    for (let x = x0; x < x1; x++) {
      if (sm[x] < bestV) { bestV = sm[x]; best = x; }
    }
    if (best < 0) return -1;
    const inner = lookRight
      ? Math.min(w - 1, best + Math.round(w * 0.12))
      : Math.max(0, best - Math.round(w * 0.12));
    if (bestV < 85 && sm[inner] > bestV + 22) return best;
    return -1;
  }
  const leftV = valley(Math.round(w * 0.03), Math.round(w * 0.42), true);
  const rightV = valley(Math.round(w * 0.58), Math.round(w * 0.97), false);
  let x = rect.x, r = rect.x + rect.w;
  if (leftV > 0 && leftV > x && (r - (leftV + 3)) >= w * 0.45) x = leftV + 3;
  if (rightV > 0 && rightV < r && (rightV - 3 - x) >= w * 0.45) r = rightV - 3;
  return { x: x, y: rect.y, w: r - x, h: rect.h };
}

function looksEmpty(cardCanvas) {
  const ctx = cardCanvas.getContext("2d");
  const w = cardCanvas.width;
  const h = cardCanvas.height;
  const img = ctx.getImageData(0, 0, w, h);
  let sum = 0, sum2 = 0, satSum = 0, lightRows = 0, n = 0;
  const step = 6;
  const rowLight = new Float32Array(h);
  const rowCount = new Float32Array(h);
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = (Math.abs(r - g) + Math.abs(g - b) + Math.abs(r - b)) / 3;
      sum += lum;
      sum2 += lum * lum;
      satSum += sat;
      rowLight[y] += lum > 130 ? 1 : 0;
      rowCount[y]++;
      n++;
    }
  }
  const mean = sum / n;
  const variance = sum2 / n - mean * mean;
  const sat = satSum / n;
  // A title or type bar is a light horizontal strip. Empty vinyl has none.
  for (let y = 0; y < h; y += step) {
    if (rowCount[y] && rowLight[y] / rowCount[y] > 0.45) lightRows++;
  }
  if (sat < 14 && mean < 90 && lightRows <= 1) return true;
  if (variance < 70 && mean < 50) return true;
  return false;
}

function preprocessBand(srcCanvas, sx, sy, sw, sh, mode) {
  const scale = 5;
  const pad = 18;
  const out = document.createElement("canvas");
  out.width = Math.max(8, Math.round(sw * scale) + pad * 2);
  out.height = Math.max(8, Math.round(sh * scale) + pad * 2);
  const ctx = out.getContext("2d");
  ctx.fillStyle = mode === "invert" ? "#000000" : "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(srcCanvas, sx, sy, sw, sh, pad, pad, sw * scale, sh * scale);
  const img = ctx.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  let min = 255, max = 0;
  const gray = new Float32Array(d.length / 4);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    let g;
    if (mode === "min") g = Math.min(d[i], d[i + 1], d[i + 2]); // dampens rainbow foil
    else g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    // crush specular glare
    if (g > 230) g = 230;
    gray[p] = g;
    if (g < min) min = g;
    if (g > max) max = g;
  }
  const range = Math.max(1, max - min);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    let v = (gray[p] - min) / range;
    v = Math.pow(Math.max(0, Math.min(1, v)), mode === "harsh" ? 0.7 : 0.9);
    if (mode === "thresh") v = v > 0.55 ? 1 : 0;
    if (mode === "invert") v = 1 - v;
    v = v * 255;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

function findLightBands(cardCanvas, y0Rel, y1Rel, minWidthRel) {
  const w = cardCanvas.width;
  const h = cardCanvas.height;
  const y0 = Math.max(0, Math.round(h * y0Rel));
  const y1 = Math.min(h, Math.round(h * y1Rel));
  const ctx = cardCanvas.getContext("2d");
  const img = ctx.getImageData(0, y0, w, Math.max(1, y1 - y0));
  const row = new Float32Array(img.height);
  for (let y = 0; y < img.height; y++) {
    let sum = 0, n = 0;
    const x0 = Math.round(w * 0.16);
    const x1 = Math.round(w * 0.88);
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      sum += 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
      n++;
    }
    row[y] = n ? sum / n : 0;
  }
  const sorted = Array.prototype.slice.call(row).sort(function (a, b) { return a - b; });
  const med = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
  const peak = sorted.length ? sorted[sorted.length - 1] : 0;
  const hi = med + Math.max(10, 0.28 * (peak - med));
  const lo = med + Math.max(5, 0.12 * (peak - med));
  const bands = [];
  let i = 0;
  while (i < row.length) {
    if (row[i] < hi) { i++; continue; }
    let j = i, acc = 0;
    while (j < row.length && row[j] >= lo) { acc += row[j]; j++; }
    const height = j - i;
    if (height >= Math.max(4, h * 0.015) && height <= h * 0.12) {
      bands.push({
        x: Math.round(w * 0.04),
        y: y0 + i,
        w: Math.round(w * 0.8),
        h: height,
        mean: acc / height,
      });
    }
    i = Math.max(i + 1, j);
  }
  bands.sort(function (a, b) { return b.mean - a.mean || a.y - b.y; });
  return bands;
}

function titleStripCanvas(cardCanvas) {
  const bands = findLightBands(cardCanvas, 0.0, 0.22);
  const band = bands[0];
  if (band) return preprocessBand(cardCanvas, band.x, band.y, band.w, band.h, "min");
  const x = Math.round(cardCanvas.width * 0.04);
  const y = Math.round(cardCanvas.height * 0.03);
  const sw = Math.round(cardCanvas.width * 0.78);
  const sh = Math.max(10, Math.round(cardCanvas.height * 0.08));
  return preprocessBand(cardCanvas, x, y, sw, sh, "min");
}

function bandWindows(cardCanvas) {
  const w = cardCanvas.width;
  const h = cardCanvas.height;
  const out = [];
  function add(xRel, yRel, wRel, hRel, tag) {
    const x = Math.round(w * xRel), y = Math.round(h * yRel);
    const bw = Math.round(w * wRel), bh = Math.max(8, Math.round(h * hRel));
    if (y + bh <= h && x + bw <= w) out.push({ x: x, y: y, w: bw, h: bh, tag: tag });
  }
  // Fixed title guesses, plus any detected light bars near the top and mid-card.
  add(0.08, 0.01, 0.84, 0.08, "title");
  add(0.08, 0.04, 0.84, 0.09, "title");
  add(0.08, 0.08, 0.84, 0.09, "title");
  add(0.08, 0.12, 0.84, 0.09, "title");
  add(0.08, 0.16, 0.84, 0.08, "title");
  findLightBands(cardCanvas, 0.0, 0.38).slice(0, 3).forEach(function (b) {
    out.push({ x: Math.round(w * 0.08), y: Math.max(0, b.y - 3), w: Math.round(w * 0.84), h: b.h + 6, tag: "title-auto" });
  });
  findLightBands(cardCanvas, 0.40, 0.72).slice(0, 3).forEach(function (b) {
    out.push({ x: Math.round(w * 0.06), y: Math.max(0, b.y - 3), w: Math.round(w * 0.88), h: Math.max(b.h + 6, Math.round(h * 0.055)), tag: "type-auto" });
  });
  add(0.06, 0.46, 0.88, 0.08, "type");
  add(0.06, 0.51, 0.88, 0.08, "type");
  add(0.06, 0.56, 0.88, 0.08, "type");
  add(0.06, 0.61, 0.88, 0.08, "type");
  add(0.03, 0.80, 0.92, 0.10, "footer");
  add(0.03, 0.86, 0.92, 0.10, "footer");
  add(0.02, 0.88, 0.58, 0.11, "footer");
  add(0.08, 0.00, 0.84, 0.10, "title");
  return out;
}

function parseTypeLine(text) {
  const s = String(text || "").replace(/[—–−:=]/g, "-").replace(/\s+/g, " ").trim();
  const m = s.match(/w[aeiou]?lker\s*-*\s*([A-Za-z][A-Za-z']{2,})/i) ||
    s.match(/plan[es]{0,2}w[a-z]{0,10}\s*-*\s*([A-Za-z][A-Za-z']{2,})/i) ||
    s.match(/legendary\s+planeswalker\s*-*\s*([A-Za-z][A-Za-z']{2,})/i) ||
    s.match(/legendary\s+creature\s*-*\s*([A-Za-z][A-Za-z']{2,})/i) ||
    s.match(/plan[a-z]*\b[^A-Za-z]{0,10}([A-Za-z][A-Za-z']{3,})\s*$/i);
  if (!m) return "";
  const name = m[1].replace(/^[0-9]+/, "");
  if (/^(the|and|you|target|another|with|from|this|that|into|then|when|card|cards|player|opponent|creature|instant|sorcery|enchantment|artifact|land)$/i.test(name)) return "";
  return name;
}

function parseSetHints(text) {
  const s = String(text || "").toUpperCase();
  const hints = [];
  let setCode = "";
  const set = s.match(/\b([A-Z0-9]{3})\s*[•.\s-]*EN\b/) || s.match(/\b(MED|SLD|MP2|MPS|EXP|MS2|MS3)\b/);
  if (set) setCode = set[1];
  const num = s.match(/\b([A-Z]{1,3}\d{1,3})\s*\/\s*0*(\d{1,3})\b/) || s.match(/\b(WS\d{1,3})\b/);
  if (setCode && num) hints.push({ set: setCode, collector: num[1] });
  else if (setCode) hints.push({ set: setCode });
  else if (num) hints.push({ collector: num[1] });
  return hints;
}

async function lookupBySetHint(texts) {
  const hints = [];
  (texts || []).forEach(function (t) {
    const list = parseSetHints(typeof t === "string" ? t : (t && t.text) || "");
    list.forEach(function (h) { hints.push(h); });
  });
  for (let i = 0; i < hints.length; i++) {
    const h = hints[i];
    if (!h.set || !h.collector) continue;
    try {
      const card = await scryfallGet("/cards/" + encodeURIComponent(h.set.toLowerCase()) + "/" + encodeURIComponent(h.collector));
      if (card && card.name) return normalizeCard(card);
    } catch (err) { /* try next hint */ }
  }
  return null;
}

async function lookupByOracle(texts) {
  function queries(list) {
    const out = [];
    const seen = {};
    (list || []).forEach(function (t) {
      const s = String((t && t.text) || t || "").replace(/[^A-Za-z0-9 ']/g, " ").replace(/\s+/g, " ").trim();
      const words = s.split(" ").filter(function (w) { return w.length >= 2; });
      let start = 0;
      while (start < words.length && words[start].length < 4) start++;
      if (words.length - start < 4) return;
      const q = words.slice(start, start + 7).join(" ");
      if (q.length < 16) return;
      if (!/\b(untap|tap|destroy|exile|draw|discard|search|create|return|prevent|deal|deals|counter|gain|loses|shuffle|look|put|cast|copy|become|becomes)\b/i.test(q)) return;
      if (/base power|and tough|search your library|shuffle your library|you may put that card/i.test(q)) return;
      const key = q.toLowerCase();
      if (seen[key]) return;
      seen[key] = 1;
      out.push(q);
    });
    return out;
  }
  const qs = queries(texts);
  const blob = (texts || []).map(function (t) { return String((t && t.text) || t || "").toLowerCase(); }).join(" ");
  const extra = [];
  if (/untap/.test(blob) && /artifact/.test(blob)) {
    qs.unshift("Untap up to two target artifacts");
    extra.push('o:"Untap up to two" o:artifact');
  } else if (/untap/.test(blob) && /up to two/.test(blob)) {
    extra.push('o:"Untap up to two" o:artifact');
  }
  const searches = extra.concat(qs.map(function (q) { return 'o:"' + q + '"'; }));
  for (let i = 0; i < searches.length && i < 5; i++) {
    try {
      const res = await scryfallGet("/cards/search?q=" + encodeURIComponent(searches[i]) + "&unique=cards");
      if (!res || !res.data || !res.data.length) continue;
      const unique = [];
      const seen = {};
      res.data.forEach(function (c) {
        if (!c.name || seen[c.name]) return;
        seen[c.name] = 1;
        unique.push(c);
      });
      if (unique.length === 1) return normalizeCard(unique[0]);
    } catch (err) { /* try next phrase */ }
  }
  return null;
}

async function pickPrinting(card, cropCanvas, setHint) {
  if (!card || !card.name) return card;
  const want = String(setHint || "").toLowerCase();
  if (want && card.set && card.set.toLowerCase() === want) return card;
  try {
    const prints = await fetchPrints(card.name);
    if (!prints.length) return card;
    if (want) {
      const same = prints.filter(function (p) { return p.set && p.set.toLowerCase() === want; });
      if (same.length === 1) return Object.assign({}, card, same[0], { matchScore: card.matchScore });
      if (same.length > 1 && cropCanvas) {
        const picked = await visualPick(cropCanvas, same);
        if (picked) return Object.assign({}, card, picked, { matchScore: card.matchScore });
      }
      if (same.length) return Object.assign({}, card, same[0], { matchScore: card.matchScore });
    }
    // Skip an unbounded visual hunt over printings — it burns the Scryfall
    // rate limit and often mis-picks foil photos anyway. The user can confirm the set.
  } catch (err) { /* keep the original printing */ }
  return card;
}

function nameTokens(s) {
  const stop = {
    the: 1, and: 1, for: 1, of: 1, to: 1, in: 1, is: 1, it: 1, or: 1, an: 1,
    at: 1, by: 1, on: 1, as: 1, be: 1, we: 1, my: 1, me: 1, if: 1, do: 1, no: 1, so: 1, up: 1,
  };
  const out = String(s || "")
    .replace(/[//,]/g, " ")
    .split(/\s+/)
    .map(function (w) { return compactName(w); })
    .filter(function (w) { return w.length >= 2 && !/^[0-9]+$/.test(w) && !stop[w]; });
  // Keep 2-letter fragments only when the query also has a longer word ("ol Ring").
  if (!out.some(function (w) { return w.length >= 4; })) {
    return out.filter(function (w) { return w.length >= 3; });
  }
  return out;
}

function catalogMatches(query, names, limit) {
  const q = compactName(query);
  const qTokens = nameTokens(query);
  if (!q || q.length < 4 || !names || !names.length) return [];
  const hits = [];
  const maxD = Math.max(2, Math.ceil(q.length * 0.3));
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const main = name.split(" // ")[0];
    const c = compactName(main);
    if (!c) continue;
    let score = -1;
    if (c === q) score = 100;
    else if (c.indexOf(q) === 0 && q.length >= 6) score = 90;
    else if (c.indexOf(q) !== -1 && q.length >= Math.max(8, c.length * 0.6)) score = 84;
    else if (q.indexOf(c) !== -1 && c.length >= Math.max(8, q.length * 0.7)) score = 82;
    else if (Math.abs(c.length - q.length) <= maxD && q.length >= 7) {
      const d = levenshtein(q, c);
      if (d <= maxD) score = 80 - d * 4;
    }
    if (qTokens.length) {
      const nTokens = nameTokens(main);
      let matched = 0;
      let tokScore = 0;
      let longestQt = 0;
      for (let qi = 0; qi < qTokens.length; qi++) {
        const qt = qTokens[qi];
        let best = 0;
        const qLetters = qt.replace(/[0-9]/g, "");
        for (let ni = 0; ni < nTokens.length; ni++) {
          const nt = nTokens[ni];
          const nLetters = nt.replace(/[0-9]/g, "");
          if (nt === qt || (qLetters && nLetters === qLetters)) best = Math.max(best, qt.length >= 5 ? 8 : 6);
          else if (qt.length >= 4 && nt.length >= 4 && (nt.indexOf(qt) !== -1 || qt.indexOf(nt) !== -1) && Math.min(qt.length, nt.length) >= Math.max(qt.length, nt.length) * 0.75) best = Math.max(best, 5);
          else if (qLetters.length >= 4 && nLetters.length >= 4 && (nLetters.indexOf(qLetters) !== -1 || qLetters.indexOf(nLetters) !== -1) && Math.min(qLetters.length, nLetters.length) >= Math.max(qLetters.length, nLetters.length) * 0.75) best = Math.max(best, 5);
          else if (qt.length === 2 && nt.length === 3 && ni === 0 && levenshtein(qt, nt) === 1) best = Math.max(best, 5);
          else if (qt.length === 3 && nt.length === 4 && ni === 0 && levenshtein(qt, nt) === 1) best = Math.max(best, 5);
          else if (qt.length >= 4 && nt.length >= 4 && Math.abs(nt.length - qt.length) <= 2) {
            const d = Math.min(levenshtein(qt, nt), levenshtein(qLetters, nLetters) || 99);
            const allow = Math.max(1, Math.floor(Math.max(qt.length, qLetters.length) * 0.34));
            if (d <= allow) {
              const typoPts = (qt.length >= 6 && d <= 1) ? 8 : (qt.length >= 8 ? Math.max(5, 8 - d) : Math.max(3, 5 - d));
              best = Math.max(best, typoPts);
            }
            else if (d === 1 && Math.min(qt.length, nt.length) >= 4 && ni === 0) best = Math.max(best, 4);
            else if (d === 2 && Math.min(qt.length, nt.length) >= 6 && ni === 0) best = Math.max(best, 3);
          }
        }
        if (best) {
          matched++;
          tokScore += best;
          if (best >= 5 && qt.length > longestQt) longestQt = qt.length;
        }
      }
      // Need two token hits, or one long distinctive token, before we trust this.
      const strong = matched >= 2 ||
        (matched === 1 && qTokens.length === 1 && tokScore >= 8) ||
        (matched === 1 && longestQt >= 8 && tokScore >= 5) ||
        (matched === 1 && longestQt >= 6 && tokScore >= 7 && qTokens.length <= 2);
      if (strong) score = Math.max(score, 60 + tokScore + matched * 4);
      if (strong && qTokens.indexOf("of") === -1 && nTokens.indexOf("of") !== -1 && nTokens.length >= 4) score -= 12;
      // Prefer the shorter name when the query doesn't support extra words
      // ("Tarmogoyf" over "Tarmogoyf Nest", "Jace, the Mind Sculptor" over a different Jace).
      if (strong && nTokens.length > qTokens.length) {
        let extra = 0;
        nTokens.forEach(function (nt) {
          if (nt === "of" || nt === "the") return;
          const covered = qTokens.some(function (qt) {
            if (qt === nt) return true;
            if (qt.length >= 4 && nt.length >= 4 && Math.abs(nt.length - qt.length) <= 2 && levenshtein(qt, nt) <= 2) return true;
            return false;
          });
          if (!covered) extra++;
        });
        if (extra) score -= extra * 8;
      }
      // A lone short word ("Seeker", "Dragon") is shared by many cards.
      if (strong && matched === 1 && longestQt < 8) score = Math.min(score, 68);
    }
    if (score >= 60) hits.push({ name: name, score: score });
  }
  hits.sort(function (a, b) { return b.score - a.score; });
  const uniq = [];
  const seen = {};
  for (let i = 0; i < hits.length; i++) {
    if (seen[hits[i].name]) continue;
    seen[hits[i].name] = 1;
    uniq.push(hits[i]);
    if (uniq.length >= (limit || 8)) break;
  }
  return uniq;
}

function typeLineCandidates(subtype, names, limit) {
  if (!subtype) return [];
  const key = compactName(subtype);
  if (key.length < 3) return [];
  const hits = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const c = compactName(name.split(" // ")[0]);
    // "Nahiri, the Harbinger" starts with Nahiri; "Nicol Bolas, Dragon-God" starts with Nicol, not Bolas.
    // Also accept ", … Bolas" last-name form for multi-word names.
    const first = compactName(name.split(",")[0]);
    const parts = name.split(/[\s,]+/);
    const last = compactName(parts[0] && parts[0][0] === parts[0][0].toUpperCase() ? parts[0] : "");
    const tokens = parts.map(function (p) { return compactName(p); }).filter(Boolean);
    let hit = false;
    if (key.length >= 4) {
      hit = first === key || c.indexOf(key) === 0 || tokens.indexOf(key) !== -1;
      if (!hit) {
        if (levenshtein(key, first) <= 1) hit = true;
        else {
          for (let ti = 0; ti < tokens.length; ti++) {
            if (tokens[ti].length >= 4 && levenshtein(key, tokens[ti]) <= 1) { hit = true; break; }
          }
        }
      }
    } else if (key.length === 3) {
      // "ice" after a garbled "Planeswalker — Jace". Require a 4-letter first name
      // so we do not also hit "Ace, …".
      if (first.length === 4 && levenshtein(key, first) === 1) hit = true;
    }
    if (hit) {
      const ofForm = tokens.indexOf("of") !== -1 && tokens[tokens.length - 1] === key;
      const firstWord = tokens[0] === key || first === key;
      const secondWord = tokens.length > 1 && tokens[1] === key;
      let score = 84;
      if (firstWord) score = 94;
      else if (secondWord && !ofForm) score = 92;
      else if (ofForm) score = 70;
      else if (tokens[tokens.length - 1] === key) score = 82;
      if (key !== first && tokens.indexOf(key) === -1 && levenshtein(key, first) > 1) score -= 4;
      hits.push({ name: name, score: score });
    }
  }
  hits.sort(function (a, b) { return b.score - a.score; });
  return hits.slice(0, limit || 10);
}

function dHash(canvas) {
  const size = 16;
  const c = document.createElement("canvas");
  c.width = size + 1;
  c.height = size;
  const ctx = c.getContext("2d");
  ctx.filter = "grayscale(1)";
  ctx.drawImage(canvas, 0, 0, c.width, c.height);
  const data = ctx.getImageData(0, 0, c.width, c.height).data;
  const bits = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * (size + 1) + x) * 4;
      const j = (y * (size + 1) + x + 1) * 4;
      bits.push(data[i] < data[j] ? 1 : 0);
    }
  }
  return bits;
}

function hamming(a, b) {
  if (!a || !b || a.length !== b.length) return 999;
  let d = 0;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++;
  return d;
}

async function hashFromUrl(url) {
  try {
    const img = await loadImageUrl(url);
    return dHash(img);
  } catch (err) {
    return null;
  }
}

async function visualPick(cardImage, candidates) {
  if (!candidates.length) return null;
  const cropHash = dHash(cardImage);
  // Also hash the art window, which is more stable than a foil title bar.
  const art = cropCanvas(cardImage, {
    x: Math.round(cardImage.width * 0.08),
    y: Math.round(cardImage.height * 0.18),
    w: Math.round(cardImage.width * 0.84),
    h: Math.round(cardImage.height * 0.36),
  });
  const artHash = dHash(art);
  let best = null;
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (!cand.imageSmall && !cand.imageUrl) {
      try {
        const card = await scryfallGet("/cards/named?exact=" + encodeURIComponent(cand.name));
        if (card) Object.assign(cand, normalizeCard(card));
      } catch (err) { continue; }
    }
    const url = cand.imageSmall || cand.imageUrl;
    if (!url) continue;
    const h = await hashFromUrl(url);
    if (!h) continue;
    const dist = Math.min(hamming(cropHash, h), hamming(artHash, h) + 2);
    cand.visualDist = dist;
    if (!best || dist < best.visualDist) best = cand;
  }
  return best;
}

async function ocrBand(worker, canvas, sx, sy, sw, sh, psm) {
  const modes = ["min", "normal", "thresh"];
  const texts = [];
  if (psm) {
    try { await worker.setParameters({ tessedit_pageseg_mode: String(psm) }); } catch (err) {}
  }
  for (let i = 0; i < modes.length; i++) {
    const band = preprocessBand(canvas, sx, sy, sw, sh, modes[i]);
    try {
      const result = await worker.recognize(band);
      const raw = result && result.data ? result.data.text : "";
      const text = cleanOcr(raw);
      const conf = result && result.data ? result.data.confidence || 0 : 0;
      if (text && text.length >= 2) texts.push({ text: text, raw: raw, confidence: conf, mode: modes[i] });
    } catch (err) { /* try next mode */ }
  }
  if (psm) {
    try { await worker.setParameters({ tessedit_pageseg_mode: "7" }); } catch (err) {}
  }
  texts.sort(function (a, b) { return b.confidence - a.confidence || b.text.length - a.text.length; });
  return texts;
}

async function readCardSignals(cardCanvas) {
  const worker = await getTessWorker();
  const windows = bandWindows(cardCanvas);
  const signals = { titles: [], types: [], footers: [], allText: [] };
  // Limit work: at most ~8 windows, 3 modes each would be slow. Prioritize auto bands + a couple of fixed ones.
  const picked = [];
  const seen = {};
  function take(tag, max) {
    let n = 0;
    windows.forEach(function (w) {
      if (n >= max) return;
      if (w.tag.indexOf(tag) !== 0) return;
      const key = w.tag + "-" + w.y + "-" + w.h;
      if (seen[key]) return;
      seen[key] = 1;
      picked.push(w);
      n++;
    });
  }
  take("title-auto", 3);
  take("title", 5);
  take("type-auto", 3);
  take("type", 3);
  take("footer", 2);
  const cw = cardCanvas.width, ch = cardCanvas.height;
  picked.push({ x: Math.round(cw * 0.07), y: 0, w: Math.round(cw * 0.86), h: Math.max(16, Math.round(ch * 0.18)), tag: "title-block" });
  picked.push({ x: Math.round(cw * 0.05), y: Math.round(ch * 0.42), w: Math.round(cw * 0.90), h: Math.max(16, Math.round(ch * 0.16)), tag: "type-block" });
  for (let i = 0; i < picked.length; i++) {
    const w = picked[i];
    const psm = w.tag.indexOf("block") !== -1 ? "6" : null;
    const texts = await ocrBand(worker, cardCanvas, w.x, w.y, w.w, w.h, psm);
    texts.forEach(function (t) {
      t.tag = w.tag;
      signals.allText.push(t);
      if (w.tag.indexOf("title") === 0) signals.titles.push(t);
      else if (w.tag.indexOf("type") === 0) signals.types.push(t);
      else signals.footers.push(t);
    });
  }
  return signals;
}

async function identifyFromSignals(signals, cropCanvas) {
  const names = await getNameCatalog();
  const scored = {};
  function addHits(hits, weight) {
    hits.forEach(function (h) {
      const cur = scored[h.name] || { name: h.name, score: 0, why: [] };
      const next = h.score * weight;
      // Type-line evidence (weight 1.2) can add to a title hit. Repeated
      // title windows of the same name should not stack.
      if (weight >= 1.15 && cur.score && next >= 1) cur.score += next;
      else cur.score = Math.max(cur.score, next);
      scored[h.name] = cur;
    });
  }
  signals.titles.forEach(function (t) {
    addHits(catalogMatches(t.text, names, 8), 1);
    queryVariants(t.text).forEach(function (v) { addHits(catalogMatches(v, names, 6), 0.8); });
  });
  signals.types.forEach(function (t) {
    const looksRules = /untap |deals |target |you may |draw |destroy |search your/i.test(t.text);
    const looksType = /plan[es]{0,2}w|legendary/i.test(t.text) && !looksRules;
    const sub = looksRules ? "" : parseTypeLine(t.text);
    if (sub) addHits(typeLineCandidates(sub, names, 10), 1.2);
  });
  signals.allText.forEach(function (t) {
    if (!t.text || t.text.length < 8) return;
    if (/deals |target |you may |draw |untap |with base|and tough|power and|search your|shuffle your/i.test(t.text) && !/planeswalker|legendary/i.test(t.text)) return;
    const sub = parseTypeLine(t.text);
    if (sub) addHits(typeLineCandidates(sub, names, 8), 1);
    // Do not catalog-match rules or footer junk; those false-positive too easily.
  });

  // If the title starts with one name and the type line has a subtype, prefer cards that have both.
  const titleWords = [];
  (signals.titles || []).forEach(function (t) {
    nameTokens(t.text).forEach(function (w) { if (w.length >= 5) titleWords.push(w); });
  });
  const subtypes = [];
  (signals.types || []).forEach(function (t) {
    const sub = parseTypeLine(t.text);
    if (sub) subtypes.push(compactName(sub));
  });
  if (titleWords.length && subtypes.length) {
    Object.keys(scored).forEach(function (name) {
      const c = compactName(name);
      const toks = nameTokens(name);
      const hasTitle = titleWords.some(function (w) { return c.indexOf(w) !== -1 || toks.indexOf(w) !== -1; });
      const hasSub = subtypes.some(function (s) { return c.indexOf(s) !== -1 || toks.indexOf(s) !== -1 || (s.length >= 4 && toks.some(function (tk) { return levenshtein(s, tk) <= 1; })); });
      if (hasTitle && hasSub) scored[name].score += 30;
    });
  }
  if (subtypes.length) {
    Object.keys(scored).forEach(function (name) {
      if (name.indexOf(",") !== -1) scored[name].score += 10;
      else if (nameTokens(name).length <= 2) scored[name].score -= 16;
    });
  }
  const titleBlob = (signals.titles || []).map(function (t) { return compactName(t.text); }).join(" ");
  Object.keys(scored).forEach(function (name) {
    const toks = nameTokens(name).filter(function (w) { return w.length >= 4; });
    if (toks.length < 2) return;
    let hits = 0;
    toks.forEach(function (tok) {
      if (titleBlob.indexOf(tok) !== -1) hits++;
    });
    // Require two distinctive words so "Sarkhan" alone cannot promote "Sarkhan Vol",
    // and "paradise" alone cannot promote "Gift of Paradise".
    if (hits === toks.length) scored[name].score += 28;
    else if (hits >= 2) scored[name].score += 16;
  });
  if (subtypes.indexOf("bolas") !== -1 && /drag/.test(titleBlob) && /god/.test(titleBlob)) {
    Object.keys(scored).forEach(function (name) {
      if (/dragongod/i.test(compactName(name))) scored[name].score += 40;
    });
  }

  const hintTexts = [].concat(signals.footers || [], signals.allText || [], signals.types || []);
  const hinted = await lookupBySetHint(hintTexts);
  let setHint = "";
  hintTexts.forEach(function (t) {
    parseSetHints((t && t.text) || t || "").forEach(function (h) {
      if (h.set) setHint = h.set;
    });
  });
  // A clear set + collector number is the strongest signal on a real photo.
  if (hinted && hinted.name) {
    hinted.matchScore = 120;
    return hinted;
  }
  const oracleHit = await lookupByOracle(hintTexts);

  let list = Object.keys(scored).map(function (k) { return scored[k]; });
  list.sort(function (a, b) { return b.score - a.score; });
  list = list.slice(0, 8);

  // A unique rules-text hit beats a weak/ambiguous last-name guess, but must
  // not override a clear title/type match (garbled OCR can uniquely hit the wrong card).
  if (oracleHit && oracleHit.name) {
    const bestScore = list[0] ? list[0].score : 0;
    const agrees = scored[oracleHit.name];
    if (!list.length || bestScore < 70 || agrees) {
      oracleHit.matchScore = 110;
      return pickPrinting(oracleHit, cropCanvas, setHint);
    }
  }

  // If we got nothing from the catalog, fall back to the old Scryfall fuzzy path.
  if (!list.length) {
    const titleTries = (signals.titles || []).filter(function (t) {
      return t && t.text && compactName(t.text).length >= 6;
    });
    for (let i = 0; i < titleTries.length; i++) {
      const found = await identifyName(titleTries[i].text);
      if (found.card) return pickPrinting(found.card, cropCanvas, setHint);
    }
    return null;
  }

  // Enrich top names with Scryfall cards, then visually pick if more than one is close.
  const enriched = [];
  for (let i = 0; i < list.length; i++) {
    try {
      const card = await scryfallGet("/cards/named?exact=" + encodeURIComponent(list[i].name));
      if (card) {
        const n = normalizeCard(card);
        n.matchScore = list[i].score;
        enriched.push(n);
      }
    } catch (err) { /* skip */ }
  }
  if (!enriched.length) {
    if (list[0] && list[0].score >= 70) {
      return { name: list[0].name, set: "", collectorNumber: "", scryfallId: "", imageUrl: "", imageSmall: "", matchScore: list[0].score };
    }
    return null;
  }
  if (enriched[0].matchScore < 70) return null;
  let chosen = enriched[0];
  if (enriched.length > 1 && cropCanvas && enriched[0].matchScore < (enriched[1].matchScore || 0) + 25) {
    const picked = await visualPick(cropCanvas, enriched.slice(0, 5));
    if (picked && picked.visualDist != null) {
      const dists = enriched.slice(0, 5).map(function (c) { return c.visualDist; })
        .filter(function (d) { return d != null; })
        .sort(function (a, b) { return a - b; });
      const second = dists[1];
      if (picked.visualDist <= 80 || (second != null && second - picked.visualDist >= 12)) {
        chosen = picked;
      }
    }
  }
  return pickPrinting(chosen, cropCanvas, setHint);
}

async function recognizeSlot(item, options) {
  options = options || {};
  const rec = {
    index: item.index,
    row: item.row,
    col: item.col,
    ocrText: "",
    typeText: "",
    name: "",
    set: "",
    collectorNumber: "",
    scryfallId: "",
    empty: false,
    ok: false,
    error: "",
  };
  if (item.emptyGuess && options.allowEmpty !== false) {
    rec.empty = true;
    return rec;
  }
  try {
    const signals = await readCardSignals(item.cropCanvas);
    function bestText(list) {
      if (!list || !list.length) return "";
      const copy = list.slice().sort(function (a, b) {
        const al = (a.text || "").length, bl = (b.text || "").length;
        return (b.confidence || 0) - (a.confidence || 0) || bl - al;
      });
      return copy[0].text || "";
    }
    rec.ocrText = bestText(signals.titles) || bestText(signals.allText) || "";
    rec.typeText = bestText(signals.types) || "";
    rec.footerText = bestText(signals.footers) || "";
    const card = await identifyFromSignals(signals, item.cropCanvas);
    if (card) {
      rec.name = card.name;
      rec.set = card.set;
      rec.collectorNumber = card.collectorNumber;
      rec.scryfallId = card.scryfallId;
      rec.imageUrl = card.imageUrl;
      rec.imageSmall = card.imageSmall;
      rec.ok = true;
      rec.card = card;
    }
  } catch (err) {
    rec.error = String((err && err.message) || err);
  }
  return rec;
}


function insetParts(inset) {
  if (inset && typeof inset === "object") {
    const x = inset.x || 0;
    const y = inset.y || 0;
    return {
      l: inset.l != null ? inset.l : x,
      r: inset.r != null ? inset.r : x,
      t: inset.t != null ? inset.t : y,
      b: inset.b != null ? inset.b : y,
    };
  }
  const m = Number(inset) || 0;
  return { l: m, r: m, t: m, b: m };
}

function readingInset(inset) {
  const p = insetParts(inset);
  // Reach a little into the pocket above so a slightly low grid still
  // captures the title bar. Side/bottom keep the user's inset.
  return { l: p.l, r: p.r, t: Math.min(p.t, 0.008) - 0.055, b: Math.min(p.b, 0.02) };
}

function slotQuad(pageQuad, row, col, rows, cols, inset) {
  const unit = [
    { x: 0, y: 0 },
    { x: cols, y: 0 },
    { x: cols, y: rows },
    { x: 0, y: rows },
  ];
  const h = findHomography(unit, pageQuad);
  const p = insetParts(inset);
  const pts = [
    { x: col + p.l, y: row + p.t },
    { x: col + 1 - p.r, y: row + p.t },
    { x: col + 1 - p.r, y: row + 1 - p.b },
    { x: col + p.l, y: row + 1 - p.b },
  ];
  return pts.map(function (pt) { return applyH(h, pt.x, pt.y); });
}

function warpQuad(srcData, srcW, srcH, quad, outW, outH) {
  const dest = [
    { x: 0, y: 0 },
    { x: outW, y: 0 },
    { x: outW, y: outH },
    { x: 0, y: outH },
  ];
  const h = findHomography(dest, quad);
  const out = new ImageData(outW, outH);
  const s = srcData.data;
  const d = out.data;
  for (let y = 0; y < outH; y++) {
    for (let x = 0; x < outW; x++) {
      const p = applyH(h, x + 0.5, y + 0.5);
      const i = (y * outW + x) * 4;
      if (p.x < 0 || p.y < 0 || p.x >= srcW - 1 || p.y >= srcH - 1) {
        d[i] = d[i + 1] = d[i + 2] = 0;
        d[i + 3] = 255;
        continue;
      }
      const x0 = Math.floor(p.x);
      const y0 = Math.floor(p.y);
      const fx = p.x - x0;
      const fy = p.y - y0;
      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x0 + 1) * 4;
      const i01 = ((y0 + 1) * srcW + x0) * 4;
      const i11 = ((y0 + 1) * srcW + x0 + 1) * 4;
      for (let c = 0; c < 3; c++) {
        d[i + c] =
          s[i00 + c] * (1 - fx) * (1 - fy) +
          s[i10 + c] * fx * (1 - fy) +
          s[i01 + c] * (1 - fx) * fy +
          s[i11 + c] * fx * fy;
      }
      d[i + 3] = 255;
    }
  }
  return out;
}

function canvasFromImageData(imageData) {
  const c = document.createElement("canvas");
  c.width = imageData.width;
  c.height = imageData.height;
  c.getContext("2d").putImageData(imageData, 0, 0);
  return c;
}

async function loadImageFile(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch (err) {
    bitmap = await new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = function () {
        URL.revokeObjectURL(url);
        reject(new Error("Could not read that photo."));
      };
      img.src = url;
    });
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if (bitmap.close) bitmap.close();
  return canvas;
}

async function loadImageUrl(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error("Could not load image " + url);
  const blob = await res.blob();
  return loadImageFile(blob);
}

function cleanOcr(text) {
  let s = String(text || "")
    .replace(/[\r\n]+/g, " ")
    .replace(/[\[]/g, "T") // Tesseract sometimes reads a T as a bracket
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^A-Za-z0-9' ,.\-\/:!&]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  // Drop leftover punctuation and lone characters, but keep short words such as "Sa" or "of".
  s = s.replace(/[\s:;,.~\-]+$/g, "").trim();
  s = s.replace(/^[:;,.~\-]+\s*/g, "").trim();
  s = s.replace(/\s+[A-Za-z0-9]$/g, "").trim();
  s = s.replace(/^[A-Za-z0-9]\s+/g, "").trim();
  return s;
}

function compactName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = new Array(n + 1);
  for (let j = 0; j <= n; j++) dp[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function namesLookAlike(ocr, cardName) {
  const raw = compactName(ocr);
  const name = compactName(String(cardName || "").split(" // ")[0]);
  if (!raw || raw.length < 3 || !name) return false;
  if (name === raw) return true;
  const ocrWords = String(ocr || "").trim().split(/\s+/).filter(Boolean).length;
  if (name.indexOf(raw) !== -1) {
    if (raw.length >= Math.max(6, name.length * 0.7)) return true;
    if (ocrWords >= 2 && raw.length >= Math.max(4, name.length * 0.5)) return true;
    return false;
  }
  if (raw.indexOf(name) !== -1) return name.length >= Math.max(4, raw.length * 0.5);
  const dist = levenshtein(raw, name);
  const limit = Math.max(2, Math.ceil(Math.max(raw.length, name.length) * 0.34));
  return dist <= limit;
}

function typoVariants(q) {
  const out = [q];
  if (!q) return out;
  const first = { f: "t", F: "T", t: "f", T: "F", l: "T", L: "T", h: "t", H: "T" };
  const last = { t: "f", T: "F", f: "t", F: "T", l: "t" };
  if (first[q[0]]) out.push(first[q[0]] + q.slice(1));
  const end = q[q.length - 1];
  if (last[end]) out.push(q.slice(0, -1) + last[end]);
  if (first[q[0]] && last[end]) out.push(first[q[0]] + q.slice(1, -1) + last[end]);
  return out;
}

function queryVariants(text) {
  const clean = cleanOcr(text);
  if (!clean) return [];
  const out = [];
  const add = function (q) {
    typoVariants(q).forEach(function (v) {
      const compact = compactName(v);
      if (v && compact.length >= 3 && /[aeiouy]/.test(compact) && out.indexOf(v) === -1) out.push(v);
    });
  };
  add(clean);
  const noTail = cleanOcr(clean.replace(/\s+\S+$/, ""));
  if (noTail && noTail.length >= 4) add(noTail);
  const words = clean.split(" ").filter(Boolean);
  if (words.length >= 3) add(words.slice(0, 3).join(" "));
  if (words.length >= 2) add(words.slice(0, 2).join(" "));
  return out;
}

function extractSlots(photoCanvas, corners, slotsPerPage, inset) {
  const { rows, cols } = layoutFor(slotsPerPage);
  const src = photoCanvas.getContext("2d").getImageData(0, 0, photoCanvas.width, photoCanvas.height);
  const outW = CARD_W;
  const outH = Math.round(CARD_W / CARD_ASPECT);
  const slots = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const quad = slotQuad(corners, r, c, rows, cols, readingInset(inset));
      const data = warpQuad(src, photoCanvas.width, photoCanvas.height, quad, outW, outH);
      let canvas = canvasFromImageData(data);
      const emptyGuess = looksEmpty(canvas);
      if (!emptyGuess) {
        const inner = innerCardBounds(canvas);
        if (inner) canvas = cropCanvas(canvas, inner);
      }
      slots.push({
        index: r * cols + c,
        row: r,
        col: c,
        cropCanvas: canvas,
        titleCanvas: titleStripCanvas(canvas),
        emptyGuess: emptyGuess,
      });
    }
  }
  return slots;
}

let tessWorker = null;
let tessLoading = null;

function loadTesseractScript() {
  if (window.Tesseract) return Promise.resolve();
  return new Promise(function (resolve, reject) {
    const script = document.createElement("script");
    script.src = TESSERACT_SRC;
    script.onload = function () { resolve(); };
    script.onerror = function () {
      reject(new Error("Could not load the card reader. Check your internet connection."));
    };
    document.head.appendChild(script);
  });
}

function getTessWorker(onProgress) {
  if (tessWorker) return Promise.resolve(tessWorker);
  if (tessLoading) return tessLoading;
  tessLoading = (async function () {
    await loadTesseractScript();
    const worker = await window.Tesseract.createWorker("eng", 1, {
      logger: function (msg) {
        if (onProgress && msg && msg.status) onProgress(msg);
      },
    });
    await worker.setParameters({
      tessedit_pageseg_mode: "7",
    });
    tessWorker = worker;
    return worker;
  })();
  return tessLoading.then(function (w) {
    tessLoading = null;
    return w;
  }, function (err) {
    tessLoading = null;
    throw err;
  });
}

async function ocrTitle(titleCanvas, onProgress) {
  const worker = await getTessWorker(onProgress);
  const result = await worker.recognize(titleCanvas);
  const text = result && result.data ? result.data.text : "";
  const confidence = result && result.data ? result.data.confidence : 0;
  return { text: cleanOcr(text), confidence: confidence || 0 };
}


// ---------- App state and routing ----------

const state = {
  ready: false,
  binders: [],
  pages: [],
  cards: [],
  route: { name: "binders" },
  openMenu: null,
  scan: null,
  searchQuery: "",
  confirmResolve: null,
  cardEdit: null,
};

function parseHash() {
  const raw = (location.hash || "#/binders").replace(/^#/, "");
  const partsAndQuery = raw.split("?");
  const parts = (partsAndQuery[0] || "").split("/").filter(Boolean);
  const params = new URLSearchParams(partsAndQuery[1] || "");
  if (parts[0] === "binder" && parts[1]) return { name: "binder", id: parts[1] };
  if (parts[0] === "page" && parts[1]) return { name: "page", id: parts[1] };
  if (parts[0] === "card" && parts[1]) return { name: "card", id: parts[1] };
  if (parts[0] === "scan") {
    return { name: "scan", binderId: params.get("binder"), pageId: params.get("page") };
  }
  if (parts[0] === "search") return { name: "search", q: params.get("q") || "" };
  if (parts[0] === "backup") return { name: "backup" };
  return { name: "binders" };
}

function go(hash) {
  if (location.hash === hash) {
    state.route = parseHash();
    render();
    return;
  }
  location.hash = hash;
}

function binderById(id) {
  return state.binders.find(function (b) { return b.id === id; }) || null;
}

function pageById(id) {
  return state.pages.find(function (p) { return p.id === id; }) || null;
}

function cardById(id) {
  return state.cards.find(function (c) { return c.id === id; }) || null;
}

function pagesFor(binderId) {
  return state.pages.filter(function (p) { return p.binderId === binderId; });
}

function cardsForPage(pageId) {
  return state.cards
    .filter(function (c) { return c.pageId === pageId; })
    .sort(function (a, b) { return a.slotIndex - b.slotIndex; });
}

function cardsForBinder(binderId) {
  return state.cards.filter(function (c) { return c.binderId === binderId && !c.empty; });
}

function nextPageNumber(binderId) {
  const nums = pagesFor(binderId).map(function (p) { return p.pageNumber; });
  return nums.length ? Math.max.apply(null, nums) + 1 : 1;
}

function slotLabel(card, binder) {
  const layout = layoutFor(binder ? binder.slotsPerPage : 9);
  const row = (card.slotRow ?? Math.floor(card.slotIndex / layout.cols)) + 1;
  const col = (card.slotCol ?? (card.slotIndex % layout.cols)) + 1;
  return "Slot " + (card.slotIndex + 1) + " (row " + row + ", column " + col + ")";
}

function pageTitle(page) {
  if (page.name && page.name.trim()) return "Page " + page.pageNumber + " — " + page.name;
  return "Page " + page.pageNumber;
}

// ---------- Toasts and dialogs ----------

function toast(message) {
  const root = $("#toast-root");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  root.appendChild(el);
  setTimeout(function () {
    el.remove();
  }, 3200);
}

function openModal(html) {
  const root = $("#modal-root");
  root.hidden = false;
  root.innerHTML = '<div class="dialog" role="dialog" aria-modal="true">' + html + "</div>";
  const first = root.querySelector("input, select, textarea, button");
  if (first) first.focus();
}

function closeModal() {
  const root = $("#modal-root");
  root.hidden = true;
  root.innerHTML = "";
  if (state.confirmResolve) {
    const resolve = state.confirmResolve;
    state.confirmResolve = null;
    resolve(false);
  }
}

function askConfirm(opts) {
  return new Promise(function (resolve) {
    state.confirmResolve = resolve;
    openModal(
      "<h2>" + escapeHtml(opts.title) + "</h2>" +
      "<p>" + escapeHtml(opts.body) + "</p>" +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="confirm-no">Cancel</button>' +
        '<button type="button" class="btn ' + (opts.danger ? "btn-danger" : "btn-primary") + '" data-action="confirm-yes">' +
          escapeHtml(opts.confirmLabel || "OK") +
        "</button>" +
      "</div>"
    );
  });
}

function finishConfirm(ok) {
  const resolve = state.confirmResolve;
  state.confirmResolve = null;
  const root = $("#modal-root");
  root.hidden = true;
  root.innerHTML = "";
  if (resolve) resolve(ok);
}

// ---------- Views ----------

function setActiveNav(name) {
  const section = (name === "binder" || name === "page" || name === "card" || name === "scan")
    ? "binders"
    : name;
  $$("[data-nav]").forEach(function (link) {
    if (link.getAttribute("data-nav") === section) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

function render() {
  const app = $("#app");
  if (!state.ready) {
    app.innerHTML = '<p class="boot-msg">Loading your collection…</p>';
    return;
  }

  const route = state.route;
  setActiveNav(route.name);

  // Keep the align overlay and review form intact while the user is working.
  if (route.name === "scan" && state.scan) {
    if (state.scan.step === "align" && $("#grid-editor")) {
      redrawGrid();
      return;
    }
    if (state.scan.step === "review" && $("#review-list") && !state.scan.forceReviewRender) {
      return;
    }
    if (state.scan.step === "reading" && $("#scan-progress") && !state.scan.forceProgressRender) {
      updateProgressUi();
      return;
    }
  }

  if (route.name === "binder") return renderBinder(app, route.id);
  if (route.name === "page") return renderPage(app, route.id);
  if (route.name === "card") return renderCard(app, route.id);
  if (route.name === "scan") return renderScan(app);
  if (route.name === "search") return renderSearch(app);
  if (route.name === "backup") return renderBackup(app);
  return renderBinders(app);
}

function renderBinders(app) {
  const cards = state.binders.map(function (binder) {
    const count = cardsForBinder(binder.id).length;
    const pages = pagesFor(binder.id).length;
    const pct = Math.min(100, Math.round((count / binder.capacity) * 100));
    const over = count > binder.capacity;
    return (
      '<a class="binder-card" href="#/binder/' + binder.id + '">' +
        '<div class="card-menu">' +
          '<button type="button" class="icon-btn" data-action="binder-menu" data-id="' + binder.id + '" aria-label="Binder options">⋯</button>' +
          (state.openMenu === binder.id ? binderMenu(binder) : "") +
        "</div>" +
        "<h2>" + escapeHtml(binder.name) + "</h2>" +
        '<p class="binder-meta">' + binder.slotsPerPage + " pockets · " +
          pages + " page" + (pages === 1 ? "" : "s") + " · " +
          binder.capacity + "-card binder</p>" +
        '<div class="meter">' +
          '<div class="meter-track"><div class="meter-fill' + (over ? " is-over" : "") + '" style="width:' + pct + '%"></div></div>' +
          "<span>" + count + " / " + binder.capacity + "</span>" +
        "</div>" +
      "</a>"
    );
  }).join("");

  app.innerHTML =
    '<div class="view-head">' +
      "<div>" +
        "<h1>Your binders</h1>" +
        '<p class="lede">Each binder has numbered pages you can also name — for a Secret Lair drop, an artist, or anything else.</p>' +
      "</div>" +
      '<button type="button" class="btn btn-primary" data-action="new-binder">New binder</button>' +
    "</div>" +
    (state.binders.length
      ? '<div class="binder-list">' + cards + "</div>"
      : emptyBinders());
}

function binderMenu(binder) {
  return (
    '<div class="menu-pop" role="menu">' +
      '<button type="button" class="menu-item" data-action="rename-binder" data-id="' + binder.id + '">Rename</button>' +
      '<button type="button" class="menu-item danger" data-action="delete-binder" data-id="' + binder.id + '">Delete</button>' +
    "</div>"
  );
}

function emptyBinders() {
  return (
    '<div class="empty-state">' +
      '<svg class="illus" viewBox="0 0 72 72" aria-hidden="true">' +
        '<rect x="8" y="8" width="56" height="56" rx="8" fill="none" stroke="#d4b45a" stroke-width="2"/>' +
        '<rect x="16" y="16" width="12" height="16" rx="2" fill="#e8d9a0"/>' +
        '<rect x="30" y="16" width="12" height="16" rx="2" fill="#e8d9a0" opacity=".8"/>' +
        '<rect x="44" y="16" width="12" height="16" rx="2" fill="#e8d9a0" opacity=".6"/>' +
        '<rect x="16" y="36" width="12" height="16" rx="2" fill="#e8d9a0" opacity=".55"/>' +
        '<rect x="30" y="36" width="12" height="16" rx="2" fill="#e8d9a0" opacity=".4"/>' +
        '<rect x="44" y="36" width="12" height="16" rx="2" fill="#e8d9a0" opacity=".3"/>' +
      "</svg>" +
      "<h2>No binders yet</h2>" +
      "<p>Start by adding a zip folio — 360 or 480 cards, with 9 or 12 pockets on each page.</p>" +
      '<button type="button" class="btn btn-primary" data-action="new-binder">Create your first binder</button>' +
    "</div>"
  );
}

function renderBinder(app, id) {
  const binder = binderById(id);
  if (!binder) {
    app.innerHTML = '<p class="lede">That binder was not found.</p><p><a href="#/binders">Back to binders</a></p>';
    return;
  }
  const count = cardsForBinder(id).length;
  const pages = pagesFor(id);
  const pageCards = pages.map(function (page) {
    return renderPagePreview(binder, page);
  }).join("");

  app.innerHTML =
    '<div class="crumb"><a href="#/binders">Binders</a> <span aria-hidden="true">/</span> ' + escapeHtml(binder.name) + "</div>" +
    '<div class="view-head">' +
      "<div>" +
        "<h1>" + escapeHtml(binder.name) + "</h1>" +
        '<p class="lede">' + count + " / " + binder.capacity + " cards · " +
          binder.slotsPerPage + " pockets per page · " +
          pages.length + " of about " + expectedPages(binder) + " pages</p>" +
      "</div>" +
      '<div class="row">' +
        '<button type="button" class="btn btn-primary" data-action="start-scan" data-binder="' + binder.id + '">Scan a page</button>' +
        '<button type="button" class="btn" data-action="add-page" data-binder="' + binder.id + '">Add page</button>' +
        '<button type="button" class="icon-btn" data-action="rename-binder" data-id="' + binder.id + '" aria-label="Rename binder">✎</button>' +
      "</div>" +
    "</div>" +
    (pages.length
      ? '<div class="page-list">' + pageCards + "</div>"
      : '<div class="empty-state"><h2>No pages yet</h2><p>Scan a photo of a binder page, or add a named page first and scan it later.</p></div>');
}

function renderPagePreview(binder, page) {
  const layout = layoutFor(binder.slotsPerPage);
  const saved = cardsForPage(page.id);
  const byIndex = {};
  saved.forEach(function (c) { byIndex[c.slotIndex] = c; });
  const total = layout.rows * layout.cols;
  let cells = "";
  for (let i = 0; i < total; i++) {
    const card = byIndex[i];
    if (card && !card.empty && card.imageSmall) {
      cells +=
        '<a class="slot-card" href="#/card/' + card.id + '">' +
          '<img src="' + escapeHtml(card.imageSmall) + '" alt="' + escapeHtml(card.name) + '" loading="lazy">' +
          foilBadgeHtml(card.foil) +
        "</a>";
    } else if (card && card.empty) {
      cells += '<div class="slot-card empty">Empty</div>';
    } else {
      cells += '<div class="slot-card empty">—</div>';
    }
  }
  return (
    '<article class="page-card">' +
      '<div class="page-card-head">' +
        "<div>" +
          '<div class="page-num">Page ' + page.pageNumber + "</div>" +
          "<h2>" + escapeHtml(page.name || "Untitled page") + "</h2>" +
        "</div>" +
        '<div class="row">' +
          '<a class="btn" href="#/page/' + page.id + '">Open</a>' +
          '<button type="button" class="btn btn-primary" data-action="start-scan" data-binder="' + binder.id + '" data-page="' + page.id + '">Scan</button>' +
        "</div>" +
      "</div>" +
      '<div class="card-grid">' + cells + "</div>" +
    "</article>"
  );
}

function renderPage(app, id) {
  const page = pageById(id);
  if (!page) {
    app.innerHTML = '<p class="lede">That page was not found.</p><p><a href="#/binders">Back to binders</a></p>';
    return;
  }
  const binder = binderById(page.binderId);
  const layout = layoutFor(binder ? binder.slotsPerPage : 9);
  const saved = cardsForPage(page.id);
  const byIndex = {};
  saved.forEach(function (c) { byIndex[c.slotIndex] = c; });
  const total = layout.rows * layout.cols;
  let cells = "";
  for (let i = 0; i < total; i++) {
    const card = byIndex[i];
    const r = Math.floor(i / layout.cols) + 1;
    const c = (i % layout.cols) + 1;
    if (card && !card.empty && card.imageUrl) {
      cells +=
        '<a class="slot-card" href="#/card/' + card.id + '">' +
          '<span class="slot-index">' + (i + 1) + "</span>" +
          '<img src="' + escapeHtml(card.imageSmall || card.imageUrl) + '" alt="' + escapeHtml(card.name) + '" loading="lazy">' +
          foilBadgeHtml(card.foil) +
        "</a>";
    } else if (card && card.empty) {
      cells += '<div class="slot-card empty"><span class="slot-index">' + (i + 1) + "</span>Empty<br>r" + r + " c" + c + "</div>";
    } else {
      cells += '<div class="slot-card empty"><span class="slot-index">' + (i + 1) + "</span>Vacant</div>";
    }
  }

  app.innerHTML =
    '<div class="crumb"><a href="#/binders">Binders</a> <span aria-hidden="true">/</span> ' +
      '<a href="#/binder/' + page.binderId + '">' + escapeHtml(binder ? binder.name : "Binder") + "</a> " +
      '<span aria-hidden="true">/</span> Page ' + page.pageNumber +
    "</div>" +
    '<div class="view-head">' +
      "<div>" +
        "<h1>" + escapeHtml(pageTitle(page)) + "</h1>" +
        '<p class="lede">' + saved.filter(function (c) { return !c.empty; }).length + " cards on this page</p>" +
      "</div>" +
      '<div class="row">' +
        '<button type="button" class="btn btn-primary" data-action="start-scan" data-binder="' + page.binderId + '" data-page="' + page.id + '">Scan this page</button>' +
        '<button type="button" class="btn" data-action="rename-page" data-id="' + page.id + '">Rename page</button>' +
        '<button type="button" class="btn btn-danger" data-action="delete-page" data-id="' + page.id + '">Delete page</button>' +
      "</div>" +
    "</div>" +
    '<div class="card-grid" style="max-width:720px">' + cells + "</div>";
}

function ensureCardEdit(card) {
  if (!state.cardEdit || state.cardEdit.id !== card.id) {
    const draft = card.empty ? null : {
      scryfallId: card.scryfallId,
      name: card.name,
      set: card.set,
      setName: card.setName,
      collectorNumber: card.collectorNumber,
      imageUrl: card.imageUrl,
      imageSmall: card.imageSmall,
      finishes: card.finishes || [],
      prices: card.prices || null,
    };
    state.cardEdit = {
      id: card.id,
      query: card.empty ? "" : (card.name || ""),
      suggestions: [],
      prints: null,
      showPrints: false,
      foil: !!card.foil,
      draft: draft,
      busy: false,
    };
  }
  return state.cardEdit;
}

function renderCard(app, id) {
  const card = cardById(id);
  if (!card) {
    app.innerHTML = '<p class="lede">That card was not found.</p><p><a href="#/binders">Back to binders</a></p>';
    return;
  }
  const binder = binderById(card.binderId);
  const page = pageById(card.pageId);
  const edit = ensureCardEdit(card);
  const draft = edit.draft;
  const heading = draft && draft.name ? draft.name : (card.empty ? "Empty pocket" : (card.name || "Unnamed card"));
  const thumb = (draft && draft.imageUrl) || (!card.empty && card.imageUrl) || "";
  const price = displayPrice(draft || card, edit.foil);
  const setText = draft
    ? (draft.setName ? draft.setName + " (" + draft.set + ")" : (draft.set || "—"))
    : (card.setName ? card.setName + " (" + card.set + ")" : (card.set || "—"));
  const numberText = draft ? (draft.collectorNumber || "—") : (card.collectorNumber || "—");
  app.innerHTML =
    '<div class="crumb"><a href="#/binders">Binders</a> <span aria-hidden="true">/</span> ' +
      '<a href="#/binder/' + card.binderId + '">' + escapeHtml(binder ? binder.name : "Binder") + "</a> " +
      '<span aria-hidden="true">/</span> ' +
      '<a href="#/page/' + card.pageId + '">' + escapeHtml(page ? pageTitle(page) : "Page") + "</a>" +
    "</div>" +
    '<div class="view-head"><h1>' + escapeHtml(heading) + foilBadgeHtml(edit.foil, "is-inline") + "</h1></div>" +
    '<div class="detail-wrap">' +
      (thumb ? '<img src="' + escapeHtml(thumb) + '" alt="">' : '<div class="slot-card empty" style="max-width:260px">No picture yet</div>') +
      '<div class="panel card-edit-form">' +
        "<dl class='kv'>" +
          "<dt>Binder</dt><dd>" + escapeHtml(binder ? binder.name : "—") + "</dd>" +
          "<dt>Page</dt><dd>" + (page ? escapeHtml(pageTitle(page)) : "—") + "</dd>" +
          "<dt>Pocket</dt><dd>" + escapeHtml(slotLabel(card, binder)) + "</dd>" +
          "<dt>Set</dt><dd>" + escapeHtml(setText) + "</dd>" +
          "<dt>Number</dt><dd>" + escapeHtml(numberText) + "</dd>" +
          (price ? "<dt>Price</dt><dd>" + escapeHtml(price) + "</dd>" : "") +
          "<dt>Added</dt><dd>" + escapeHtml(fmtDate(card.dateAdded)) + "</dd>" +
        "</dl>" +
        (edit.busy ? '<p class="muted">Looking up that name…</p>' : "") +
        nameFieldHtml({
          role: "edit-name",
          scope: "card",
          inputId: "edit-card-name",
          value: edit.query,
          suggestions: edit.suggestions,
        }) +
        foilToggleHtml({ foil: edit.foil, scope: "card", legendId: "foil-label-card" }) +
        (edit.showPrints ? printGridHtml(edit.prints, draft && draft.scryfallId, null, "card") : "") +
        '<div class="dialog-actions">' +
          '<button type="button" class="btn" data-action="change-print-card"' + (draft && draft.name ? "" : " disabled") + '>' +
            (edit.showPrints ? "Hide printings" : "Change set") + "</button>" +
          '<button type="button" class="btn btn-primary" data-action="save-card-edit">Save changes</button>' +
          '<button type="button" class="btn btn-danger" data-action="delete-card" data-id="' + card.id + '">Remove from page</button>' +
        "</div>" +
      "</div>" +
    "</div>";
}

function renderSearch(app) {
  const q = state.searchQuery || state.route.q || "";
  const hits = q.trim() ? searchCards(q) : [];
  const list = hits.map(function (card) {
    const binder = binderById(card.binderId);
    const page = pageById(card.pageId);
    const loc = (binder ? binder.name : "Binder") +
      " · " + (page ? pageTitle(page) : "Page") +
      " · " + slotLabel(card, binder);
    return (
      '<a class="search-hit" href="#/card/' + card.id + '">' +
        (card.imageSmall ? '<img src="' + escapeHtml(card.imageSmall) + '" alt="" loading="lazy">' : "<div></div>") +
        "<div>" +
          "<h3>" + escapeHtml(card.name) + foilBadgeHtml(card.foil, "is-inline") + "</h3>" +
          '<div class="search-loc">' + escapeHtml(loc) + "</div>" +
          '<div class="muted">' + escapeHtml((card.set || "") + (card.collectorNumber ? " · #" + card.collectorNumber : "")) + "</div>" +
        "</div>" +
      "</a>"
    );
  }).join("");

  app.innerHTML =
    '<div class="view-head"><div><h1>Find a card</h1><p class="lede">Search by name and we will tell you the binder, page, and pocket.</p></div></div>' +
    '<div class="search-box"><input id="search-input" type="search" placeholder="e.g. Sol Ring" value="' + escapeHtml(q) + '" autocomplete="off"></div>' +
    (q.trim()
      ? (hits.length
          ? '<div class="search-results">' + list + "</div>"
          : '<p class="lede">No cards named like that in your collection yet.</p>')
      : '<p class="lede">Type a name to search ' + state.cards.filter(function (c) { return !c.empty; }).length + " saved cards.</p>");

  const input = $("#search-input");
  if (input) {
    input.addEventListener("input", function () {
      state.searchQuery = input.value;
      state.route.q = input.value;
      // Re-render but keep the cursor in the search box.
      const start = input.selectionStart;
      renderSearch(app);
      const again = $("#search-input");
      if (again) {
        again.focus();
        again.setSelectionRange(start, start);
      }
    });
    if (document.activeElement !== input && state._searchFocus) {
      input.focus();
    }
  }
}

function searchCards(q) {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  return state.cards
    .filter(function (c) { return !c.empty && c.name && c.name.toLowerCase().indexOf(s) !== -1; })
    .sort(function (a, b) {
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      const aStart = an.indexOf(s) === 0 ? 0 : 1;
      const bStart = bn.indexOf(s) === 0 ? 0 : 1;
      if (aStart !== bStart) return aStart - bStart;
      const byName = a.name.localeCompare(b.name);
      if (byName) return byName;
      return (a.pageNumber || 0) - (b.pageNumber || 0);
    });
}

function renderBackup(app) {
  const n = state.cards.filter(function (c) { return !c.empty; }).length;
  app.innerHTML =
    '<div class="view-head"><div><h1>Backup</h1><p class="lede">Your collection lives in this browser. Export a copy so you do not lose it if you clear site data or switch devices.</p></div></div>' +
    '<section class="panel">' +
      "<h2>Export</h2>" +
      "<p class='muted'>" + n + " cards in " + state.binders.length + " binder" + (state.binders.length === 1 ? "" : "s") + ".</p>" +
      '<div class="row">' +
        '<button type="button" class="btn btn-primary" data-action="export-json">Download JSON backup</button>' +
        '<button type="button" class="btn" data-action="export-csv">Download CSV spreadsheet</button>' +
      "</div>" +
    "</section>" +
    '<section class="panel">' +
      "<h2>Import JSON</h2>" +
      "<p class='muted'>You can replace everything in this browser, or add the backup alongside what you already have.</p>" +
      '<div class="row">' +
        '<button type="button" class="btn" data-action="import-replace">Replace collection…</button>' +
        '<button type="button" class="btn" data-action="import-merge">Add alongside…</button>' +
      "</div>" +
    "</section>" +
    '<section class="panel danger-zone">' +
      "<h2>Clear this device</h2>" +
      "<p class='muted'>Deletes every binder, page, and card saved in this browser. This cannot be undone unless you have a backup.</p>" +
      '<button type="button" class="btn btn-danger" data-action="clear-all">Delete all data</button>' +
    "</section>";
}


// ---------- Scan wizard ----------

function newScanState(binderId, pageId) {
  const binder = binderById(binderId) || state.binders[0];
  const page = pageId ? pageById(pageId) : null;
  return {
    step: "setup",
    binderId: binder ? binder.id : "",
    pageId: page ? page.id : "",
    pageNumber: page ? page.pageNumber : (binder ? nextPageNumber(binder.id) : 1),
    pageName: page ? (page.name || "") : "",
    photo: null,
    corners: null,
    inset: DEFAULT_INSET,
    slots: [],
    progress: { current: 0, total: 0, message: "" },
    drag: null,
    forceReviewRender: false,
    forceProgressRender: false,
  };
}

function renderScan(app) {
  if (!state.binders.length) {
    app.innerHTML = '<div class="empty-state"><h2>Add a binder first</h2><p>You need a binder to hang a scanned page on.</p><button type="button" class="btn btn-primary" data-action="new-binder">New binder</button></div>';
    return;
  }
  if (!state.scan) {
    state.scan = newScanState(state.route.binderId, state.route.pageId);
  }
  const scan = state.scan;
  const steps = ["setup", "photo", "align", "reading", "review"];
  const labels = { setup: "Page", photo: "Photo", align: "Align", reading: "Read", review: "Review" };
  const stepIndex = steps.indexOf(scan.step);
  const stepper = '<ol class="steps">' + steps.filter(function (s) { return s !== "reading"; }).map(function (s) {
    const i = steps.indexOf(s);
    const cls = s === scan.step || (scan.step === "reading" && s === "review")
      ? "is-current"
      : (i < stepIndex ? "is-done" : "");
    return "<li class='" + cls + "'>" + labels[s] + "</li>";
  }).join("") + "</ol>";

  if (scan.step === "setup") {
    app.innerHTML = stepper + scanSetupForm(scan);
    return;
  }
  if (scan.step === "photo") {
    app.innerHTML = stepper +
      '<h1>Add a photo of the page</h1>' +
      '<p class="help-box">Try to shoot the page straight on, with all pockets visible and as little glare as you can. You can also use a photo you already took.</p>' +
      '<div class="photo-actions">' +
        '<button type="button" class="btn btn-primary btn-block" data-action="take-photo">Take photo</button>' +
        '<button type="button" class="btn btn-block" data-action="upload-photo">Upload photo</button>' +
      "</div>" +
      '<p style="margin-top:16px"><button type="button" class="btn btn-ghost" data-action="scan-back">Back</button></p>';
    return;
  }
  if (scan.step === "align") {
    app.innerHTML = stepper +
      '<div class="scan-align">' +
        "<div>" +
          "<h1>Line up the pockets</h1>" +
          '<p class="help-box">We try to line the grid up with the pockets automatically. Drag the gold corners if a name bar is cut off, so every title sits inside a cell. Hold the camera straight over the page, fill the frame with the binder, and tilt slightly to keep rainbow foil glare off the names.</p>' +
          '<div class="grid-editor" id="grid-editor">' +
            '<canvas id="photo-canvas"></canvas>' +
            '<svg id="grid-svg" xmlns="http://www.w3.org/2000/svg"></svg>' +
          "</div>" +
        "</div>" +
        "<div>" +
          '<div class="range-field">' +
            '<label for="inset-range">Pocket inset</label>' +
            '<input id="inset-range" type="range" min="0" max="0.12" step="0.005" value="' + scan.inset + '">' +
            '<span id="inset-label">' + Math.round(scan.inset * 100) + "%</span>" +
          "</div>" +
          '<div class="row">' +
            '<button type="button" class="btn" data-action="auto-grid">Auto-align pockets</button>' +
            '<button type="button" class="btn" data-action="reset-grid">Reset grid</button>' +
            '<button type="button" class="btn" data-action="full-grid">Use full photo</button>' +
          "</div>" +
          '<div class="row" style="margin-top:16px">' +
            '<button type="button" class="btn btn-ghost" data-action="scan-back">Back</button>' +
            '<button type="button" class="btn btn-primary" data-action="run-read">Read the cards</button>' +
          "</div>" +
          '<p class="muted" style="margin-top:12px">Arrow keys nudge a selected corner. Hold Shift for a bigger nudge.</p>' +
        "</div>" +
      "</div>";
    mountGridEditor();
    return;
  }
  if (scan.step === "reading") {
    app.innerHTML = stepper +
      "<h1>Reading the cards…</h1>" +
      '<div id="scan-progress">' + progressHtml() + "</div>" +
      '<p class="muted">The first scan may take a moment while the reader downloads. After that, later pages are quicker.</p>';
    return;
  }
  if (scan.step === "review") {
    app.innerHTML = stepper +
      "<h1>Check what we found</h1>" +
      '<p class="lede">Confirm each card. If the name is wrong or missing, type it and pick a suggestion (or press Enter). Then pick the right printing, mark foil or non-foil, or mark a pocket empty. Save when you are happy.</p>' +
      '<div class="review-list" id="review-list">' + scan.slots.map(reviewItemHtml).join("") + "</div>" +
      '<div class="row" style="margin-top:18px">' +
        '<button type="button" class="btn btn-ghost" data-action="scan-back">Back to align</button>' +
        '<button type="button" class="btn btn-primary" data-action="save-scan">Save this page</button>' +
      "</div>";
    scan.forceReviewRender = false;
    return;
  }
}

function scanSetupForm(scan) {
  const binderOpts = state.binders.map(function (b) {
    return '<option value="' + b.id + '"' + (b.id === scan.binderId ? " selected" : "") + ">" +
      escapeHtml(b.name) + " (" + b.slotsPerPage + " pockets)</option>";
  }).join("");
  const binder = binderById(scan.binderId);
  const pages = binder ? pagesFor(binder.id) : [];
  const pageOpts = ['<option value="">New page</option>'].concat(pages.map(function (p) {
    return '<option value="' + p.id + '"' + (p.id === scan.pageId ? " selected" : "") + ">" +
      escapeHtml(pageTitle(p)) + "</option>";
  })).join("");
  return (
    "<h1>Which page are you scanning?</h1>" +
    '<form id="scan-setup-form" class="panel">' +
      '<div class="field"><label for="scan-binder">Binder</label>' +
        '<select id="scan-binder" name="binderId" required>' + binderOpts + "</select></div>" +
      '<div class="field"><label for="scan-existing">Existing page (optional)</label>' +
        '<select id="scan-existing" name="pageId">' + pageOpts + "</select>" +
        '<p class="hint">Pick a page to rescan it, or leave this on “New page”.</p></div>' +
      '<div class="field"><label for="scan-number">Page number</label>' +
        '<input id="scan-number" name="pageNumber" type="number" min="1" step="1" required value="' + escapeHtml(scan.pageNumber) + '"></div>' +
      '<div class="field"><label for="scan-name">Page name (optional)</label>' +
        '<input id="scan-name" name="pageName" type="text" maxlength="120" placeholder="e.g. Secret Lair: Goblinstorm" value="' + escapeHtml(scan.pageName) + '">' +
        '<p class="hint">Useful for a whole page of one artist or a drop.</p></div>' +
      '<div class="row">' +
        '<a class="btn" href="#/binders">Cancel</a>' +
        '<button type="submit" class="btn btn-primary">Continue</button>' +
      "</div>" +
    "</form>"
  );
}

function progressHtml() {
  const p = state.scan ? state.scan.progress : { current: 0, total: 1, message: "" };
  const pct = p.total ? Math.round((p.current / p.total) * 100) : 0;
  return '<div class="progress-line"><div class="progress-bar"><span style="width:' + pct + '%"></span></div><div>' +
    escapeHtml(p.message || ("Working… " + pct + "%")) + "</div></div>";
}

function updateProgressUi() {
  const el = $("#scan-progress");
  if (el) el.innerHTML = progressHtml();
}

function reviewItemHtml(slot) {
  const status = slot.status;
  const badge = status === "ok" || status === "edited"
    ? '<span class="badge ok">Matched</span>'
    : status === "empty"
      ? '<span class="badge off">Empty</span>'
      : '<span class="badge warn">Needs a look</span>';
  const name = slot.status === "empty" ? "Empty pocket" : (slot.card ? slot.card.name : "Not recognized");
  const price = slot.card && slot.status !== "empty" ? displayPrice(slot.card, slot.foil) : null;
  const setLine = slot.card && slot.status !== "empty"
    ? escapeHtml(slot.card.setName + " · " + slot.card.set + " #" + slot.card.collectorNumber) +
      (price ? " · " + escapeHtml(price) : "")
    : (slot.ocrText ? "Read as: " + escapeHtml(slot.ocrText) : "We could not read a name here.");
  const thumb = slot.card && slot.card.imageSmall && slot.status !== "empty"
    ? '<img src="' + escapeHtml(slot.card.imageSmall) + '" alt="">' + foilBadgeHtml(slot.foil)
    : (slot.cropCanvas ? '<canvas data-slot-canvas="' + slot.index + '"></canvas>' : "");
  const prints = slot.showPrints ? printGridHtml(slot.prints, slot.card && slot.card.scryfallId, slot.index, "review") : "";
  const nameValue = slot.query || (slot.card && slot.status !== "empty" ? slot.card.name : slot.ocrText) || "";
  return (
    '<article class="review-item' + (status === "empty" ? " is-empty" : "") + '" data-review-slot="' + slot.index + '">' +
      '<div class="review-thumb">' + thumb + "</div>" +
      '<div class="review-body">' +
        "<div>" + badge + "<span class='muted'>Pocket " + (slot.index + 1) + "</span></div>" +
        "<h3>" + escapeHtml(name) + foilBadgeHtml(slot.status !== "empty" && slot.foil, "is-inline") + "</h3>" +
        '<div class="set-line">' + setLine + (slot.busy ? " Looking up…" : "") + "</div>" +
        nameFieldHtml({
          role: "correct-name",
          scope: "review",
          inputId: "name-slot-" + slot.index,
          slot: slot.index,
          value: nameValue,
          suggestions: slot.suggestions,
        }) +
        (slot.card && status !== "empty" ? foilToggleHtml({ foil: slot.foil, slot: slot.index, scope: "review", legendId: "foil-label-" + slot.index }) : "") +
        prints +
        '<div class="review-actions">' +
          (slot.card && status !== "empty" ? '<button type="button" class="btn" data-action="change-print" data-slot="' + slot.index + '">' +
            (slot.showPrints ? "Hide printings" : "Change set") + "</button>" : "") +
          '<button type="button" class="btn" data-action="mark-empty" data-slot="' + slot.index + '">' +
            (status === "empty" ? "Undo empty" : "Mark empty") + "</button>" +
        "</div>" +
      "</div>" +
    "</article>"
  );
}

function paintReviewCrops() {
  if (!state.scan) return;
  state.scan.slots.forEach(function (slot) {
    const canvas = document.querySelector('canvas[data-slot-canvas="' + slot.index + '"]');
    if (canvas && slot.cropCanvas) {
      canvas.width = slot.cropCanvas.width;
      canvas.height = slot.cropCanvas.height;
      canvas.getContext("2d").drawImage(slot.cropCanvas, 0, 0);
    }
  });
}

function refreshReviewItem(index) {
  const slot = state.scan.slots[index];
  const node = document.querySelector('[data-review-slot="' + index + '"]');
  if (!node || !slot) return;
  const wrap = document.createElement("div");
  wrap.innerHTML = reviewItemHtml(slot);
  node.replaceWith(wrap.firstElementChild);
  paintReviewCrops();
}

function mountGridEditor() {
  const photo = state.scan.photo;
  const canvas = $("#photo-canvas");
  const svg = $("#grid-svg");
  if (!photo || !canvas || !svg) return;
  canvas.width = photo.width;
  canvas.height = photo.height;
  canvas.getContext("2d").drawImage(photo, 0, 0);
  svg.setAttribute("viewBox", "0 0 " + photo.width + " " + photo.height);
  svg.setAttribute("preserveAspectRatio", "none");
  if (!state.scan.corners) {
    const binder = binderById(state.scan.binderId);
    state.scan.corners = detectPageGrid(photo, binder ? binder.slotsPerPage : 9) || defaultCorners(photo.width, photo.height);
  }
  const inset = $("#inset-range");
  if (inset && !inset._bound) {
    inset._bound = true;
    inset.addEventListener("input", function () {
      state.scan.inset = Number(inset.value);
      const label = $("#inset-label");
      if (label) label.textContent = Math.round(state.scan.inset * 100) + "%";
      redrawGrid();
    });
  }
  redrawGrid();
}

function handleSize() {
  const svg = $("#grid-svg");
  if (!svg || !state.scan || !state.scan.photo) return 18;
  const rect = svg.getBoundingClientRect();
  const scale = rect.width / state.scan.photo.width;
  return Math.max(10, 18 / Math.max(scale, 0.05));
}

function redrawGrid() {
  const svg = $("#grid-svg");
  const scan = state.scan;
  if (!svg || !scan || !scan.corners) return;
  const binder = binderById(scan.binderId);
  const { rows, cols } = layoutFor(binder ? binder.slotsPerPage : 9);
  const c = scan.corners;
  const r = handleSize();
  let lines = "";
  const mid = function (a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  const edges = [mid(c[0], c[1]), mid(c[1], c[2]), mid(c[2], c[3]), mid(c[3], c[0])];
  // Inner pocket lines, in perspective.
  for (let i = 1; i < cols; i++) {
    const a = slotQuad(c, 0, i, rows, cols, 0)[0];
    const b = slotQuad(c, rows - 1, i, rows, cols, 0)[3];
    // left edge of column i is more precise:
    const top = applyH(findHomography([{x:0,y:0},{x:cols,y:0},{x:cols,y:rows},{x:0,y:rows}], c), i, 0);
    const bot = applyH(findHomography([{x:0,y:0},{x:cols,y:0},{x:cols,y:rows},{x:0,y:rows}], c), i, rows);
    lines += '<line class="grid-inner" x1="' + top.x + '" y1="' + top.y + '" x2="' + bot.x + '" y2="' + bot.y + '" />';
  }
  for (let i = 1; i < rows; i++) {
    const left = applyH(findHomography([{x:0,y:0},{x:cols,y:0},{x:cols,y:rows},{x:0,y:rows}], c), 0, i);
    const right = applyH(findHomography([{x:0,y:0},{x:cols,y:0},{x:cols,y:rows},{x:0,y:rows}], c), cols, i);
    lines += '<line class="grid-inner" x1="' + left.x + '" y1="' + left.y + '" x2="' + right.x + '" y2="' + right.y + '" />';
  }
  if (scan.inset > 0) {
    // show inset pocket boxes faintly
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const q = slotQuad(c, row, col, rows, cols, scan.inset);
        lines += '<polygon class="grid-inner" points="' + q.map(function (p) { return p.x + "," + p.y; }).join(" ") + '" />';
      }
    }
  }
  const poly = c.map(function (p) { return p.x + "," + p.y; }).join(" ");
  svg.innerHTML =
    '<polygon class="grid-line" points="' + poly + '" />' + lines +
    edges.map(function (p, i) {
      return '<circle class="handle" data-handle="e' + i + '" cx="' + p.x + '" cy="' + p.y + '" r="' + (r * 0.7) + '" />';
    }).join("") +
    c.map(function (p, i) {
      return '<circle class="handle" data-handle="c' + i + '" cx="' + p.x + '" cy="' + p.y + '" r="' + r + '" />';
    }).join("");
}

function clientToImage(event) {
  const svg = $("#grid-svg");
  const photo = state.scan.photo;
  const rect = svg.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * photo.width,
    y: ((event.clientY - rect.top) / rect.height) * photo.height,
  };
}

function hitHandle(pt) {
  const r = handleSize() * 1.6;
  const c = state.scan.corners;
  for (let i = 0; i < 4; i++) {
    const dx = pt.x - c[i].x, dy = pt.y - c[i].y;
    if (dx * dx + dy * dy <= r * r) return "c" + i;
  }
  const mid = function (a, b) { return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
  const edges = [mid(c[0], c[1]), mid(c[1], c[2]), mid(c[2], c[3]), mid(c[3], c[0])];
  for (let i = 0; i < 4; i++) {
    const dx = pt.x - edges[i].x, dy = pt.y - edges[i].y;
    if (dx * dx + dy * dy <= r * r) return "e" + i;
  }
  return null;
}

function moveHandle(handle, from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const c = state.scan.corners;
  const clamp = function (p) {
    p.x = Math.max(0, Math.min(state.scan.photo.width, p.x));
    p.y = Math.max(0, Math.min(state.scan.photo.height, p.y));
  };
  if (handle[0] === "c") {
    const i = Number(handle.slice(1));
    c[i].x += dx;
    c[i].y += dy;
    clamp(c[i]);
  } else if (handle[0] === "e") {
    const i = Number(handle.slice(1));
    const pairs = [[0, 1], [1, 2], [2, 3], [3, 0]];
    pairs[i].forEach(function (idx) {
      c[idx].x += dx;
      c[idx].y += dy;
      clamp(c[idx]);
    });
  }
}

function onGridDown(event) {
  if (!state.scan || state.scan.step !== "align") return;
  const svg = event.target.closest && event.target.closest("#grid-svg");
  if (!svg) return;
  const pt = clientToImage(event);
  const handle = event.target.getAttribute && event.target.getAttribute("data-handle")
    ? event.target.getAttribute("data-handle")
    : hitHandle(pt);
  if (!handle) return;
  event.preventDefault();
  state.scan.drag = { handle: handle, last: pt };
  state.scan.selectedHandle = handle;
  try { svg.setPointerCapture(event.pointerId); } catch (err) {}
}

function onGridMove(event) {
  if (!state.scan || !state.scan.drag) return;
  event.preventDefault();
  const pt = clientToImage(event);
  moveHandle(state.scan.drag.handle, state.scan.drag.last, pt);
  state.scan.drag.last = pt;
  redrawGrid();
}

function onGridUp() {
  if (state.scan) state.scan.drag = null;
}

function onGridKey(event) {
  if (!state.scan || state.scan.step !== "align" || !state.scan.selectedHandle) return;
  if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].indexOf(event.key) === -1) return;
  const step = event.shiftKey ? 8 : 1;
  const d = { x: 0, y: 0 };
  if (event.key === "ArrowUp") d.y = -step;
  if (event.key === "ArrowDown") d.y = step;
  if (event.key === "ArrowLeft") d.x = -step;
  if (event.key === "ArrowRight") d.x = step;
  const from = { x: 0, y: 0 };
  const to = { x: d.x, y: d.y };
  moveHandle(state.scan.selectedHandle, from, to);
  redrawGrid();
  event.preventDefault();
}

async function beginRead() {
  const scan = state.scan;
  const binder = binderById(scan.binderId);
  if (!binder || !scan.photo) return;
  scan.step = "reading";
  scan.progress = { current: 0, total: binder.slotsPerPage + 2, message: "Cutting the photo into pockets…" };
  scan.forceProgressRender = true;
  render();
  scan.forceProgressRender = false;

  let extracted;
  try {
    extracted = extractSlots(scan.photo, scan.corners, binder.slotsPerPage, scan.inset);
  } catch (err) {
    toast(err.message || "Could not cut out the cards.");
    scan.step = "align";
    render();
    return;
  }

  scan.progress.message = "Loading the card reader…";
  scan.progress.current = 1;
  updateProgressUi();

  try {
    await getTessWorker(function (msg) {
      if (msg.status === "loading language traineddata" || msg.status === "initializing api") {
        scan.progress.message = "Loading the card reader…";
        updateProgressUi();
      }
    });
  } catch (err) {
    toast(err.message || "Could not load the card reader.");
    scan.step = "align";
    render();
    return;
  }

  try { await getNameCatalog(); } catch (err) { /* catalog is optional, we can still ask Scryfall */ }
  const slots = [];
  for (let i = 0; i < extracted.length; i++) {
    const item = extracted[i];
    scan.progress.current = i + 2;
    scan.progress.message = "Reading pocket " + (i + 1) + " of " + extracted.length + "…";
    updateProgressUi();
    const slot = {
      index: item.index,
      row: item.row,
      col: item.col,
      cropCanvas: item.cropCanvas,
      titleCanvas: item.titleCanvas,
      ocrText: "",
      confidence: 0,
      status: "fail",
      card: null,
      query: "",
      suggestions: [],
      prints: null,
      showPrints: false,
      foil: false,
      busy: false,
    };
    try {
      const rec = await recognizeSlot(item, { allowEmpty: true });
      slot.ocrText = rec.ocrText || rec.typeText || "";
      slot.query = rec.name || slot.ocrText;
      if (rec.empty) {
        slot.status = "empty";
      } else if (rec.ok && rec.card) {
        slot.card = rec.card;
        slot.status = "ok";
        slot.query = rec.card.name;
        slot.foil = defaultFoilFor(rec.card);
      } else if (rec.ok && rec.name) {
        slot.card = {
          scryfallId: rec.scryfallId,
          name: rec.name,
          set: rec.set,
          setName: rec.setName || "",
          collectorNumber: rec.collectorNumber,
          imageUrl: rec.imageUrl || "",
          imageSmall: rec.imageSmall || "",
        };
        slot.status = "ok";
        slot.query = rec.name;
        slot.foil = defaultFoilFor(slot.card);
      }
    } catch (err) {
      slot.ocrText = "";
    }
    slots.push(slot);
  }

  scan.slots = slots;
  scan.step = "review";
  scan.forceReviewRender = true;
  render();
  paintReviewCrops();
}

async function saveScan() {
  const scan = state.scan;
  const binder = binderById(scan.binderId);
  if (!binder) return toast("That binder is gone.");

  const pageNumber = Number(scan.pageNumber);
  if (!pageNumber || pageNumber < 1) return toast("The page needs a number.");

  const existingSameNumber = pagesFor(binder.id).find(function (p) {
    return p.pageNumber === pageNumber && p.id !== scan.pageId;
  });
  let page = scan.pageId ? pageById(scan.pageId) : null;
  if (!page) {
    page = pagesFor(binder.id).find(function (p) { return p.pageNumber === pageNumber; }) || null;
  }
  if (existingSameNumber && !page) {
    page = existingSameNumber;
  }
  if (page) {
    const already = cardsForPage(page.id).length;
    if (already) {
      const ok = await askConfirm({
        title: "Replace this page?",
        body: "Page " + pageNumber + " already has " + already + " saved pockets. Saving will replace them with what you just reviewed.",
        confirmLabel: "Replace and save",
        danger: true,
      });
      if (!ok) return;
    }
  }

  if (!page) {
    page = {
      id: uid(),
      binderId: binder.id,
      pageNumber: pageNumber,
      name: (scan.pageName || "").trim(),
      createdAt: new Date().toISOString(),
    };
    await storePut("pages", page);
  } else {
    page.pageNumber = pageNumber;
    page.name = (scan.pageName || page.name || "").trim();
    await storePut("pages", page);
    const old = state.cards.filter(function (c) { return c.pageId === page.id; });
    for (const card of old) await storeDelete("cards", card.id);
  }

  const now = new Date().toISOString();
  for (const slot of scan.slots) {
    const rec = {
      id: uid(),
      binderId: binder.id,
      pageId: page.id,
      pageNumber: page.pageNumber,
      pageName: page.name || "",
      slotIndex: slot.index,
      slotRow: slot.row,
      slotCol: slot.col,
      empty: slot.status === "empty" || !slot.card,
      scryfallId: slot.card && slot.status !== "empty" ? slot.card.scryfallId : "",
      name: slot.card && slot.status !== "empty" ? slot.card.name : "",
      set: slot.card && slot.status !== "empty" ? slot.card.set : "",
      setName: slot.card && slot.status !== "empty" ? slot.card.setName : "",
      collectorNumber: slot.card && slot.status !== "empty" ? slot.card.collectorNumber : "",
      imageUrl: slot.card && slot.status !== "empty" ? slot.card.imageUrl : "",
      imageSmall: slot.card && slot.status !== "empty" ? slot.card.imageSmall : "",
      finishes: slot.card && slot.status !== "empty" ? (slot.card.finishes || []) : [],
      prices: slot.card && slot.status !== "empty" ? (slot.card.prices || null) : null,
      foil: slot.card && slot.status !== "empty" ? !!slot.foil : false,
      dateAdded: now,
    };
    // If the user left an unmatched slot without marking it empty, keep it vacant
    // rather than inventing a card. They can rescan or add later.
    if (rec.empty && slot.status !== "empty") {
      // skip truly unmatched slots — do not store a fake empty if they might want to fix it.
      // Actually storing nothing means the pocket shows as "Vacant". That's fine.
      continue;
    }
    await storePut("cards", rec);
  }

  await reloadCollection();
  state.scan = null;
  toast("Saved to " + binder.name + ", " + pageTitle(page) + ".");
  go("#/page/" + page.id);
}


// ---------- Forms, backup, and events ----------

function openNewBinder(editBinder) {
  const b = editBinder || null;
  openModal(
    "<h2>" + (b ? "Rename binder" : "New binder") + "</h2>" +
    '<form id="binder-form" data-edit="' + (b ? b.id : "") + '">' +
      '<div class="field"><label for="bf-name">Name</label>' +
        '<input id="bf-name" name="name" required maxlength="80" placeholder="e.g. Vault X 360" value="' + escapeHtml(b ? b.name : "") + '"></div>' +
      (b ? "" :
        '<div class="field"><span class="label">Capacity</span>' +
          '<div class="choice-row">' +
            '<label class="choice"><input type="radio" name="capacityMode" value="360" checked><span>360<small>usually 40 pages of 9</small></span></label>' +
            '<label class="choice"><input type="radio" name="capacityMode" value="480"><span>480<small>usually 40 pages of 12</small></span></label>' +
            '<label class="choice"><input type="radio" name="capacityMode" value="custom"><span>Custom<small>type a number</small></span></label>' +
          "</div>" +
          '<input id="bf-custom" name="customCapacity" type="number" min="1" step="1" placeholder="Custom card count" style="margin-top:8px;display:none">' +
        "</div>" +
        '<div class="field"><span class="label">Pockets per page</span>' +
          '<div class="choice-row">' +
            '<label class="choice"><input type="radio" name="slots" value="9" checked><span>9 pockets<small>3 × 3</small></span></label>' +
            '<label class="choice"><input type="radio" name="slots" value="12"><span>12 pockets<small>4 rows × 3 columns</small></span></label>' +
          "</div></div>"
      ) +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="modal-cancel">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">' + (b ? "Save name" : "Create binder") + "</button>" +
      "</div>" +
    "</form>"
  );
}

function openPageForm(opts) {
  const binderId = opts.binderId;
  const page = opts.page || null;
  const number = page ? page.pageNumber : nextPageNumber(binderId);
  openModal(
    "<h2>" + (page ? "Rename page" : "Add a page") + "</h2>" +
    '<form id="page-form" data-binder="' + binderId + '" data-page="' + (page ? page.id : "") + '">' +
      '<div class="field"><label for="pf-number">Page number</label>' +
        '<input id="pf-number" name="pageNumber" type="number" min="1" step="1" required value="' + number + '"' + (page ? " readonly" : "") + "></div>" +
      '<div class="field"><label for="pf-name">Page name (optional)</label>' +
        '<input id="pf-name" name="pageName" maxlength="120" placeholder="e.g. Rebecca Guay art" value="' + escapeHtml(page ? (page.name || "") : "") + '">' +
        '<p class="hint">A name is on top of the number, it does not replace it.</p></div>' +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="modal-cancel">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">' + (page ? "Save" : "Add page") + "</button>" +
      "</div>" +
    "</form>"
  );
}

function downloadBlob(filename, text, mime) {
  const blob = new Blob([text], { type: mime || "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}

function buildExportPayload() {
  return {
    version: 2,
    app: "binder-catalog",
    exportedAt: new Date().toISOString(),
    binders: state.binders,
    pages: state.pages,
    cards: state.cards.map(function (c) {
      const rec = Object.assign({}, c);
      if (typeof rec.foil !== "boolean") rec.foil = false;
      return rec;
    }),
  };
}

function exportJson() {
  const payload = buildExportPayload();
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob("binder-catalog-" + stamp + ".json", JSON.stringify(payload, null, 2), "application/json");
  toast("JSON backup downloaded.");
}

function exportCsv() {
  const header = [
    "binder", "page_number", "page_name", "slot_index", "slot_row", "slot_col",
    "card_name", "set", "set_name", "collector_number", "scryfall_id", "image_url", "foil", "date_added",
  ];
  const lines = [header.join(",")];
  const rows = state.cards.slice().sort(function (a, b) {
    const bn = (binderById(a.binderId) || { name: "" }).name.localeCompare((binderById(b.binderId) || { name: "" }).name);
    if (bn) return bn;
    if (a.pageNumber !== b.pageNumber) return a.pageNumber - b.pageNumber;
    return a.slotIndex - b.slotIndex;
  });
  rows.forEach(function (c) {
    const binder = binderById(c.binderId);
    lines.push([
      csvCell(binder ? binder.name : ""),
      csvCell(c.pageNumber),
      csvCell(c.pageName || (pageById(c.pageId) ? pageById(c.pageId).name : "") || ""),
      csvCell(c.slotIndex),
      csvCell(c.slotRow),
      csvCell(c.slotCol),
      csvCell(c.empty ? "" : c.name),
      csvCell(c.set),
      csvCell(c.setName),
      csvCell(c.collectorNumber),
      csvCell(c.scryfallId),
      csvCell(c.imageUrl),
      csvCell(c.foil ? "true" : "false"),
      csvCell(c.dateAdded),
    ].join(","));
  });
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob("binder-catalog-" + stamp + ".csv", lines.join("\n"), "text/csv");
  toast("CSV spreadsheet downloaded.");
}

function requestImport(mode) {
  state.importMode = mode;
  $("#import-input").click();
}

async function onImportChosen(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (err) {
    toast("That file is not valid JSON.");
    return;
  }
  if (!data || !Array.isArray(data.binders) || !Array.isArray(data.pages) || !Array.isArray(data.cards)) {
    toast("That backup is missing binders, pages, or cards.");
    return;
  }
  const mode = state.importMode || "replace";
  try {
    if (mode === "replace") {
      const ok = await askConfirm({
        title: "Replace your collection?",
        body: "This deletes everything currently saved in this browser, then loads the backup.",
        confirmLabel: "Replace all",
        danger: true,
      });
      if (!ok) return;
      await clearAllData(true);
      for (const b of data.binders) await storePut("binders", b);
      for (const p of data.pages) await storePut("pages", p);
      for (const c of data.cards) await storePut("cards", normalizeImportedCard(c));
    } else {
      const idMapBinders = {};
      const idMapPages = {};
      for (const b of data.binders) {
        const nb = Object.assign({}, b, { id: uid() });
        idMapBinders[b.id] = nb.id;
        await storePut("binders", nb);
      }
      for (const p of data.pages) {
        const np = Object.assign({}, p, { id: uid(), binderId: idMapBinders[p.binderId] || p.binderId });
        idMapPages[p.id] = np.id;
        await storePut("pages", np);
      }
      for (const c of data.cards) {
        const nc = normalizeImportedCard(Object.assign({}, c, {
          id: uid(),
          binderId: idMapBinders[c.binderId] || c.binderId,
          pageId: idMapPages[c.pageId] || c.pageId,
        }));
        await storePut("cards", nc);
      }
    }
    await reloadCollection();
    render();
    toast(mode === "replace" ? "Backup restored." : "Backup added alongside your collection.");
  } catch (err) {
    toast(err.message || "Import failed.");
  }
}

async function clearAllData(silent) {
  for (const c of state.cards.slice()) await storeDelete("cards", c.id);
  for (const p of state.pages.slice()) await storeDelete("pages", p.id);
  for (const b of state.binders.slice()) await storeDelete("binders", b.id);
  await reloadCollection();
  if (!silent) {
    render();
    toast("All local data deleted.");
  }
}

async function onPhotoChosen(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  try {
    const photo = await loadImageFile(file);
    if (!state.scan) state.scan = newScanState(state.route.binderId, state.route.pageId);
    state.scan.photo = photo;
    const binder = binderById(state.scan.binderId);
    const slotsPerPage = binder ? binder.slotsPerPage : 9;
    state.scan.corners = detectPageGrid(photo, slotsPerPage) || defaultCorners(photo.width, photo.height);
    state.scan.gridAuto = true;
    state.scan.step = "align";
    if (state.route.name !== "scan") go("#/scan");
    else render();
  } catch (err) {
    toast(err.message || "Could not open that photo.");
  }
}

const autoTimers = {};

async function applyNameToSlot(index, name, opts) {
  opts = opts || {};
  const slot = state.scan && state.scan.slots[index];
  if (!slot) return;
  const q = String(name || "").trim();
  slot.query = name;
  slot.suggestions = [];
  slot.prints = null;
  slot.showPrints = false;
  slot.busy = true;
  refreshReviewItem(index);
  if (!q) {
    slot.card = null;
    slot.status = "fail";
    slot.busy = false;
    refreshReviewItem(index);
    return;
  }
  try {
    const card = await lookupNamed(q, opts.exact ? "exact" : "fuzzy");
    if (card) {
      slot.card = card;
      slot.status = "edited";
      slot.query = card.name;
      slot.foil = defaultFoilFor(card);
      try {
        slot.prints = await fetchPrints(card.name);
        slot.showPrints = true;
      } catch (err) {
        slot.prints = null;
        slot.showPrints = false;
      }
    } else {
      slot.card = null;
      slot.status = "fail";
      toast("Could not find a card named “" + q + "”.");
    }
  } catch (err) {
    toast(err.message || "Lookup failed.");
  }
  slot.busy = false;
  refreshReviewItem(index);
}

async function typeInSlot(index, value) {
  const slot = state.scan && state.scan.slots[index];
  if (!slot) return;
  slot.query = value;
  clearTimeout(autoTimers["slot-" + index]);
  autoTimers["slot-" + index] = setTimeout(async function () {
    if (slot.query !== value) return;
    if (value.trim().length < 2) {
      slot.suggestions = [];
    } else {
      try {
        slot.suggestions = await autocompleteNames(value);
      } catch (err) {
        slot.suggestions = [];
      }
    }
    // Update only the suggestion list so a phone keyboard does not lose focus.
    const wrap = document.querySelector('[data-review-slot="' + index + '"] .suggest');
    refreshSuggestionsList(wrap, slot.suggestions, index, "review");
  }, 280);
}

async function applyNameToCardEdit(name, opts) {
  opts = opts || {};
  const edit = state.cardEdit;
  if (!edit) return;
  const q = String(name || "").trim();
  edit.query = name;
  edit.suggestions = [];
  edit.prints = null;
  edit.showPrints = false;
  if (!q) {
    toast("Type a card name first.");
    render();
    return;
  }
  edit.busy = true;
  render();
  try {
    const card = await lookupNamed(q, opts.exact ? "exact" : "fuzzy");
    if (card) {
      edit.draft = card;
      edit.query = card.name;
      edit.foil = defaultFoilFor(card);
      try {
        edit.prints = await fetchPrints(card.name);
        edit.showPrints = true;
      } catch (err) {
        edit.prints = null;
        edit.showPrints = false;
      }
    } else {
      toast("Could not find a card named “" + q + "”.");
    }
  } catch (err) {
    toast(err.message || "Lookup failed.");
  }
  edit.busy = false;
  render();
}

async function typeInCardEdit(value) {
  const edit = state.cardEdit;
  if (!edit) return;
  edit.query = value;
  clearTimeout(autoTimers["card-edit"]);
  autoTimers["card-edit"] = setTimeout(async function () {
    if (!state.cardEdit || state.cardEdit.query !== value) return;
    if (value.trim().length < 2) {
      edit.suggestions = [];
    } else {
      try {
        edit.suggestions = await autocompleteNames(value);
      } catch (err) {
        edit.suggestions = [];
      }
    }
    const wrap = document.querySelector('.card-edit-form .suggest, .suggest[data-scope="card"]');
    refreshSuggestionsList(wrap, edit.suggestions, null, "card");
  }, 280);
}

async function saveCardEdit() {
  const edit = state.cardEdit;
  const card = edit && cardById(edit.id);
  if (!edit || !card) return;
  if (edit.query && edit.query.trim() && (!edit.draft || String(edit.draft.name).toLowerCase() !== edit.query.trim().toLowerCase())) {
    await applyNameToCardEdit(edit.query, { exact: false });
  }
  const latest = state.cardEdit;
  if (!latest || !latest.draft || !latest.draft.name) {
    toast("Type a card name and pick it from the list, or press Enter.");
    return;
  }
  const draft = latest.draft;
  card.empty = false;
  card.scryfallId = draft.scryfallId || "";
  card.name = draft.name;
  card.set = draft.set || "";
  card.setName = draft.setName || "";
  card.collectorNumber = draft.collectorNumber || "";
  card.imageUrl = draft.imageUrl || "";
  card.imageSmall = draft.imageSmall || "";
  card.finishes = draft.finishes || [];
  card.prices = draft.prices || null;
  card.foil = !!latest.foil;
  await storePut("cards", card);
  await reloadCollection();
  state.cardEdit = null;
  render();
  toast("Card updated.");
}

async function loadCardEditPrints() {
  const edit = state.cardEdit;
  if (!edit || !edit.draft || !edit.draft.name) {
    toast("Name the card first, then pick a printing.");
    return;
  }
  if (edit.showPrints) {
    edit.showPrints = false;
    render();
    return;
  }
  if (!edit.prints) {
    edit.busy = true;
    render();
    try {
      edit.prints = await fetchPrints(edit.draft.name);
    } catch (err) {
      toast(err.message || "Could not load printings.");
      edit.busy = false;
      render();
      return;
    }
    edit.busy = false;
  }
  edit.showPrints = true;
  render();
}

function bindGlobalEvents() {
  document.addEventListener("click", onAppClick);
  document.addEventListener("submit", onAppSubmit);
  document.addEventListener("change", onAppChange);
  document.addEventListener("input", onAppInput);
  document.addEventListener("keydown", onAppKey);
  document.addEventListener("pointerdown", onGridDown);
  document.addEventListener("pointermove", onGridMove);
  document.addEventListener("pointerup", onGridUp);
  document.addEventListener("pointercancel", onGridUp);
  document.addEventListener("keydown", onGridKey);
  $("#camera-input").addEventListener("change", onPhotoChosen);
  $("#upload-input").addEventListener("change", onPhotoChosen);
  $("#import-input").addEventListener("change", onImportChosen);
  $("#modal-root").addEventListener("click", function (event) {
    if (event.target.id === "modal-root") closeModal();
  });
}

async function onAppClick(event) {
  const actionEl = event.target.closest("[data-action]");
  if (!actionEl) {
    if (state.openMenu && !event.target.closest(".card-menu")) {
      state.openMenu = null;
      maybeRerenderMenus();
    }
    return;
  }
  const action = actionEl.getAttribute("data-action");
  const id = actionEl.getAttribute("data-id");
  const binderId = actionEl.getAttribute("data-binder");
  const pageId = actionEl.getAttribute("data-page");
  const slot = actionEl.getAttribute("data-slot");

  if (action === "new-binder") return openNewBinder();
  if (action === "modal-cancel") return closeModal();
  if (action === "confirm-yes") return finishConfirm(true);
  if (action === "confirm-no") return finishConfirm(false);
  if (action === "binder-menu") {
    event.preventDefault();
    event.stopPropagation();
    state.openMenu = state.openMenu === id ? null : id;
    render();
    return;
  }
  if (action === "rename-binder") {
    event.preventDefault();
    const b = binderById(id);
    if (b) openNewBinder(b);
    return;
  }
  if (action === "delete-binder") {
    event.preventDefault();
    const b = binderById(id);
    if (!b) return;
    const ok = await askConfirm({
      title: "Delete “" + b.name + "”?",
      body: "This removes the binder and every page and card inside it from this browser.",
      confirmLabel: "Delete binder",
      danger: true,
    });
    if (!ok) return;
    await deleteBinder(id);
    toast("Binder deleted.");
    go("#/binders");
    return;
  }
  if (action === "start-scan") {
    state.scan = newScanState(binderId, pageId || "");
    go("#/scan?binder=" + encodeURIComponent(binderId) + (pageId ? "&page=" + encodeURIComponent(pageId) : ""));
    return;
  }
  if (action === "add-page") return openPageForm({ binderId: binderId });
  if (action === "rename-page") {
    const page = pageById(id);
    if (page) openPageForm({ binderId: page.binderId, page: page });
    return;
  }
  if (action === "delete-page") {
    const page = pageById(id);
    if (!page) return;
    const ok = await askConfirm({
      title: "Delete " + pageTitle(page) + "?",
      body: "This removes the page and every card saved on it.",
      confirmLabel: "Delete page",
      danger: true,
    });
    if (!ok) return;
    const binderId2 = page.binderId;
    await deletePage(id);
    toast("Page deleted.");
    go("#/binder/" + binderId2);
    return;
  }
  if (action === "delete-card") {
    const card = cardById(id);
    if (!card) return;
    const ok = await askConfirm({
      title: "Remove this card?",
      body: (card.name || "This pocket") + " will be removed from the page. You can scan the page again later.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (!ok) return;
    const back = card.pageId;
    await storeDelete("cards", card.id);
    await reloadCollection();
    toast("Card removed.");
    go("#/page/" + back);
    return;
  }
  if (action === "take-photo") return $("#camera-input").click();
  if (action === "upload-photo") return $("#upload-input").click();
  if (action === "scan-back") {
    if (!state.scan) return go("#/binders");
    if (state.scan.step === "review" || state.scan.step === "reading") state.scan.step = "align";
    else if (state.scan.step === "align") state.scan.step = "photo";
    else if (state.scan.step === "photo") state.scan.step = "setup";
    else return go("#/binders");
    render();
    return;
  }
  if (action === "auto-grid" || action === "reset-grid") {
    if (state.scan && state.scan.photo) {
      const binder = binderById(state.scan.binderId);
      const auto = detectPageGrid(state.scan.photo, binder ? binder.slotsPerPage : 9);
      if (auto) state.scan.corners = auto;
      else {
        state.scan.corners = defaultCorners(state.scan.photo.width, state.scan.photo.height);
        if (action === "auto-grid") toast("Could not find the pockets automatically. Drag the corners by hand.");
      }
      redrawGrid();
    }
    return;
  }
  if (action === "full-grid") {
    if (state.scan && state.scan.photo) {
      state.scan.corners = defaultCorners(state.scan.photo.width, state.scan.photo.height, 0);
      redrawGrid();
    }
    return;
  }
  if (action === "run-read") return beginRead();
  if (action === "save-scan") return saveScan();
  if (action === "mark-empty") {
    const s = state.scan.slots[Number(slot)];
    if (!s) return;
    if (s.status === "empty") {
      s.status = s.card ? "ok" : "fail";
    } else {
      s.status = "empty";
      s.showPrints = false;
      s.suggestions = [];
    }
    refreshReviewItem(Number(slot));
    return;
  }
  if (action === "change-print") {
    const index = Number(slot);
    const s = state.scan.slots[index];
    if (!s) return;
    if (!s.card) {
      toast("Name the card first, then pick a printing.");
      return;
    }
    if (s.showPrints) {
      s.showPrints = false;
      refreshReviewItem(index);
      return;
    }
    if (!s.prints) {
      actionEl.disabled = true;
      try {
        s.prints = await fetchPrints(s.card.name);
      } catch (err) {
        toast(err.message || "Could not load printings.");
        actionEl.disabled = false;
        return;
      }
      actionEl.disabled = false;
    }
    s.showPrints = true;
    refreshReviewItem(index);
    return;
  }
  if (action === "pick-print") {
    const scope = actionEl.getAttribute("data-scope") || "review";
    if (scope === "card") {
      const edit = state.cardEdit;
      const print = edit && (edit.prints || []).find(function (p) { return p.scryfallId === id; });
      if (print) {
        edit.draft = print;
        edit.query = print.name;
        edit.foil = foilAfterPrintChange(edit.foil, print);
        edit.showPrints = false;
        render();
      }
      return;
    }
    const index = Number(slot);
    const s = state.scan && state.scan.slots[index];
    if (!s) return;
    const print = (s.prints || []).find(function (p) { return p.scryfallId === id; });
    if (print) {
      s.card = print;
      s.status = "edited";
      s.foil = foilAfterPrintChange(s.foil, print);
      s.showPrints = false;
      refreshReviewItem(index);
    }
    return;
  }
  if (action === "pick-suggestion") {
    const name = actionEl.getAttribute("data-name");
    const scope = actionEl.getAttribute("data-scope") || "review";
    if (scope === "card") applyNameToCardEdit(name, { exact: true });
    else applyNameToSlot(Number(slot), name, { exact: true });
    return;
  }
  if (action === "set-foil") {
    const foil = actionEl.getAttribute("data-foil") === "true";
    const scope = actionEl.getAttribute("data-scope") || "review";
    if (scope === "card") {
      if (state.cardEdit) {
        state.cardEdit.foil = foil;
        render();
      }
      return;
    }
    const index = Number(slot);
    const s = state.scan && state.scan.slots[index];
    if (s) {
      s.foil = foil;
      refreshReviewItem(index);
    }
    return;
  }
  if (action === "change-print-card") {
    return loadCardEditPrints();
  }
  if (action === "save-card-edit") {
    return saveCardEdit();
  }
  if (action === "export-json") return exportJson();
  if (action === "export-csv") return exportCsv();
  if (action === "import-replace") return requestImport("replace");
  if (action === "import-merge") return requestImport("merge");
  if (action === "clear-all") {
    const ok = await askConfirm({
      title: "Delete all data on this device?",
      body: "Every binder, page, and card saved in this browser will be removed. Download a backup first if you might want them later.",
      confirmLabel: "Delete everything",
      danger: true,
    });
    if (ok) await clearAllData(false);
    return;
  }
}

function maybeRerenderMenus() {
  if (state.route.name === "binders") render();
}

async function onAppSubmit(event) {
  const form = event.target;
  if (form.id === "scan-setup-form") {
    event.preventDefault();
    const binderId = $("#scan-binder").value;
    const pageId = $("#scan-existing").value;
    const pageNumber = Number($("#scan-number").value);
    const pageName = $("#scan-name").value.trim();
    if (!binderId || !pageNumber) return toast("Choose a binder and a page number.");
    const clash = pagesFor(binderId).find(function (p) {
      return p.pageNumber === pageNumber && p.id !== pageId;
    });
    if (clash) {
      const ok = await askConfirm({
        title: "Page " + pageNumber + " already exists",
        body: "Saving later will replace the cards currently on “" + pageTitle(clash) + "”. Continue anyway?",
        confirmLabel: "Use this page number",
        danger: true,
      });
      if (!ok) return;
      state.scan.pageId = clash.id;
    } else {
      state.scan.pageId = pageId;
    }
    state.scan.binderId = binderId;
    state.scan.pageNumber = pageNumber;
    state.scan.pageName = pageName;
    state.scan.step = "photo";
    render();
    return;
  }
  if (form.id === "binder-form") {
    event.preventDefault();
    const editId = form.getAttribute("data-edit");
    const name = $("#bf-name").value.trim();
    if (!name) return toast("Please give the binder a name.");
    if (editId) {
      const b = binderById(editId);
      if (!b) return;
      b.name = name;
      await storePut("binders", b);
      await reloadCollection();
      closeModal();
      render();
      toast("Binder renamed.");
      return;
    }
    const mode = (form.querySelector('input[name="capacityMode"]:checked') || {}).value || "360";
    let capacity = Number(mode);
    if (mode === "custom") capacity = Number($("#bf-custom").value);
    if (!capacity || capacity < 1) return toast("Enter a capacity of at least 1 card.");
    const slots = Number((form.querySelector('input[name="slots"]:checked') || {}).value || 9);
    const binder = {
      id: uid(),
      name: name,
      capacity: capacity,
      slotsPerPage: slots === 12 ? 12 : 9,
      createdAt: new Date().toISOString(),
    };
    await storePut("binders", binder);
    await reloadCollection();
    closeModal();
    toast("Binder created.");
    go("#/binder/" + binder.id);
    return;
  }
  if (form.id === "page-form") {
    event.preventDefault();
    const binderId = form.getAttribute("data-binder");
    const pageId = form.getAttribute("data-page");
    const pageNumber = Number($("#pf-number").value);
    const pageName = $("#pf-name").value.trim();
    if (!pageNumber) return toast("Enter a page number.");
    if (pageId) {
      const page = pageById(pageId);
      if (!page) return;
      page.name = pageName;
      await storePut("pages", page);
      const related = state.cards.filter(function (c) { return c.pageId === page.id; });
      for (const c of related) {
        c.pageName = pageName;
        await storePut("cards", c);
      }
      await reloadCollection();
      closeModal();
      render();
      toast("Page updated.");
      return;
    }
    const clash = pagesFor(binderId).find(function (p) { return p.pageNumber === pageNumber; });
    if (clash) {
      toast("That page number is already used in this binder.");
      return;
    }
    const page = {
      id: uid(),
      binderId: binderId,
      pageNumber: pageNumber,
      name: pageName,
      createdAt: new Date().toISOString(),
    };
    await storePut("pages", page);
    await reloadCollection();
    closeModal();
    toast("Page added.");
    go("#/page/" + page.id);
    return;
  }
}

function onAppChange(event) {
  const el = event.target;
  if (el.id === "scan-binder") {
    const binderId = el.value;
    state.scan.binderId = binderId;
    state.scan.pageId = "";
    state.scan.pageNumber = nextPageNumber(binderId);
    state.scan.pageName = "";
    render();
    return;
  }
  if (el.id === "scan-existing") {
    const page = pageById(el.value);
    if (page) {
      state.scan.pageId = page.id;
      state.scan.pageNumber = page.pageNumber;
      state.scan.pageName = page.name || "";
      $("#scan-number").value = page.pageNumber;
      $("#scan-name").value = page.name || "";
    } else {
      state.scan.pageId = "";
      state.scan.pageNumber = nextPageNumber(state.scan.binderId);
      state.scan.pageName = "";
      $("#scan-number").value = state.scan.pageNumber;
      $("#scan-name").value = "";
    }
    return;
  }
  if (el.name === "capacityMode") {
    const custom = $("#bf-custom");
    if (custom) custom.style.display = el.value === "custom" ? "block" : "none";
    if (el.value === "480") {
      const twelve = document.querySelector('input[name="slots"][value="12"]');
      if (twelve) twelve.checked = true;
    }
    if (el.value === "360") {
      const nine = document.querySelector('input[name="slots"][value="9"]');
      if (nine) nine.checked = true;
    }
  }
}

function onAppInput(event) {
  const el = event.target;
  const role = el.getAttribute("data-role");
  if (role === "correct-name") {
    typeInSlot(Number(el.getAttribute("data-slot")), el.value);
  }
  if (role === "edit-name") {
    typeInCardEdit(el.value);
  }
}

function onAppKey(event) {
  if (event.key === "Escape") {
    if (!$("#modal-root").hidden) {
      closeModal();
      return;
    }
    if (state.openMenu) {
      state.openMenu = null;
      render();
    }
  }
  if (event.key === "Enter") {
    const role = event.target.getAttribute && event.target.getAttribute("data-role");
    if (role === "correct-name") {
      event.preventDefault();
      const index = Number(event.target.getAttribute("data-slot"));
      clearTimeout(autoTimers["slot-" + index]);
      applyNameToSlot(index, event.target.value, { exact: false });
    } else if (role === "edit-name") {
      event.preventDefault();
      clearTimeout(autoTimers["card-edit"]);
      applyNameToCardEdit(event.target.value, { exact: false });
    }
  }
}

async function init() {
  try {
    await openDb();
    await reloadCollection();
  } catch (err) {
    $("#app").innerHTML = '<div class="empty-state"><h2>Could not open local storage</h2><p>' +
      escapeHtml(err.message || String(err)) + "</p></div>";
    return;
  }
  await migrateMissingFoil();
  state.ready = true;
  state.route = parseHash();
  if (state.route.name === "search") state.searchQuery = state.route.q || "";
  if (state.route.name === "scan") {
    state.scan = newScanState(state.route.binderId, state.route.pageId);
  }
  render();
  window.addEventListener("hashchange", function () {
    const prev = state.route;
    state.route = parseHash();
    if (state.route.name === "search" && state.route.q) state.searchQuery = state.route.q;
    if (!(state.route.name === "card" && prev && prev.name === "card" && state.route.id === prev.id)) {
      state.cardEdit = null;
    }
    state.openMenu = null;
    render();
  });
  bindGlobalEvents();
}

// init disabled — this file is loaded on demand as the experimental scanner

// Test helpers used by the automated recognition check. Not needed to use the app.
var __engine = {
  version: "1.2.0",
  getState: function () { return state; },
  render: render,
  storePut: storePut,
  clearAllData: clearAllData,
  applyNameToSlot: applyNameToSlot,
  applyNameToCardEdit: applyNameToCardEdit,
  lookupNamed: lookupNamed,
  defaultFoilFor: defaultFoilFor,
  foilAfterPrintChange: foilAfterPrintChange,
  displayPrice: displayPrice,
  buildExportPayload: buildExportPayload,
  autocompleteNames: autocompleteNames,
  layoutFor: layoutFor,
  findHomography: findHomography,
  applyH: applyH,
  defaultCorners: defaultCorners,
  detectPageGrid: detectPageGrid,
  looksEmpty: looksEmpty,
  innerCardBounds: innerCardBounds,
  getNameCatalog: getNameCatalog,
  catalogMatches: catalogMatches,
  lookupByOracle: lookupByOracle,
  readCardSignals: readCardSignals,
  parseTypeLine: parseTypeLine,
  parseSetHints: parseSetHints,
  recognizeSlot: recognizeSlot,
  slotQuad: slotQuad,
  extractSlots: extractSlots,
  titleStripCanvas: titleStripCanvas,
  cleanOcr: cleanOcr,
  looksEmpty: looksEmpty,
  identifyName: identifyName,
  normalizeCard: normalizeCard,
  loadImageFile: loadImageFile,
  loadImageUrl: loadImageUrl,
  ocrTitle: ocrTitle,
  getTessWorker: getTessWorker,
  fetchPrints: fetchPrints,
  runRecognition: async function (imageSource, options) {
    options = options || {};
    const slotsPerPage = options.slotsPerPage || 9;
    const inset = options.inset == null ? 0.02 : options.inset;
    let photo;
    if (typeof imageSource === "string") photo = await loadImageUrl(imageSource);
    else if (imageSource && imageSource.nodeName === "CANVAS") photo = imageSource;
    else photo = await loadImageFile(imageSource);
    const margin = options.margin;
    let corners = options.corners;
    if (!corners) {
      if (options.autoDetect !== false && margin == null) {
        corners = detectPageGrid(photo, slotsPerPage) || defaultCorners(photo.width, photo.height);
      } else {
        corners = defaultCorners(photo.width, photo.height, margin == null ? 0 : margin);
      }
    }
    const extracted = extractSlots(photo, corners, slotsPerPage, inset);
    const results = [];
    try { await getNameCatalog(); } catch (err) {}
    for (let i = 0; i < extracted.length; i++) {
      const rec = await recognizeSlot(extracted[i], options);
      results.push(rec);
    }
    return results;
  },
};
return __engine;

  global.__mtgScanEngine = __engine;
})(window);
