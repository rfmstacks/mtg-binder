/* ============================================================
   Binder Catalog
   Photograph a binder page, read the cards, and remember
   exactly which binder, page, and pocket each one lives in.
   Everything is stored in this browser unless you export a backup.
   ============================================================ */

"use strict";

const DB_NAME = "mtg-binder-catalog";
const DB_VERSION = 1;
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
  return {
    scryfallId: c.id,
    name: c.name,
    set: String(c.set || "").toUpperCase(),
    setName: c.set_name || "",
    collectorNumber: c.collector_number || "",
    imageUrl: images.normal || images.large || images.small || "",
    imageSmall: images.small || images.normal || "",
  };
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

function slotQuad(pageQuad, row, col, rows, cols, inset) {
  const unit = [
    { x: 0, y: 0 },
    { x: cols, y: 0 },
    { x: cols, y: rows },
    { x: 0, y: rows },
  ];
  const h = findHomography(unit, pageQuad);
  const m = inset || 0;
  const pts = [
    { x: col + m, y: row + m },
    { x: col + 1 - m, y: row + m },
    { x: col + 1 - m, y: row + 1 - m },
    { x: col + m, y: row + 1 - m },
  ];
  return pts.map(function (p) { return applyH(h, p.x, p.y); });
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

function titleStripCanvas(cardCanvas) {
  // Skip the card border and stop before the art. This fixed window
  // matches common modern and classic frames well enough for v1.
  const x = Math.round(cardCanvas.width * 0.03);
  const y = Math.round(cardCanvas.height * 0.02);
  const sw = Math.round(cardCanvas.width * 0.74);
  const sh = Math.max(10, Math.round(cardCanvas.height * 0.058));
  const scale = 5;
  const pad = 24;
  const out = document.createElement("canvas");
  out.width = sw * scale + pad * 2;
  out.height = sh * scale + pad * 2;
  const ctx = out.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(cardCanvas, x, y, sw, sh, pad, pad, sw * scale, sh * scale);
  const img = ctx.getImageData(0, 0, out.width, out.height);
  const d = img.data;
  let min = 255;
  let max = 0;
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i] = d[i + 1] = d[i + 2] = g;
    if (g < min) min = g;
    if (g > max) max = g;
  }
  const range = Math.max(1, max - min);
  for (let i = 0; i < d.length; i += 4) {
    let v = (d[i] - min) / range;
    v = Math.pow(Math.max(0, Math.min(1, v)), 0.9) * 255;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return out;
}

function looksEmpty(cardCanvas) {
  const ctx = cardCanvas.getContext("2d");
  const w = cardCanvas.width;
  const h = cardCanvas.height;
  const img = ctx.getImageData(0, 0, w, h);
  let sum = 0;
  let sum2 = 0;
  let n = 0;
  const step = 8;
  for (let y = 0; y < h; y += step) {
    for (let x = 0; x < w; x += step) {
      const i = (y * w + x) * 4;
      const g = 0.299 * img.data[i] + 0.587 * img.data[i + 1] + 0.114 * img.data[i + 2];
      sum += g;
      sum2 += g * g;
      n++;
    }
  }
  const mean = sum / n;
  const variance = sum2 / n - mean * mean;
  return variance < 70 && mean < 50;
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
      const quad = slotQuad(corners, r, c, rows, cols, inset);
      const data = warpQuad(src, photoCanvas.width, photoCanvas.height, quad, outW, outH);
      const canvas = canvasFromImageData(data);
      slots.push({
        index: r * cols + c,
        row: r,
        col: c,
        cropCanvas: canvas,
        titleCanvas: titleStripCanvas(canvas),
        emptyGuess: looksEmpty(canvas),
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

function renderCard(app, id) {
  const card = cardById(id);
  if (!card) {
    app.innerHTML = '<p class="lede">That card was not found.</p><p><a href="#/binders">Back to binders</a></p>';
    return;
  }
  const binder = binderById(card.binderId);
  const page = pageById(card.pageId);
  app.innerHTML =
    '<div class="crumb"><a href="#/binders">Binders</a> <span aria-hidden="true">/</span> ' +
      '<a href="#/binder/' + card.binderId + '">' + escapeHtml(binder ? binder.name : "Binder") + "</a> " +
      '<span aria-hidden="true">/</span> ' +
      '<a href="#/page/' + card.pageId + '">' + escapeHtml(page ? pageTitle(page) : "Page") + "</a>" +
    "</div>" +
    '<div class="view-head"><h1>' + escapeHtml(card.empty ? "Empty pocket" : card.name) + "</h1></div>" +
    '<div class="detail-wrap">' +
      (card.imageUrl && !card.empty ? '<img src="' + escapeHtml(card.imageUrl) + '" alt="">' : "") +
      '<div class="panel">' +
        "<dl class='kv'>" +
          "<dt>Binder</dt><dd>" + escapeHtml(binder ? binder.name : "—") + "</dd>" +
          "<dt>Page</dt><dd>" + (page ? escapeHtml(pageTitle(page)) : "—") + "</dd>" +
          "<dt>Pocket</dt><dd>" + escapeHtml(slotLabel(card, binder)) + "</dd>" +
          "<dt>Set</dt><dd>" + escapeHtml(card.setName ? (card.setName + " (" + card.set + ")") : (card.set || "—")) + "</dd>" +
          "<dt>Number</dt><dd>" + escapeHtml(card.collectorNumber || "—") + "</dd>" +
          "<dt>Added</dt><dd>" + escapeHtml(fmtDate(card.dateAdded)) + "</dd>" +
        "</dl>" +
        '<div class="dialog-actions">' +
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
          "<h3>" + escapeHtml(card.name) + "</h3>" +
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
          '<p class="help-box">Drag the gold corners (and the mid-edge dots) so the grid sits on the card pockets. A little inset is fine — it keeps the plastic frame out of the name bar.</p>' +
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
      '<p class="lede">Confirm each card, pick a different printing, type a correction, or mark a pocket empty. Then save the page.</p>' +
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
  const setLine = slot.card && slot.status !== "empty"
    ? escapeHtml(slot.card.setName + " · " + slot.card.set + " #" + slot.card.collectorNumber)
    : (slot.ocrText ? "Read as: " + escapeHtml(slot.ocrText) : "We could not read a name here.");
  const thumb = slot.card && slot.card.imageSmall && slot.status !== "empty"
    ? '<img src="' + escapeHtml(slot.card.imageSmall) + '" alt="">'
    : (slot.cropCanvas ? '<canvas data-slot-canvas="' + slot.index + '"></canvas>' : "");
  const prints = slot.showPrints && slot.prints
    ? '<div class="print-grid">' + slot.prints.map(function (p) {
        const sel = slot.card && p.scryfallId === slot.card.scryfallId ? " is-selected" : "";
        return '<button type="button" class="print-opt' + sel + '" data-action="pick-print" data-slot="' + slot.index + '" data-id="' + p.scryfallId + '">' +
          (p.imageSmall ? '<img src="' + escapeHtml(p.imageSmall) + '" alt="">' : "") +
          "<small>" + escapeHtml(p.set + " #" + p.collectorNumber) + "</small></button>";
      }).join("") + "</div>"
    : "";
  const suggestions = slot.suggestions && slot.suggestions.length
    ? '<div class="suggest-list">' + slot.suggestions.map(function (name, i) {
        return '<button type="button" data-action="pick-suggestion" data-slot="' + slot.index + '" data-name="' + escapeHtml(name) + '">' + escapeHtml(name) + "</button>";
      }).join("") + "</div>"
    : "";
  return (
    '<article class="review-item' + (status === "empty" ? " is-empty" : "") + '" data-review-slot="' + slot.index + '">' +
      '<div class="review-thumb">' + thumb + "</div>" +
      '<div class="review-body">' +
        "<div>" + badge + "<span class='muted'>Pocket " + (slot.index + 1) + "</span></div>" +
        "<h3>" + escapeHtml(name) + "</h3>" +
        '<div class="set-line">' + setLine + "</div>" +
        '<div class="field suggest" style="margin-bottom:8px">' +
          '<input type="text" data-role="correct-name" data-slot="' + slot.index + '" placeholder="Type the real name…" value="' +
            escapeHtml(slot.query || (slot.card && slot.status !== "empty" ? slot.card.name : slot.ocrText) || "") + '" autocomplete="off">' +
          suggestions +
        "</div>" +
        prints +
        '<div class="review-actions">' +
          (status !== "empty" ? '<button type="button" class="btn" data-action="change-print" data-slot="' + slot.index + '">Change set</button>' : "") +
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
  if (!state.scan.corners) state.scan.corners = defaultCorners(photo.width, photo.height);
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
    };
    if (item.emptyGuess) {
      slot.status = "empty";
      slots.push(slot);
      continue;
    }
    try {
      const ocr = await ocrTitle(item.titleCanvas);
      slot.ocrText = ocr.text;
      slot.confidence = ocr.confidence;
      slot.query = ocr.text;
      if (ocr.text.length >= 3) {
        const found = await identifyName(ocr.text);
        slot.ocrText = found.ocrText || ocr.text;
        if (found.card) {
          slot.card = found.card;
          slot.status = "ok";
          slot.query = found.card.name;
        }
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

function exportJson() {
  const payload = {
    version: 1,
    app: "binder-catalog",
    exportedAt: new Date().toISOString(),
    binders: state.binders,
    pages: state.pages,
    cards: state.cards,
  };
  const stamp = new Date().toISOString().slice(0, 10);
  downloadBlob("binder-catalog-" + stamp + ".json", JSON.stringify(payload, null, 2), "application/json");
  toast("JSON backup downloaded.");
}

function exportCsv() {
  const header = [
    "binder", "page_number", "page_name", "slot_index", "slot_row", "slot_col",
    "card_name", "set", "set_name", "collector_number", "scryfall_id", "image_url", "date_added",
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
      for (const c of data.cards) await storePut("cards", c);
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
        const nc = Object.assign({}, c, {
          id: uid(),
          binderId: idMapBinders[c.binderId] || c.binderId,
          pageId: idMapPages[c.pageId] || c.pageId,
        });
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
    state.scan.corners = defaultCorners(photo.width, photo.height);
    state.scan.step = "align";
    if (state.route.name !== "scan") go("#/scan");
    else render();
  } catch (err) {
    toast(err.message || "Could not open that photo.");
  }
}

const autoTimers = {};

async function applyNameToSlot(index, name) {
  const slot = state.scan && state.scan.slots[index];
  if (!slot) return;
  slot.query = name;
  slot.suggestions = [];
  slot.showPrints = false;
  if (!String(name).trim()) {
    slot.card = null;
    slot.status = "fail";
    refreshReviewItem(index);
    return;
  }
  try {
    const found = await identifyName(String(name).trim());
    if (found.card) {
      slot.card = found.card;
      slot.status = "edited";
      slot.query = found.card.name;
    } else {
      slot.card = null;
      slot.status = "fail";
    }
  } catch (err) {
    toast(err.message || "Lookup failed.");
  }
  refreshReviewItem(index);
}

async function typeInSlot(index, value) {
  const slot = state.scan && state.scan.slots[index];
  if (!slot) return;
  slot.query = value;
  clearTimeout(autoTimers[index]);
  autoTimers[index] = setTimeout(async function () {
    if (value.trim().length < 2) {
      slot.suggestions = [];
      refreshReviewItem(index);
      const input = document.querySelector('input[data-role="correct-name"][data-slot="' + index + '"]');
      if (input) {
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
      return;
    }
    try {
      slot.suggestions = await autocompleteNames(value);
    } catch (err) {
      slot.suggestions = [];
    }
    refreshReviewItem(index);
    const input = document.querySelector('input[data-role="correct-name"][data-slot="' + index + '"]');
    if (input) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, 220);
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
  if (action === "reset-grid") {
    if (state.scan && state.scan.photo) {
      state.scan.corners = defaultCorners(state.scan.photo.width, state.scan.photo.height);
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
    const index = Number(slot);
    const s = state.scan.slots[index];
    const print = (s.prints || []).find(function (p) { return p.scryfallId === id; });
    if (print) {
      s.card = print;
      s.status = "edited";
      s.showPrints = false;
      refreshReviewItem(index);
    }
    return;
  }
  if (action === "pick-suggestion") {
    const name = actionEl.getAttribute("data-name");
    applyNameToSlot(Number(slot), name);
    return;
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
  if (el.getAttribute("data-role") === "correct-name") {
    typeInSlot(Number(el.getAttribute("data-slot")), el.value);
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
  if (event.key === "Enter" && event.target.getAttribute("data-role") === "correct-name") {
    event.preventDefault();
    const index = Number(event.target.getAttribute("data-slot"));
    clearTimeout(autoTimers[index]);
    applyNameToSlot(index, event.target.value);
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
  state.ready = true;
  state.route = parseHash();
  if (state.route.name === "search") state.searchQuery = state.route.q || "";
  if (state.route.name === "scan") {
    state.scan = newScanState(state.route.binderId, state.route.pageId);
  }
  render();
  window.addEventListener("hashchange", function () {
    state.route = parseHash();
    if (state.route.name === "search" && state.route.q) state.searchQuery = state.route.q;
    state.openMenu = null;
    render();
  });
  bindGlobalEvents();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
else init();

// Test helpers used by the automated recognition check. Not needed to use the app.
window.__mtgBinder = {
  version: "1.0.0",
  getState: function () { return state; },
  layoutFor: layoutFor,
  findHomography: findHomography,
  applyH: applyH,
  defaultCorners: defaultCorners,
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
    const margin = options.margin == null ? 0 : options.margin;
    const corners = options.corners || defaultCorners(photo.width, photo.height, margin);
    const extracted = extractSlots(photo, corners, slotsPerPage, inset);
    const results = [];
    for (let i = 0; i < extracted.length; i++) {
      const item = extracted[i];
      const rec = {
        index: item.index,
        row: item.row,
        col: item.col,
        ocrText: "",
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
        results.push(rec);
        continue;
      }
      try {
        const ocr = await ocrTitle(item.titleCanvas);
        rec.ocrText = ocr.text;
        if (ocr.text.length >= 3) {
          const found = await identifyName(ocr.text);
          rec.ocrText = found.ocrText || ocr.text;
          if (found.card) {
            rec.name = found.card.name;
            rec.set = found.card.set;
            rec.collectorNumber = found.card.collectorNumber;
            rec.scryfallId = found.card.scryfallId;
            rec.ok = true;
          }
        }
      } catch (err) {
        rec.error = String((err && err.message) || err);
      }
      results.push(rec);
    }
    return results;
  },
};
