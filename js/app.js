/* ComicsCorrector – client-side PDF page editor and image exporter.
 * Everything runs in the browser: pdf.js renders pages, JSZip builds the ZIP,
 * pdf-lib builds the PDF. No file ever leaves the user's machine.
 */
import * as pdfjsLib from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';

/* ======================================================================
 * Helpers
 * ==================================================================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
let idCounter = 1;
const uid = (p) => `${p}${idCounter++}`;
const FULL = () => ({ x: 0, y: 0, w: 1, h: 1 });
const isEditable = (el) => el && (el.tagName === 'INPUT' || el.tagName === 'SELECT' || el.tagName === 'TEXTAREA' || el.isContentEditable);

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  return c;
}
const toBlob = (canvas, type, q) => new Promise((res, rej) =>
  canvas.toBlob((b) => (b ? res(b) : rej(new Error('Canvas export failed'))), type, q));

function limiter(n) {
  let active = 0;
  const q = [];
  const next = () => {
    if (active >= n || !q.length) return;
    active++;
    const { fn, res, rej } = q.shift();
    Promise.resolve().then(fn).then(res, rej).finally(() => { active--; next(); });
  };
  return (fn) => new Promise((res, rej) => { q.push({ fn, res, rej }); next(); });
}
const pdfLimit = limiter(2);

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('error', isError);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), isError ? 5000 : 2600);
}

/* progress modal */
const progress = {
  cancelled: false,
  show(title) { this.cancelled = false; $('#progTitle').textContent = title; this.set(0, ''); $('#progress').hidden = false; },
  set(frac, text) { $('#progBar').style.width = `${Math.round(clamp(frac, 0, 1) * 100)}%`; $('#progText').textContent = text || ''; },
  hide() { $('#progress').hidden = true; },
};
$('#progCancel').addEventListener('click', () => { progress.cancelled = true; });
const tick = () => new Promise((r) => setTimeout(r, 0));

/* ======================================================================
 * Data model
 *  source: an original page  { id, kind:'pdf'|'image'|'blank', w, h, ... }
 *          pdf  → w,h in PDF points (72 dpi), doc, pageIndex
 *          image→ w,h in px, bitmap
 *          blank→ w,h in px, color
 *  item:   a page in the document { id, srcId, crop{x,y,w,h} (0..1 of source),
 *          rot (0/90/180/270, clockwise), resize null|{w,h,mode,bg} }
 * ==================================================================== */
const sources = new Map();
const state = {
  items: [],
  selected: new Set(),
  focus: null,
  anchor: null,
  pending: null,          // Map itemId -> crop (trim preview)
  previewMode: 'result',
  clipboard: [],
  dpi: 150,
  sizeReport: null,       // { groups, ref, mismatch:Set }
  docName: 'document',
};
const undoStack = [];
const redoStack = [];

const newItem = (srcId) => ({ id: uid('p'), srcId, crop: FULL(), rot: 0, resize: null });
const cloneItem = (it, keepId = false) => ({
  id: keepId ? it.id : uid('p'), srcId: it.srcId, crop: { ...it.crop }, rot: it.rot,
  resize: it.resize ? { ...it.resize } : null,
});
const itemById = (id) => state.items.find((it) => it.id === id);
const indexOf = (id) => state.items.findIndex((it) => it.id === id);
const selectedItems = () => state.items.filter((it) => state.selected.has(it.id));
const displayCrop = (it) => (state.pending && state.pending.get(it.id)) || it.crop;

function sig(it, crop = it.crop) {
  const c = [crop.x, crop.y, crop.w, crop.h].map((v) => v.toFixed(5)).join(',');
  const r = it.resize ? `${it.resize.w}x${it.resize.h}:${it.resize.mode}:${it.resize.bg}` : '';
  return `${it.srcId}|${c}|${it.rot}|${r}`;
}

/** Source size in pixels at the current export DPI. */
function srcPx(src) {
  if (src.kind === 'pdf') return { w: (src.w * state.dpi) / 72, h: (src.h * state.dpi) / 72 };
  return { w: src.w, h: src.h };
}
/** Page size after crop + rotation (before resize). */
function contentSize(it, crop = it.crop) {
  const b = srcPx(sources.get(it.srcId));
  let w = Math.max(1, Math.round(crop.w * b.w));
  let h = Math.max(1, Math.round(crop.h * b.h));
  if (it.rot % 180) [w, h] = [h, w];
  return { w, h };
}
/** Final output size in pixels. */
function outSize(it, crop = it.crop) {
  return it.resize ? { w: it.resize.w, h: it.resize.h } : contentSize(it, crop);
}

/** Map a rectangle given in display space (after rotation, 0..1 of current crop) back to a source crop. */
function displayRectToCrop(it, r) {
  let x0, x1, y0, y1;
  const { u0, v0, u1, v1 } = r;
  switch (it.rot) {
    case 90: x0 = v0; x1 = v1; y0 = 1 - u1; y1 = 1 - u0; break;
    case 180: x0 = 1 - u1; x1 = 1 - u0; y0 = 1 - v1; y1 = 1 - v0; break;
    case 270: x0 = 1 - v1; x1 = 1 - v0; y0 = u0; y1 = u1; break;
    default: x0 = u0; x1 = u1; y0 = v0; y1 = v1;
  }
  const c = it.crop;
  return { x: c.x + x0 * c.w, y: c.y + y0 * c.h, w: (x1 - x0) * c.w, h: (y1 - y0) * c.h };
}

/* ======================================================================
 * Rendering
 * ==================================================================== */
const RASTER_THUMB = 480;
const RASTER_ANALYSIS = 800;
const RASTER_PREVIEW = 1800;
const THUMB_MAX = 420;

const rasterCache = new Map(); // key -> { p: Promise<canvas>, px }
let rasterPixels = 0;
const RASTER_BUDGET = 90e6;

function cachePut(key, entry) {
  rasterCache.set(key, entry);
  rasterPixels += entry.px;
  while (rasterPixels > RASTER_BUDGET && rasterCache.size > 1) {
    const [k, v] = rasterCache.entries().next().value;
    rasterCache.delete(k);
    rasterPixels -= v.px;
  }
}

function renderPdfPage(src, scale) {
  return pdfLimit(async () => {
    const page = await src.doc.getPage(src.pageIndex + 1);
    const vp = page.getViewport({ scale });
    const c = makeCanvas(vp.width, vp.height);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return c;
  });
}

function blankCanvas(src, width) {
  const c = makeCanvas(width, (width * src.h) / src.w);
  const ctx = c.getContext('2d');
  ctx.fillStyle = src.color || '#ffffff';
  ctx.fillRect(0, 0, c.width, c.height);
  return c;
}

/** Cached raster of a source, roughly `width` px wide. */
function getRaster(src, width) {
  if (src.kind === 'image') return Promise.resolve(src.bitmap);
  const key = `${src.id}@${width}`;
  const hit = rasterCache.get(key);
  if (hit) { rasterCache.delete(key); rasterCache.set(key, hit); return hit.p; }
  const p = src.kind === 'pdf' ? renderPdfPage(src, width / src.w) : Promise.resolve(blankCanvas(src, Math.min(width, src.w)));
  cachePut(key, { p, px: width * width * (src.h / src.w) });
  p.catch(() => rasterCache.delete(key));
  return p;
}

/** Full-resolution raster for export (not cached). */
async function getExportRaster(src) {
  if (src.kind === 'pdf') return renderPdfPage(src, state.dpi / 72);
  if (src.kind === 'image') return src.bitmap;
  return blankCanvas(src, src.w);
}

function drawRotated(ctx, img, sx, sy, sw, sh, rot, box) {
  ctx.save();
  ctx.translate(box.x + box.w / 2, box.y + box.h / 2);
  ctx.rotate((rot * Math.PI) / 180);
  const odd = rot % 180 !== 0;
  const dw = odd ? box.h : box.w;
  const dh = odd ? box.w : box.h;
  ctx.drawImage(img, sx, sy, sw, sh, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}

/** Render an item (crop → rotate → resize) to a canvas. */
async function renderItem(it, { maxSide = 1000, rasterWidth = RASTER_PREVIEW, exportMode = false, crop = it.crop } = {}) {
  const src = sources.get(it.srcId);
  const r = exportMode ? await getExportRaster(src) : await getRaster(src, rasterWidth);
  const out = outSize(it, crop);
  const k = exportMode ? 1 : Math.min(1, maxSide / Math.max(out.w, out.h));
  const c = makeCanvas(out.w * k, out.h * k);
  const W = c.width, H = c.height;
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  const rw = r.width, rh = r.height;
  const sx = crop.x * rw, sy = crop.y * rh;
  const sw = Math.max(1, crop.w * rw), sh = Math.max(1, crop.h * rh);
  let box = { x: 0, y: 0, w: W, h: H };
  if (it.resize) {
    ctx.fillStyle = it.resize.bg || '#ffffff';
    ctx.fillRect(0, 0, W, H);
    if (it.resize.mode !== 'stretch') {
      const cs = contentSize(it, crop);
      const s = it.resize.mode === 'fit' ? Math.min(W / cs.w, H / cs.h) : Math.max(W / cs.w, H / cs.h);
      const bw = cs.w * s, bh = cs.h * s;
      box = { x: (W - bw) / 2, y: (H - bh) / 2, w: bw, h: bh };
    }
  } else {
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
  }
  drawRotated(ctx, r, sx, sy, sw, sh, it.rot, box);
  if (exportMode && r instanceof HTMLCanvasElement && src.kind === 'pdf') { r.width = r.height = 0; }
  return c;
}

/* ---------- thumbnails ---------- */
const thumbs = new Map();      // sig -> objectURL
const thumbPending = new Set();
const thumbQueue = [];
let thumbBusy = 0;

function requestThumb(it, crop) {
  const s = sig(it, crop);
  if (thumbs.has(s) || thumbPending.has(s)) return;
  thumbPending.add(s);
  thumbQueue.push({ it: cloneItem(it, true), crop: { ...crop }, s });
  pumpThumbs();
}
function pumpThumbs() {
  while (thumbBusy < 3 && thumbQueue.length) {
    const job = thumbQueue.shift();
    thumbBusy++;
    (async () => {
      try {
        const c = await renderItem(job.it, { maxSide: THUMB_MAX, rasterWidth: RASTER_THUMB, crop: job.crop });
        const url = URL.createObjectURL(await toBlob(c, 'image/jpeg', 0.85));
        thumbs.set(job.s, url);
        $$(`img[data-sig="${CSS.escape(job.s)}"]`).forEach((img) => { img.src = url; img.classList.add('ready'); });
      } catch (e) {
        console.error('thumbnail failed', e);
      } finally {
        thumbPending.delete(job.s);
        thumbBusy--;
        pumpThumbs();
      }
    })();
  }
}

const thumbObserver = new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const it = itemById(e.target.dataset.id);
    if (it) requestThumb(it, displayCrop(it));
    thumbObserver.unobserve(e.target);
  }
}, { root: $('#grid'), rootMargin: '600px' });

/* ======================================================================
 * Grid / UI rendering
 * ==================================================================== */
const grid = $('#grid');
const finePointer = window.matchMedia('(any-pointer: fine)').matches;

function renderGrid() {
  thumbObserver.disconnect();
  const frag = document.createDocumentFragment();
  const mism = state.sizeReport ? state.sizeReport.mismatch : null;
  state.items.forEach((it, i) => {
    const crop = displayCrop(it);
    const s = sig(it, crop);
    const out = outSize(it, crop);
    const card = document.createElement('div');
    card.className = 'card';
    card.dataset.id = it.id;
    card.draggable = finePointer;
    if (state.selected.has(it.id)) card.classList.add('selected');
    if (state.focus === it.id) card.classList.add('focus');
    if (mism && mism.has(it.id)) card.classList.add('mismatch');

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
    thumb.style.aspectRatio = `${out.w} / ${out.h}`;
    const img = document.createElement('img');
    img.alt = `Page ${i + 1}`;
    img.draggable = false;
    img.dataset.sig = s;
    const url = thumbs.get(s);
    if (url) { img.src = url; img.classList.add('ready'); }
    thumb.appendChild(img);

    const meta = document.createElement('div');
    meta.className = 'meta';
    meta.innerHTML = `<span class="num">${i + 1}</span><span class="dim">${out.w}×${out.h}</span>`;

    const badges = document.createElement('div');
    badges.className = 'badges';
    const b = [];
    if (state.pending && state.pending.has(it.id)) b.push('<span class="b-pending">trim preview</span>');
    if (it.rot) b.push(`<span>${it.rot}°</span>`);
    if (it.crop.w < 0.999 || it.crop.h < 0.999) b.push('<span>crop</span>');
    if (it.resize) b.push('<span class="b-resize">resized</span>');
    badges.innerHTML = b.join('');

    card.append(thumb, meta, badges);
    frag.appendChild(card);
    if (!url) thumbObserver.observe(card);
  });
  grid.replaceChildren(frag);
  $('#empty').hidden = state.items.length > 0;
}

function updateSelectionClasses() {
  $$('.card', grid).forEach((c) => {
    c.classList.toggle('selected', state.selected.has(c.dataset.id));
    c.classList.toggle('focus', state.focus === c.dataset.id);
  });
  updateStatus();
  schedulePreview();
}

function updateStatus() {
  const n = state.items.length;
  $('#status').textContent = n
    ? `${state.docName} · ${n} page${n === 1 ? '' : 's'} · ${state.selected.size} selected`
    : 'No document';
  $('#btnUndo').disabled = !undoStack.length;
  $('#btnRedo').disabled = !redoStack.length;
  $('#pendingBadge').hidden = !state.pending;
  $('#clipInfo').textContent = state.clipboard.length
    ? `Clipboard: ${state.clipboard.length} page${state.clipboard.length === 1 ? '' : 's'}.`
    : 'Clipboard empty.';
  const movePos = $('#movePos');
  movePos.max = Math.max(1, n);
}

function afterChange() {
  if (state.focus && !itemById(state.focus)) state.focus = null;
  for (const id of [...state.selected]) if (!itemById(id)) state.selected.delete(id);
  if (!state.focus && state.items.length) {
    const first = state.items.find((it) => state.selected.has(it.id));
    state.focus = first ? first.id : null;
  }
  if (state.sizeReport) runSizeCheck(false);
  renderGrid();
  updateStatus();
  schedulePreview();
}

/* ======================================================================
 * Preview
 * ==================================================================== */
let previewToken = 0;
let previewTimer;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(renderPreview, 40);
}

async function renderPreview() {
  const tok = ++previewToken;
  const stage = $('#pvStage');
  const it = state.focus ? itemById(state.focus) : null;
  const idx = it ? indexOf(it.id) : -1;
  $('#pvTitle').textContent = it ? `Page ${idx + 1} / ${state.items.length}` : 'Preview';
  $('#pvEmpty').hidden = !!it;
  const info = $('#pvInfo');
  if (!it) {
    $('#pvCanvas').hidden = true;
    info.innerHTML = '';
    return;
  }
  const src = sources.get(it.srcId);
  const crop = displayCrop(it);
  const dpr = window.devicePixelRatio || 1;
  const zoomed = stage.classList.contains('zoomed');
  const maxSide = zoomed ? 2600 : Math.min(2600, Math.max(stage.clientWidth, stage.clientHeight) * dpr);
  let c;
  try {
    if (state.previewMode === 'result') {
      c = await renderItem(it, { maxSide, rasterWidth: RASTER_PREVIEW, crop });
    } else {
      c = await renderSourceView(it, src, maxSide);
    }
  } catch (e) {
    console.error(e);
    return;
  }
  if (tok !== previewToken) return;
  const cv = $('#pvCanvas');
  cv.width = c.width;
  cv.height = c.height;
  cv.getContext('2d').drawImage(c, 0, 0);
  cv.hidden = false;
  if (!zoomed) {
    cv.style.width = '';
  } else {
    cv.style.width = `${c.width / dpr}px`;
  }

  const cs = contentSize(it, crop);
  const out = outSize(it, crop);
  const srcLabel = src.kind === 'pdf' ? `${src.name} · p.${src.pageIndex + 1}` : src.kind === 'image' ? src.name : 'Blank page';
  const sp = srcPx(src);
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const rows = [
    ['Source', srcLabel],
    ['Source size', `${Math.round(sp.w)} × ${Math.round(sp.h)} px`],
    ['Crop', `x ${pct(crop.x)}, y ${pct(crop.y)}, w ${pct(crop.w)}, h ${pct(crop.h)}`],
    ['Rotation', `${it.rot}°`],
    ['Content size', `${cs.w} × ${cs.h} px`],
    ['Output size', `${out.w} × ${out.h} px${it.resize ? ` (${it.resize.mode})` : ''}`],
  ];
  if (state.pending && state.pending.has(it.id)) rows.push(['Status', 'Trim preview (not applied)']);
  info.innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd title="${escapeHtml(v)}">${escapeHtml(v)}</dd>`).join('');
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

/** Original page with crop (blue), trim preview (orange) and split line overlays. */
async function renderSourceView(it, src, maxSide) {
  const r = await getRaster(src, RASTER_PREVIEW);
  const k = Math.min(1, maxSide / Math.max(r.width, r.height));
  const c = makeCanvas(r.width * k, r.height * k);
  const W = c.width, H = c.height;
  const ctx = c.getContext('2d');
  ctx.drawImage(r, 0, 0, W, H);
  const rect = (cr) => [cr.x * W, cr.y * H, cr.w * W, cr.h * H];
  const lw = Math.max(2, W / 400);
  // dim outside the crop
  const cr = it.crop;
  ctx.fillStyle = 'rgba(0,0,0,0.45)';
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.rect(...rect(cr));
  ctx.fill('evenodd');
  ctx.lineWidth = lw;
  ctx.strokeStyle = '#4f8cff';
  ctx.strokeRect(...rect(cr));
  const p = state.pending && state.pending.get(it.id);
  if (p) {
    ctx.setLineDash([lw * 4, lw * 3]);
    ctx.strokeStyle = '#ffb84f';
    ctx.lineWidth = lw * 1.3;
    ctx.strokeRect(...rect(p));
    ctx.setLineDash([]);
  }
  // split line preview (only meaningful if split tab active)
  if ($('.tab.active').dataset.tab === 'split') {
    const pos = +$('#splitPos').value / 100;
    const g = +$('#splitGutter').value / 100;
    ctx.strokeStyle = '#ff5f6d';
    ctx.setLineDash([lw * 3, lw * 2]);
    ctx.lineWidth = lw;
    for (const u of g > 0 ? [pos - g, pos + g] : [pos]) {
      const a = displayRectToCrop(it, { u0: u, v0: 0, u1: u, v1: 1 });
      ctx.beginPath();
      ctx.moveTo(a.x * W, a.y * H);
      ctx.lineTo((a.x + a.w) * W, (a.y + a.h) * H);
      ctx.stroke();
    }
    ctx.setLineDash([]);
  }
  return c;
}

/* ======================================================================
 * History
 * ==================================================================== */
const snapshot = () => ({
  items: state.items.map((it) => cloneItem(it, true)),
  sel: [...state.selected],
  focus: state.focus,
});
function restore(s) {
  state.items = s.items.map((it) => cloneItem(it, true));
  state.selected = new Set(s.sel);
  state.focus = s.focus;
}
function clearPending() {
  state.pending = null;
  $('#trimPendingBox').hidden = true;
}
function commit(label, fn) {
  clearPending();
  const before = snapshot();
  const result = fn();
  if (result === false) return false;
  undoStack.push({ ...before, label });
  if (undoStack.length > 300) undoStack.shift();
  redoStack.length = 0;
  afterChange();
  return result;
}
function undo() {
  const e = undoStack.pop();
  if (!e) return;
  clearPending();
  redoStack.push({ ...snapshot(), label: e.label });
  restore(e);
  afterChange();
  toast(`Undo: ${e.label}`);
}
function redo() {
  const e = redoStack.pop();
  if (!e) return;
  clearPending();
  undoStack.push({ ...snapshot(), label: e.label });
  restore(e);
  afterChange();
  toast(`Redo: ${e.label}`);
}

/* ======================================================================
 * Loading files
 * ==================================================================== */
async function loadPdf(file) {
  const data = new Uint8Array(await file.arrayBuffer());
  const doc = await pdfjsLib.getDocument({ data }).promise;
  const items = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const src = { id: uid('s'), kind: 'pdf', doc, pageIndex: i - 1, w: vp.width, h: vp.height, name: file.name };
    sources.set(src.id, src);
    items.push(newItem(src.id));
    if (i % 20 === 0) { progress.set(i / doc.numPages, `Reading page ${i} / ${doc.numPages}`); await tick(); }
  }
  return items;
}

async function loadImage(file) {
  const bitmap = await createImageBitmap(file);
  const src = { id: uid('s'), kind: 'image', bitmap, w: bitmap.width, h: bitmap.height, name: file.name };
  sources.set(src.id, src);
  return newItem(src.id);
}

async function loadFiles(files, { replace = false } = {}) {
  files = [...files];
  if (!files.length) return;
  const pdfs = files.filter((f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
  const imgs = files.filter((f) => f.type.startsWith('image/'));
  if (!pdfs.length && !imgs.length) { toast('Unsupported file type. Use PDF or images.', true); return; }
  progress.show('Loading…');
  try {
    const newItems = [];
    for (const f of files) {
      if (pdfs.includes(f)) newItems.push(...(await loadPdf(f)));
      else if (imgs.includes(f)) newItems.push(await loadImage(f));
    }
    if (!newItems.length) { toast('No pages found.', true); return; }
    const doReplace = replace || state.items.length === 0;
    if (doReplace) {
      state.items = newItems;
      state.selected = new Set();
      state.focus = newItems[0].id;
      state.anchor = newItems[0].id;
      state.sizeReport = null;
      $('#sizeReport').innerHTML = '';
      undoStack.length = 0;
      redoStack.length = 0;
      clearPending();
      state.docName = (pdfs[0] || imgs[0]).name.replace(/\.[^.]+$/, '');
      $('#exPrefix').value = sanitizeName(state.docName) || 'page';
      updateExportExample();
      afterChange();
    } else {
      insertItems(newItems, `Insert ${newItems.length} page(s)`);
    }
    toast(`Loaded ${newItems.length} page${newItems.length === 1 ? '' : 's'}`);
  } catch (e) {
    console.error(e);
    toast(`Could not load file: ${e.message || e}`, true);
  } finally {
    progress.hide();
  }
}

const sanitizeName = (s) => s.replace(/[^\w\-. ]+/g, '_').trim().slice(0, 60);

function insertionIndex() {
  const idxs = selectedItems().map((it) => indexOf(it.id));
  if (idxs.length) return Math.max(...idxs) + 1;
  if (state.focus) return indexOf(state.focus) + 1;
  return state.items.length;
}

function insertItems(items, label, at = insertionIndex()) {
  commit(label, () => {
    state.items.splice(at, 0, ...items);
    state.selected = new Set(items.map((it) => it.id));
    state.focus = items[0].id;
    state.anchor = items[0].id;
  });
}

function insertBlank() {
  let w, h;
  const ref = state.sizeReport && state.sizeReport.ref;
  const f = state.focus && itemById(state.focus);
  if (ref) ({ w, h } = ref);
  else if (f) ({ w, h } = outSize(f));
  else { w = Math.round(8.27 * state.dpi); h = Math.round(11.69 * state.dpi); }
  const src = { id: uid('s'), kind: 'blank', w, h, color: '#ffffff' };
  sources.set(src.id, src);
  insertItems([newItem(src.id)], 'Insert blank page');
}

/* ======================================================================
 * Selection
 * ==================================================================== */
function selectOnly(id) {
  state.selected = new Set([id]);
  state.focus = id;
  state.anchor = id;
}
function handleCardClick(id, e) {
  if (e.shiftKey && state.anchor && itemById(state.anchor)) {
    const a = indexOf(state.anchor), b = indexOf(id);
    const [lo, hi] = a < b ? [a, b] : [b, a];
    if (!(e.ctrlKey || e.metaKey)) state.selected.clear();
    for (let i = lo; i <= hi; i++) state.selected.add(state.items[i].id);
    state.focus = id;
  } else if (e.ctrlKey || e.metaKey || selectMode) {
    if (state.selected.has(id)) state.selected.delete(id); else state.selected.add(id);
    state.focus = id;
    state.anchor = id;
  } else {
    selectOnly(id);
  }
  updateSelectionClasses();
}
function setSelection(pred) {
  state.selected = new Set(state.items.filter(pred).map((it) => it.id));
  if (!state.selected.has(state.focus)) state.focus = [...state.selected][0] || state.focus;
  updateSelectionClasses();
}
function needSelection() {
  if (!state.selected.size) { toast('Select one or more pages first'); return false; }
  return true;
}
function navigate(delta, extend) {
  if (!state.items.length) return;
  let i = state.focus ? indexOf(state.focus) : -1;
  i = clamp(i + delta, 0, state.items.length - 1);
  const id = state.items[i].id;
  if (extend) { state.selected.add(id); state.focus = id; } else selectOnly(id);
  updateSelectionClasses();
  const card = grid.querySelector(`.card[data-id="${id}"]`);
  if (card) card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/* ======================================================================
 * Page operations
 * ==================================================================== */
function moveSelectedTo(target) {
  // target = insertion index in the current array (0..n)
  const sel = state.items.filter((it) => state.selected.has(it.id));
  if (!sel.length) return;
  const rest = state.items.filter((it) => !state.selected.has(it.id));
  const before = state.items.slice(0, target).filter((it) => !state.selected.has(it.id)).length;
  const next = [...rest.slice(0, before), ...sel, ...rest.slice(before)];
  if (next.every((it, i) => it === state.items[i])) return;
  commit(`Move ${sel.length} page(s)`, () => { state.items = next; });
}

function moveStep(dir) {
  if (!needSelection()) return;
  commit('Move pages', () => {
    const a = state.items;
    let changed = false;
    if (dir < 0) {
      for (let i = 1; i < a.length; i++) {
        if (state.selected.has(a[i].id) && !state.selected.has(a[i - 1].id)) { [a[i - 1], a[i]] = [a[i], a[i - 1]]; changed = true; }
      }
    } else {
      for (let i = a.length - 2; i >= 0; i--) {
        if (state.selected.has(a[i].id) && !state.selected.has(a[i + 1].id)) { [a[i + 1], a[i]] = [a[i], a[i + 1]]; changed = true; }
      }
    }
    return changed;
  });
  const card = grid.querySelector(`.card[data-id="${state.focus}"]`);
  if (card) card.scrollIntoView({ block: 'nearest' });
}

function deleteSelected() {
  if (!needSelection()) return;
  const firstIdx = Math.min(...selectedItems().map((it) => indexOf(it.id)));
  const n = state.selected.size;
  commit(`Delete ${n} page(s)`, () => {
    state.items = state.items.filter((it) => !state.selected.has(it.id));
    const next = state.items[Math.min(firstIdx, state.items.length - 1)];
    state.selected = new Set(next ? [next.id] : []);
    state.focus = next ? next.id : null;
    state.anchor = state.focus;
  });
  toast(`Deleted ${n} page${n === 1 ? '' : 's'} (Ctrl+Z to undo)`);
}

function duplicateSelected() {
  if (!needSelection()) return;
  commit('Duplicate pages', () => {
    const out = [];
    const newSel = new Set();
    for (const it of state.items) {
      out.push(it);
      if (state.selected.has(it.id)) { const c = cloneItem(it); out.push(c); newSel.add(c.id); }
    }
    state.items = out;
    state.selected = newSel;
    state.focus = [...newSel][0];
  });
}

function copySelected(cut = false) {
  if (!needSelection()) return;
  state.clipboard = selectedItems().map((it) => cloneItem(it, true));
  if (cut) {
    const n = state.selected.size;
    commit(`Cut ${n} page(s)`, () => {
      state.items = state.items.filter((it) => !state.selected.has(it.id));
      state.selected.clear();
    });
  } else updateStatus();
  toast(`${cut ? 'Cut' : 'Copied'} ${state.clipboard.length} page(s)`);
}

function paste(before = false) {
  if (!state.clipboard.length) { toast('Clipboard is empty'); return; }
  const items = state.clipboard.map((it) => cloneItem(it));
  let at;
  if (before) {
    const idxs = selectedItems().map((it) => indexOf(it.id));
    at = idxs.length ? Math.min(...idxs) : 0;
  } else at = insertionIndex();
  insertItems(items, `Paste ${items.length} page(s)`, at);
}

function rotateSelected(delta) {
  if (!needSelection()) return;
  commit('Rotate', () => { for (const it of selectedItems()) it.rot = (it.rot + delta + 360) % 360; });
}

function reverseSelected() {
  if (!needSelection()) return;
  commit('Reverse order', () => {
    const idxs = state.items.map((it, i) => (state.selected.has(it.id) ? i : -1)).filter((i) => i >= 0);
    const rev = idxs.map((i) => state.items[i]).reverse();
    idxs.forEach((i, k) => { state.items[i] = rev[k]; });
  });
}

/* ======================================================================
 * Trim (remove borders)
 * ==================================================================== */
async function detectInsets(it, opts) {
  const src = sources.get(it.srcId);
  const r = await getRaster(src, RASTER_ANALYSIS);
  const c = it.crop;
  const sx = c.x * r.width, sy = c.y * r.height, sw = c.w * r.width, sh = c.h * r.height;
  const k = Math.min(1, 900 / Math.max(sw, sh));
  const w = Math.max(2, Math.round(sw * k)), h = Math.max(2, Math.round(sh * k));
  const cv = makeCanvas(w, h);
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(r, sx, sy, sw, sh, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;

  let bg;
  if (opts.bg === 'white') bg = [255, 255, 255];
  else if (opts.bg === 'black') bg = [0, 0, 0];
  else {
    // median of border pixels
    const R = [], G = [], B = [];
    const push = (x, y) => { const o = (y * w + x) * 4; R.push(d[o]); G.push(d[o + 1]); B.push(d[o + 2]); };
    for (let x = 0; x < w; x += 2) { push(x, 0); push(x, 1); push(x, h - 1); push(x, h - 2); }
    for (let y = 0; y < h; y += 2) { push(0, y); push(1, y); push(w - 1, y); push(w - 2, y); }
    const med = (a) => a.sort((p, q) => p - q)[a.length >> 1];
    bg = [med(R), med(G), med(B)];
  }
  const tol = opts.tol;
  const rows = new Uint32Array(h), cols = new Uint32Array(w);
  for (let y = 0; y < h; y++) {
    let o = y * w * 4;
    for (let x = 0; x < w; x++, o += 4) {
      const diff = Math.max(Math.abs(d[o] - bg[0]), Math.abs(d[o + 1] - bg[1]), Math.abs(d[o + 2] - bg[2]));
      if (diff > tol) { rows[y]++; cols[x]++; }
    }
  }
  const minRow = Math.max(1, (opts.noise / 100) * w);
  const minCol = Math.max(1, (opts.noise / 100) * h);
  let top = -1, bottom = -1, left = -1, right = -1;
  for (let y = 0; y < h; y++) if (rows[y] >= minRow) { top = y; break; }
  if (top < 0) return null; // blank page
  for (let y = h - 1; y >= 0; y--) if (rows[y] >= minRow) { bottom = y; break; }
  for (let x = 0; x < w; x++) if (cols[x] >= minCol) { left = x; break; }
  for (let x = w - 1; x >= 0; x--) if (cols[x] >= minCol) { right = x; break; }
  if (left < 0 || right < left || bottom < top) return null;
  const padX = (opts.pad / 100) * w, padY = (opts.pad / 100) * h;
  return {
    l: Math.max(0, left - padX) / w,
    t: Math.max(0, top - padY) / h,
    r: Math.max(0, w - 1 - right - padX) / w,
    b: Math.max(0, h - 1 - bottom - padY) / h,
  };
}
function insetsToCrop(c, s) {
  return { x: c.x + s.l * c.w, y: c.y + s.t * c.h, w: c.w * (1 - s.l - s.r), h: c.h * (1 - s.t - s.b) };
}

async function trimDetect() {
  if (!state.items.length) { toast('Open a PDF first'); return; }
  const scope = $('#trimScope').value;
  const targets = scope === 'selected' ? selectedItems() : state.items.slice();
  if (!targets.length) { toast('Select pages first, or choose "All pages"'); return; }
  clearPending();
  const opts = {
    bg: $('#trimBg').value,
    tol: +$('#trimTol').value,
    noise: +$('#trimNoise').value,
    pad: +$('#trimPad').value,
  };
  progress.show('Detecting borders…');
  const found = new Map();
  try {
    for (let i = 0; i < targets.length; i++) {
      if (progress.cancelled) break;
      const s = await detectInsets(targets[i], opts);
      if (s) found.set(targets[i].id, s);
      progress.set((i + 1) / targets.length, `Page ${i + 1} / ${targets.length}`);
      if (i % 4 === 0) await tick();
    }
  } catch (e) {
    console.error(e);
    toast(`Detection failed: ${e.message}`, true);
  } finally {
    progress.hide();
  }
  if (progress.cancelled) { toast('Cancelled'); return; }
  if ($('#trimUniform').checked && found.size) {
    const min = { l: 1, t: 1, r: 1, b: 1 };
    for (const s of found.values()) for (const k in min) min[k] = Math.min(min[k], s[k]);
    for (const it of targets) found.set(it.id, { ...min });
  }
  const pending = new Map();
  let changed = 0;
  for (const it of targets) {
    const s = found.get(it.id);
    if (!s) continue;
    if (s.l + s.t + s.r + s.b < 0.002) continue;
    pending.set(it.id, insetsToCrop(it.crop, s));
    changed++;
  }
  if (!changed) { toast('No borders found with these settings'); return; }
  state.pending = pending;
  const skipped = targets.length - changed;
  $('#trimPendingText').textContent =
    `${changed} page${changed === 1 ? '' : 's'} will be trimmed${skipped ? ` (${skipped} unchanged)` : ''}. Check the thumbnails and the preview (try "Source" view).`;
  $('#trimPendingBox').hidden = false;
  if (!state.focus || !pending.has(state.focus)) state.focus = [...pending.keys()][0];
  afterChange();
}

function trimApply() {
  if (!state.pending) return;
  const p = state.pending;
  commit(`Trim ${p.size} page(s)`, () => {
    for (const it of state.items) if (p.has(it.id)) it.crop = p.get(it.id);
  });
  toast('Trim applied');
}

function manualCrop() {
  if (!needSelection()) return;
  const t = clamp(+$('#mcTop').value || 0, 0, 49) / 100;
  const b = clamp(+$('#mcBottom').value || 0, 0, 49) / 100;
  const l = clamp(+$('#mcLeft').value || 0, 0, 49) / 100;
  const r = clamp(+$('#mcRight').value || 0, 0, 49) / 100;
  commit('Manual crop', () => {
    for (const it of selectedItems()) it.crop = displayRectToCrop(it, { u0: l, v0: t, u1: 1 - r, v1: 1 - b });
  });
}

/* ======================================================================
 * Split double pages
 * ==================================================================== */
const isWide = (it, ratio) => { const s = contentSize(it); return s.w / s.h >= ratio; };

function splitItems(targets) {
  if (!targets.length) { toast('No pages to split'); return; }
  const pos = +$('#splitPos').value / 100;
  const g = +$('#splitGutter').value / 100;
  const rtl = $('#splitOrder').value === 'rtl';
  const ids = new Set(targets.map((it) => it.id));
  commit(`Split ${targets.length} page(s)`, () => {
    const out = [];
    const newSel = new Set();
    for (const it of state.items) {
      if (!ids.has(it.id)) { out.push(it); continue; }
      const L = { ...cloneItem(it), resize: null, crop: displayRectToCrop(it, { u0: 0, v0: 0, u1: pos - g, v1: 1 }) };
      const R = { ...cloneItem(it), resize: null, crop: displayRectToCrop(it, { u0: pos + g, v0: 0, u1: 1, v1: 1 }) };
      const pair = rtl ? [R, L] : [L, R];
      out.push(...pair);
      pair.forEach((p) => newSel.add(p.id));
    }
    state.items = out;
    state.selected = newSel;
    state.focus = [...newSel][0];
  });
  toast(`Split ${targets.length} page(s) into ${targets.length * 2}`);
}

/* ======================================================================
 * Size checker
 * ==================================================================== */
function runSizeCheck(showToast = true) {
  const tol = Math.max(0, +$('#sizeTol').value || 0);
  const groups = [];
  for (const it of state.items) {
    const s = outSize(it);
    let g = groups.find((gr) => Math.abs(gr.w - s.w) <= tol && Math.abs(gr.h - s.h) <= tol);
    if (!g) { g = { w: s.w, h: s.h, items: [] }; groups.push(g); }
    g.items.push(it);
  }
  groups.sort((a, b) => b.items.length - a.items.length);
  const ref = groups[0] || null;
  const mismatch = new Set();
  groups.slice(1).forEach((g) => g.items.forEach((it) => mismatch.add(it.id)));
  state.sizeReport = { groups, ref, mismatch };
  renderSizeReport();
  if (ref && (!$('#rsW').value || showToast)) { $('#rsW').value = ref.w; $('#rsH').value = ref.h; }
  if (showToast) {
    toast(mismatch.size ? `${mismatch.size} page(s) differ from ${ref.w}×${ref.h}` : 'All pages have the same size ✓');
    renderGrid();
  }
}

function renderSizeReport() {
  const el = $('#sizeReport');
  const rep = state.sizeReport;
  if (!rep || !rep.ref) { el.innerHTML = ''; return; }
  const pageNo = (it) => indexOf(it.id) + 1;
  if (!rep.mismatch.size) {
    el.innerHTML = `<p class="ok">✓ All ${state.items.length} pages are ${rep.ref.w} × ${rep.ref.h} px.</p>`;
    return;
  }
  const rows = rep.groups.map((g, i) => `
    <tr class="${i === 0 ? 'ref' : 'bad'}">
      <td>${g.w} × ${g.h}</td><td>${g.items.length}</td><td>${i === 0 ? 'reference' : 'different'}</td>
    </tr>`).join('');
  const chips = rep.groups.slice(1).flatMap((g) => g.items)
    .sort((a, b) => pageNo(a) - pageNo(b))
    .map((it) => `<span class="chip" data-goto="${it.id}" title="${outSize(it).w}×${outSize(it).h}">p.${pageNo(it)}</span>`).join('');
  el.innerHTML = `
    <table><thead><tr><th>Size (px)</th><th>Pages</th><th></th></tr></thead><tbody>${rows}</tbody></table>
    <div><b style="color:var(--danger)">${rep.mismatch.size}</b> page(s) with a different size:</div>
    <div class="chips">${chips}</div>`;
}

function applyResize(targets, label) {
  const w = Math.round(+$('#rsW').value), h = Math.round(+$('#rsH').value);
  if (!(w > 0 && h > 0)) { toast('Enter a target width and height (run "Check sizes" to prefill)', true); return; }
  if (!targets.length) { toast('No pages to resize'); return; }
  const mode = $('#rsMode').value, bg = $('#rsBg').value;
  commit(label, () => {
    for (const it of targets) {
      const cs = contentSize(it);
      it.resize = cs.w === w && cs.h === h ? null : { w, h, mode, bg };
    }
  });
  toast(`${label}: ${targets.length} page(s) → ${w}×${h}`);
}

/* ======================================================================
 * Export
 * ==================================================================== */
function exportName(i, ext) {
  const prefix = sanitizeName($('#exPrefix').value) || 'page';
  const start = Math.max(0, parseInt($('#exStart').value, 10) || 0);
  const digits = clamp(parseInt($('#exDigits').value, 10) || 3, 1, 6);
  return `${prefix}_${String(start + i).padStart(digits, '0')}.${ext}`;
}
const extFor = (type) => ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[type]);

function updateExportExample() {
  $('#exExample').textContent = exportName(0, extFor($('#exFormat').value));
}

async function exportZip() {
  if (!state.items.length) { toast('Nothing to export'); return; }
  if (!window.JSZip) { toast('ZIP library failed to load (check your connection)', true); return; }
  clearPending();
  afterChange();
  const type = $('#exFormat').value;
  const q = +$('#exQuality').value / 100;
  const zip = new window.JSZip();
  const n = state.items.length;
  progress.show('Exporting images…');
  try {
    for (let i = 0; i < n; i++) {
      if (progress.cancelled) { toast('Export cancelled'); return; }
      progress.set(i / n, `Rendering page ${i + 1} / ${n}`);
      const c = await renderItem(state.items[i], { exportMode: true });
      const blob = await toBlob(c, type, q);
      c.width = c.height = 0;
      zip.file(exportName(i, extFor(type)), blob);
    }
    progress.set(1, 'Building ZIP…');
    const out = await zip.generateAsync({ type: 'blob', compression: 'STORE' }, (m) => progress.set(m.percent / 100, 'Building ZIP…'));
    download(out, `${sanitizeName(state.docName) || 'pages'}_images.zip`);
    toast(`Exported ${n} images`);
  } catch (e) {
    console.error(e);
    toast(`Export failed: ${e.message}`, true);
  } finally {
    progress.hide();
  }
}

async function exportPdf() {
  if (!state.items.length) { toast('Nothing to export'); return; }
  if (!window.PDFLib) { toast('PDF library failed to load (check your connection)', true); return; }
  clearPending();
  afterChange();
  const usePng = $('#exFormat').value === 'image/png';
  const q = +$('#exQuality').value / 100;
  const { PDFDocument } = window.PDFLib;
  const pdf = await PDFDocument.create();
  const n = state.items.length;
  progress.show('Building PDF…');
  try {
    for (let i = 0; i < n; i++) {
      if (progress.cancelled) { toast('Export cancelled'); return; }
      progress.set(i / n, `Rendering page ${i + 1} / ${n}`);
      const c = await renderItem(state.items[i], { exportMode: true });
      const bytes = new Uint8Array(await (await toBlob(c, usePng ? 'image/png' : 'image/jpeg', q)).arrayBuffer());
      const img = usePng ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
      const pw = (c.width * 72) / state.dpi, ph = (c.height * 72) / state.dpi;
      const page = pdf.addPage([pw, ph]);
      page.drawImage(img, { x: 0, y: 0, width: pw, height: ph });
      c.width = c.height = 0;
    }
    progress.set(1, 'Saving…');
    const bytes = await pdf.save();
    download(new Blob([bytes], { type: 'application/pdf' }), `${sanitizeName(state.docName) || 'document'}_edited.pdf`);
    toast(`Exported PDF with ${n} pages`);
  } catch (e) {
    console.error(e);
    toast(`Export failed: ${e.message}`, true);
  } finally {
    progress.hide();
  }
}

/* ======================================================================
 * Event wiring
 * ==================================================================== */
const actions = {
  selAll: () => setSelection(() => true),
  selNone: () => setSelection(() => false),
  selInvert: () => setSelection((it) => !state.selected.has(it.id)),
  selOdd: () => setSelection((it) => indexOf(it.id) % 2 === 0),
  selEven: () => setSelection((it) => indexOf(it.id) % 2 === 1),
  moveStart: () => needSelection() && moveSelectedTo(0),
  moveEnd: () => needSelection() && moveSelectedTo(state.items.length),
  moveLeft: () => moveStep(-1),
  moveRight: () => moveStep(1),
  moveTo: () => {
    if (!needSelection()) return;
    const pos = clamp(parseInt($('#movePos').value, 10) || 1, 1, state.items.length);
    // place the first selected page at "pos" in the resulting order
    const rest = state.items.filter((it) => !state.selected.has(it.id));
    const before = clamp(pos - 1, 0, rest.length);
    const target = before === rest.length ? state.items.length : indexOf(rest[before].id);
    moveSelectedTo(target);
  },
  reverse: reverseSelected,
  duplicate: duplicateSelected,
  copy: () => copySelected(false),
  cut: () => copySelected(true),
  pasteAfter: () => paste(false),
  pasteBefore: () => paste(true),
  delete: deleteSelected,
  rotL: () => rotateSelected(-90),
  rotR: () => rotateSelected(90),
  resetEdits: () => needSelection() && commit('Reset edits', () => {
    for (const it of selectedItems()) { it.crop = FULL(); it.rot = 0; it.resize = null; }
  }),
  trimDetect,
  trimApply,
  trimCancel: () => { clearPending(); afterChange(); toast('Trim preview cancelled'); },
  manualCrop,
  resetCrop: () => needSelection() && commit('Reset crop', () => { for (const it of selectedItems()) it.crop = FULL(); }),
  findWide: () => {
    const ratio = +$('#splitRatio').value;
    setSelection((it) => isWide(it, ratio));
    $('#wideInfo').textContent = `${state.selected.size} wide page(s) found`;
    if (state.selected.size) {
      const card = grid.querySelector('.card.selected');
      if (card) card.scrollIntoView({ block: 'nearest' });
    }
  },
  splitSelected: () => needSelection() && splitItems(selectedItems()),
  splitWide: () => {
    const ratio = +$('#splitRatio').value;
    splitItems(state.items.filter((it) => isWide(it, ratio)));
  },
  sizeCheck: () => { if (!state.items.length) return toast('Open a PDF first'); runSizeCheck(true); },
  sizeSelectBad: () => {
    if (!state.sizeReport) runSizeCheck(false);
    setSelection((it) => state.sizeReport.mismatch.has(it.id));
    toast(`${state.selected.size} mismatched page(s) selected`);
  },
  resizeBad: () => {
    if (!state.sizeReport) runSizeCheck(false);
    applyResize(state.items.filter((it) => state.sizeReport.mismatch.has(it.id)), 'Fix mismatched sizes');
  },
  resizeSelected: () => needSelection() && applyResize(selectedItems(), 'Resize selected'),
  resizeAll: () => applyResize(state.items.slice(), 'Resize all'),
  resizeClear: () => needSelection() && commit('Clear resize', () => { for (const it of selectedItems()) it.resize = null; }),
  exportZip,
  exportPdf,
};

document.addEventListener('click', (e) => {
  const act = e.target.closest('[data-act]');
  if (act && actions[act.dataset.act]) { actions[act.dataset.act](); return; }
  const ins = e.target.closest('[data-insert]');
  if (ins) {
    $('#insertMenu').hidden = true;
    const kind = ins.dataset.insert;
    if (kind === 'blank') { if (!state.items.length) return toast('Open a PDF first'); insertBlank(); }
    else if (kind === 'images') $('#fileImages').click();
    else $('#filePdfInsert').click();
    return;
  }
  const chip = e.target.closest('[data-goto]');
  if (chip) {
    selectOnly(chip.dataset.goto);
    updateSelectionClasses();
    const card = grid.querySelector(`.card[data-id="${chip.dataset.goto}"]`);
    if (card) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  if (!e.target.closest('.dropdown')) $('#insertMenu').hidden = true;
});

$('#btnInsertMenu').addEventListener('click', () => { $('#insertMenu').hidden = !$('#insertMenu').hidden; });
$('#btnOpen').addEventListener('click', () => $('#filePdfOpen').click());
$('#btnOpen2').addEventListener('click', () => $('#filePdfOpen').click());
$('#btnUndo').addEventListener('click', undo);
$('#btnRedo').addEventListener('click', redo);
$('#btnExportZip').addEventListener('click', exportZip);
$('#btnExportPdf').addEventListener('click', exportPdf);

$('#filePdfOpen').addEventListener('change', (e) => {
  const f = e.target.files;
  if (f.length && (!state.items.length || undoStack.length === 0 || confirm('Open a new PDF? The current project will be replaced.'))) {
    loadFiles(f, { replace: true });
  }
  e.target.value = '';
});
$('#filePdfInsert').addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });
$('#fileImages').addEventListener('change', (e) => { loadFiles(e.target.files); e.target.value = ''; });

/* tabs */
$$('.tab').forEach((t) => t.addEventListener('click', () => {
  $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
  $$('.panel').forEach((p) => p.classList.toggle('active', p.dataset.panel === t.dataset.tab));
  if (t.dataset.tab === 'size' && state.items.length && !state.sizeReport) runSizeCheck(false);
  schedulePreview();
}));

/* range outputs */
const bindOut = (id, fmt = (v) => v, onInput) => {
  const inp = $(`#${id}`), out = $(`#${id}Out`);
  const upd = () => { if (out) out.textContent = fmt(inp.value); if (onInput) onInput(); };
  inp.addEventListener('input', upd);
  upd();
};
bindOut('trimTol');
bindOut('trimNoise', (v) => (+v).toFixed(1));
bindOut('trimPad', (v) => (+v).toFixed(1));
bindOut('splitRatio', (v) => (+v).toFixed(2));
bindOut('splitPos', (v) => v, schedulePreview);
bindOut('splitGutter', (v) => (+v).toFixed(1), schedulePreview);
bindOut('exQuality');
$('#sizeTol').addEventListener('change', () => { if (state.sizeReport) { runSizeCheck(false); renderGrid(); } });
['exPrefix', 'exStart', 'exDigits', 'exFormat'].forEach((id) => $(`#${id}`).addEventListener('input', updateExportExample));
$('#exDpi').addEventListener('change', () => {
  state.dpi = +$('#exDpi').value;
  $$('.dpiLabel').forEach((el) => (el.textContent = state.dpi));
  if (state.sizeReport) runSizeCheck(false);
  renderGrid();
  schedulePreview();
});
updateExportExample();

/* thumbnail size */
$('#thumbSize').addEventListener('input', (e) => document.documentElement.style.setProperty('--thumb', `${e.target.value}px`));

/* preview controls */
$$('[data-pv]').forEach((b) => b.addEventListener('click', () => {
  state.previewMode = b.dataset.pv;
  $$('[data-pv]').forEach((x) => x.classList.toggle('active', x === b));
  schedulePreview();
}));
$('#pvPrev').addEventListener('click', () => navigate(-1, false));
$('#pvNext').addEventListener('click', () => navigate(1, false));
$('#pvZoom').addEventListener('click', () => { $('#pvStage').classList.toggle('zoomed'); schedulePreview(); });
new ResizeObserver(() => schedulePreview()).observe($('#pvStage'));

/* grid clicks */
grid.addEventListener('click', (e) => {
  const card = e.target.closest('.card');
  if (card) handleCardClick(card.dataset.id, e);
  else if (e.target === grid && !(e.ctrlKey || e.metaKey || e.shiftKey)) { state.selected.clear(); updateSelectionClasses(); }
});

/* multi-select mode (for touch screens, where there is no Ctrl/Shift) */
let selectMode = false;
$('#btnSelectMode').addEventListener('click', () => {
  selectMode = !selectMode;
  const b = $('#btnSelectMode');
  b.classList.toggle('on', selectMode);
  b.textContent = selectMode ? '☑ Multi-select' : '☐ Multi-select';
  toast(selectMode ? 'Tap pages to add or remove them from the selection' : 'Multi-select off');
});

/* mobile bottom navigation */
function setMobileView(v) {
  document.body.classList.remove('mv-tools', 'mv-pages', 'mv-preview');
  document.body.classList.add(`mv-${v}`);
  $$('[data-mv]').forEach((b) => b.classList.toggle('active', b.dataset.mv === v));
  if (v === 'preview') schedulePreview();
}
$$('[data-mv]').forEach((b) => b.addEventListener('click', () => setMobileView(b.dataset.mv)));
const isPhone = () => window.matchMedia('(max-width: 760px)').matches;
// double-tap / double-click a page opens the large preview on phones
grid.addEventListener('dblclick', (e) => { if (e.target.closest('.card') && isPhone()) setMobileView('preview'); });

/* drag to reorder */
let dragging = false;
let dropIndex = -1;
function clearDropMarks() { $$('.drop-before, .drop-after', grid).forEach((c) => c.classList.remove('drop-before', 'drop-after')); }

/** Find insertion index for a pointer position; marks the target card. */
function updateDropTarget(x, y) {
  const cards = $$('.card', grid);
  if (!cards.length) return;
  let best = null, bestD = Infinity;
  for (const c of cards) {
    const r = c.getBoundingClientRect();
    const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0;
    const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0;
    const d = dx * dx + dy * dy * 4;
    if (d < bestD) { bestD = d; best = c; }
  }
  const r = best.getBoundingClientRect();
  const before = x < r.left + r.width / 2;
  const idx = cards.indexOf(best) + (before ? 0 : 1);
  // auto-scroll near edges
  const gr = grid.getBoundingClientRect();
  if (y < gr.top + 50) grid.scrollTop -= 14;
  else if (y > gr.bottom - 50) grid.scrollTop += 14;
  if (idx === dropIndex) return;
  dropIndex = idx;
  clearDropMarks();
  best.classList.add(before ? 'drop-before' : 'drop-after');
}

/* touch: long-press a page, then drag it */
let touch = null; // { id, x, y, timer, active, ghost }
grid.addEventListener('pointerdown', (e) => {
  if (e.pointerType === 'mouse') return;
  const card = e.target.closest('.card');
  if (!card) return;
  const t = { id: card.dataset.id, x: e.clientX, y: e.clientY, active: false, card };
  t.timer = setTimeout(() => startTouchDrag(t), 380);
  card.classList.add('lifting');
  touch = t;
});
function startTouchDrag(t) {
  if (touch !== t) return;
  if (!state.selected.has(t.id)) { selectOnly(t.id); updateSelectionClasses(); }
  t.active = true;
  dragging = true;
  t.card.classList.remove('lifting');
  if (navigator.vibrate) navigator.vibrate(15);
  const g = document.createElement('div');
  g.className = 'drag-ghost';
  const img = t.card.querySelector('img');
  g.innerHTML = `${img && img.src ? `<img src="${img.src}">` : ''}${state.selected.size > 1 ? `<span class="count">${state.selected.size}</span>` : ''}`;
  document.body.appendChild(g);
  t.ghost = g;
  moveGhost(t.x, t.y);
  $$('.card.selected', grid).forEach((c) => c.classList.add('dragging'));
}
function moveGhost(x, y) { if (touch && touch.ghost) touch.ghost.style.transform = `translate(${x - 45}px, ${y - 60}px)`; }
function cancelTouch() {
  if (!touch) return;
  clearTimeout(touch.timer);
  touch.card.classList.remove('lifting');
  if (touch.ghost) touch.ghost.remove();
  touch = null;
}
// non-passive so we can stop the page from scrolling while dragging
grid.addEventListener('touchmove', (e) => {
  if (!touch) return;
  const p = e.touches[0];
  if (!touch.active) {
    if (Math.hypot(p.clientX - touch.x, p.clientY - touch.y) > 10) cancelTouch(); // it's a scroll
    return;
  }
  e.preventDefault();
  moveGhost(p.clientX, p.clientY);
  updateDropTarget(p.clientX, p.clientY);
}, { passive: false });
grid.addEventListener('touchend', (e) => {
  if (!touch) return;
  const wasActive = touch.active;
  cancelTouch();
  if (wasActive) {
    e.preventDefault(); // suppress the click
    const idx = dropIndex;
    endDrag();
    if (idx >= 0) moveSelectedTo(idx);
  }
});
grid.addEventListener('touchcancel', () => { if (touch) { cancelTouch(); endDrag(); } });
grid.addEventListener('contextmenu', (e) => { if (touch) e.preventDefault(); });
grid.addEventListener('dragstart', (e) => {
  const card = e.target.closest('.card');
  if (!card) return;
  if (!state.selected.has(card.dataset.id)) { selectOnly(card.dataset.id); updateSelectionClasses(); }
  dragging = true;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', 'pages');
  requestAnimationFrame(() => $$('.card.selected', grid).forEach((c) => c.classList.add('dragging')));
});
grid.addEventListener('dragover', (e) => {
  if (!dragging) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'move';
  updateDropTarget(e.clientX, e.clientY);
});
grid.addEventListener('drop', (e) => {
  if (!dragging) return;
  e.preventDefault();
  e.stopPropagation();
  const idx = dropIndex;
  endDrag();
  if (idx >= 0) moveSelectedTo(idx);
});
function endDrag() {
  dragging = false;
  dropIndex = -1;
  clearDropMarks();
  $$('.dragging', grid).forEach((c) => c.classList.remove('dragging'));
}
grid.addEventListener('dragend', endDrag);

/* file drag & drop */
const ws = $('#workspace');
let fileDragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
window.addEventListener('dragenter', (e) => { if (hasFiles(e) && !dragging) { fileDragDepth++; $('#dropOverlay').hidden = false; } });
window.addEventListener('dragleave', (e) => { if (hasFiles(e) && !dragging && --fileDragDepth <= 0) { fileDragDepth = 0; $('#dropOverlay').hidden = true; } });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  fileDragDepth = 0;
  $('#dropOverlay').hidden = true;
  loadFiles(e.dataTransfer.files);
});
void ws;

/* keyboard */
document.addEventListener('keydown', (e) => {
  if (isEditable(document.activeElement)) return;
  if (!$('#progress').hidden) return;
  const mod = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (mod && k === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
  else if ((mod && k === 'z' && e.shiftKey) || (mod && k === 'y')) { e.preventDefault(); redo(); }
  else if (mod && k === 'a') { e.preventDefault(); actions.selAll(); }
  else if (mod && k === 'c') { e.preventDefault(); copySelected(false); }
  else if (mod && k === 'x') { e.preventDefault(); copySelected(true); }
  else if (mod && k === 'v') { e.preventDefault(); paste(false); }
  else if (mod && k === 'd') { e.preventDefault(); duplicateSelected(); }
  else if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSelected(); }
  else if (e.altKey && k === 'arrowleft') { e.preventDefault(); moveStep(-1); }
  else if (e.altKey && k === 'arrowright') { e.preventDefault(); moveStep(1); }
  else if (k === 'arrowleft' || k === 'arrowup') { e.preventDefault(); navigate(-1, e.shiftKey); }
  else if (k === 'arrowright' || k === 'arrowdown') { e.preventDefault(); navigate(1, e.shiftKey); }
  else if (k === 'home') { e.preventDefault(); navigate(-1e9, e.shiftKey); }
  else if (k === 'end') { e.preventDefault(); navigate(1e9, e.shiftKey); }
  else if (k === 'escape') {
    if (state.pending) actions.trimCancel();
    else { state.selected.clear(); updateSelectionClasses(); }
  }
});

window.addEventListener('beforeunload', (e) => { if (undoStack.length) { e.preventDefault(); e.returnValue = ''; } });

// Expose for debugging / automated tests
window.__cc = { state, sources, actions, loadFiles };

afterChange();
