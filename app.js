/* ============================================================
   Virtual Binder
   A zip-binder you can flip through in the browser, with the
   cards sitting in the same pockets as the real one on the shelf.
   Import from ManaBox, drag cards into place, then go find them.
   Everything stays in this browser unless you export a backup.
   ============================================================ */

"use strict";

const DB_NAME = "mtg-binder-catalog";
const DB_VERSION = 4;
const SCRYFALL = "https://api.scryfall.com";
const SCRYFALL_GAP_MS = 120;
const SCRYFALL_COLLECTION_GAP_MS = 550; // collection endpoint is limited to 2/second
const COLLECTION_BATCH = 75;
const CARD_ASPECT = 63 / 88;
const APP_VERSION = "2.2.1";
const THEME_KEY = "mtg-binder-theme";
const LONG_PRESS_MS = 380;
const EDGE_FLIP_MS = 600;
const UNDO_LIMIT = 40;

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

function clamp(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function layoutFor(slotsPerPage) {
  if (Number(slotsPerPage) === 12) return { rows: 3, cols: 4 };
  return { rows: 3, cols: 3 };
}

function slotCoords(slotIndex, slotsPerPage) {
  const layout = layoutFor(slotsPerPage);
  const i = Number(slotIndex);
  return {
    slotRow: Math.floor(i / layout.cols) + 1,
    slotCol: (i % layout.cols) + 1,
  };
}

function binderSlots(binder) {
  return Number(binder && binder.slotsPerPage) === 12 ? 12 : 9;
}

function expectedPages(binder) {
  return Math.max(1, Math.ceil((binder.capacity || 360) / (binder.slotsPerPage || 9)));
}

// ---------- Binder look (cover color, finish, page style) ----------

const COVER_PRESETS = [
  { id: "leather", name: "Vault X brown", hex: "#4A241C" },
  { id: "black", name: "Black", hex: "#141416" },
  { id: "charcoal", name: "Charcoal", hex: "#2A2D32" },
  { id: "navy", name: "Navy", hex: "#1A2744" },
  { id: "royal", name: "Royal blue", hex: "#1E3A8A" },
  { id: "forest", name: "Forest green", hex: "#1A3A28" },
  { id: "olive", name: "Olive", hex: "#3F4A28" },
  { id: "burgundy", name: "Burgundy", hex: "#5C1520" },
  { id: "red", name: "Red", hex: "#8B1A1A" },
  { id: "purple", name: "Purple", hex: "#3B1D4E" },
  { id: "teal", name: "Teal", hex: "#0F4C4C" },
  { id: "orange", name: "Orange", hex: "#9A3B12" },
  { id: "sand", name: "Sand", hex: "#C4A882" },
  { id: "white", name: "White", hex: "#E8E4DC" },
];
const COVER_FINISHES = [
  { id: "leather", name: "Leather" },
  { id: "matte", name: "Matte" },
  { id: "carbon", name: "Carbon" },
];
const PAGE_STYLES = [
  { id: "light", name: "Light", hint: "Cream paper, like the real pages" },
  { id: "dark-gray", name: "Dark gray", hint: "A very dark gray sleeve" },
  { id: "black", name: "Black", hint: "Near-black pages" },
];
const DEFAULT_COVER = "#4A241C";

function sanitizeHex(v) {
  const m = String(v || "").trim().match(/^#?([0-9a-fA-F]{6})$/);
  return m ? ("#" + m[1].toUpperCase()) : "";
}

function hexToRgb(hex) {
  const h = sanitizeHex(hex).slice(1);
  if (!h) return { r: 74, g: 36, b: 28 };
  return { r: parseInt(h.slice(0, 2), 16), g: parseInt(h.slice(2, 4), 16), b: parseInt(h.slice(4, 6), 16) };
}

function rgbToHex(r, g, b) {
  const c = function (n) { return ("0" + clamp(Math.round(n), 0, 255).toString(16)).slice(-2); };
  return ("#" + c(r) + c(g) + c(b)).toUpperCase();
}

function mixHex(hex, other, t) {
  const a = hexToRgb(hex), b = hexToRgb(other);
  return rgbToHex(a.r + (b.r - a.r) * t, a.g + (b.g - a.g) * t, a.b + (b.b - a.b) * t);
}

function relativeLuma(hex) {
  const c = hexToRgb(hex);
  const lin = function (v) {
    v = v / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

function defaultBinderStyle() {
  return { coverPreset: "leather", coverColor: DEFAULT_COVER, coverFinish: "leather", pageStyle: "light" };
}

function normalizeBinderRecord(b) {
  const rec = Object.assign({}, b);
  const d = defaultBinderStyle();
  const preset = COVER_PRESETS.find(function (p) { return p.id === rec.coverPreset; });
  rec.coverPreset = preset ? preset.id : (sanitizeHex(rec.coverColor) ? "custom" : d.coverPreset);
  rec.coverColor = sanitizeHex(rec.coverColor) || (preset ? preset.hex : d.coverColor);
  rec.coverFinish = (rec.coverFinish === "matte" || rec.coverFinish === "carbon") ? rec.coverFinish : "leather";
  rec.pageStyle = (rec.pageStyle === "dark-gray" || rec.pageStyle === "black") ? rec.pageStyle : "light";
  if (rec.tag == null) rec.tag = rec.tag || "";
  return rec;
}

function binderLook(binder) {
  const rec = normalizeBinderRecord(binder || {});
  const color = rec.coverColor;
  const light = relativeLuma(color) > 0.4;
  return {
    preset: rec.coverPreset,
    color: color,
    finish: rec.coverFinish,
    pageStyle: rec.pageStyle,
    dark: mixHex(color, "#000000", 0.32),
    light: mixHex(color, "#FFFFFF", 0.18),
    ink: light ? "#2A241C" : "#F0D78C",
    muted: light ? "rgba(42, 36, 28, 0.72)" : "rgba(240, 215, 140, 0.78)",
    edge: light ? "rgba(42, 36, 28, 0.28)" : "rgba(212, 180, 90, 0.34)",
    lightCover: light,
  };
}

function binderLookStyle(binder) {
  const l = binderLook(binder);
  return "--cover:" + l.color + ";--cover-2:" + l.dark + ";--cover-3:" + l.light +
    ";--cover-ink:" + l.ink + ";--cover-muted:" + l.muted + ";--cover-edge:" + l.edge;
}

function binderLookAttrs(binder) {
  const l = binderLook(binder);
  return 'data-slots="' + binderSlots(binder) + '" data-cover-finish="' + l.finish + '" data-page-style="' + l.pageStyle + '" data-cover-light="' + (l.lightCover ? "1" : "0") + '" style="' + binderLookStyle(binder) + '"';
}

function csvCell(value) {
  const s = String(value ?? "");
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

function fmtDate(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  } catch (err) {
    return iso || "";
  }
}

function normalizeHeader(h) {
  return String(h || "").replace(/^\uFEFF/, "").trim().toLowerCase().replace(/[_]+/g, " ").replace(/\s+/g, " ");
}

function parseFoilValue(v) {
  const s = String(v == null ? "" : v).trim().toLowerCase();
  if (!s || s === "normal" || s === "nonfoil" || s === "non-foil" || s === "false" || s === "no" || s === "0") {
    return { foil: false, etched: false };
  }
  if (s === "etched" || s === "*e*" || s === "e") return { foil: true, etched: true };
  if (s === "foil" || s === "true" || s === "yes" || s === "1" || s === "f" || s === "*f*") {
    return { foil: true, etched: false };
  }
  return { foil: false, etched: false };
}

function slotLabel(card, binder) {
  if (card.slotIndex == null) return "Inbox";
  const c = slotCoords(card.slotIndex, binder ? binder.slotsPerPage : 9);
  const row = c.slotRow;
  const col = c.slotCol;
  return "Pocket " + (card.slotIndex + 1) + " (row " + row + ", column " + col + ")";
}

function marketPrice(c) {
  const p = c && c.prices;
  if (!p) return null;
  const raw = c.foil ? (p.usd_foil || p.usd) : (p.usd || p.usd_foil);
  const n = parseFloat(raw);
  return isFinite(n) ? n : null;
}

function binderValue(binder) {
  let paid = 0, market = 0, paidCount = 0, marketCount = 0, currency = "";
  cardsForBinder(binder.id).forEach(function (c) {
    const v = parseFloat(c.purchasePrice);
    if (isFinite(v) && v > 0) { paid += v; paidCount++; currency = currency || c.purchaseCurrency || "USD"; }
    const m = marketPrice(c);
    if (m != null) { market += m; marketCount++; }
  });
  return { paid: paid, market: market, paidCount: paidCount, marketCount: marketCount, currency: currency || "USD" };
}

function money(v, cur) {
  const sym = !cur || cur === "USD" ? "$" : cur + " ";
  return sym + v.toFixed(2);
}

function binderValueText(binder) {
  const v = binderValue(binder);
  const parts = [];
  if (v.paidCount) parts.push("Paid " + money(v.paid, v.currency));
  if (v.marketCount) parts.push("Market " + money(v.market, "USD"));
  return parts.join(" · ");
}

function pageTitle(page) {
  if (!page) return "Page";
  return page.name ? ("Page " + page.pageNumber + " · " + page.name) : ("Page " + page.pageNumber);
}

// ---------- IndexedDB ----------

let db = null;

function openDb() {
  return new Promise(function (resolve, reject) {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = function (event) {
      const d = event.target.result;
      const tx = event.target.transaction;
      if (!d.objectStoreNames.contains("binders")) d.createObjectStore("binders", { keyPath: "id" });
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
      if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv", { keyPath: "key" });
      if (event.oldVersion < 4 && d.objectStoreNames.contains("cards")) {
        const store = tx.objectStore("cards");
        store.openCursor().onsuccess = function (e) {
          const cursor = e.target.result;
          if (!cursor) return;
          cursor.update(normalizeCardRecord(cursor.value));
          cursor.continue();
        };
      }
    };
    req.onsuccess = function () { db = req.result; resolve(db); };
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

function storePutMany(name, values) {
  return new Promise(function (resolve, reject) {
    if (!values.length) return resolve();
    const tx = db.transaction(name, "readwrite");
    const store = tx.objectStore(name);
    values.forEach(function (v) { store.put(v); });
    tx.oncomplete = function () { resolve(); };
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

function normalizeCardRecord(c) {
  const rec = Object.assign({}, c);
  if (typeof rec.foil !== "boolean") rec.foil = false;
  if (rec.condition == null) rec.condition = "";
  if (rec.language == null) rec.language = "";
  if (rec.notes == null) rec.notes = "";
  if (rec.purchasePrice == null) rec.purchasePrice = "";
  if (rec.purchaseCurrency == null) rec.purchaseCurrency = "";
  if (rec.manaBoxId == null) rec.manaBoxId = "";
  if (rec.rarity == null) rec.rarity = "";
  if (typeof rec.misprint !== "boolean") rec.misprint = false;
  if (typeof rec.altered !== "boolean") rec.altered = false;
  if (typeof rec.signed !== "boolean") rec.signed = false;
  if (typeof rec.proxy !== "boolean") rec.proxy = false;
  if (!Array.isArray(rec.colors)) rec.colors = [];
  if (rec.typeLine == null) rec.typeLine = "";
  if (rec.finish == null) rec.finish = rec.foil ? "foil" : "nonfoil";
  return rec;
}

async function reloadCollection() {
  const [binders, pages, cards] = await Promise.all([
    storeGetAll("binders"),
    storeGetAll("pages"),
    storeGetAll("cards"),
  ]);
  binders.sort(function (a, b) { return a.name.localeCompare(b.name); });
  pages.sort(function (a, b) {
    if (a.binderId !== b.binderId) return String(a.binderId || "").localeCompare(String(b.binderId || ""));
    return a.pageNumber - b.pageNumber;
  });
  state.binders = binders.map(normalizeBinderRecord);
  state.pages = pages;
  const binderMap = {};
  state.binders.forEach(function (b) { binderMap[b.id] = b; });
  const nextCards = [];
  for (const c of cards) {
    const n = normalizeCardRecord(syncCardSlotCoords(c, binderMap));
    if (JSON.stringify(c) !== JSON.stringify(n)) await storePut("cards", n);
    nextCards.push(n);
  }
  state.cards = nextCards;
}

function syncCardSlotCoords(card, binderMap) {
  if (card.slotIndex == null || card.slotIndex === "") return card;
  const b = binderMap && card.binderId ? binderMap[card.binderId] : null;
  const c = slotCoords(card.slotIndex, binderSlots(b));
  if (card.slotRow === c.slotRow && card.slotCol === c.slotCol) return card;
  return Object.assign({}, card, c);
}

async function migrateRecords() {
  let changed = 0;
  // Read raw IDB records. reloadCollection already normalizes in memory, which
  // would hide missing fields and skip the write-back.
  const rawBinders = await storeGetAll("binders");
  const bindersNext = [];
  for (const b of rawBinders) {
    const n = normalizeBinderRecord(b);
    if (JSON.stringify(b) !== JSON.stringify(n)) {
      await storePut("binders", n);
      changed++;
    }
    bindersNext.push(n);
  }
  bindersNext.sort(function (a, b) { return a.name.localeCompare(b.name); });
  state.binders = bindersNext;
  const rawCards = await storeGetAll("cards");
  const binderMap = {};
  state.binders.forEach(function (b) { binderMap[b.id] = b; });
  const next = [];
  for (const c of rawCards) {
    const n = normalizeCardRecord(syncCardSlotCoords(c, binderMap));
    if (JSON.stringify(c) !== JSON.stringify(n)) {
      await storePut("cards", n);
      changed++;
    }
    next.push(n);
  }
  state.cards = next;
  return changed;
}

// ---------- Scryfall ----------

let scryfallQueue = Promise.resolve();
let lastScryfallAt = 0;

function scryfallRequest(url, options, minGap) {
  const gap = minGap == null ? SCRYFALL_GAP_MS : minGap;
  const job = scryfallQueue.then(async function () {
    const wait = gap - (Date.now() - lastScryfallAt);
    if (wait > 0) await sleep(wait);
    lastScryfallAt = Date.now();
    let res;
    try {
      res = await fetch(url, options || {});
    } catch (err) {
      throw new Error("Could not reach Scryfall. Check your internet connection.");
    }
    if (res.status === 429) {
      await sleep(800);
      lastScryfallAt = 0;
      return scryfallRequest(url, options, gap);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new Error("Scryfall returned status " + res.status);
    return res.json();
  });
  scryfallQueue = job.then(function () {}, function () {});
  return job;
}

function scryfallGet(pathOrUrl) {
  const url = pathOrUrl.indexOf("http") === 0 ? pathOrUrl : SCRYFALL + pathOrUrl;
  return scryfallRequest(url, { method: "GET" }, SCRYFALL_GAP_MS);
}

function scryfallPost(path, body) {
  return scryfallRequest(SCRYFALL + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }, SCRYFALL_COLLECTION_GAP_MS);
}

function normalizeCard(c) {
  if (!c) return null;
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
    rarity: c.rarity || "",
    prices: { usd: prices.usd || null, usd_foil: prices.usd_foil || null },
    colors: Array.isArray(c.colors) ? c.colors.slice() : (Array.isArray(face.colors) ? face.colors.slice() : []),
    colorIdentity: Array.isArray(c.color_identity) ? c.color_identity.slice() : [],
    typeLine: c.type_line || face.type_line || "",
    cmc: typeof c.cmc === "number" ? c.cmc : null,
  };
}

function defaultFoilFor(card) {
  const finishes = (card && card.finishes) || [];
  if (!finishes.length) return false;
  const hasNonfoil = finishes.indexOf("nonfoil") !== -1;
  const hasFoil = finishes.indexOf("foil") !== -1 || finishes.indexOf("etched") !== -1;
  return hasFoil && !hasNonfoil;
}

function displayPrice(card, foil) {
  if (!card || !card.prices) return null;
  const raw = foil ? card.prices.usd_foil : card.prices.usd;
  if (raw == null || raw === "") return null;
  return "$" + raw;
}

async function autocompleteNames(q) {
  if (!q || q.trim().length < 2) return [];
  const ac = await scryfallGet("/cards/autocomplete?q=" + encodeURIComponent(q.trim()));
  return (ac && ac.data) || [];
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

function identifierForDraft(d) {
  if (d.scryfallId && /^[0-9a-f-]{36}$/i.test(d.scryfallId)) return { id: d.scryfallId };
  if (d.set && d.collectorNumber) return { set: String(d.set).toLowerCase(), collector_number: String(d.collectorNumber) };
  if (d.name && d.set) return { name: d.name, set: String(d.set).toLowerCase() };
  if (d.name) return { name: d.name };
  return null;
}

function identKey(ident) {
  if (!ident) return "";
  if (ident.id) return "id:" + ident.id.toLowerCase();
  if (ident.set && ident.collector_number != null) return "cn:" + ident.set.toLowerCase() + ":" + String(ident.collector_number).toLowerCase();
  if (ident.name && ident.set) return "ns:" + ident.name.toLowerCase() + ":" + ident.set.toLowerCase();
  if (ident.name) return "n:" + ident.name.toLowerCase();
  return JSON.stringify(ident);
}

async function resolveCollection(drafts, onProgress) {
  const unique = [];
  const keyToDrafts = {};
  drafts.forEach(function (d, i) {
    const ident = identifierForDraft(d);
    d._ident = ident;
    d._i = i;
    if (!ident) {
      d._key = "none:" + i;
      return;
    }
    const key = identKey(ident);
    d._key = key;
    if (!keyToDrafts[key]) {
      keyToDrafts[key] = [];
      unique.push({ key: key, ident: ident });
    }
    keyToDrafts[key].push(d);
  });

  const resolved = {};
  const batches = [];
  for (let i = 0; i < unique.length; i += COLLECTION_BATCH) batches.push(unique.slice(i, i + COLLECTION_BATCH));
  let done = 0;
  for (const batch of batches) {
    if (onProgress) onProgress(done, unique.length, "Looking up printings…");
    const body = { identifiers: batch.map(function (b) { return b.ident; }) };
    let res = null;
    try {
      res = await scryfallPost("/cards/collection", body);
    } catch (err) {
      res = null;
    }
    const found = (res && res.data) || [];
    found.forEach(function (card) {
      const n = normalizeCard(card);
      const keys = [
        identKey({ id: card.id }),
        identKey({ set: card.set, collector_number: card.collector_number }),
        identKey({ name: (card.name || "").split(" // ")[0], set: card.set }),
        identKey({ name: (card.name || "").split(" // ")[0] }),
      ];
      keys.forEach(function (k) {
        if (k && keyToDrafts[k] && !resolved[k]) resolved[k] = n;
      });
    });
    done += batch.length;
    if (onProgress) onProgress(done, unique.length, "Looking up printings…");
  }

  function namesAgree(a, b) {
    const na = String(a || "").toLowerCase().split(" // ")[0].replace(/[^a-z0-9]+/g, " ").trim();
    const nb = String(b || "").toLowerCase().split(" // ")[0].replace(/[^a-z0-9]+/g, " ").trim();
    return !!(na && nb && (na === nb || na.indexOf(nb) !== -1 || nb.indexOf(na) !== -1));
  }

  // If a set + collector number pointed at a different card, drop that match.
  Object.keys(resolved).forEach(function (k) {
    const group = keyToDrafts[k] || [];
    const card = resolved[k];
    if (!card) return;
    const named = group.find(function (d) { return d.name; });
    if (named && named.name && !namesAgree(named.name, card.name)) delete resolved[k];
  });

  // Second pass: leftover names via name+set, then fuzzy.
  for (const d of drafts) {
    if (resolved[d._key] || !d.name) continue;
    try {
      if (d.set) {
        const bySet = await scryfallGet("/cards/named?exact=" + encodeURIComponent(d.name) + "&set=" + encodeURIComponent(String(d.set).toLowerCase()));
        if (bySet) { resolved[d._key] = normalizeCard(bySet); continue; }
      }
    } catch (err) {}
    try {
      const card = await lookupNamed(d.name, d.scryfallId ? "exact" : "fuzzy");
      if (card) resolved[d._key] = card;
    } catch (err) {}
  }

  return drafts.map(function (d) {
    return { draft: d, card: resolved[d._key] || null };
  });
}

// ---------- Import parsers ----------

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = "";
  let i = 0;
  let inQuotes = false;
  const s = String(text || "").replace(/^\uFEFF/, "");
  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i += 2; continue; }
        inQuotes = false;
        i++;
        continue;
      }
      cell += ch;
      i++;
      continue;
    }
    if (ch === '"') { inQuotes = true; i++; continue; }
    if (ch === ",") { row.push(cell); cell = ""; i++; continue; }
    if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some(function (c) { return String(c).trim() !== ""; })) rows.push(row);
      row = [];
      i++;
      continue;
    }
    cell += ch;
    i++;
  }
  if (cell.length || row.length) {
    row.push(cell);
    if (row.some(function (c) { return String(c).trim() !== ""; })) rows.push(row);
  }
  return rows;
}

function mapCsvColumns(header) {
  const map = {};
  header.forEach(function (h, i) {
    const n = normalizeHeader(h);
    if (["name", "card name", "card", "card_name"].indexOf(n) !== -1) map.name = i;
    else if (["set code", "set", "edition", "edition code", "set_code"].indexOf(n) !== -1) map.set = i;
    else if (["set name", "set_name", "edition name"].indexOf(n) !== -1) map.setName = i;
    else if (["collector number", "card number", "number", "cn", "collector_number", "card_number"].indexOf(n) !== -1) map.collectorNumber = i;
    else if (["foil", "finish"].indexOf(n) !== -1) map.foil = i;
    else if (n === "rarity") map.rarity = i;
    else if (["quantity", "qty", "count", "q"].indexOf(n) !== -1) map.quantity = i;
    else if (["manabox id", "manabox_id", "mana box id"].indexOf(n) !== -1) map.manaBoxId = i;
    else if (["scryfall id", "scryfall_id", "scryfallid"].indexOf(n) !== -1) map.scryfallId = i;
    else if (["purchase price", "purchase_price", "price paid"].indexOf(n) !== -1) map.purchasePrice = i;
    else if (["purchase price currency", "purchase currency", "purchase_price_currency", "purchase_currency", "currency"].indexOf(n) !== -1) map.purchaseCurrency = i;
    else if (n === "misprint") map.misprint = i;
    else if (n === "altered") map.altered = i;
    else if (n === "signed") map.signed = i;
    else if (n === "proxy") map.proxy = i;
    else if (n === "condition") map.condition = i;
    else if (n === "language" || n === "lang") map.language = i;
    else if (["binder name", "binder_name", "manabox binder", "manabox_binder"].indexOf(n) !== -1) map.binderName = i;
    else if (n === "binder" && map.binderName == null) map.binderName = i;
    else if (["binder type", "binder_type", "manabox binder type", "manabox_binder_type"].indexOf(n) !== -1) map.binderType = i;
    else if (["card name", "card_name"].indexOf(n) !== -1) map.name = i;
    else if (n === "added" || n === "date added") map.added = i;
    else if (n === "notes" || n === "note") map.notes = i;
    else if (["page name", "page_name", "pagename"].indexOf(n) !== -1) map.pageName = i;
    else if (["page number", "page_number", "page"].indexOf(n) !== -1 && map.pageNumber == null) map.pageNumber = i;
  });
  return map;
}

// ManaBox writes "near_mint", "lightly_played", ...; the app stores NM / LP / ...
function normalizeCondition(raw) {
  const v = String(raw || "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!v) return "";
  const map = {
    mint: "NM", near_mint: "NM", nm: "NM", m: "NM",
    excellent: "LP", lightly_played: "LP", light_played: "LP", lp: "LP", good: "LP",
    played: "MP", moderately_played: "MP", mp: "MP",
    heavily_played: "HP", hp: "HP", poor: "DMG", damaged: "DMG", dmg: "DMG",
  };
  return map[v] || String(raw).trim().toUpperCase();
}

function cell(row, index) {
  if (index == null || index < 0) return "";
  return String(row[index] == null ? "" : row[index]).trim();
}

function parseManaBoxCsv(text) {
  const rows = parseCsv(text);
  if (!rows.length) return { kind: "csv", drafts: [], error: "The file looks empty." };
  const header = rows[0];
  const map = mapCsvColumns(header);
  if (map.name == null && map.scryfallId == null) {
    return { kind: "csv", drafts: [], error: "That CSV needs a Name or Scryfall ID column." };
  }
  const drafts = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    const name = cell(row, map.name);
    const scryfallId = cell(row, map.scryfallId);
    if (!name && !scryfallId) continue;
    const foilParsed = parseFoilValue(cell(row, map.foil));
    const qty = Math.max(1, parseInt(cell(row, map.quantity) || "1", 10) || 1);
    const draft = {
      name: name,
      set: cell(row, map.set),
      setName: cell(row, map.setName),
      collectorNumber: cell(row, map.collectorNumber),
      foil: foilParsed.foil,
      etched: foilParsed.etched,
      rarity: cell(row, map.rarity),
      quantity: qty,
      manaBoxId: cell(row, map.manaBoxId),
      scryfallId: scryfallId,
      purchasePrice: cell(row, map.purchasePrice),
      purchaseCurrency: cell(row, map.purchaseCurrency),
      misprint: /^(true|yes|1)$/i.test(cell(row, map.misprint)),
      altered: /^(true|yes|1)$/i.test(cell(row, map.altered)),
      signed: /^(true|yes|1)$/i.test(cell(row, map.signed)),
      proxy: /^(true|yes|1)$/i.test(cell(row, map.proxy)),
      condition: normalizeCondition(cell(row, map.condition)),
      language: cell(row, map.language),
      binderName: cell(row, map.binderName),
      binderType: cell(row, map.binderType) || "binder",
      added: cell(row, map.added),
      notes: cell(row, map.notes),
      pageName: cell(row, map.pageName),
      sourcePageNumber: cell(row, map.pageNumber),
      line: r + 1,
    };
    drafts.push(draft);
  }
  return { kind: "csv", drafts: drafts };
}

function parseDeckLine(raw) {
  let line = String(raw || "").trim();
  if (!line) return null;
  if (line.charCodeAt(0) === 65279) line = line.slice(1).trim();
  if (line.startsWith("//") || line.startsWith("#")) return null;
  if (/^(sideboard|mainboard|maybeboard|commander|tokens|extras)\b/i.test(line.replace(/^\/\//, ""))) return null;
  let foil = false;
  let etched = false;
  if (/\*F\*/i.test(line) || /\bfoil\b/i.test(line)) foil = true;
  if (/\*E\*/i.test(line)) { etched = true; foil = true; }
  line = line.replace(/\*F\*|\*E\*/gi, "").replace(/\bfoil\b/ig, "").trim();
  let qty = 1;
  const qm = line.match(/^(\d+)\s*[xX×]?\s+(.+)$/);
  if (qm) {
    qty = Math.max(1, parseInt(qm[1], 10) || 1);
    line = qm[2].trim();
  }
  const pm = line.match(/^(.*?)\s+\(([A-Za-z0-9]{2,8})\)(?:\s+(\S+))?\s*$/);
  if (pm) {
    return { name: pm[1].trim(), set: pm[2], collectorNumber: pm[3] || "", quantity: qty, foil: foil, etched: etched };
  }
  if (!line) return null;
  return { name: line, set: "", collectorNumber: "", quantity: qty, foil: foil, etched: etched };
}

function parseTextList(text) {
  const drafts = [];
  String(text || "").split(/\r?\n/).forEach(function (raw, i) {
    const d = parseDeckLine(raw);
    if (!d) return;
    d.line = i + 1;
    d.binderName = "";
    d.binderType = "";
    drafts.push(d);
  });
  return { kind: "text", drafts: drafts };
}

function detectAndParse(text, filename) {
  const name = String(filename || "").toLowerCase();
  const trimmed = String(text || "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) return { kind: "empty", drafts: [], error: "Nothing to import." };
  if (trimmed.charAt(0) === "{" || trimmed.charAt(0) === "[") {
    try {
      const data = JSON.parse(trimmed);
      if (data && Array.isArray(data.binders) && Array.isArray(data.cards)) {
        return { kind: "backup", data: data };
      }
    } catch (err) {}
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0] || "";
  const looksCsv = name.endsWith(".csv") || (firstLine.indexOf(",") !== -1 && /name|scryfall|set code|quantity/i.test(firstLine));
  if (looksCsv) return parseManaBoxCsv(trimmed);
  return parseTextList(trimmed);
}

function expandQuantities(drafts) {
  const out = [];
  drafts.forEach(function (d) {
    const n = Math.max(1, Number(d.quantity) || 1);
    for (let i = 0; i < n; i++) {
      const copy = Object.assign({}, d);
      copy.quantity = 1;
      copy.copyIndex = i;
      out.push(copy);
    }
  });
  return out;
}


// ---------- App state ----------

const state = {
  ready: false,
  binders: [],
  pages: [],
  cards: [],
  route: { name: "binders" },
  openMenu: null,
  searchQuery: "",
  viewIndex: 0,
  highlightId: null,
  panel: null,
  confirmResolve: null,
  undo: [],
  tapMove: false,
  selectedCardId: null,
  flip: { active: false, progress: 0, direction: 1, animating: false },
  trayOpen: false,
  importPreview: null,
  theme: "dark",
  pageEdit: null,
  trayFilter: loadTrayFilter(),
  trayLimit: 200,
  lastImport: null,
};

function binderById(id) { return state.binders.find(function (b) { return b.id === id; }) || null; }
function pageById(id) { return state.pages.find(function (p) { return p.id === id; }) || null; }
function cardById(id) { return state.cards.find(function (c) { return c.id === id; }) || null; }
function pagesFor(binderId) { return state.pages.filter(function (p) { return p.binderId === binderId; }); }
function cardsForBinder(binderId) { return state.cards.filter(function (c) { return c.binderId === binderId && !c.empty; }); }
function cardsForPage(pageId) { return state.cards.filter(function (c) { return c.pageId === pageId && !c.empty; }); }
function trayCards() { return state.cards.filter(function (c) { return !c.empty && !c.binderId; }); }
function liveCards() { return state.cards.filter(function (c) { return !c.empty && c.name; }); }

function pageByNumber(binderId, n) {
  return pagesFor(binderId).find(function (p) { return p.pageNumber === n; }) || null;
}

function maxPageNumber(binder) {
  const nums = pagesFor(binder.id).map(function (p) { return p.pageNumber; });
  const fromCards = cardsForBinder(binder.id).map(function (c) { return c.pageNumber || 0; });
  return Math.max(1, 0, ...(nums.length ? nums : [0]), ...(fromCards.length ? fromCards : [0]));
}

function binderMode() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  if (w >= 800 && (w > h || w >= 1100)) return "spread";
  return "single";
}

// Every page of the physical binder is reachable, including empty ones.
function totalPages(binder) {
  return Math.max(maxPageNumber(binder), expectedPages(binder));
}

function viewCount(binder, mode) {
  const n = totalPages(binder);
  if (mode === "single") return n + 1; // 0 = cover
  return 1 + Math.ceil(Math.max(0, n - 1) / 2);
}

function spreadFor(binder, viewIndex, mode) {
  if (mode === "single") {
    if (viewIndex <= 0) return { left: "cover", right: null, label: "Cover" };
    return { left: null, right: viewIndex, label: "Page " + viewIndex };
  }
  const n = totalPages(binder);
  if (viewIndex <= 0) return { left: "cover", right: 1, label: "Cover · Page 1" };
  const first = viewIndex * 2;
  const second = first + 1;
  if (second > n) return { left: first, right: null, label: "Page " + first };
  return { left: first, right: second, label: "Pages " + first + "–" + second };
}

function viewIndexForPage(binder, pageNumber, mode) {
  if (!pageNumber || pageNumber < 1) return 0;
  if (mode === "single") return pageNumber;
  if (pageNumber === 1) return 0;
  return Math.ceil((pageNumber - 1) / 2);
}

function parseHash() {
  const raw = (location.hash || "#/binders").replace(/^#/, "");
  const partsAndQuery = raw.split("?");
  const parts = (partsAndQuery[0] || "").split("/").filter(Boolean);
  const params = new URLSearchParams(partsAndQuery[1] || "");
  if (parts[0] === "binder" && parts[1]) {
    return { name: "binder", id: parts[1], v: Number(params.get("v") || 0) };
  }
  if (parts[0] === "search") return { name: "search", q: params.get("q") || "" };
  if (parts[0] === "inbox") return { name: "inbox" };
  if (parts[0] === "backup") return { name: "backup" };
  if (parts[0] === "scan") return { name: "scan" };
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

// ---------- Render shell ----------

function render() {
  const app = $("#app");
  if (!app) return;
  const route = state.route;
  app.classList.toggle("is-reader", route.name === "binder");
  $$(".top-nav a, .tab-bar a").forEach(function (a) {
    const nav = a.getAttribute("data-nav");
    const on = (nav === "binders" && (route.name === "binders" || route.name === "binder"))
      || (nav === route.name);
    a.classList.toggle("is-active", on);
  });
  if (route.name === "binder") renderReader(app, route.id);
  else if (route.name === "search") renderSearch(app);
  else if (route.name === "inbox") renderInbox(app);
  else if (route.name === "backup") renderBackup(app);
  else if (route.name === "scan") renderScan(app);
  else renderBinders(app);
  if (state.panel) renderPanel();
  updateTrayCount();
}

function renderBinders(app) {
  const trayCount = trayCards().length;
  const cards = state.binders.map(function (binder) {
    const count = cardsForBinder(binder.id).length;
    const pages = totalPages(binder);
    const cap = binder.capacity || 360;
    const pct = Math.min(100, Math.round((count / cap) * 100));
    return (
      '<a class="binder-card" href="#/binder/' + binder.id + '">' +
        '<div class="binder-mini" aria-hidden="true" ' + binderLookAttrs(binder) + '><span>' + escapeHtml(binder.name) + "</span></div>" +
        "<div>" +
          '<div class="card-menu">' +
            '<button type="button" class="icon-btn" data-action="binder-menu" data-id="' + binder.id + '" aria-label="Binder options">⋯</button>' +
            (state.openMenu === binder.id ? binderMenu(binder) : "") +
          "</div>" +
          "<h2>" + escapeHtml(binder.name) + (binder.tag === "deck" ? ' <span class="tag-chip">Deck</span>' : "") + "</h2>" +
          '<p class="binder-meta">' + (binder.slotsPerPage || 9) + " pockets · " +
            pages + " page" + (pages === 1 ? "" : "s") + " · " + cap + "-card binder</p>" +
          '<div class="meter"><div class="meter-track"><div class="meter-fill' + (count > cap ? " is-over" : "") + '" style="width:' + pct + '%"></div></div>' +
            "<span>" + count + " / " + cap + "</span></div>" +
          (binderValueText(binder) ? '<p class="binder-meta binder-value">' + escapeHtml(binderValueText(binder)) + "</p>" : "") +
        "</div>" +
      "</a>"
    );
  }).join("");

  app.innerHTML =
    '<div class="view-head"><div>' +
      "<h1>Your binders</h1>" +
      '<p class="lede">Flip through a virtual zip binder that matches the one on the shelf. Import a ManaBox list, then drag the cards into the pockets.</p>' +
    "</div>" +
    '<div class="row">' +
      '<button type="button" class="btn btn-primary" data-action="import-open">Import cards</button>' +
      '<button type="button" class="btn" data-action="new-binder">New binder</button>' +
    "</div></div>" +
    (trayCount
      ? '<a class="inbox-strip" href="#/inbox"><div><strong>' + trayCount + " card" + (trayCount === 1 ? "" : "s") + " waiting in the inbox</strong>" +
        '<div class="muted">Drag them into a pocket whenever you are ready.</div></div><span class="btn">Open inbox</span></a>'
      : "") +
    (state.binders.length ? '<div class="binder-list">' + cards + "</div>" : emptyBinders());
}

function binderMenu(binder) {
  return (
    '<div class="menu-pop" role="menu">' +
      '<button type="button" class="menu-item" data-action="rename-binder" data-id="' + binder.id + '">Rename</button>' +
      '<button type="button" class="menu-item" data-action="customize-binder" data-id="' + binder.id + '">Customize binder</button>' +
      '<button type="button" class="menu-item" data-action="import-open" data-binder="' + binder.id + '">Import into this binder</button>' +
      '<button type="button" class="menu-item danger" data-action="delete-binder" data-id="' + binder.id + '">Delete</button>' +
    "</div>"
  );
}

function emptyBinders() {
  return (
    '<div class="empty-state">' +
      "<h2>No binders yet</h2>" +
      "<p>Create a Vault X style binder — 360 or 480 cards, with 9 or 12 pockets on each page — then import a ManaBox CSV or a pasted list.</p>" +
      '<div class="row" style="justify-content:center">' +
        '<button type="button" class="btn btn-primary" data-action="import-open">Import from ManaBox</button>' +
        '<button type="button" class="btn" data-action="new-binder">Create a binder</button>' +
      "</div>" +
    "</div>"
  );
}

function renderInbox(app) {
  const cards = trayCards();
  app.innerHTML =
    '<div class="view-head"><div><h1>Inbox</h1>' +
      '<p class="lede">Cards that are not in a pocket yet. Open a binder and drag them onto a page, or import straight into a binder from the start.</p></div>' +
      '<button type="button" class="btn btn-primary" data-action="import-open">Import cards</button></div>' +
    (cards.length
      ? trayFilterHtml() + '<div class="tray-list" id="tray-list" data-tray="1">' + trayListHtml() + "</div>" +
        '<p class="hint">Long-press on a phone to pick a card up, then drop it on a pocket after you open a binder. Or use “tap to move” there.</p>'
      : '<div class="empty-state"><h2>The inbox is empty</h2><p>Imported cards land here if you do not choose a binder, and whenever a binder runs out of room.</p></div>');
}

// ---------- Inbox search and filters ----------

const TRAY_FILTER_KEY = "mtg-binder-tray-filter";
const COLOR_LABELS = { W: "White", U: "Blue", B: "Black", R: "Red", G: "Green", C: "Colorless", M: "Multicolor" };
const TYPE_OPTIONS = ["Creature", "Instant", "Sorcery", "Artifact", "Enchantment", "Planeswalker", "Land", "Battle"];
const RARITY_ORDER = { common: 0, uncommon: 1, rare: 2, mythic: 3, special: 4, bonus: 5 };

function defaultTrayFilter() { return { q: "", color: "", type: "", foil: "", rarity: "", set: "", sort: "name" }; }

function loadTrayFilter() {
  try {
    const raw = sessionStorage.getItem(TRAY_FILTER_KEY);
    if (raw) return Object.assign(defaultTrayFilter(), JSON.parse(raw));
  } catch (err) {}
  return defaultTrayFilter();
}

function saveTrayFilter() {
  try { sessionStorage.setItem(TRAY_FILTER_KEY, JSON.stringify(state.trayFilter)); } catch (err) {}
}

// Lowercase, strip accents and punctuation so "seance", "Séance" and "SÉANCE" all match.
function foldText(v) {
  return String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const foldCache = new Map();
function cardSearchText(c) {
  const key = c.id + "|" + c.name + "|" + c.set;
  let v = foldCache.get(key);
  if (v == null) {
    v = " " + foldText(c.name) + " | " + foldText(c.set) + " | " + foldText(c.setName) + " | " + foldText(c.typeLine) + " ";
    foldCache.set(key, v);
  }
  return v;
}

function cardColorCode(c) {
  const cols = (c.colors && c.colors.length ? c.colors : []);
  if (cols.length > 1) return "M";
  if (cols.length === 1) return cols[0];
  if (/\bland\b/i.test(c.typeLine || "")) return "L";
  return c.typeLine ? "C" : "";
}

function trayFilterActive(f) {
  return !!(f.q || f.color || f.type || f.foil || f.rarity || f.set);
}

function filteredTray() {
  const f = state.trayFilter;
  const words = foldText(f.q).split(" ").filter(Boolean);
  const all = trayCards();
  let list = all.filter(function (c) {
    if (words.length) {
      const hay = cardSearchText(c);
      for (let i = 0; i < words.length; i++) if (hay.indexOf(words[i]) === -1) return false;
    }
    if (f.foil === "foil" && !c.foil) return false;
    if (f.foil === "nonfoil" && c.foil) return false;
    if (f.rarity && String(c.rarity || "").toLowerCase() !== f.rarity) return false;
    if (f.set && String(c.set || "").toUpperCase() !== f.set) return false;
    if (f.type && (c.typeLine || "").toLowerCase().indexOf(f.type.toLowerCase()) === -1) return false;
    if (f.color) {
      const code = cardColorCode(c);
      if (f.color === "M") { if (code !== "M") return false; }
      else if (f.color === "C") { if (code !== "C" && code !== "L") return false; }
      else if ((c.colors || []).indexOf(f.color) === -1) return false;
    }
    return true;
  });
  const sort = f.sort || "name";
  const byName = function (a, b) { return String(a.name).localeCompare(String(b.name)); };
  const cmp = {
    name: byName,
    set: function (a, b) { return String(a.set).localeCompare(String(b.set)) || String(a.collectorNumber).localeCompare(String(b.collectorNumber), undefined, { numeric: true }) || byName(a, b); },
    rarity: function (a, b) { return ((RARITY_ORDER[b.rarity] || 0) - (RARITY_ORDER[a.rarity] || 0)) || byName(a, b); },
    color: function (a, b) { return "WUBRGMCL".indexOf(cardColorCode(a) || "Z") - "WUBRGMCL".indexOf(cardColorCode(b) || "Z") || byName(a, b); },
    price: function (a, b) { return (marketPrice(b) || 0) - (marketPrice(a) || 0) || byName(a, b); },
    added: function (a, b) { return String(b.dateAdded || "").localeCompare(String(a.dateAdded || "")) || byName(a, b); },
  }[sort] || byName;
  list.sort(cmp);
  return { list: list, total: all.length };
}

function trayFilterHtml() {
  const f = state.trayFilter;
  const tray = trayCards();
  const sets = {};
  tray.forEach(function (c) { if (c.set) sets[c.set] = c.setName || c.set; });
  const setOpts = Object.keys(sets).sort().map(function (code) {
    return '<option value="' + escapeHtml(code) + '"' + (f.set === code ? " selected" : "") + ">" + escapeHtml(code + " · " + sets[code]) + "</option>";
  }).join("");
  const sel = function (key, label, opts) {
    return '<label class="tf-select"><span class="sr-only">' + label + '</span><select data-role="tray-filter" data-key="' + key + '" aria-label="' + label + '">' + opts + "</select></label>";
  };
  const o = function (v, label, cur) { return '<option value="' + v + '"' + (cur === v ? " selected" : "") + ">" + label + "</option>"; };
  const chips = ["W", "U", "B", "R", "G", "C", "M"].map(function (k) {
    return '<button type="button" class="tf-chip mana-' + k + (f.color === k ? " is-on" : "") + '" data-action="tray-color" data-color="' + k + '" aria-pressed="' + (f.color === k) + '" title="' + COLOR_LABELS[k] + '">' + k + "</button>";
  }).join("");
  return (
    '<div class="tray-filter" id="tray-filter">' +
      '<div class="tf-row">' +
        '<div class="tf-search"><input type="search" id="tray-q" data-role="tray-q" placeholder="Search inbox: name, set code or set name" value="' + escapeHtml(f.q || "") + '" autocomplete="off" spellcheck="false" enterkeyhint="search" aria-label="Search the inbox"></div>' +
        '<span class="tf-count" id="tray-count" aria-live="polite"></span>' +
        '<button type="button" class="btn btn-ghost tf-clear" data-action="tray-clear"' + (trayFilterActive(f) ? "" : " hidden") + ">Clear</button>" +
      "</div>" +
      '<div class="tf-row tf-quick">' +
        '<div class="tf-chips" role="group" aria-label="Color">' + chips + "</div>" +
        sel("type", "Type", o("", "Any type", f.type) + TYPE_OPTIONS.map(function (t) { return o(t, t, f.type); }).join("")) +
        sel("foil", "Finish", o("", "Foil or not", f.foil) + o("foil", "Foil only", f.foil) + o("nonfoil", "Non-foil only", f.foil)) +
        sel("rarity", "Rarity", o("", "Any rarity", f.rarity) + ["common", "uncommon", "rare", "mythic", "special"].map(function (r) { return o(r, r.charAt(0).toUpperCase() + r.slice(1), f.rarity); }).join("")) +
        sel("set", "Set", o("", "Any set", f.set) + setOpts) +
        sel("sort", "Sort", o("name", "Sort: name", f.sort) + o("set", "Sort: set", f.sort) + o("rarity", "Sort: rarity", f.sort) + o("color", "Sort: color", f.sort) + o("price", "Sort: price", f.sort) + o("added", "Sort: newest", f.sort)) +
      "</div>" +
    "</div>"
  );
}

function trayListHtml() {
  const r = filteredTray();
  const shown = r.list.slice(0, state.trayLimit);
  state.trayShown = { count: r.list.length, total: r.total };
  let html = shown.map(trayCardHtml).join("");
  if (!r.list.length) html = '<p class="hint tf-empty">No inbox cards match. <button type="button" class="btn btn-ghost" data-action="tray-clear">Clear filters</button></p>';
  if (r.list.length > shown.length) html += '<button type="button" class="btn tf-more" data-action="tray-more">Show ' + Math.min(200, r.list.length - shown.length) + " more (" + (r.list.length - shown.length) + " left)</button>";
  return html;
}

function updateTrayCount() {
  const el = $("#tray-count");
  const info = state.trayShown || { count: 0, total: 0 };
  if (el) el.textContent = trayFilterActive(state.trayFilter) ? info.count + " of " + info.total : info.total + " card" + (info.total === 1 ? "" : "s");
  const clear = document.querySelector('#tray-filter [data-action="tray-clear"]');
  if (clear) clear.hidden = !trayFilterActive(state.trayFilter);
}

// Update only the list so the search box keeps focus while typing.
function updateTrayList() {
  const list = $("#tray-list");
  if (!list) { render(); return; }
  list.innerHTML = trayListHtml();
  updateTrayCount();
  $$("#tray-filter .tf-chip").forEach(function (b) {
    const on = b.getAttribute("data-color") === state.trayFilter.color;
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
  });
}

function trayCardHtml(card) {
  return (
    '<div class="tray-card' + (card.foil ? " is-foil" : "") + (state.selectedCardId === card.id ? " is-selected" : "") +
      '" data-card="' + card.id + '" data-from="tray" title="' + escapeHtml(card.name + (card.set ? " (" + card.set + ")" : "")) + '">' +
      (card.imageSmall || card.imageUrl
        ? '<img src="' + escapeHtml(card.imageSmall || card.imageUrl) + '" alt="' + escapeHtml(card.name) + '" loading="lazy">'
        : "") +
      (card.foil ? '<span class="foil-badge">Foil</span>' : "") +
    "</div>"
  );
}

// ---------- Virtual binder reader ----------

function renderReader(app, id) {
  const binder = binderById(id);
  if (!binder) {
    app.innerHTML = '<p class="lede">That binder was not found.</p><p><a href="#/binders">Back to binders</a></p>';
    return;
  }
  const mode = binderMode();
  const total = viewCount(binder, mode);
  if (state.viewIndex > total - 1) state.viewIndex = Math.max(0, total - 1);
  if (state.viewIndex < 0) state.viewIndex = 0;
  const spread = spreadFor(binder, state.viewIndex, mode);
  const tray = trayCards();
  const showTray = state.trayOpen || !!state.drag;

  app.innerHTML =
    '<div class="reader">' +
      '<div class="reader-bar">' +
        '<a class="btn btn-ghost" href="#/binders" aria-label="Back to binders">←</a>' +
        "<h1>" + escapeHtml(binder.name) + (binder.tag === "deck" ? ' <span class="tag-chip">Deck</span>' : "") + "</h1>" +
        '<span class="page-indicator">' + escapeHtml(spread.label) + " of " + totalPages(binder) + " pages</span>" +
        (binderValueText(binder) ? '<span class="page-indicator value-chip" title="Purchase price total · market value (Scryfall)">' + escapeHtml(binderValueText(binder)) + "</span>" : "") +
        '<button type="button" class="icon-btn" data-action="undo" ' + (state.undo.length ? "" : "disabled") + ' aria-label="Undo last move" title="Undo">↺</button>' +
        '<button type="button" class="icon-btn' + (state.tapMove ? " is-on" : "") + '" data-action="toggle-tap-move" aria-label="Tap to move cards" title="Tap to move">' + (state.tapMove ? "Tap" : "Drag") + "</button>" +
        '<button type="button" class="icon-btn' + (state.trayOpen ? " is-on" : "") + '" data-action="toggle-tray" aria-label="Inbox tray">Inbox' + (tray.length ? " " + tray.length : "") + "</button>" +
        '<button type="button" class="icon-btn" data-action="reader-menu" data-id="' + binder.id + '" aria-label="More">⋯</button>' +
        (state.openMenu === "reader-" + binder.id ? readerMenu(binder) : "") +
      "</div>" +
      '<div class="binder-stage" id="binder-stage">' +
        '<button type="button" class="flip-nav is-prev" data-action="flip-back" ' + (state.viewIndex <= 0 ? "disabled" : "") + ' aria-label="Previous page" title="Previous page (←)"><span aria-hidden="true">‹</span></button>' +
        bookHtml(binder, spread, mode) +
        '<button type="button" class="flip-nav is-next" data-action="flip-forward" ' + (state.viewIndex >= total - 1 ? "disabled" : "") + ' aria-label="Next page" title="Next page (→)"><span aria-hidden="true">›</span></button>' +
      "</div>" +
      (state.trayOpen
        ? '<div class="tray-dock" data-tray="1"><h2>Inbox — drag onto a pocket</h2>' +
          (tray.length ? trayFilterHtml() + '<div class="tray-list" id="tray-list">' + trayListHtml() + "</div>" : '<p class="hint">The inbox is empty.</p>') +
          "</div>"
        : "") +
    "</div>";

  if (state.flip.active) applyFlipTransform();
  if (state.highlightId) {
    const el = document.querySelector('[data-card="' + state.highlightId + '"]');
    const pocket = el && el.closest(".pocket");
    if (pocket) pocket.classList.add("is-highlight");
  }
}

function readerMenu(binder) {
  return (
    '<div class="menu-pop" role="menu" style="position:absolute;right:12px;top:52px">' +
      '<button type="button" class="menu-item" data-action="rename-binder" data-id="' + binder.id + '">Rename binder</button>' +
      '<button type="button" class="menu-item" data-action="customize-binder" data-id="' + binder.id + '">Customize binder</button>' +
      '<button type="button" class="menu-item" data-action="add-page" data-binder="' + binder.id + '">Add a named page</button>' +
      '<button type="button" class="menu-item" data-action="import-open" data-binder="' + binder.id + '">Import into this binder</button>' +
      '<button type="button" class="menu-item" data-action="rename-page-here">Rename this page</button>' +
    "</div>"
  );
}

function bookHtml(binder, spread, mode) {
  const isSpread = mode === "spread";
  const left = pagePaneHtml(binder, spread.left, "page-left", isSpread);
  const right = pagePaneHtml(binder, spread.right, "page-right", isSpread);
  const underRightN = nextRightPage(binder, spread, mode);
  const underLeftN = prevLeftPage(binder, spread, mode);
  return (
    '<div class="book' + (isSpread ? " is-spread" : "") + '" id="book" data-mode="' + mode + '" ' + binderLookAttrs(binder) + '>' +
      '<div class="book-shadow"></div>' +
      (isSpread
        ? (state.flip.active && state.flip.direction === -1 ? pagePaneHtml(binder, underLeftN, "page-left is-under", true) : "") +
          left + right +
          (state.flip.active && state.flip.direction === 1 ? pagePaneHtml(binder, underRightN, "page-right is-under", true) : "")
        : (state.flip.active ? pagePaneHtml(binder, state.flip.direction === 1 ? spread.right + 1 : (spread.right || spread.left) - 1, "page-right is-under", false) : "") +
          (spread.left === "cover" ? left : right)
      ) +
      flipLeafHtml(binder, spread, mode) +
      curlHitsHtml(spread, mode) +
    "</div>"
  );
}

function nextRightPage(binder, spread, mode) {
  if (mode === "single") return (spread.right || 0) + 1;
  if (spread.left === "cover") return 3;
  return (spread.right || 0) + 2;
}

function prevLeftPage(binder, spread, mode) {
  if (mode === "single") return Math.max(0, (spread.right || 1) - 1);
  if (spread.left === "cover") return "cover";
  if (spread.left === 2) return "cover";
  return (spread.left || 2) - 2;
}

function pagePaneHtml(binder, which, extraClass, isSpread) {
  if (which == null || which === 0) {
    if (isSpread && String(extraClass).indexOf("right") !== -1) {
      return '<div class="page ' + extraClass + ' is-endpaper" data-side="right"><div class="page-face page-endpaper"></div></div>';
    }
    return "";
  }
  const side = extraClass.indexOf("left") !== -1 ? "left" : "right";
  if (which === "cover" || which === 0) {
    return '<div class="page ' + extraClass + '" data-side="' + side + '"><div class="page-face">' + coverHtml(binder) + "</div></div>";
  }
  const n = Number(which);
  if (!n || n < 1) return '<div class="page ' + extraClass + '"></div>';
  const page = pageByNumber(binder.id, n) || { id: "virtual-" + n, binderId: binder.id, pageNumber: n, name: "", virtual: true };
  const layout = layoutFor(binder.slotsPerPage);
  const saved = page.id && !page.virtual ? cardsForPage(page.id) : cardsForBinder(binder.id).filter(function (c) { return c.pageNumber === n; });
  const byIndex = {};
  saved.forEach(function (c) { byIndex[c.slotIndex] = c; });
  const total = layout.rows * layout.cols;
  let cells = "";
  for (let i = 0; i < total; i++) {
    const card = byIndex[i];
    const hl = card && state.highlightId === card.id ? " is-highlight" : "";
    const sel = card && state.selectedCardId === card.id ? " is-selected" : "";
    cells += '<div class="pocket' + hl + sel + '" data-pocket="' + i + '" data-page-number="' + n + '" data-page-id="' + (page.virtual ? "" : page.id) + '">';
    cells += '<span class="pocket-index">' + (i + 1) + "</span>";
    if (card) cells += pocketCardHtml(card);
    cells += "</div>";
  }
  return (
    '<div class="page ' + extraClass + '" data-side="' + side + '" data-page-number="' + n + '">' +
      '<div class="page-face">' +
        pageHeaderHtml(binder, page, n, extraClass.indexOf("under") === -1) +
        '<div class="pocket-grid" style="grid-template-columns:repeat(' + layout.cols + ',1fr);grid-template-rows:repeat(' + layout.rows + ',1fr)">' + cells + '</div>' +
      "</div>" +
    "</div>"
  );
}

// Page header: "Page 12 · Name". Tap the title to rename it in place.
function pageHeaderHtml(binder, page, n, interactive) {
  const editing = interactive && state.pageEdit && state.pageEdit.binderId === binder.id && state.pageEdit.pageNumber === n;
  const name = page.name || "";
  let title;
  if (editing) {
    title = '<span class="page-title-edit"><span class="page-num">Page ' + n + ' ·</span>' +
      '<input class="page-name-input" data-role="page-name" data-page-number="' + n + '" maxlength="120" ' +
      'value="' + escapeHtml(state.pageEdit.value) + '" placeholder="Name this page" aria-label="Name for page ' + n + '" ' +
      'enterkeyhint="done" autocomplete="off"></span>';
  } else if (interactive) {
    title = '<button type="button" class="page-title" data-action="edit-page-name" data-page-number="' + n + '" ' +
      'title="Tap to name this page" aria-label="Page ' + n + (name ? ", " + escapeHtml(name) : "") + '. Tap to rename.">' +
      '<span class="page-num">Page ' + n + "</span>" +
      (name ? '<span class="page-sep"> · </span><span class="page-name">' + escapeHtml(name) + "</span>"
            : '<span class="page-name is-empty"> · add a name</span>') +
      "</button>";
  } else {
    title = "<strong>" + escapeHtml(pageTitle(page)) + "</strong>";
  }
  const menuKey = "page-" + n;
  const menu = interactive
    ? '<span class="page-menu-wrap"><button type="button" class="page-menu-btn" data-action="page-menu" data-page-number="' + n + '" aria-label="Page ' + n + ' options">⋯</button>' +
      (state.openMenu === menuKey
        ? '<div class="menu-pop" role="menu"><button type="button" class="menu-item" data-action="edit-page-name" data-page-number="' + n + '">Rename page</button>' +
          (name ? '<button type="button" class="menu-item" data-action="clear-page-name" data-page-number="' + n + '">Remove name</button>' : "") +
          "</div>"
        : "") + "</span>"
    : "";
  return '<div class="page-header" data-page-header="' + n + '">' + title + '<span class="page-header-right"><span class="page-binder">' + escapeHtml(binder.name) + "</span>" + menu + "</span></div>";
}

async function savePageName(binderId, n, value) {
  const name = String(value || "").trim().slice(0, 120);
  const page = pageByNumber(binderId, n) || await ensurePage(binderId, n);
  page.name = name;
  await storePut("pages", page);
  const related = state.cards.filter(function (c) { return c.pageId === page.id; });
  related.forEach(function (c) { c.pageName = name; });
  await storePutMany("cards", related);
  await reloadCollection();
  return page;
}

function startPageEdit(n) {
  const binder = binderById(state.route.id);
  if (!binder) return;
  const page = pageByNumber(binder.id, n);
  state.openMenu = null;
  state.pageEdit = { binderId: binder.id, pageNumber: n, value: page ? (page.name || "") : "" };
  render();
  const input = document.querySelector('.page-name-input[data-page-number="' + n + '"]');
  if (input) { input.focus(); input.select(); }
}

async function commitPageEdit() {
  const e = state.pageEdit;
  if (!e || e.saving) return;
  e.saving = true;
  const input = document.querySelector('.page-name-input[data-page-number="' + e.pageNumber + '"]');
  const value = input ? input.value : e.value;
  await savePageName(e.binderId, e.pageNumber, value);
  state.pageEdit = null;
  render();
  toast(String(value).trim() ? "Page " + e.pageNumber + " named." : "Page " + e.pageNumber + " name removed.");
}

function cancelPageEdit() {
  if (!state.pageEdit) return;
  state.pageEdit = null;
  render();
}

function pocketCardHtml(card) {
  return (
    '<div class="pocket-card' + (card.foil ? " is-foil" : "") + '" data-card="' + card.id + '" data-from="pocket" title="' + escapeHtml(card.name || "") + '">' +
      (card.imageSmall || card.imageUrl
        ? '<img src="' + escapeHtml(card.imageSmall || card.imageUrl) + '" alt="' + escapeHtml(card.name || "") + '" loading="eager" draggable="false">'
        : '<span style="color:#fff;font-size:10px;padding:6px;display:block">' + escapeHtml(card.name || "") + "</span>") +
      (card.foil ? '<span class="foil-badge">Foil</span>' : "") +
    "</div>"
  );
}

function coverHtml(binder) {
  const count = cardsForBinder(binder.id).length;
  return (
    '<div class="cover">' +
      '<p>Zip binder</p>' +
      "<h2>" + escapeHtml(binder.name) + "</h2>" +
      '<div class="cover-rule"></div>' +
      "<p>" + (binder.slotsPerPage || 9) + " pockets · " + (binder.capacity || 360) + " cards</p>" +
      "<p style='margin-top:8px;letter-spacing:0.04em'>" + count + " catalogued</p>" +
    "</div>"
  );
}

function curlHitsHtml(spread, mode) {
  const binder = binderById(state.route.id);
  const total = binder ? viewCount(binder, mode) : 1;
  const canForward = state.viewIndex < total - 1;
  const canBack = state.viewIndex > 0;
  let html = "";
  if (spread.right || (mode === "single" && spread.left !== "cover") || spread.left === "cover") {
    html += '<div class="curl-hit is-br" data-action="curl-start" data-dir="1" aria-label="Turn the page forward"><span class="curl-hint is-br"></span></div>';
    html += '<div class="curl-hit is-tr" data-action="curl-start" data-dir="1" aria-label="Turn the page forward"></div>';
  }
  if (canBack) {
    html += '<div class="curl-hit is-bl" data-action="curl-start" data-dir="-1" aria-label="Turn the page back"><span class="curl-hint is-bl"></span></div>';
    html += '<div class="curl-hit is-tl" data-action="curl-start" data-dir="-1" aria-label="Turn the page back"></div>';
  }
  return html;
}

function flipLeafHtml(binder, spread, mode) {
  if (!state.flip.active && !state.flip.animating) return "";
  const dir = state.flip.direction;
  const cls = dir === 1 ? "is-forward" : "is-back";
  let frontWhich;
  let backWhich;
  if (mode === "single") {
    frontWhich = spread.left === "cover" ? "cover" : spread.right;
    backWhich = "backer";
  } else if (dir === 1) {
    frontWhich = spread.right;
    backWhich = spread.left === "cover" ? 2 : (spread.right + 1);
  } else {
    frontWhich = spread.left;
    backWhich = spread.left === 2 || spread.left === "cover" ? "cover" : (spread.left - 1);
  }
  return (
    '<div class="flip-leaf ' + cls + '" id="flip-leaf">' +
      '<div class="flip-face is-front">' + pageInner(binder, frontWhich) + "</div>" +
      '<div class="flip-face is-back">' + (backWhich === "backer" ? paperBack() : pageInner(binder, backWhich)) + "</div>" +
      '<div class="flip-shade"></div>' +
    "</div>"
  );
}

function paperBack() {
  return '<div class="page-face page-endpaper"></div>';
}

function pageInner(binder, which) {
  if (which === "cover") return coverHtml(binder);
  if (which == null || which === "backer") return paperBack();
  // Reuse pane inner only
  const html = pagePaneHtml(binder, which, "page-right", false);
  const wrap = document.createElement("div");
  wrap.innerHTML = html;
  const face = wrap.querySelector(".page-face");
  return face ? face.outerHTML : html;
}

function applyFlipTransform() {
  const leaf = $("#flip-leaf");
  if (!leaf) return;
  const p = clamp(state.flip.progress, 0, 1);
  const dir = state.flip.direction;
  const angle = p * 180;
  leaf.style.transform = dir === 1 ? "rotateY(" + (-angle) + "deg)" : "rotateY(" + angle + "deg)";
  const shade = leaf.querySelector(".flip-shade");
  if (shade) {
    const intensity = Math.sin(p * Math.PI);
    const darkPage = (leaf.closest("[data-page-style]") || leaf).getAttribute("data-page-style");
    const isDark = darkPage === "dark-gray" || darkPage === "black";
    const a = isDark ? ("rgba(255,255,255," + (0.22 * intensity) + ")") : ("rgba(0,0,0," + (0.5 * intensity) + ")");
    const b = isDark ? ("rgba(0,0,0," + (0.55 * intensity) + ")") : ("rgba(0,0,0," + (0.12 * intensity) + ")");
    shade.style.mixBlendMode = isDark ? "soft-light" : "multiply";
    shade.style.background = "linear-gradient(to " + (dir === 1 ? "left" : "right") + ", " + a + ", " + b + " 55%, transparent 80%)";
  }
}

function beginFlip(direction) {
  const binder = binderById(state.route.id);
  if (!binder) return false;
  const mode = binderMode();
  const total = viewCount(binder, mode);
  const next = state.viewIndex + direction;
  if (next < 0 || next > total - 1) return false;
  state.flip = { active: true, progress: 0, direction: direction, animating: false };
  renderReader($("#app"), binder.id);
  applyFlipTransform();
  return true;
}

function finishFlip(commit) {
  const binder = binderById(state.route.id);
  if (!binder) {
    state.flip = { active: false, progress: 0, direction: 1, animating: false };
    return;
  }
  if (commit) state.viewIndex += state.flip.direction;
  state.flip = { active: false, progress: 0, direction: 1, animating: false };
  const hash = "#/binder/" + binder.id + (state.viewIndex ? "?v=" + state.viewIndex : "");
  if (location.hash !== hash) history.replaceState(null, "", hash);
  state.route = parseHash();
  render();
}

function animateFlipTo(target, thenCommit) {
  if (prefersReducedMotion()) {
    if (thenCommit && target >= 1) finishFlip(true);
    else finishFlip(false);
    return;
  }
  state.flip.animating = true;
  const start = state.flip.progress;
  const t0 = performance.now();
  const dur = 280;
  function frame(now) {
    const t = clamp((now - t0) / dur, 0, 1);
    const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    state.flip.progress = start + (target - start) * eased;
    applyFlipTransform();
    if (t < 1) requestAnimationFrame(frame);
    else {
      state.flip.animating = false;
      if (thenCommit && target >= 1) finishFlip(true);
      else finishFlip(false);
    }
  }
  requestAnimationFrame(frame);
}

function flipBy(direction) {
  if (state.flip.active || state.flip.animating) return;
  if (state.pageEdit) { state.pageEdit = null; }
  if (prefersReducedMotion()) {
    const binder = binderById(state.route.id);
    if (!binder) return;
    const total = viewCount(binder, binderMode());
    const next = state.viewIndex + direction;
    if (next < 0 || next > total - 1) return;
    state.viewIndex = next;
    const hash = "#/binder/" + binder.id + (state.viewIndex ? "?v=" + state.viewIndex : "");
    history.replaceState(null, "", hash);
    state.route = parseHash();
    render();
    return;
  }
  if (!beginFlip(direction)) return;
  animateFlipTo(1, true);
}

function setFlipProgress(progress, direction) {
  if (direction) state.flip.direction = direction;
  if (!state.flip.active) {
    if (!beginFlip(state.flip.direction || direction || 1)) return;
  }
  state.flip.progress = clamp(progress, 0, 1);
  applyFlipTransform();
}


// ---------- Search, backup, scan ----------

function renderSearch(app) {
  const q = state.searchQuery || state.route.q || "";
  const hits = q.trim() ? searchCards(q) : [];
  const list = hits.map(function (card) {
    const binder = binderById(card.binderId);
    const page = pageById(card.pageId);
    const loc = card.binderId
      ? ((binder ? binder.name : "Binder") + " · " + pageTitle(page || { pageNumber: card.pageNumber, name: card.pageName }) + " · " + slotLabel(card, binder))
      : "Inbox — not in a pocket yet";
    return (
      '<div class="search-hit">' +
        (card.imageSmall ? '<img src="' + escapeHtml(card.imageSmall) + '" alt="" loading="lazy">' : "<div></div>") +
        "<div>" +
          "<h3>" + escapeHtml(card.name) + (card.foil ? '<span class="foil-badge is-inline">Foil</span>' : "") + "</h3>" +
          '<div class="search-loc">' + escapeHtml(loc) + "</div>" +
          '<div class="muted">' + escapeHtml((card.set || "") + (card.collectorNumber ? " · #" + card.collectorNumber : "")) + "</div>" +
        "</div>" +
        (card.binderId
          ? '<button type="button" class="btn btn-primary" data-action="goto-card" data-id="' + card.id + '">Go to</button>'
          : '<a class="btn" href="#/inbox">Inbox</a>') +
      "</div>"
    );
  }).join("");

  app.innerHTML =
    '<div class="view-head"><div><h1>Find a card</h1><p class="lede">Type a name and we will tell you the binder, the page, and the pocket. Go to opens the virtual binder on that page.</p></div></div>' +
    '<div class="search-box"><input id="search-input" type="search" placeholder="e.g. Sol Ring" value="' + escapeHtml(q) + '" autocomplete="off"></div>' +
    (q.trim()
      ? (hits.length ? '<div class="search-results">' + list + "</div>" : '<p class="lede">No cards named like that in your collection yet.</p>')
      : '<p class="lede">Type a name to search ' + liveCards().length + " saved cards.</p>");

  const input = $("#search-input");
  if (input) {
    input.addEventListener("input", function () {
      state.searchQuery = input.value;
      state.route.q = input.value;
      const start = input.selectionStart;
      renderSearch(app);
      const again = $("#search-input");
      if (again) { again.focus(); again.setSelectionRange(start, start); }
    });
  }
}

function searchCards(q) {
  const s = q.trim().toLowerCase();
  if (!s) return [];
  return liveCards().filter(function (c) {
    return (c.name || "").toLowerCase().indexOf(s) !== -1
      || (c.set || "").toLowerCase() === s
      || (c.setName || "").toLowerCase().indexOf(s) !== -1;
  }).sort(function (a, b) {
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    const aStart = an.indexOf(s) === 0 ? 0 : 1;
    const bStart = bn.indexOf(s) === 0 ? 0 : 1;
    if (aStart !== bStart) return aStart - bStart;
    return an.localeCompare(bn);
  });
}

async function goToCard(id) {
  const card = cardById(id);
  if (!card) return toast("That card is gone.");
  if (!card.binderId) {
    go("#/inbox");
    state.highlightId = id;
    return;
  }
  const binder = binderById(card.binderId);
  const mode = binderMode();
  state.viewIndex = viewIndexForPage(binder, card.pageNumber, mode);
  state.highlightId = id;
  state.panel = null;
  go("#/binder/" + card.binderId + (state.viewIndex ? "?v=" + state.viewIndex : ""));
  setTimeout(function () {
    if (state.highlightId === id) {
      state.highlightId = null;
      const pocket = document.querySelector('.pocket.is-highlight');
      if (pocket) pocket.classList.remove("is-highlight");
    }
  }, 3500);
}

function renderBackup(app) {
  app.innerHTML =
    '<div class="view-head"><div><h1>Backup &amp; settings</h1>' +
      '<p class="lede">Your collection lives in this browser. Export a copy so you do not lose it if you clear site data or switch devices.</p></div></div>' +
    '<div class="help-box" style="margin-bottom:16px"><strong>Import from ManaBox.</strong> In ManaBox, open Collection (or one binder), tap the top-right menu, and choose Export as CSV. You can also export a deck as text, or paste a list like <code>1 Sol Ring (CMM) 410 *F*</code>.</div>' +
    '<div class="row" style="margin-bottom:16px">' +
      '<button type="button" class="btn btn-primary" data-action="import-open">Import cards</button>' +
      '<button type="button" class="btn" data-action="export-json">Export JSON backup</button>' +
      '<button type="button" class="btn" data-action="export-csv">Export CSV</button>' +
    "</div>" +
    '<div class="row" style="margin-bottom:24px">' +
      '<button type="button" class="btn" data-action="import-backup">Restore a JSON backup</button>' +
      '<button type="button" class="btn btn-danger" data-action="clear-all">Delete all local data</button>' +
    "</div>" +
    '<h2>Look and feel</h2>' +
    '<div class="row" style="margin-bottom:24px">' +
      '<button type="button" class="btn" data-action="toggle-theme">Switch to ' + (state.theme === "dark" ? "light" : "dark") + " theme</button>" +
    "</div>" +
    '<h2>Experimental</h2>' +
    '<p class="lede">Photo recognition from v1 is still here if you want it, tucked out of the way. It is slower and less accurate than ManaBox, which is why import is the main path now.</p>' +
    '<a class="btn" href="#/scan">Open experimental photo scan</a>';
}

function renderScan(app) {
  app.innerHTML =
    '<div class="crumb"><a href="#/backup">Backup &amp; settings</a> / Experimental scan</div>' +
    '<div class="view-head"><div><h1>Photo scan</h1>' +
      '<p class="lede">Take or upload a photo of a binder page. We will try to read the cards and drop them into the inbox so you can drag them into pockets. Prefer a ManaBox export when you can.</p></div></div>' +
    '<div class="row" style="margin-bottom:16px">' +
      '<button type="button" class="btn btn-primary" data-action="take-photo">Take photo</button>' +
      '<button type="button" class="btn" data-action="upload-photo">Upload photo</button>' +
    "</div>" +
    '<div id="scan-mount"></div>';
}

// ---------- Card detail panel ----------

function openCardPanel(id) {
  const card = cardById(id);
  if (!card) return;
  state.panel = {
    id: id,
    query: card.name || "",
    suggestions: [],
    prints: null,
    showPrints: false,
    draft: cardSnapshot(card),
    foil: !!card.foil,
    condition: card.condition || "",
    language: card.language || "",
    notes: card.notes || "",
    purchasePrice: card.purchasePrice || "",
    purchaseCurrency: card.purchaseCurrency || "",
    flags: { misprint: !!card.misprint, altered: !!card.altered, signed: !!card.signed, proxy: !!card.proxy },
    moveBinder: card.binderId || "",
    movePage: card.pageNumber || 1,
    moveSlot: (card.slotIndex != null ? card.slotIndex + 1 : 1),
    busy: false,
  };
  renderPanel();
}

function cardSnapshot(card) {
  return {
    scryfallId: card.scryfallId,
    name: card.name,
    set: card.set,
    setName: card.setName,
    collectorNumber: card.collectorNumber,
    imageUrl: card.imageUrl,
    imageSmall: card.imageSmall,
    finishes: card.finishes || [],
    prices: card.prices || null,
    rarity: card.rarity || "",
  };
}

function closePanel() {
  state.panel = null;
  const root = $("#panel-root");
  if (root) { root.hidden = true; root.innerHTML = ""; }
}

function renderPanel() {
  const root = $("#panel-root");
  const p = state.panel;
  const card = p && cardById(p.id);
  if (!root || !p || !card) { if (root) root.hidden = true; return; }
  root.hidden = false;
  const draft = p.draft || cardSnapshot(card);
  const price = displayPrice(draft, p.foil);
  const binder = binderById(card.binderId);
  const page = pageById(card.pageId);
  const loc = card.binderId
    ? ((binder ? binder.name : "Binder") + " · " + pageTitle(page || { pageNumber: card.pageNumber, name: card.pageName }) + " · " + slotLabel(card, binder))
    : "Inbox";
  const binderOpts = '<option value="">Inbox</option>' + state.binders.map(function (b) {
    return '<option value="' + b.id + '"' + (p.moveBinder === b.id ? " selected" : "") + ">" + escapeHtml(b.name) + "</option>";
  }).join("");
  root.innerHTML =
    '<div class="sheet" role="dialog" aria-label="Card details">' +
      '<div class="row" style="justify-content:space-between"><h2 style="margin:0">' + escapeHtml(draft.name || "Card") +
        (p.foil ? '<span class="foil-badge is-inline">Foil</span>' : "") + "</h2>" +
        '<button type="button" class="icon-btn" data-action="close-panel" aria-label="Close">✕</button></div>' +
      (draft.imageUrl ? '<div class="detail-art' + (p.foil ? " is-foil" : "") + '"><img src="' + escapeHtml(draft.imageUrl) + '" alt=""></div>' : "") +
      '<p class="muted">' + escapeHtml(loc) + (price ? " · " + price : "") + "</p>" +
      (p.busy ? '<p class="muted">Looking up that name…</p>' : "") +
      nameFieldHtml(p) +
      foilToggleHtml(p.foil) +
      '<div class="field"><label for="edit-cn">Collector number</label>' +
        '<input id="edit-cn" data-role="edit-cn" value="' + escapeHtml(draft.collectorNumber || "") + '"></div>' +
      (p.showPrints ? printGridHtml(p.prints, draft.scryfallId) : "") +
      '<div class="field"><button type="button" class="btn" data-action="change-print-card"' + (draft.name ? "" : " disabled") + ">" +
        (p.showPrints ? "Hide printings" : "Change set / printing") + "</button></div>" +
      '<div class="field"><label for="edit-cond">Condition</label>' +
        '<select id="edit-cond" data-role="edit-cond">' + conditionOptions(p.condition) + "</select></div>" +
      '<div class="field"><label for="edit-lang">Language</label>' +
        '<select id="edit-lang" data-role="edit-lang">' + languageOptions(p.language) + "</select></div>" +
      '<div class="row">' +
        '<div class="field" style="flex:1"><label for="edit-price">Purchase price</label>' +
          '<input id="edit-price" data-role="edit-price" inputmode="decimal" value="' + escapeHtml(p.purchasePrice) + '" placeholder="0.00"></div>' +
        '<div class="field" style="flex:0 0 96px"><label for="edit-currency">Currency</label>' +
          '<input id="edit-currency" data-role="edit-currency" maxlength="4" value="' + escapeHtml(p.purchaseCurrency) + '" placeholder="USD"></div>' +
      "</div>" +
      '<div class="field"><span class="label">Flags</span><div class="flag-row">' +
        ["misprint", "altered", "signed", "proxy"].map(function (k) {
          return '<label class="flag"><input type="checkbox" id="edit-' + k + '" data-role="edit-flag" data-flag="' + k + '"' + (p.flags[k] ? " checked" : "") + "> " + k.charAt(0).toUpperCase() + k.slice(1) + "</label>";
        }).join("") +
      "</div></div>" +
      '<div class="field"><label for="edit-notes">Notes</label>' +
        '<textarea id="edit-notes" data-role="edit-notes" rows="3">' + escapeHtml(p.notes) + "</textarea></div>" +
      '<p class="muted meta-line">' + escapeHtml([
        card.dateAdded ? "Added " + formatDate(card.dateAdded) : "",
        card.manaBoxId ? "ManaBox ID " + card.manaBoxId : "",
        card.sourceBinderName ? "ManaBox " + (card.sourceBinderType || "binder") + ": " + card.sourceBinderName : "",
        card.typeLine || "",
      ].filter(Boolean).join(" · ")) + "</p>" +
      "<h3>Move</h3>" +
      '<div class="field"><label for="move-binder">Binder</label><select id="move-binder" data-role="move-binder">' + binderOpts + "</select></div>" +
      '<div class="row">' +
        '<div class="field" style="flex:1"><label for="move-page">Page</label><input id="move-page" data-role="move-page" type="number" min="1" value="' + escapeHtml(p.movePage) + '"></div>' +
        '<div class="field" style="flex:1"><label for="move-slot">Pocket</label><input id="move-slot" data-role="move-slot" type="number" min="1" value="' + escapeHtml(p.moveSlot) + '"></div>' +
      "</div>" +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn btn-danger" data-action="delete-card" data-id="' + card.id + '">Remove</button>' +
        '<button type="button" class="btn" data-action="close-panel">Cancel</button>' +
        '<button type="button" class="btn btn-primary" data-action="save-card-edit">Save changes</button>' +
      "</div>" +
    "</div>";
}

function nameFieldHtml(p) {
  const suggestions = (p.suggestions && p.suggestions.length)
    ? '<div class="suggest-list" role="listbox">' + p.suggestions.map(function (name) {
        return '<button type="button" role="option" data-action="pick-suggestion" data-name="' + escapeHtml(name) + '">' + escapeHtml(name) + "</button>";
      }).join("") + "</div>"
    : "";
  return (
    '<div class="field suggest" data-scope="card">' +
      '<label class="label" for="edit-card-name">Card name</label>' +
      '<input type="text" id="edit-card-name" data-role="edit-name" placeholder="Type the card name…" value="' + escapeHtml(p.query || "") + '"' +
        ' autocomplete="off" autocorrect="off" autocapitalize="words" spellcheck="false" inputmode="text" enterkeyhint="search">' +
      '<p class="hint">Type a name and pick a suggestion, or press Enter to search.</p>' +
      suggestions +
    "</div>"
  );
}

function foilToggleHtml(foil) {
  return (
    '<div class="field"><span class="label" id="foil-label-card">Finish</span>' +
      '<div class="foil-toggle" role="group" aria-labelledby="foil-label-card">' +
        '<button type="button" class="foil-opt' + (!foil ? " is-on" : "") + '" data-action="set-foil" data-foil="false" aria-pressed="' + (!foil) + '">Non-foil</button>' +
        '<button type="button" class="foil-opt' + (foil ? " is-on" : "") + '" data-action="set-foil" data-foil="true" aria-pressed="' + !!foil + '">Foil</button>' +
      "</div></div>"
  );
}

function printGridHtml(prints, selectedId) {
  if (!prints || !prints.length) return "";
  return '<div class="print-grid">' + prints.map(function (pr) {
    const sel = selectedId && pr.scryfallId === selectedId ? " is-selected" : "";
    return '<button type="button" class="print-opt' + sel + '" data-action="pick-print" data-id="' + pr.scryfallId + '">' +
      (pr.imageSmall ? '<img src="' + escapeHtml(pr.imageSmall) + '" alt="">' : "") +
      "<small>" + escapeHtml(pr.set + " #" + pr.collectorNumber) + "</small></button>";
  }).join("") + "</div>";
}

function formatDate(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function conditionOptions(cur) {
  const opts = ["", "NM", "LP", "MP", "HP", "DMG"];
  const labels = { "": "Not set", NM: "Near mint (NM)", LP: "Lightly played (LP)", MP: "Moderately played (MP)", HP: "Heavily played (HP)", DMG: "Damaged" };
  const v = String(cur || "").toUpperCase();
  return opts.map(function (o) {
    return '<option value="' + o + '"' + (v === o ? " selected" : "") + ">" + labels[o] + "</option>";
  }).join("");
}

function languageOptions(cur) {
  const opts = [
    ["", "Not set"], ["en", "English"], ["es", "Spanish"], ["fr", "French"], ["de", "German"],
    ["it", "Italian"], ["pt", "Portuguese"], ["ja", "Japanese"], ["ko", "Korean"],
    ["ru", "Russian"], ["zhs", "Chinese (simplified)"], ["zht", "Chinese (traditional)"], ["ph", "Phyrexian"],
  ];
  const v = String(cur || "").toLowerCase();
  return opts.map(function (o) {
    return '<option value="' + o[0] + '"' + (v === o[0] ? " selected" : "") + ">" + o[1] + "</option>";
  }).join("");
}

const autoTimers = {};

async function typeInCardEdit(value) {
  const p = state.panel;
  if (!p) return;
  p.query = value;
  clearTimeout(autoTimers["card-edit"]);
  autoTimers["card-edit"] = setTimeout(async function () {
    if (!state.panel || state.panel.query !== value) return;
    try { p.suggestions = value.trim().length < 2 ? [] : await autocompleteNames(value); }
    catch (err) { p.suggestions = []; }
    const wrap = document.querySelector(".suggest[data-scope='card']");
    if (!wrap) return;
    const existing = wrap.querySelector(".suggest-list");
    if (!p.suggestions.length) { if (existing) existing.remove(); return; }
    const html = '<div class="suggest-list" role="listbox">' + p.suggestions.map(function (name) {
      return '<button type="button" role="option" data-action="pick-suggestion" data-name="' + escapeHtml(name) + '">' + escapeHtml(name) + "</button>";
    }).join("") + "</div>";
    if (existing) existing.outerHTML = html;
    else wrap.insertAdjacentHTML("beforeend", html);
  }, 280);
}

async function applyNameToPanel(name, opts) {
  const p = state.panel;
  if (!p) return;
  const q = String(name || "").trim();
  if (!q) return toast("Type a card name first.");
  p.query = q;
  p.suggestions = [];
  p.busy = true;
  renderPanel();
  try {
    const card = await lookupNamed(q, opts && opts.exact ? "exact" : "fuzzy");
    if (card) {
      p.draft = card;
      p.query = card.name;
      p.foil = defaultFoilFor(card) ? true : p.foil;
      try { p.prints = await fetchPrints(card.name); p.showPrints = true; }
      catch (err) { p.prints = null; p.showPrints = false; }
    } else toast("Could not find a card named “" + q + "”.");
  } catch (err) {
    toast(err.message || "Lookup failed.");
  }
  p.busy = false;
  renderPanel();
}

async function saveCardEdit() {
  const p = state.panel;
  const card = p && cardById(p.id);
  if (!p || !card) return;
  if (p.query && p.query.trim() && (!p.draft || String(p.draft.name).toLowerCase() !== p.query.trim().toLowerCase())) {
    await applyNameToPanel(p.query, { exact: false });
  }
  const latest = state.panel;
  const draft = latest && latest.draft;
  if (!draft || !draft.name) return toast("Type a card name and pick it from the list, or press Enter.");
  card.scryfallId = draft.scryfallId || "";
  card.name = draft.name;
  card.set = draft.set || "";
  card.setName = draft.setName || "";
  card.collectorNumber = ($("#edit-cn") && $("#edit-cn").value.trim()) || draft.collectorNumber || "";
  card.imageUrl = draft.imageUrl || "";
  card.imageSmall = draft.imageSmall || "";
  card.finishes = draft.finishes || [];
  card.prices = draft.prices || null;
  card.rarity = draft.rarity || card.rarity || "";
  card.foil = !!latest.foil;
  card.condition = ($("#edit-cond") && $("#edit-cond").value) || "";
  card.language = ($("#edit-lang") && $("#edit-lang").value) || "";
  card.notes = ($("#edit-notes") && $("#edit-notes").value) || "";
  if ($("#edit-price")) card.purchasePrice = $("#edit-price").value.trim().replace(",", ".");
  if ($("#edit-currency")) card.purchaseCurrency = $("#edit-currency").value.trim().toUpperCase();
  ["misprint", "altered", "signed", "proxy"].forEach(function (k) {
    const el = $("#edit-" + k);
    if (el) card[k] = !!el.checked;
  });
  const destBinder = $("#move-binder") && $("#move-binder").value;
  const destPage = Number($("#move-page") && $("#move-page").value);
  const destSlot = Number($("#move-slot") && $("#move-slot").value) - 1;
  await storePut("cards", card);
  if ((destBinder || "") !== (card.binderId || "") || (destBinder && (destPage !== card.pageNumber || destSlot !== card.slotIndex))) {
    if (!destBinder) await moveCard(card.id, { type: "tray" }, true);
    else await moveCard(card.id, { type: "pocket", binderId: destBinder, pageNumber: destPage, slotIndex: destSlot }, true);
  } else {
    await reloadCollection();
  }
  closePanel();
  render();
  toast("Card updated.");
}


// ---------- Moves, undo, drag and drop ----------

async function ensurePage(binderId, pageNumber, name) {
  let page = pageByNumber(binderId, pageNumber);
  if (page) return page;
  page = {
    id: uid(),
    binderId: binderId,
    pageNumber: Number(pageNumber),
    name: name || "",
    createdAt: new Date().toISOString(),
  };
  await storePut("pages", page);
  state.pages.push(page);
  state.pages.sort(function (a, b) {
    if (a.binderId !== b.binderId) return String(a.binderId).localeCompare(String(b.binderId));
    return a.pageNumber - b.pageNumber;
  });
  return page;
}

function occupantAt(binderId, pageNumber, slotIndex, exceptId) {
  return state.cards.find(function (c) {
    return !c.empty && c.binderId === binderId && c.pageNumber === pageNumber && c.slotIndex === slotIndex && c.id !== exceptId;
  }) || null;
}

function cardLocation(card) {
  if (!card || !card.binderId) return { type: "tray" };
  return { type: "pocket", binderId: card.binderId, pageId: card.pageId, pageNumber: card.pageNumber, slotIndex: card.slotIndex };
}

async function applyLocation(card, loc) {
  const binder = loc.type === "pocket" ? binderById(loc.binderId) : null;
  const layout = layoutFor(binder ? binder.slotsPerPage : 9);
  if (loc.type === "tray") {
    card.binderId = null;
    card.pageId = null;
    card.pageNumber = null;
    card.pageName = "";
    card.slotIndex = null;
    card.slotRow = null;
    card.slotCol = null;
    return;
  }
  const page = await ensurePage(loc.binderId, loc.pageNumber);
  card.binderId = loc.binderId;
  card.pageId = page.id;
  card.pageNumber = page.pageNumber;
  card.pageName = page.name || "";
  card.slotIndex = loc.slotIndex;
  card.slotRow = Math.floor(loc.slotIndex / layout.cols) + 1;
  card.slotCol = (loc.slotIndex % layout.cols) + 1;
}

async function moveCard(cardId, dest, skipUndo) {
  const card = cardById(cardId);
  if (!card) return;
  const from = cardLocation(card);
  let swapped = null;
  if (dest.type === "pocket") {
    const spp = (binderById(dest.binderId) || { slotsPerPage: 9 }).slotsPerPage;
    if (dest.slotIndex < 0 || dest.slotIndex >= spp) return toast("That pocket does not exist on this page.");
    swapped = occupantAt(dest.binderId, dest.pageNumber, dest.slotIndex, card.id);
  }
  if (!skipUndo) {
    state.undo.push({ type: "move", cardId: card.id, from: from, to: dest, swappedId: swapped ? swapped.id : null });
    if (state.undo.length > UNDO_LIMIT) state.undo.shift();
  }
  if (swapped) await applyLocation(swapped, from);
  await applyLocation(card, dest);
  const writes = [card];
  if (swapped) writes.push(swapped);
  await storePutMany("cards", writes);
  await reloadCollection();
}

async function undoLast() {
  const op = state.undo.pop();
  if (!op) return toast("Nothing to undo.");
  if (op.type === "move") {
    const card = cardById(op.cardId);
    const swapped = op.swappedId ? cardById(op.swappedId) : null;
    if (card) await applyLocation(card, op.from);
    if (swapped) await applyLocation(swapped, op.to);
    const writes = [];
    if (card) writes.push(card);
    if (swapped) writes.push(swapped);
    await storePutMany("cards", writes);
    await reloadCollection();
    render();
    toast("Move undone.");
  }
}

const drag = {
  active: false,
  cardId: null,
  pointerId: 0,
  startX: 0,
  startY: 0,
  readyTimer: 0,
  edgeTimer: 0,
  edgeDir: 0,
  from: null,
};

function clearDragTimers() {
  if (drag.readyTimer) { clearTimeout(drag.readyTimer); drag.readyTimer = 0; }
  if (drag.edgeTimer) { clearTimeout(drag.edgeTimer); drag.edgeTimer = 0; }
}

function pickupCard(cardId, x, y) {
  const card = cardById(cardId);
  if (!card) return;
  drag.active = true;
  drag.cardId = cardId;
  const ghost = $("#drag-ghost");
  if (ghost) {
    ghost.hidden = false;
    ghost.innerHTML = (card.imageSmall || card.imageUrl)
      ? '<img src="' + escapeHtml(card.imageSmall || card.imageUrl) + '" alt="">'
      : escapeHtml(card.name);
    moveGhost(x, y);
  }
  document.body.classList.add("is-dragging");
  $$('[data-card="' + cardId + '"]').forEach(function (el) { el.classList.add("is-dragging"); });
  if (navigator.vibrate) try { navigator.vibrate(12); } catch (err) {}
}

function moveGhost(x, y) {
  const ghost = $("#drag-ghost");
  if (!ghost || ghost.hidden) return;
  ghost.style.left = x + "px";
  ghost.style.top = y + "px";
}

function dropTargetFromPoint(x, y) {
  const el = document.elementFromPoint(x, y);
  if (!el) return null;
  const pocket = el.closest(".pocket");
  if (pocket) {
    return {
      type: "pocket",
      binderId: state.route.name === "binder" ? state.route.id : pocket.getAttribute("data-binder"),
      pageNumber: Number(pocket.getAttribute("data-page-number")),
      slotIndex: Number(pocket.getAttribute("data-pocket")),
      el: pocket,
    };
  }
  if (el.closest("[data-tray]")) return { type: "tray", el: el.closest("[data-tray]") };
  return null;
}

function highlightDrop(target) {
  $$(".pocket.is-drop, .tray-drop.is-drop, [data-tray].is-drop").forEach(function (el) { el.classList.remove("is-drop"); });
  if (target && target.el) target.el.classList.add("is-drop");
}

function maybeEdgeFlip(x) {
  const stage = $("#binder-stage");
  if (!stage || state.route.name !== "binder" || !drag.active) return;
  const rect = stage.getBoundingClientRect();
  let dir = 0;
  if (x < rect.left + 48) dir = -1;
  else if (x > rect.right - 48) dir = 1;
  if (dir !== drag.edgeDir) {
    if (drag.edgeTimer) clearTimeout(drag.edgeTimer);
    drag.edgeDir = dir;
    drag.edgeTimer = 0;
    if (dir) {
      drag.edgeTimer = setTimeout(function () {
        flipBy(dir);
        drag.edgeTimer = setTimeout(function tick() {
          if (!drag.active || drag.edgeDir !== dir) return;
          flipBy(dir);
          drag.edgeTimer = setTimeout(tick, EDGE_FLIP_MS);
        }, EDGE_FLIP_MS);
      }, EDGE_FLIP_MS);
    }
  }
}

async function endDrag(x, y) {
  const cardId = drag.cardId;
  const wasActive = drag.active;
  clearDragTimers();
  drag.active = false;
  drag.cardId = null;
  drag.edgeDir = 0;
  const ghost = $("#drag-ghost");
  if (ghost) { ghost.hidden = true; ghost.innerHTML = ""; }
  document.body.classList.remove("is-dragging");
  $$(".is-dragging").forEach(function (el) { el.classList.remove("is-dragging"); });
  highlightDrop(null);
  if (!wasActive || !cardId) return false;
  const target = dropTargetFromPoint(x, y);
  if (!target) return false;
  if (target.type === "pocket") {
    if (!target.binderId) return false;
    await moveCard(cardId, { type: "pocket", binderId: target.binderId, pageNumber: target.pageNumber, slotIndex: target.slotIndex });
    render();
    return true;
  }
  if (target.type === "tray") {
    await moveCard(cardId, { type: "tray" });
    render();
    return true;
  }
  return false;
}

function onCardPointerDown(event, cardEl) {
  if (event.button != null && event.button !== 0) return;
  const cardId = cardEl.getAttribute("data-card");
  if (!cardId) return;
  if (state.tapMove) {
    event.preventDefault();
    handleTapMove(cardId, cardEl);
    return;
  }
  drag.pointerId = event.pointerId;
  drag.startX = event.clientX;
  drag.startY = event.clientY;
  drag.from = cardEl.getAttribute("data-from");
  drag.cardId = cardId;
  drag.active = false;
  clearDragTimers();
  const isTouch = event.pointerType === "touch";
  const delay = isTouch ? LONG_PRESS_MS : 70;
  try { cardEl.setPointerCapture(event.pointerId); } catch (err) {}
  drag.readyTimer = setTimeout(function () {
    pickupCard(cardId, event.clientX, event.clientY);
  }, delay);
}

function handleTapMove(cardId, el) {
  if (!state.selectedCardId) {
    state.selectedCardId = cardId;
    render();
    toast("Now tap a pocket (or the inbox) to place it.");
    return;
  }
  if (state.selectedCardId === cardId) {
    state.selectedCardId = null;
    render();
    return;
  }
  // second tap on another card: treat as drop-swap if it's in a pocket
  const pocket = el.closest && el.closest(".pocket");
  if (pocket) {
    tapMoveToPocket(pocket);
    return;
  }
  state.selectedCardId = cardId;
  render();
}

async function tapMoveToPocket(pocket) {
  if (!state.selectedCardId) return;
  const dest = {
    type: "pocket",
    binderId: state.route.id,
    pageNumber: Number(pocket.getAttribute("data-page-number")),
    slotIndex: Number(pocket.getAttribute("data-pocket")),
  };
  await moveCard(state.selectedCardId, dest);
  state.selectedCardId = null;
  render();
}

// ---------- Import UI ----------

function openImportModal(opts) {
  opts = opts || {};
  const preferredBinder = opts.binderId || (state.route.name === "binder" ? state.route.id : "");
  state.importPreview = state.importPreview || { dest: preferredBinder ? "binder" : "tray", binderId: preferredBinder, startPage: 1, startSlot: 1, useManaBoxNames: false, fileName: "", text: "", parsed: null };
  if (preferredBinder) {
    state.importPreview.binderId = preferredBinder;
    if (!state.importPreview.dest) state.importPreview.dest = "binder";
  }
  refreshImportParse();
  const prev = state.importPreview;
  const binderOpts = state.binders.map(function (b) {
    return '<option value="' + b.id + '"' + (prev.binderId === b.id ? " selected" : "") + ">" + escapeHtml(b.name) + "</option>";
  }).join("");
  const parsed = prev.parsed;
  const count = parsed && parsed.drafts ? expandQuantities(parsed.drafts).length : 0;
  openModal(
    "<h2>Import cards</h2>" +
    '<p class="hint">Drop a ManaBox CSV, a text export, or paste a list. One line like <code>1 Sol Ring (CMM) 410 *F*</code> also works.</p>' +
    '<div class="row" style="margin-bottom:10px">' +
      '<button type="button" class="btn btn-primary" data-action="import-pick-file">Choose a file</button>' +
    "</div>" +
    (prev.fileName ? '<p class="muted">File: ' + escapeHtml(prev.fileName) + "</p>" : "") +
    '<div class="field"><label for="import-paste">Or paste a list</label>' +
      '<textarea id="import-paste" class="paste-area" data-role="import-paste" placeholder="4 Lightning Bolt&#10;1 Sol Ring (CMM) 410 *F*">' + escapeHtml(prev.text || "") + "</textarea></div>" +
    (parsed && parsed.error ? '<p class="hint" style="color:var(--red)">' + escapeHtml(parsed.error) + "</p>" : "") +
    (count ? '<p class="muted">' + count + " card" + (count === 1 ? "" : "s") + " ready to import" + (parsed.kind ? " (" + parsed.kind + ")" : "") + ".</p>" : "") +
    '<div class="field"><span class="label">Where should they go?</span>' +
      '<div class="choice-row">' +
        '<label class="choice"><input type="radio" name="import-dest" value="tray"' + (prev.dest === "tray" ? " checked" : "") + '><span>Inbox<small>drag into pockets later</small></span></label>' +
        '<label class="choice"><input type="radio" name="import-dest" value="binder"' + (prev.dest === "binder" ? " checked" : "") + '><span>A binder<small>fill pages in order</small></span></label>' +
        '<label class="choice"><input type="radio" name="import-dest" value="manabox"' + (prev.dest === "manabox" ? " checked" : "") + '><span>Keep ManaBox binders<small>' + (manaBoxBinderSummary(parsed) || "one binder per ManaBox binder or deck") + '</small></span></label>' +
      "</div></div>" +
      duplicatesChoiceHtml(prev) +
    '<div id="import-binder-opts" style="' + (prev.dest === "binder" ? "" : "display:none") + '">' +
      '<div class="field"><label for="import-binder">Binder</label><select id="import-binder">' +
        (binderOpts || '<option value="">Create a new binder first</option>') + "</select></div>" +
      '<div class="row"><div class="field" style="flex:1"><label for="import-start-page">Start at page</label>' +
        '<input id="import-start-page" type="number" min="1" value="' + escapeHtml(prev.startPage) + '"></div>' +
        '<div class="field" style="flex:1"><label for="import-start-slot">Pocket</label>' +
        '<input id="import-start-slot" type="number" min="1" value="' + escapeHtml(prev.startSlot) + '"></div></div>' +
    "</div>" +
    '<div id="import-progress"></div>' +
    '<div class="dialog-actions">' +
      '<button type="button" class="btn" data-action="modal-cancel">Cancel</button>' +
      '<button type="button" class="btn btn-primary" data-action="import-run" ' + (count ? "" : "disabled") + ">Import</button>" +
    "</div>"
  );
}

function refreshImportParse() {
  const prev = state.importPreview;
  if (!prev) return;
  if (prev.text && prev.text.trim()) prev.parsed = detectAndParse(prev.text, prev.fileName);
  else prev.parsed = null;
  prev.dupCount = 0;
  if (prev.parsed && prev.parsed.drafts && prev.parsed.drafts.length) {
    // ManaBox CSV with a Binder Name column: keep its binders unless the user picked something else.
    if (!prev.destTouched && prev.parsed.drafts.some(function (d) { return d.binderName; })) prev.dest = "manabox";
    prev.dupCount = planDuplicates(expandQuantities(prev.parsed.drafts)).dups.length;
  }
}

function manaBoxBinderSummary(parsed) {
  if (!parsed || !parsed.drafts) return "";
  const names = {};
  let decks = 0;
  parsed.drafts.forEach(function (d) {
    if (!d.binderName || names[d.binderName]) return;
    names[d.binderName] = true;
    if (String(d.binderType || "").toLowerCase() === "deck") decks++;
  });
  const n = Object.keys(names).length;
  if (!n) return "";
  return n + " binder" + (n === 1 ? "" : "s") + (decks ? " (" + decks + " deck" + (decks === 1 ? "" : "s") + ")" : "") + " from the file";
}

function duplicatesChoiceHtml(prev) {
  if (!prev.dupCount) return "";
  const mode = prev.dupMode || "skip";
  const opt = function (v, label, small) {
    return '<label class="choice"><input type="radio" name="import-dups" value="' + v + '"' + (mode === v ? " checked" : "") + "><span>" + label + "<small>" + small + "</small></span></label>";
  };
  return '<div class="field dup-field"><span class="label">' + prev.dupCount + " card" + (prev.dupCount === 1 ? " is" : "s are") + " already in your collection</span>" +
    '<div class="choice-row">' +
      opt("skip", "Skip them", "import only new cards") +
      opt("replace", "Update them", "refresh price, condition… keep pockets") +
      opt("add", "Add again", "import every copy") +
    "</div></div>";
}

async function runImport() {
  const prev = state.importPreview;
  if (!prev || !prev.parsed || !prev.parsed.drafts || !prev.parsed.drafts.length) return toast("Nothing to import.");
  const destKind = (document.querySelector('input[name="import-dest"]:checked') || {}).value || prev.dest || "tray";
  prev.dest = destKind;
  prev.binderId = ($("#import-binder") && $("#import-binder").value) || prev.binderId;
  prev.startPage = Number($("#import-start-page") && $("#import-start-page").value) || 1;
  prev.startSlot = Number($("#import-start-slot") && $("#import-start-slot").value) || 1;

  if (destKind === "binder" && !prev.binderId) return toast("Choose a binder, or create one first.");

  const progress = $("#import-progress");
  const runBtn = document.querySelector('[data-action="import-run"]');
  if (runBtn) runBtn.disabled = true;
  const setProg = function (cur, total, msg) {
    if (!progress) return;
    const pct = total ? Math.round((cur / total) * 100) : 0;
    progress.innerHTML = '<div class="progress-line"><div class="progress-bar"><span style="width:' + pct + '%"></span></div><div>' + escapeHtml(msg || "") + " " + pct + "%</div></div>";
  };
  setProg(0, 1, "Preparing…");
  const dupEl = document.querySelector('input[name="import-dups"]:checked');
  prev.dupMode = (dupEl && dupEl.value) || prev.dupMode || "skip";
  let res;
  try {
    res = await importDrafts(prev.parsed.drafts, {
      type: destKind, binderId: prev.binderId, startPage: prev.startPage, startSlot: prev.startSlot - 1, dupMode: prev.dupMode,
    }, setProg);
  } catch (err) {
    if (runBtn) runBtn.disabled = false;
    return toast(err.message || "Could not import those cards.");
  }
  closeModal();
  state.importPreview = null;
  state.lastImport = res;
  if (destKind === "manabox") go("#/binders");
  render();
  let msg = "Imported " + res.imported + " card" + (res.imported === 1 ? "" : "s") + ".";
  if (res.skipped) msg += " Skipped " + res.skipped + " already saved.";
  if (res.updated) msg += " Updated " + res.updated + " already saved.";
  if (res.overflow) msg += " " + res.overflow + " went to the inbox (binder full).";
  if (res.unresolved.length) msg += " " + res.unresolved.length + " could not be identified: " + res.unresolved.slice(0, 5).map(function (d) { return d.name || d.scryfallId; }).join(", ") + (res.unresolved.length > 5 ? "…" : "");
  toast(msg);
}


function recordFromResolved(item, now) {
  const d = item.draft;
  const c = item.card;
  const rec = {
    id: uid(),
    binderId: null, pageId: null, pageNumber: null, pageName: "",
    slotIndex: null, slotRow: null, slotCol: null,
    empty: false,
    scryfallId: c.scryfallId,
    name: c.name,
    set: c.set,
    setName: c.setName,
    collectorNumber: c.collectorNumber,
    imageUrl: c.imageUrl,
    imageSmall: c.imageSmall,
    finishes: c.finishes || [],
    prices: c.prices || null,
    colors: c.colors || [],
    colorIdentity: c.colorIdentity || [],
    typeLine: c.typeLine || "",
    cmc: c.cmc == null ? null : c.cmc,
    foil: !!d.foil,
    finish: d.etched ? "etched" : (d.foil ? "foil" : "nonfoil"),
    rarity: d.rarity || c.rarity || "",
    condition: normalizeCondition(d.condition),
    language: d.language || "",
    notes: d.notes || "",
    purchasePrice: d.purchasePrice || "",
    purchaseCurrency: d.purchaseCurrency || "",
    manaBoxId: d.manaBoxId || "",
    misprint: !!d.misprint,
    altered: !!d.altered,
    signed: !!d.signed,
    proxy: !!d.proxy,
    dateAdded: d.added || now,
    sourceBinderName: d.binderName || "",
    sourceBinderType: d.binderType || "",
    sourcePageName: d.pageName || "",
  };
  if (!rec.foil && d.foil !== false && defaultFoilFor(c)) rec.foil = true;
  return normalizeCardRecord(rec);
}

function buildRecords(resolved) {
  const now = new Date().toISOString();
  const records = [];
  const unresolved = [];
  resolved.forEach(function (item) {
    const d = item.draft;
    if (!item.card && !d.name && !d.scryfallId) return;
    if (!item.card) { unresolved.push(d); return; }
    records.push(recordFromResolved(item, now));
  });
  return { records: records, unresolved: unresolved };
}

// ---------- Duplicate detection on re-import ----------
// A copy counts as a duplicate when the same printing + finish + ManaBox binder
// is already in the collection. Copies are matched one-for-one, so importing
// 4 Lightning Bolt when 3 are saved finds 3 duplicates and 1 new card.
function dupKeyFor(o, isDraft) {
  const id = String(o.scryfallId || "").toLowerCase();
  const who = id || (String(o.name || "").toLowerCase() + "|" + String(o.set || "").toLowerCase() + "|" + String(o.collectorNumber || "").toLowerCase());
  const finish = isDraft ? (o.etched ? "etched" : (o.foil ? "foil" : "nonfoil")) : (o.finish || (o.foil ? "foil" : "nonfoil"));
  const binder = String(isDraft ? (o.binderName || "") : (o.sourceBinderName || "")).toLowerCase();
  return who + "|" + finish + "|" + binder;
}

function planDuplicates(expanded) {
  const pool = {};
  liveCards().forEach(function (c) {
    const k = dupKeyFor(c, false);
    (pool[k] = pool[k] || []).push(c);
  });
  const fresh = [];
  const dups = [];
  expanded.forEach(function (d) {
    const k = dupKeyFor(d, true);
    const list = pool[k];
    if (list && list.length) dups.push({ draft: d, card: list.shift() });
    else fresh.push(d);
  });
  return { fresh: fresh, dups: dups };
}

// "Update" keeps the pocket and refreshes the ManaBox details.
async function updateDuplicates(dups) {
  const changed = dups.map(function (pair) {
    const c = pair.card;
    const d = pair.draft;
    c.purchasePrice = d.purchasePrice || c.purchasePrice || "";
    c.purchaseCurrency = d.purchaseCurrency || c.purchaseCurrency || "";
    if (d.condition) c.condition = normalizeCondition(d.condition);
    if (d.language) c.language = d.language;
    c.misprint = !!d.misprint;
    c.altered = !!d.altered;
    c.signed = !!d.signed;
    c.proxy = !!d.proxy;
    if (d.manaBoxId) c.manaBoxId = d.manaBoxId;
    if (d.added) c.dateAdded = d.added;
    if (d.rarity) c.rarity = d.rarity;
    return c;
  });
  await storePutMany("cards", changed);
  return changed.length;
}

// One import path for the modal and the test hook.
async function importDrafts(drafts, dest, onProgress) {
  dest = dest || { type: "tray" };
  let expanded = expandQuantities(drafts);
  const plan = planDuplicates(expanded);
  const dupMode = dest.dupMode || "skip";
  let updated = 0;
  let skipped = 0;
  if (plan.dups.length && dupMode !== "add") {
    expanded = plan.fresh;
    if (dupMode === "replace") updated = await updateDuplicates(plan.dups);
    else skipped = plan.dups.length;
  }
  const t0 = performance.now();
  const resolved = expanded.length ? await resolveCollection(expanded, onProgress) : [];
  const built = buildRecords(resolved);
  const records = built.records;
  let overflow = 0;
  if (dest.type === "manabox") overflow = await placeByManaBoxNames(records);
  else if (dest.type === "binder") overflow = await placeInBinder(records, dest.binderId, dest.startPage || 1, dest.startSlot || 0);
  else await storePutMany("cards", records);
  await applyImportedPageNames(records);
  await reloadCollection();
  return {
    ok: true,
    imported: records.length,
    unresolved: built.unresolved,
    overflow: overflow,
    records: records,
    duplicates: plan.dups.length,
    skipped: skipped,
    updated: updated,
    ms: Math.round(performance.now() - t0),
  };
}

async function placeInBinder(records, binderId, startPage, startSlot) {
  const binder = binderById(binderId);
  if (!binder) throw new Error("That binder is gone.");
  const spp = binder.slotsPerPage || 9;
  const capPages = expectedPages(binder);
  const occupied = {};
  cardsForBinder(binderId).forEach(function (c) {
    occupied[c.pageNumber + ":" + c.slotIndex] = true;
  });
  let page = Math.max(1, startPage || 1);
  let slot = Math.max(0, startSlot || 0);
  let overflow = 0;
  const inbox = [];
  for (const rec of records) {
    let placed = false;
    for (let guard = 0; guard < capPages * spp + 2; guard++) {
      if (page > capPages) break;
      const key = page + ":" + slot;
      if (!occupied[key]) {
        const pg = await ensurePage(binderId, page);
        rec.binderId = binderId;
        rec.pageId = pg.id;
        rec.pageNumber = page;
        rec.pageName = pg.name || "";
        rec.slotIndex = slot;
        const layout = layoutFor(spp);
        rec.slotRow = Math.floor(slot / layout.cols) + 1;
        rec.slotCol = (slot % layout.cols) + 1;
        occupied[key] = true;
        placed = true;
        slot++;
        if (slot >= spp) { slot = 0; page++; }
        break;
      }
      slot++;
      if (slot >= spp) { slot = 0; page++; }
    }
    if (!placed) { inbox.push(rec); overflow++; }
  }
  await storePutMany("cards", records);
  return overflow;
}


async function applyImportedPageNames(records) {
  const byPage = {};
  records.forEach(function (rec) {
    if (!rec.pageId || !rec.sourcePageName) return;
    if (!byPage[rec.pageId]) byPage[rec.pageId] = rec.sourcePageName;
  });
  const ids = Object.keys(byPage);
  if (!ids.length) return;
  for (const id of ids) {
    const page = pageById(id);
    if (!page || page.name) continue;
    page.name = byPage[id];
    await storePut("pages", page);
    state.cards.filter(function (c) { return c.pageId === id; }).forEach(function (c) { c.pageName = page.name; });
  }
  const touched = state.cards.filter(function (c) { return ids.indexOf(c.pageId) !== -1; });
  await storePutMany("cards", touched);
}

async function placeByManaBoxNames(records) {
  let overflow = 0;
  const groups = {};
  records.forEach(function (rec) {
    const typ = String(rec.sourceBinderType || "binder").toLowerCase();
    const name = rec.sourceBinderName || (typ === "list" ? "Imported list" : "Imported binder");
    const key = typ + "::" + name;
    if (!groups[key]) groups[key] = { name: name, type: typ, cards: [] };
    groups[key].cards.push(rec);
  });
  for (const key of Object.keys(groups)) {
    const g = groups[key];
    let binder = state.binders.find(function (b) { return b.name === g.name; });
    if (!binder) {
      binder = {
        id: uid(),
        name: g.name,
        capacity: g.cards.length > 480 ? Math.ceil(g.cards.length / 9) * 9 : (g.cards.length > 360 ? 480 : 360),
        slotsPerPage: 9,
        tag: g.type === "deck" ? "deck" : "",
        manaBoxType: g.type,
        createdAt: new Date().toISOString(),
      };
      binder = normalizeBinderRecord(binder);
      await storePut("binders", binder);
      state.binders.push(binder);
    } else if (g.type === "deck" && binder.tag !== "deck") {
      binder.tag = "deck";
      binder.manaBoxType = g.type;
      await storePut("binders", binder);
    }
    overflow += await placeInBinder(g.cards, binder.id, 1, 0);
  }
  return overflow;
}


// ---------- Modals, toasts, export ----------

function openModal(html) {
  const root = $("#modal-root");
  root.hidden = false;
  root.innerHTML = '<div class="modal" role="dialog">' + html + "</div>";
}

function closeModal() {
  const root = $("#modal-root");
  root.hidden = true;
  root.innerHTML = "";
  if (state.confirmResolve) {
    const r = state.confirmResolve;
    state.confirmResolve = null;
    r(false);
  }
}

function askConfirm(opts) {
  return new Promise(function (resolve) {
    state.confirmResolve = resolve;
    openModal(
      "<h2>" + escapeHtml(opts.title || "Are you sure?") + "</h2>" +
      "<p>" + escapeHtml(opts.body || "") + "</p>" +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="confirm-no">Cancel</button>' +
        '<button type="button" class="btn ' + (opts.danger ? "btn-danger" : "btn-primary") + '" data-action="confirm-yes">' +
          escapeHtml(opts.confirmLabel || "OK") + "</button>" +
      "</div>"
    );
  });
}

function finishConfirm(ok) {
  const r = state.confirmResolve;
  state.confirmResolve = null;
  closeModal();
  if (r) r(ok);
}

function toast(message) {
  const root = $("#toast-root");
  if (!root) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  root.appendChild(el);
  setTimeout(function () { el.remove(); }, 3200);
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
    version: 3,
    app: "virtual-binder",
    exportedAt: new Date().toISOString(),
    binders: state.binders,
    pages: state.pages,
    cards: state.cards.map(normalizeCardRecord),
  };
}

function exportJson() {
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob("virtual-binder-" + stamp + ".json", JSON.stringify(buildExportPayload(), null, 2), "application/json");
  toast("JSON backup downloaded.");
}

function exportCsv() {
  const header = [
    "binder", "page_number", "page_name", "slot_index", "slot_row", "slot_col",
    "card_name", "set", "set_name", "collector_number", "scryfall_id", "image_url",
    "foil", "condition", "language", "notes", "purchase_price", "rarity", "date_added",
    "purchase_currency", "misprint", "altered", "signed", "proxy", "manabox_id", "manabox_binder", "manabox_binder_type",
  ];
  const lines = [header.join(",")];
  const rows = state.cards.slice().sort(function (a, b) {
    const an = (binderById(a.binderId) || { name: "~" }).name.localeCompare((binderById(b.binderId) || { name: "~" }).name);
    if (an) return an;
    if ((a.pageNumber || 0) !== (b.pageNumber || 0)) return (a.pageNumber || 0) - (b.pageNumber || 0);
    return (a.slotIndex || 0) - (b.slotIndex || 0);
  });
  rows.forEach(function (c) {
    if (c.empty) return;
    const binder = binderById(c.binderId);
    lines.push([
      csvCell(binder ? binder.name : ""),
      csvCell(c.pageNumber),
      csvCell(c.pageName || (pageById(c.pageId) ? pageById(c.pageId).name : "") || ""),
      csvCell(c.slotIndex),
      csvCell(c.slotRow),
      csvCell(c.slotCol),
      csvCell(c.name),
      csvCell(c.set),
      csvCell(c.setName),
      csvCell(c.collectorNumber),
      csvCell(c.scryfallId),
      csvCell(c.imageUrl),
      csvCell(c.foil ? "true" : "false"),
      csvCell(c.condition),
      csvCell(c.language),
      csvCell(c.notes),
      csvCell(c.purchasePrice),
      csvCell(c.rarity),
      csvCell(c.dateAdded),
      csvCell(c.purchaseCurrency),
      csvCell(c.misprint ? "true" : "false"),
      csvCell(c.altered ? "true" : "false"),
      csvCell(c.signed ? "true" : "false"),
      csvCell(c.proxy ? "true" : "false"),
      csvCell(c.manaBoxId),
      csvCell(c.sourceBinderName),
      csvCell(c.sourceBinderType),
    ].join(","));
  });
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob("virtual-binder-" + stamp + ".csv", lines.join("\n"), "text/csv");
  toast("CSV spreadsheet downloaded.");
}

async function restoreBackup(data, mode) {
  if (!data || !Array.isArray(data.binders) || !Array.isArray(data.pages) || !Array.isArray(data.cards)) {
    toast("That backup is missing binders, pages, or cards.");
    return;
  }
  if (mode === "replace") {
    const ok = await askConfirm({
      title: "Replace your collection?",
      body: "This deletes everything currently saved in this browser, then loads the backup.",
      confirmLabel: "Replace all",
      danger: true,
    });
    if (!ok) return;
    await clearAllData(true);
    await storePutMany("binders", data.binders.map(normalizeBinderRecord));
    await storePutMany("pages", data.pages);
    await storePutMany("cards", data.cards.map(normalizeCardRecord));
  } else {
    const idMapBinders = {};
    const idMapPages = {};
    const binders = data.binders.map(function (b) {
      const nb = Object.assign({}, b, { id: uid() });
      idMapBinders[b.id] = nb.id;
      return nb;
    });
    const pages = data.pages.map(function (p) {
      const np = Object.assign({}, p, { id: uid(), binderId: idMapBinders[p.binderId] || p.binderId });
      idMapPages[p.id] = np.id;
      return np;
    });
    const cards = data.cards.map(function (c) {
      return normalizeCardRecord(Object.assign({}, c, {
        id: uid(),
        binderId: c.binderId ? (idMapBinders[c.binderId] || c.binderId) : null,
        pageId: c.pageId ? (idMapPages[c.pageId] || c.pageId) : null,
      }));
    });
    await storePutMany("binders", binders.map(normalizeBinderRecord));
    await storePutMany("pages", pages);
    await storePutMany("cards", cards);
  }
  await reloadCollection();
  render();
  toast(mode === "replace" ? "Backup restored." : "Backup added alongside your collection.");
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

function readBinderStyleFromForm() {
  const presetEl = document.querySelector('input[name="coverPreset"]:checked');
  const finishEl = document.querySelector('input[name="coverFinish"]:checked');
  const pageEl = document.querySelector('input[name="pageStyle"]:checked');
  const custom = sanitizeHex($("#bf-cover-custom") && $("#bf-cover-custom").value);
  let preset = (presetEl && presetEl.value) || "leather";
  let color = custom;
  if (preset !== "custom") {
    const p = COVER_PRESETS.find(function (x) { return x.id === preset; });
    if (p) color = p.hex;
    else preset = "custom";
  }
  return normalizeBinderRecord({
    coverPreset: preset,
    coverColor: color || DEFAULT_COVER,
    coverFinish: (finishEl && finishEl.value) || "leather",
    pageStyle: (pageEl && pageEl.value) || "light",
  });
}

function stylePreviewHtml(style, name) {
  const look = Object.assign({ name: name || "Binder" }, style);
  const slots = binderSlots(look);
  const pockets = [];
  for (let i = 0; i < slots; i++) pockets.push('<span class="pocket"></span>');
  return (
    '<div class="style-preview" id="style-preview" aria-hidden="true">' +
      '<div class="sp-book" ' + binderLookAttrs(look) + '>' +
        '<div class="sp-cover"><div class="cover"><p>Zip binder</p><h2>' + escapeHtml(name || "Binder") + '</h2><div class="cover-rule"></div><p>Preview</p></div></div>' +
        '<div class="sp-page"><div class="page-face">' +
          '<div class="sp-header">Page 1 · add a name</div>' +
          '<div class="sp-pockets">' + pockets.join("") + "</div>" +
        "</div></div>" +
      "</div>" +
    "</div>"
  );
}

function formSlotsPerPage() {
  const el = document.querySelector('input[name="slots"]:checked');
  if (el) return Number(el.value) === 12 ? 12 : 9;
  const book = document.querySelector(".sp-book");
  if (book && book.getAttribute("data-slots") === "12") return 12;
  return 9;
}

function updateStylePreview() {
  const el = $("#style-preview");
  if (!el) return;
  const name = ($("#bf-name") && $("#bf-name").value.trim()) || ($("#bf-preview-name") && $("#bf-preview-name").value) || "Binder";
  const wrap = el.parentNode;
  const html = stylePreviewHtml(Object.assign(readBinderStyleFromForm(), { slotsPerPage: formSlotsPerPage() }), name);
  const tmp = document.createElement("div");
  tmp.innerHTML = html;
  wrap.replaceChild(tmp.firstChild, el);
}

function binderStyleFieldsHtml(style) {
  const st = normalizeBinderRecord(style || defaultBinderStyle());
  const swatches = COVER_PRESETS.map(function (p) {
    const on = st.coverPreset === p.id;
    return '<label class="swatch" title="' + escapeHtml(p.name) + '">' +
      '<input type="radio" name="coverPreset" value="' + p.id + '"' + (on ? " checked" : "") + '>' +
      '<span class="swatch-face" style="background:' + p.hex + '"></span>' +
      '<span class="swatch-name">' + escapeHtml(p.name) + "</span></label>";
  }).join("") +
    '<label class="swatch swatch-custom" title="Custom color">' +
      '<input type="radio" name="coverPreset" value="custom"' + (st.coverPreset === "custom" ? " checked" : "") + ">" +
      '<span class="swatch-face is-custom"><input id="bf-cover-custom" type="color" value="' + escapeHtml(st.coverColor) + '" aria-label="Custom cover color"></span>' +
      '<span class="swatch-name">Custom</span></label>';
  const finishes = COVER_FINISHES.map(function (f) {
    return '<label class="choice"><input type="radio" name="coverFinish" value="' + f.id + '"' + (st.coverFinish === f.id ? " checked" : "") + "><span>" + escapeHtml(f.name) + "</span></label>";
  }).join("");
  const pages = PAGE_STYLES.map(function (p) {
    return '<label class="choice"><input type="radio" name="pageStyle" value="' + p.id + '"' + (st.pageStyle === p.id ? " checked" : "") + "><span>" + escapeHtml(p.name) + "<small>" + escapeHtml(p.hint) + "</small></span></label>";
  }).join("");
  return (
    stylePreviewHtml(st, (style && style.name) || "Binder") +
    '<div class="field"><span class="label">Cover color</span><div class="swatch-grid">' + swatches + "</div></div>" +
    '<div class="field"><span class="label">Cover finish</span><div class="choice-row">' + finishes + "</div></div>" +
    '<div class="field"><span class="label">Page style</span><div class="choice-row">' + pages + "</div>" +
      '<p class="hint">Page color is just for this binder. It does not follow the app theme.</p></div>'
  );
}

function openNewBinder(editBinder) {
  const b = editBinder || null;
  openModal(
    "<h2>" + (b ? "Rename binder" : "New binder") + "</h2>" +
    '<form id="binder-form" data-edit="' + (b ? b.id : "") + '">' +
      '<div class="field"><label for="bf-name">Name</label>' +
        '<input id="bf-name" name="name" required maxlength="80" placeholder="e.g. Vault X 360" value="' + escapeHtml(b ? b.name : "") + '"></div>' +
      (b ? "" :
        '<div class="field"><span class="label">Capacity</span><div class="choice-row">' +
          '<label class="choice"><input type="radio" name="capacityMode" value="360" checked><span>360<small>usually 40 pages of 9</small></span></label>' +
          '<label class="choice"><input type="radio" name="capacityMode" value="480"><span>480<small>usually 40 pages of 12</small></span></label>' +
          '<label class="choice"><input type="radio" name="capacityMode" value="custom"><span>Custom<small>type a number</small></span></label>' +
        '</div><input id="bf-custom" name="customCapacity" type="number" min="1" step="1" placeholder="Custom card count" style="margin-top:8px;display:none"></div>' +
        '<div class="field"><span class="label">Pockets per page</span><div class="choice-row">' +
          '<label class="choice"><input type="radio" name="slots" value="9" checked><span>9 pockets<small>3 × 3</small></span></label>' +
          '<label class="choice"><input type="radio" name="slots" value="12"><span>12 pockets<small>4 columns × 3 rows</small></span></label>' +
        "</div></div>" +
        binderStyleFieldsHtml({ name: "Vault X 360" })
      ) +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="modal-cancel">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">' + (b ? "Save name" : "Create binder") + "</button>" +
      "</div></form>"
  );
}

function openCustomizeBinder(binder) {
  if (!binder) return;
  const st = normalizeBinderRecord(binder);
  openModal(
    "<h2>Customize binder</h2>" +
    '<form id="customize-form" data-id="' + binder.id + '">' +
      '<p class="muted" style="margin-top:0">' + escapeHtml(binder.name) + "</p>" +
      '<input type="hidden" id="bf-preview-name" value="' + escapeHtml(binder.name) + '">' +
      binderStyleFieldsHtml(st) +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="modal-cancel">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">Save look</button>' +
      "</div></form>"
  );
}

function openPageForm(opts) {
  const binderId = opts.binderId;
  const page = opts.page || null;
  const number = page ? page.pageNumber : maxPageNumber(binderById(binderId) || { id: binderId }) + (page ? 0 : 1);
  openModal(
    "<h2>" + (page ? "Rename page" : "Add a page") + "</h2>" +
    '<form id="page-form" data-binder="' + binderId + '" data-page="' + (page ? page.id : "") + '">' +
      '<div class="field"><label for="pf-number">Page number</label>' +
        '<input id="pf-number" name="pageNumber" type="number" min="1" step="1" required value="' + number + '"' + (page ? " readonly" : "") + "></div>" +
      '<div class="field"><label for="pf-name">Page name (optional)</label>' +
        '<input id="pf-name" name="pageName" maxlength="120" placeholder="e.g. Rebecca Guay art" value="' + escapeHtml(page ? (page.name || "") : "") + '">' +
        '<p class="hint">A name sits on the page header, it does not replace the number.</p></div>' +
      '<div class="dialog-actions">' +
        '<button type="button" class="btn" data-action="modal-cancel">Cancel</button>' +
        '<button type="submit" class="btn btn-primary">' + (page ? "Save" : "Add page") + "</button>" +
      "</div></form>"
  );
}

function applyTheme(theme) {
  state.theme = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", state.theme);
  try { localStorage.setItem(THEME_KEY, state.theme); } catch (err) {}
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = state.theme === "light" ? "#e8e2d6" : "#121015";
}

function toggleTheme() {
  applyTheme(state.theme === "dark" ? "light" : "dark");
  render();
}

async function deleteBinder(id) {
  const pages = pagesFor(id);
  const cards = state.cards.filter(function (c) { return c.binderId === id; });
  for (const card of cards) await storeDelete("cards", card.id);
  for (const page of pages) await storeDelete("pages", page.id);
  await storeDelete("binders", id);
  await reloadCollection();
}

async function deleteCard(id) {
  await storeDelete("cards", id);
  await reloadCollection();
  closePanel();
  render();
  toast("Card removed.");
}

// ---------- Events ----------

function bindGlobalEvents() {
  document.addEventListener("click", onAppClick);
  document.addEventListener("submit", onAppSubmit);
  document.addEventListener("change", onAppChange);
  document.addEventListener("input", onAppInput);
  document.addEventListener("focusout", function (event) {
    if (event.target && event.target.getAttribute && event.target.getAttribute("data-role") === "page-name" && state.pageEdit) {
      // Esc sets pageEdit to null before blur fires, so a cancel never saves.
      setTimeout(function () { if (state.pageEdit) commitPageEdit(); }, 0);
    }
  });
  document.addEventListener("keydown", onAppKey);
  document.addEventListener("pointerdown", onPointerDown);
  document.addEventListener("pointermove", onPointerMove);
  document.addEventListener("pointerup", onPointerUp);
  document.addEventListener("pointercancel", onPointerUp);
  window.addEventListener("resize", onResize);
  $("#import-file").addEventListener("change", onImportFile);
  $("#backup-input").addEventListener("change", onBackupFile);
  $("#camera-input").addEventListener("change", onScanPhoto);
  $("#upload-input").addEventListener("change", onScanPhoto);
  $("#modal-root").addEventListener("click", function (event) {
    if (event.target.id === "modal-root") closeModal();
  });
  $("#panel-root").addEventListener("click", function (event) {
    if (event.target.id === "panel-root") closePanel();
  });
}

const curlDrag = { active: false, dir: 1, startX: 0, width: 1, pointerId: 0 };
let swipe = { tracking: false, x: 0, y: 0 };
let resizeTimer = 0;
let lastTap = { id: "", at: 0 };

function onResize() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(function () {
    if (state.route.name === "binder") render();
  }, 150);
}

let lastPointer = { type: "mouse", x: 0, y: 0 };
let suppressPageClickUntil = 0;

function onPointerDown(event) {
  lastPointer = { type: event.pointerType || "mouse", x: event.clientX, y: event.clientY };
  if (event.target.closest && event.target.closest(".page-header, input, textarea, select")) {
    swipe.tracking = false;
    return;
  }
  const cardEl = event.target.closest && event.target.closest("[data-card]");
  const curl = event.target.closest && event.target.closest('[data-action="curl-start"]');
  if (curl && !cardEl) {
    event.preventDefault();
    const dir = Number(curl.getAttribute("data-dir")) || 1;
    const book = $("#book");
    const rect = book ? book.getBoundingClientRect() : { width: 300, left: 0, right: 300 };
    curlDrag.active = true;
    curlDrag.dir = dir;
    curlDrag.startX = event.clientX;
    curlDrag.width = Math.max(80, (binderMode() === "spread" ? rect.width / 2 : rect.width));
    curlDrag.pointerId = event.pointerId;
    try { curl.setPointerCapture(event.pointerId); } catch (err) {}
    beginFlip(dir);
    return;
  }
  if (cardEl) {
    onCardPointerDown(event, cardEl);
    return;
  }
  if (state.route.name === "binder" && event.target.closest && event.target.closest("#binder-stage")) {
    swipe.tracking = true;
    swipe.x = event.clientX;
    swipe.y = event.clientY;
  }
}

function onPointerMove(event) {
  if (curlDrag.active && event.pointerId === curlDrag.pointerId) {
    event.preventDefault();
    const dx = event.clientX - curlDrag.startX;
    let p = curlDrag.dir === 1 ? (-dx / curlDrag.width) : (dx / curlDrag.width);
    p = clamp(p, 0, 1);
    state.flip.progress = p;
    applyFlipTransform();
    return;
  }
  if (drag.cardId && !drag.active) {
    const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    if (event.pointerType === "touch" && dist > 14) {
      clearDragTimers();
      drag.cardId = null;
    } else if (event.pointerType !== "touch" && dist > 6) {
      clearTimeout(drag.readyTimer);
      pickupCard(drag.cardId, event.clientX, event.clientY);
    }
  }
  if (drag.active) {
    event.preventDefault();
    moveGhost(event.clientX, event.clientY);
    const target = dropTargetFromPoint(event.clientX, event.clientY);
    highlightDrop(target);
    maybeEdgeFlip(event.clientX);
    return;
  }
}

async function onPointerUp(event) {
  if (curlDrag.active && (event.pointerId === curlDrag.pointerId || event.type === "pointercancel")) {
    curlDrag.active = false;
    suppressPageClickUntil = Date.now() + 450;
    const p = state.flip.progress;
    if (p >= 0.28) animateFlipTo(1, true);
    else animateFlipTo(0, false);
    return;
  }
  if (drag.readyTimer) { clearTimeout(drag.readyTimer); drag.readyTimer = 0; }
  if (drag.active) {
    event.preventDefault();
    suppressPageClickUntil = Date.now() + 450;
    await endDrag(event.clientX, event.clientY);
    return;
  }
  const cardEl = event.target.closest && event.target.closest("[data-card]");
  if (cardEl && !state.tapMove && drag.cardId === cardEl.getAttribute("data-card")) {
    const dist = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
    drag.cardId = null;
    if (dist < 10) {
      const now = Date.now();
      lastTap = { id: cardEl.getAttribute("data-card"), at: now };
      openCardPanel(cardEl.getAttribute("data-card"));
      return;
    }
  }
  drag.cardId = null;
  if (swipe.tracking) {
    swipe.tracking = false;
    if (state.route.name === "binder" && !event.target.closest("[data-card]")) {
      const dx = event.clientX - swipe.x;
      const dy = event.clientY - swipe.y;
      if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.2) {
        suppressPageClickUntil = Date.now() + 450;
        flipBy(dx < 0 ? 1 : -1);
      }
    }
  }
}

// Clicking the right page turns forward, the left page turns back.
// Cards still open their details; headers, menus and pockets in tap-to-move mode are left alone.
function maybeClickFlip(event) {
  if (state.route.name !== "binder" || state.flip.active || state.flip.animating) return false;
  if (Date.now() < suppressPageClickUntil) return false;
  if (state.tapMove || state.selectedCardId || state.pageEdit || state.openMenu) return false;
  const t = event.target;
  if (!t.closest || !t.closest("#book")) return false;
  if (t.closest("[data-card], .page-header, .menu-pop, button, input, a")) return false;
  if (Math.hypot(event.clientX - lastPointer.x, event.clientY - lastPointer.y) > 8) return false;
  const mode = binderMode();
  // On phones a tap on an empty pocket should not turn the page; swipe or the arrows do that.
  if (mode === "single" && lastPointer.type !== "mouse") return false;
  const pageEl = t.closest(".page");
  let dir = 0;
  if (mode === "spread") {
    if (pageEl) {
      // Opening the cover always turns forward.
      dir = (pageEl.querySelector(".cover") && state.viewIndex === 0) ? 1 : (pageEl.getAttribute("data-side") === "left" ? -1 : 1);
    }
  } else {
    const book = $("#book").getBoundingClientRect();
    dir = event.clientX < book.left + book.width * 0.35 ? -1 : 1;
  }
  if (!dir) return false;
  const binder = binderById(state.route.id);
  if (!binder) return false;
  const next = state.viewIndex + dir;
  if (next < 0 || next > viewCount(binder, mode) - 1) return false;
  event.preventDefault();
  flipBy(dir);
  return true;
}

async function onAppClick(event) {
  // Pocket tap-to-move onto empty pocket
  if (state.tapMove && state.selectedCardId && event.target.closest && event.target.closest(".pocket") && !event.target.closest("[data-card]")) {
    event.preventDefault();
    await tapMoveToPocket(event.target.closest(".pocket"));
    return;
  }
  if (state.tapMove && state.selectedCardId && event.target.closest && event.target.closest("[data-tray]") && !event.target.closest("[data-card]")) {
    await moveCard(state.selectedCardId, { type: "tray" });
    state.selectedCardId = null;
    render();
    return;
  }

  const actionEl = event.target.closest("[data-action]");
  if (actionEl && actionEl.closest("a") && actionEl.closest("a") !== actionEl) {
    event.preventDefault();
    event.stopPropagation();
  }
  if (!actionEl && maybeClickFlip(event)) return;
  if (!actionEl) {
    if (state.openMenu && !event.target.closest(".card-menu") && !event.target.closest(".menu-pop")) {
      state.openMenu = null;
      render();
    }
    return;
  }
  const action = actionEl.getAttribute("data-action");
  const id = actionEl.getAttribute("data-id");
  const binderId = actionEl.getAttribute("data-binder");

  if (action === "modal-cancel") return closeModal();
  if (action === "confirm-yes") return finishConfirm(true);
  if (action === "confirm-no") return finishConfirm(false);
  if (action === "close-panel") return closePanel();
  if (action === "new-binder") return openNewBinder();
  if (action === "customize-binder") {
    state.openMenu = null;
    render();
    return openCustomizeBinder(binderById(id) || binderById(state.route.id));
  }
  if (action === "toggle-theme") return toggleTheme();
  if (action === "import-open") {
    state.importPreview = null;
    return openImportModal({ binderId: binderId || "" });
  }
  if (action === "import-pick-file") return $("#import-file").click();
  if (action === "import-run") return runImport();
  if (action === "export-json") return exportJson();
  if (action === "export-csv") return exportCsv();
  if (action === "import-backup") return $("#backup-input").click();
  if (action === "binder-menu") {
    event.preventDefault();
    event.stopPropagation();
    state.openMenu = state.openMenu === id ? null : id;
    render();
    return;
  }
  if (action === "reader-menu") {
    event.preventDefault();
    event.stopPropagation();
    const key = "reader-" + id;
    state.openMenu = state.openMenu === key ? null : key;
    render();
    return;
  }
  if (action === "rename-binder") {
    const b = binderById(id);
    if (b) openNewBinder(b);
    return;
  }
  if (action === "delete-binder") {
    const ok = await askConfirm({
      title: "Delete this binder?",
      body: "The binder, its pages, and the cards in it will be removed from this browser.",
      confirmLabel: "Delete binder",
      danger: true,
    });
    if (ok) {
      await deleteBinder(id);
      go("#/binders");
      toast("Binder deleted.");
    }
    return;
  }
  if (action === "add-page") return openPageForm({ binderId: binderId || state.route.id });
  if (action === "rename-page-here") {
    const binder = binderById(state.route.id);
    if (!binder) return;
    const spread = spreadFor(binder, state.viewIndex, binderMode());
    const n = typeof spread.left === "number" ? spread.left : (spread.right || 1);
    startPageEdit(n);
    return;
  }
  if (action === "edit-page-name") {
    event.preventDefault();
    event.stopPropagation();
    startPageEdit(Number(actionEl.getAttribute("data-page-number")));
    return;
  }
  if (action === "page-menu") {
    event.preventDefault();
    event.stopPropagation();
    const key = "page-" + actionEl.getAttribute("data-page-number");
    state.openMenu = state.openMenu === key ? null : key;
    render();
    return;
  }
  if (action === "clear-page-name") {
    state.openMenu = null;
    await savePageName(state.route.id, Number(actionEl.getAttribute("data-page-number")), "");
    render();
    toast("Page name removed.");
    return;
  }
  if (action === "tray-color") {
    const c = actionEl.getAttribute("data-color");
    state.trayFilter.color = state.trayFilter.color === c ? "" : c;
    state.trayLimit = 200;
    saveTrayFilter();
    return updateTrayList();
  }
  if (action === "tray-clear") {
    state.trayFilter = Object.assign(defaultTrayFilter(), { sort: state.trayFilter.sort });
    state.trayLimit = 200;
    saveTrayFilter();
    const f = $("#tray-filter");
    if (f) f.outerHTML = trayFilterHtml();
    return updateTrayList();
  }
  if (action === "tray-more") {
    state.trayLimit += 200;
    return updateTrayList();
  }
  if (action === "flip-forward") return flipBy(1);
  if (action === "flip-back") return flipBy(-1);
  if (action === "undo") return undoLast();
  if (action === "toggle-tray") { state.trayOpen = !state.trayOpen; render(); return; }
  if (action === "toggle-tap-move") {
    state.tapMove = !state.tapMove;
    state.selectedCardId = null;
    render();
    toast(state.tapMove ? "Tap a card, then tap a pocket." : "Drag is back on. Long-press on a phone to pick a card up.");
    return;
  }
  if (action === "goto-card") return goToCard(id);
  if (action === "set-foil") {
    if (state.panel) { state.panel.foil = actionEl.getAttribute("data-foil") === "true"; renderPanel(); }
    return;
  }
  if (action === "pick-suggestion") {
    applyNameToPanel(actionEl.getAttribute("data-name"), { exact: true });
    return;
  }
  if (action === "change-print-card") {
    const p = state.panel;
    if (!p || !p.draft || !p.draft.name) return;
    if (p.showPrints) { p.showPrints = false; renderPanel(); return; }
    p.busy = true; renderPanel();
    try { p.prints = await fetchPrints(p.draft.name); p.showPrints = true; }
    catch (err) { toast(err.message || "Could not load printings."); }
    p.busy = false; renderPanel();
    return;
  }
  if (action === "pick-print") {
    const p = state.panel;
    const print = p && (p.prints || []).find(function (x) { return x.scryfallId === id; });
    if (print) {
      p.draft = print;
      p.query = print.name;
      p.showPrints = false;
      renderPanel();
    }
    return;
  }
  if (action === "save-card-edit") return saveCardEdit();
  if (action === "delete-card") {
    const ok = await askConfirm({
      title: "Remove this card?",
      body: "It will leave this collection. You can import it again later.",
      confirmLabel: "Remove",
      danger: true,
    });
    if (ok) await deleteCard(id);
    return;
  }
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
  if (action === "take-photo") return $("#camera-input").click();
  if (action === "upload-photo") return $("#upload-input").click();
  if (action === "curl-start") return; // handled in pointerdown
}

async function onAppSubmit(event) {
  const form = event.target;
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
    const binder = normalizeBinderRecord({
      id: uid(),
      name: name,
      capacity: capacity,
      slotsPerPage: slots === 12 ? 12 : 9,
      createdAt: new Date().toISOString(),
      coverPreset: readBinderStyleFromForm().coverPreset,
      coverColor: readBinderStyleFromForm().coverColor,
      coverFinish: readBinderStyleFromForm().coverFinish,
      pageStyle: readBinderStyleFromForm().pageStyle,
    });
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
      for (const c of related) { c.pageName = pageName; await storePut("cards", c); }
      await reloadCollection();
      closeModal();
      render();
      toast("Page updated.");
      return;
    }
    if (pageByNumber(binderId, pageNumber)) return toast("That page number is already used in this binder.");
    await ensurePage(binderId, pageNumber, pageName);
    await reloadCollection();
    closeModal();
    toast("Page added.");
    render();
    return;
  }
  if (form.id === "customize-form") {
    event.preventDefault();
    const b = binderById(form.getAttribute("data-id"));
    if (!b) return;
    const look = readBinderStyleFromForm();
    b.coverPreset = look.coverPreset;
    b.coverColor = look.coverColor;
    b.coverFinish = look.coverFinish;
    b.pageStyle = look.pageStyle;
    await storePut("binders", b);
    await reloadCollection();
    closeModal();
    render();
    toast("Binder look saved.");
    return;
  }
}

function onAppChange(event) {
  const el = event.target;
  if (el.name === "coverPreset" || el.name === "coverFinish" || el.name === "pageStyle") {
    if (el.name === "coverPreset" && el.value !== "custom") {
      const p = COVER_PRESETS.find(function (x) { return x.id === el.value; });
      if (p && $("#bf-cover-custom")) $("#bf-cover-custom").value = p.hex;
    }
    updateStylePreview();
  }
  if (el.id === "bf-cover-custom") {
    const custom = document.querySelector('input[name="coverPreset"][value="custom"]');
    if (custom) custom.checked = true;
    updateStylePreview();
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
    updateStylePreview();
  }
  if (el.name === "slots") updateStylePreview();
  if (el.name === "import-dups" && state.importPreview) state.importPreview.dupMode = el.value;
  if (state.panel && el.getAttribute && el.getAttribute("data-role") === "edit-flag") state.panel.flags[el.getAttribute("data-flag")] = el.checked;
  if (el.getAttribute && el.getAttribute("data-role") === "tray-filter") {
    state.trayFilter[el.getAttribute("data-key")] = el.value;
    state.trayLimit = 200;
    saveTrayFilter();
    updateTrayList();
  }
  if (el.name === "import-dest") {
    const opts = $("#import-binder-opts");
    if (opts) opts.style.display = el.value === "binder" ? "block" : "none";
    if (state.importPreview) { state.importPreview.dest = el.value; state.importPreview.destTouched = true; }
  }
}

function onAppInput(event) {
  const el = event.target;
  const role = el.getAttribute("data-role");
  if (role === "edit-name") typeInCardEdit(el.value);
  if (el.id === "bf-name" || el.id === "bf-cover-custom") updateStylePreview();
  if (role === "page-name" && state.pageEdit) state.pageEdit.value = el.value;
  if (state.panel && role === "edit-price") state.panel.purchasePrice = el.value;
  if (state.panel && role === "edit-currency") state.panel.purchaseCurrency = el.value;
  if (role === "tray-q") {
    state.trayFilter.q = el.value;
    state.trayLimit = 200;
    saveTrayFilter();
    updateTrayList();
  }
  if (role === "import-paste") {
    if (!state.importPreview) state.importPreview = {};
    state.importPreview.text = el.value;
    state.importPreview.fileName = state.importPreview.fileName || "pasted.txt";
    refreshImportParse();
    const btn = document.querySelector('[data-action="import-run"]');
    const n = state.importPreview.parsed && state.importPreview.parsed.drafts
      ? expandQuantities(state.importPreview.parsed.drafts).length : 0;
    if (btn) btn.disabled = !n;
  }
}

function onAppKey(event) {
  if (event.target && event.target.getAttribute && event.target.getAttribute("data-role") === "page-name") {
    if (event.key === "Enter") { event.preventDefault(); commitPageEdit(); return; }
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancelPageEdit(); return; }
    return;
  }
  if (event.key === "Escape") {
    if (!$("#modal-root").hidden) { closeModal(); return; }
    if (state.panel) { closePanel(); return; }
    if (state.openMenu) { state.openMenu = null; render(); return; }
    if (state.selectedCardId) { state.selectedCardId = null; render(); return; }
  }
  if ((event.key === "z" || event.key === "Z") && (event.metaKey || event.ctrlKey) && !event.shiftKey) {
    if (event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA")) return;
    event.preventDefault();
    undoLast();
    return;
  }
  if (event.key === "Enter" && event.target.getAttribute && event.target.getAttribute("data-role") === "edit-name") {
    event.preventDefault();
    clearTimeout(autoTimers["card-edit"]);
    applyNameToPanel(event.target.value, { exact: false });
    return;
  }
  if (state.route.name === "binder" && !state.panel && $("#modal-root").hidden) {
    if (event.target && (event.target.tagName === "INPUT" || event.target.tagName === "TEXTAREA" || event.target.tagName === "SELECT")) return;
    if (event.key === "ArrowRight" || event.key === "PageDown") { event.preventDefault(); flipBy(1); }
    if (event.key === "ArrowLeft" || event.key === "PageUp") { event.preventDefault(); flipBy(-1); }
  }
}

async function onImportFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const text = await file.text();
  if (file.name.toLowerCase().endsWith(".json") || text.trim().charAt(0) === "{") {
    try {
      const data = JSON.parse(text);
      if (data && data.binders && data.cards) {
        closeModal();
        const mode = await askConfirm({
          title: "Restore this JSON backup?",
          body: "Replace everything in this browser with the backup? Cancel, then we can talk — this confirm is only replace. Use Backup to merge if you prefer not to replace.",
          confirmLabel: "Replace with backup",
          danger: true,
        });
        // Always offer replace from this path; user can cancel.
        if (mode) await restoreBackup(data, "replace");
        return;
      }
    } catch (err) {}
  }
  state.importPreview = state.importPreview || {};
  state.importPreview.fileName = file.name;
  state.importPreview.text = text;
  refreshImportParse();
  openImportModal({ binderId: state.importPreview.binderId });
}

async function onBackupFile(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  let data;
  try { data = JSON.parse(await file.text()); }
  catch (err) { return toast("That file is not valid JSON."); }
  await restoreBackup(data, "replace");
}

async function onScanPhoto(event) {
  const file = event.target.files && event.target.files[0];
  event.target.value = "";
  if (!file) return;
  const mount = $("#scan-mount");
  if (mount) mount.innerHTML = "<p class='muted'>Loading the experimental reader…</p>";
  try {
    await loadScanEngine();
    const url = URL.createObjectURL(file);
    const results = await window.__mtgScanEngine.runRecognition(url, { slotsPerPage: 9, autoDetect: true });
    const ok = (results || []).filter(function (r) { return r.ok && r.card && r.card.name; });
    if (mount) {
      mount.innerHTML = "<p>" + ok.length + " of " + (results || []).length + " pockets were read. They will be added to the inbox.</p>" +
        "<div class='tray-list'>" + ok.map(function (r) {
          const c = r.card;
          return '<div class="tray-card">' + (c.imageSmall ? '<img src="' + escapeHtml(c.imageSmall) + '" alt="">' : "") + "</div>";
        }).join("") + "</div>";
    }
    const now = new Date().toISOString();
    const recs = ok.map(function (r) {
      const c = r.card;
      return normalizeCardRecord({
        id: uid(),
        binderId: null, pageId: null, pageNumber: null, slotIndex: null,
        empty: false,
        scryfallId: c.scryfallId, name: c.name, set: c.set, setName: c.setName,
        collectorNumber: c.collectorNumber, imageUrl: c.imageUrl, imageSmall: c.imageSmall,
        finishes: c.finishes || [], prices: c.prices || null,
        foil: false, dateAdded: now,
      });
    });
    await storePutMany("cards", recs);
    await reloadCollection();
    toast(recs.length + " card" + (recs.length === 1 ? "" : "s") + " added to the inbox.");
  } catch (err) {
    if (mount) mount.innerHTML = '<p class="hint" style="color:var(--red)">' + escapeHtml(err.message || String(err)) + "</p>";
  }
}

function loadScanEngine() {
  if (window.__mtgScanEngine && window.__mtgScanEngine.runRecognition) return Promise.resolve(window.__mtgScanEngine);
  return new Promise(function (resolve, reject) {
    const s = document.createElement("script");
    s.src = "./js/v1-recognition-source.js";
    s.onload = function () {
      if (window.__mtgScanEngine && window.__mtgScanEngine.runRecognition) resolve(window.__mtgScanEngine);
      else reject(new Error("The experimental reader did not load correctly."));
    };
    s.onerror = function () { reject(new Error("Could not load the experimental reader.")); };
    document.head.appendChild(s);
  });
}

// Cards saved before 2.1 have no colors or type line; fetch them quietly so the inbox filters work.
let backfillRunning = false;
async function backfillCardMeta() {
  if (backfillRunning) return 0;
  const need = liveCards().filter(function (c) { return c.scryfallId && !c.typeLine; });
  if (!need.length) return 0;
  backfillRunning = true;
  let fixed = 0;
  try {
    const ids = Array.from(new Set(need.map(function (c) { return c.scryfallId; })));
    const meta = {};
    for (let i = 0; i < ids.length; i += COLLECTION_BATCH) {
      const chunk = ids.slice(i, i + COLLECTION_BATCH);
      const res = await scryfallPost("/cards/collection", { identifiers: chunk.map(function (id) { return { id: id }; }) });
      ((res && res.data) || []).forEach(function (raw) { meta[raw.id] = normalizeCard(raw); });
    }
    const changed = [];
    need.forEach(function (c) {
      const m = meta[c.scryfallId];
      if (!m) return;
      c.colors = m.colors; c.colorIdentity = m.colorIdentity; c.typeLine = m.typeLine; c.cmc = m.cmc;
      if (!c.prices && m.prices) c.prices = m.prices;
      changed.push(c);
    });
    if (changed.length) await storePutMany("cards", changed);
    fixed = changed.length;
    foldCache.clear();
    if (fixed && (state.route.name === "inbox" || state.trayOpen)) updateTrayList();
  } catch (err) {
    // Offline is fine: filters by name and set still work.
  } finally {
    backfillRunning = false;
  }
  return fixed;
}

// ---------- Boot ----------

async function init() {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved) applyTheme(saved);
  } catch (err) {}
  try {
    await openDb();
    await reloadCollection();
    await migrateRecords();
  } catch (err) {
    $("#app").innerHTML = '<div class="empty-state"><h2>Could not open local storage</h2><p>' + escapeHtml(err.message || String(err)) + "</p></div>";
    return;
  }
  state.ready = true;
  state.route = parseHash();
  if (state.route.name === "search") state.searchQuery = state.route.q || "";
  if (state.route.name === "binder") state.viewIndex = state.route.v || 0;
  render();
  window.addEventListener("hashchange", function () {
    state.route = parseHash();
    state.openMenu = null;
    if (state.route.name === "search" && state.route.q) state.searchQuery = state.route.q;
    if (state.route.name === "binder") state.viewIndex = state.route.v || 0;
    if (state.route.name !== "binder") state.flip = { active: false, progress: 0, direction: 1, animating: false };
    render();
  });
  bindGlobalEvents();
  setTimeout(backfillCardMeta, 1500);
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();

window.__mtgBinder = {
  version: APP_VERSION,
  getState: function () { return state; },
  render: render,
  go: go,
  flipBy: flipBy,
  setFlipProgress: setFlipProgress,
  beginFlip: beginFlip,
  finishFlip: finishFlip,
  animateFlipTo: animateFlipTo,
  applyFlipTransform: applyFlipTransform,
  moveCard: moveCard,
  undoLast: undoLast,
  goToCard: goToCard,
  detectAndParse: detectAndParse,
  parseManaBoxCsv: parseManaBoxCsv,
  parseTextList: parseTextList,
  expandQuantities: expandQuantities,
  resolveCollection: resolveCollection,
  placeInBinder: placeInBinder,
  runImport: runImport,
  openImportModal: openImportModal,
  openCardPanel: openCardPanel,
  closePanel: closePanel,
  saveCardEdit: saveCardEdit,
  buildExportPayload: buildExportPayload,
  exportCsv: exportCsv,
  exportJson: exportJson,
  clearAllData: clearAllData,
  storePut: storePut,
  storePutMany: storePutMany,
  reloadCollection: reloadCollection,
  binderMode: binderMode,
  viewCount: viewCount,
  spreadFor: spreadFor,
  applyTheme: applyTheme,
  trayCards: trayCards,
  normalizeCard: normalizeCard,
  lookupNamed: lookupNamed,
  savePageName: savePageName,
  restoreBackup: restoreBackup,
  startPageEdit: startPageEdit,
  pageTitle: pageTitle,
  normalizeBinderRecord: normalizeBinderRecord,
  layoutFor: layoutFor,
  slotCoords: slotCoords,
  binderLook: binderLook,
  COVER_PRESETS: COVER_PRESETS,
  openCustomizeBinder: openCustomizeBinder,
  openNewBinder: openNewBinder,
  importFromText: async function (text, filename, dest) {
    const parsed = detectAndParse(text, filename || "");
    if (parsed.kind === "backup") {
      await restoreBackup(parsed.data, (dest && dest.mode) || "replace");
      return { ok: true, kind: "backup" };
    }
    if (parsed.error) return { ok: false, error: parsed.error, parsed: parsed };
    const res = await importDrafts(parsed.drafts || [], dest || { type: "tray" });
    res.kind = parsed.kind;
    return res;
  },
  importDrafts: importDrafts,
  planDuplicates: planDuplicates,
  filteredTray: function () { return filteredTray(); },
  setTrayFilter: function (patch) { Object.assign(state.trayFilter, patch || {}); saveTrayFilter(); render(); },
  totalPages: totalPages,
  binderValue: binderValue,
  backfillCardMeta: backfillCardMeta,
};
