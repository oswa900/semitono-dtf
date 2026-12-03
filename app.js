'use strict';

/* ============================================================
   Semitono: imágenes a semitonos para imprimir en DTF.
   Flujo: fuente -> encuadre -> máscara del fondo (por color o IA)
   -> contraer y suavizar -> tono -> desvanecidos -> campo de
   cobertura -> puntos con área exacta por celda, dibujados a la
   resolución de salida -> PNG transparente con los ppp guardados.
   ============================================================ */

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* ---------------- catálogos ---------------- */
const GARMENTS = [
  { c: '#121212', name: 'Negro' },
  { c: '#f3f2ee', name: 'Blanco' },
  { c: '#8e9196', name: 'Gris jaspe' },
  { c: '#1d2a44', name: 'Marino' },
  { c: '#a61f2a', name: 'Rojo' },
  { c: '#d9c8a4', name: 'Arena' },
];
const INKS = [
  { c: '#ffffff', name: 'Blanco' },
  { c: '#111111', name: 'Negro' },
];
const SHAPES = ['round', 'square', 'line', 'diamond'];

const DEFAULTS = {
  widthCm: 28, dpi: 300, crop: true, rotate: 0, flipH: false, flipV: false,
  bg: 'color', bgAuto: true, bgColor: '#000000', tol: 18, connected: true, choke: 1, feather: 1,
  shape: 'round', lpi: 35, angle: 22.5, minDot: 6, solid: 94,
  tone: 'auto', brightness: 0, contrast: 15, gamma: 100,
  ink: 'source', inkColor: '#ffffff', sat: 115,
  fadeEdge: 0, fadeBottom: 0,
  garment: '#121212', checker: false,
};
const STORE = 'semitono:v1';
const FIELD_MAX = 1000;      // lado mayor del campo de análisis
const MAX_SRC = 2400;        // lado mayor al que se reduce la imagen de entrada
const TJS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

/* ---------------- estado ---------------- */
function readJson(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key)); return v ?? fallback; } catch { return fallback; }
}
function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* sin almacenamiento */ }
}
function sanitize(o) {
  const out = {};
  for (const k of Object.keys(DEFAULTS)) if (o && k in o && typeof o[k] === typeof DEFAULTS[k]) out[k] = o[k];
  if (out.shape && !SHAPES.includes(out.shape)) delete out.shape;
  if (out.rotate !== undefined && ![0, 90, 180, 270].includes(out.rotate)) delete out.rotate;
  return out;
}
const S = { ...DEFAULTS, ...sanitize(readJson(STORE, {})) };

let src = null;              // { el: canvas, w, h, name }
let srcSeq = 0;
let field = null, fieldKey = '';
let detectedBg = [0, 0, 0];
let zoom = 1, fit = true;
let holding = false, split = false, splitPos = 0.5;
let picking = false;
const ai = { lib: null, model: null, processor: null, mask: null, maskFor: null, busy: false };

/* ---------------- historial ---------------- */
const hist = { stack: [], i: -1 };
function pushHistory() {
  const snap = JSON.stringify(S);
  if (hist.stack[hist.i] === snap) return;
  hist.stack = hist.stack.slice(0, hist.i + 1);
  hist.stack.push(snap);
  if (hist.stack.length > 120) hist.stack.shift();
  hist.i = hist.stack.length - 1;
  syncHistoryButtons();
}
function stepHistory(d) {
  const j = hist.i + d;
  if (j < 0 || j >= hist.stack.length) return;
  hist.i = j;
  Object.assign(S, JSON.parse(hist.stack[j]));
  writeJson(STORE, S);
  syncUI();
  requestRender();
  syncHistoryButtons();
}
function syncHistoryButtons() {
  $('undoBtn').disabled = hist.i <= 0;
  $('redoBtn').disabled = hist.i >= hist.stack.length - 1;
}
let saveTimer = 0;
function changed() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { writeJson(STORE, S); pushHistory(); }, 350);
  requestRender();
}

/* ---------------- utilidades de color ---------------- */
function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const rgbToHex = (r, g, b) => `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const relLum = ([r, g, b]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/* ---------------- encuadre y muestreo ---------------- */
function srcDims() {
  const swap = S.rotate % 180 !== 0;
  return swap ? { w: src.h, h: src.w } : { w: src.w, h: src.h };
}
function drawSourceInto(ctx, w, h, el = src.el) {
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(w / 2, h / 2);
  ctx.scale(S.flipH ? -1 : 1, S.flipV ? -1 : 1);
  ctx.rotate(S.rotate * Math.PI / 180);
  const swap = S.rotate % 180 !== 0;
  const dw = swap ? h : w, dh = swap ? w : h;
  ctx.drawImage(el, -dw / 2, -dh / 2, dw, dh);
  ctx.restore();
}
const work = document.createElement('canvas');
const wctx = work.getContext('2d', { willReadFrequently: true });
function sample(w, h, el) {
  work.width = w; work.height = h;
  wctx.clearRect(0, 0, w, h);
  drawSourceInto(wctx, w, h, el);
  return wctx.getImageData(0, 0, w, h).data;
}

/* ---------------- filtros de máscara ---------------- */
/* Desenfoque de caja separable con sumas acumuladas. zeroPad trata lo de fuera como 0. */
function boxBlur(srcArr, w, h, r, passes, zeroPad = false) {
  let a = Float32Array.from(srcArr);
  const b = new Float32Array(a.length);
  const pre = new Float64Array(Math.max(w, h) + 1);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      const o = y * w;
      for (let x = 0; x < w; x++) pre[x + 1] = pre[x] + a[o + x];
      for (let x = 0; x < w; x++) {
        const lo = Math.max(0, x - r), hi = Math.min(w - 1, x + r);
        b[o + x] = (pre[hi + 1] - pre[lo]) / (zeroPad ? 2 * r + 1 : hi - lo + 1);
      }
    }
    for (let x = 0; x < w; x++) {
      for (let y = 0; y < h; y++) pre[y + 1] = pre[y] + b[y * w + x];
      for (let y = 0; y < h; y++) {
        const lo = Math.max(0, y - r), hi = Math.min(h - 1, y + r);
        a[y * w + x] = (pre[hi + 1] - pre[lo]) / (zeroPad ? 2 * r + 1 : hi - lo + 1);
      }
    }
  }
  return a;
}
/* Erosión (mínimo) separable: quita el halo del fondo que queda en el borde. */
function erode(M, w, h, r) {
  const t = new Float32Array(M.length), out = new Float32Array(M.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 1;
    for (let k = -r; k <= r; k++) { const v = M[y * w + clamp(x + k, 0, w - 1)]; if (v < m) m = v; }
    t[y * w + x] = m;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let m = 1;
    for (let k = -r; k <= r; k++) { const v = t[clamp(y + k, 0, h - 1) * w + x]; if (v < m) m = v; }
    out[y * w + x] = m;
  }
  return out;
}

/* ---------------- quitar el fondo ---------------- */
/* El color más común en el borde de la imagen, agrupado en cubos de 16 niveles. */
function borderColor(px, w, h) {
  const bins = new Map();
  const add = (x, y) => {
    const p = (y * w + x) * 4;
    if (px[p + 3] < 128) return;
    const k = ((px[p] >> 4) << 8) | ((px[p + 1] >> 4) << 4) | (px[p + 2] >> 4);
    let b = bins.get(k);
    if (!b) { b = [0, 0, 0, 0]; bins.set(k, b); }
    b[0] += px[p]; b[1] += px[p + 1]; b[2] += px[p + 2]; b[3]++;
  };
  for (let x = 0; x < w; x++) { add(x, 0); add(x, h - 1); }
  for (let y = 0; y < h; y++) { add(0, y); add(w - 1, y); }
  let best = null;
  for (const b of bins.values()) if (!best || b[3] > best[3]) best = b;
  return best ? [best[0] / best[3], best[1] / best[3], best[2] / best[3]].map(Math.round) : [255, 255, 255];
}

function colorKey(px, w, h, M) {
  const key = S.bgAuto ? (detectedBg = borderColor(px, w, h)) : hexToRgb(S.bgColor);
  const tol = S.tol / 100 * 441.7, soft = 18;
  const n = w * h;
  const B = new Float32Array(n); // cuánto se parece cada píxel al fondo
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const dr = px[p] - key[0], dg = px[p + 1] - key[1], db = px[p + 2] - key[2];
    const d = Math.sqrt(dr * dr + dg * dg + db * db);
    B[i] = d <= tol ? 1 : d >= tol + soft ? 0 : 1 - (d - tol) / soft;
  }
  if (S.connected) {
    // relleno desde los bordes: solo cuenta el fondo que se toca con el exterior
    const seen = new Uint8Array(n), q = new Int32Array(n);
    let head = 0, tail = 0;
    const push = (i) => { if (!seen[i] && B[i] > 0) { seen[i] = 1; q[tail++] = i; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (head < tail) {
      const i = q[head++], x = i % w;
      if (x > 0) push(i - 1);
      if (x < w - 1) push(i + 1);
      if (i >= w) push(i - w);
      if (i < n - w) push(i + w);
    }
    for (let i = 0; i < n; i++) if (!seen[i]) B[i] = 0;
  }
  for (let i = 0; i < n; i++) M[i] *= 1 - B[i];
}

function aiKey(w, h, M) {
  const d = sample(w, h, ai.mask);
  for (let i = 0; i < w * h; i++) M[i] *= d[i * 4] / 255;
}

async function detectPerson() {
  if (!src) return;
  if (ai.busy) return;
  ai.busy = true;
  const btn = $('aiBtn');
  btn.classList.add('busy');
  const status = (t) => { $('aiStatus').textContent = t; };
  try {
    if (!ai.model) {
      status('Cargando la librería…');
      ai.lib = await import(TJS);
      const files = {};
      const progress_callback = (p) => {
        if (p.status !== 'progress' || !p.total) return;
        files[p.file] = [p.loaded, p.total];
        let l = 0, t = 0;
        for (const [a, b] of Object.values(files)) { l += a; t += b; }
        status(`Descargando el modelo… ${Math.round(l / t * 100)} %`);
      };
      ai.model = await ai.lib.AutoModel.from_pretrained('Xenova/modnet', { dtype: 'fp32', progress_callback });
      ai.processor = await ai.lib.AutoProcessor.from_pretrained('Xenova/modnet');
    }
    status('Buscando a la persona…');
    await new Promise((r) => setTimeout(r, 30));
    const el = src.el;
    const blob = await new Promise((r) => el.toBlob(r, 'image/png'));
    const image = await ai.lib.RawImage.fromBlob(blob);
    const { pixel_values } = await ai.processor(image);
    const { output } = await ai.model({ input: pixel_values });
    const mask = await ai.lib.RawImage.fromTensor(output[0].mul(255).to('uint8')).resize(image.width, image.height);
    ai.mask = mask.toCanvas();
    ai.maskFor = el;
    S.bg = 'ai';
    status('Listo. Si queda un halo, sube «Contraer borde».');
    syncUI();
    changed();
  } catch (e) {
    console.error(e);
    status('No se pudo cargar el modelo. Revisa tu conexión a internet e inténtalo de nuevo.');
  } finally {
    ai.busy = false;
    btn.classList.remove('busy');
  }
}

/* ---------------- tono ---------------- */
function toneCurve() {
  const b = S.brightness / 200;
  const k = Math.tan((Math.min(S.contrast / 100, 0.98) + 1) * Math.PI / 4);
  const g = 100 / S.gamma;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) lut[i] = Math.pow(clamp((i / 255 + b - 0.5) * k + 0.5, 0, 1), g);
  return lut;
}
const garmentDark = () => relLum(hexToRgb(S.garment)) < 128;
const bigDotsInLights = () => S.tone === 'light' || (S.tone === 'auto' && garmentDark());

/* ---------------- campo de cobertura ---------------- */
const FIELD_KEYS = ['rotate', 'flipH', 'flipV', 'bg', 'bgAuto', 'bgColor', 'tol', 'connected', 'choke', 'feather', 'tone', 'brightness', 'contrast', 'gamma', 'ink', 'sat', 'fadeEdge', 'fadeBottom', 'garment', 'crop'];

function getField() {
  const dims = srcDims();
  const k = FIELD_MAX / Math.max(dims.w, dims.h);
  const w = Math.max(8, Math.round(dims.w * k)), h = Math.max(8, Math.round(dims.h * k));
  const hasAi = S.bg === 'ai' && ai.mask && ai.maskFor === src.el;
  const key = JSON.stringify([src.id, w, h, hasAi, ...FIELD_KEYS.map((x) => S[x])]);
  if (key === fieldKey && field) return field;

  const px = sample(w, h);
  const n = w * h;
  let M = new Float32Array(n);
  for (let i = 0; i < n; i++) M[i] = px[i * 4 + 3] / 255;
  if (S.bg === 'color') colorKey(px, w, h, M);
  else if (hasAi) aiKey(w, h, M);
  if (S.bg !== 'keep') {
    if (S.choke > 0) M = erode(M, w, h, S.choke);
    if (S.feather > 0) M = boxBlur(M, w, h, S.feather, 2);
  }

  // los bordes del diseño se van quedando sin punto
  if (S.fadeEdge > 0) {
    const r = Math.max(1, Math.round(S.fadeEdge / 100 * 0.12 * Math.max(w, h)));
    const E = boxBlur(M, w, h, r, 3, true);
    for (let i = 0; i < n; i++) { const e = clamp((E[i] - 0.5) * 2, 0, 1); M[i] *= e * e * (3 - 2 * e); }
  }

  // caja del diseño: para recortar y para el desvanecido hacia abajo
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (M[y * w + x] > 0.04) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  const empty = x1 < 0;
  if (empty) { x0 = 0; y0 = 0; x1 = w - 1; y1 = h - 1; }
  if (S.fadeBottom > 0) {
    const top = y0 + (y1 - y0) * (1 - S.fadeBottom / 100);
    for (let y = Math.ceil(top); y <= y1; y++) {
      const t = 1 - (y - top) / (y1 - top + 1);
      for (let x = 0; x < w; x++) M[y * w + x] *= t;
    }
  }

  const lut = toneCurve();
  const light = bigDotsInLights();
  const s = S.sat / 100;
  const V = new Float32Array(n), RGB = new Uint8ClampedArray(n * 3);
  const lumHist = new Uint32Array(256);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (M[i] > 0.5) lumHist[(0.2126 * px[p] + 0.7152 * px[p + 1] + 0.0722 * px[p + 2]) | 0]++;
    const r = lut[px[p]] * 255, g = lut[px[p + 1]] * 255, b = lut[px[p + 2]] * 255;
    const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    V[i] = (light ? l / 255 : 1 - l / 255) * M[i];
    RGB[i * 3] = l + (r - l) * s; RGB[i * 3 + 1] = l + (g - l) * s; RGB[i * 3 + 2] = l + (b - l) * s;
  }

  const m = Math.round(0.01 * Math.max(w, h));
  const crop = S.crop && !empty
    ? { x0: Math.max(0, x0 - m) / w, y0: Math.max(0, y0 - m) / h, x1: Math.min(w, x1 + 1 + m) / w, y1: Math.min(h, y1 + 1 + m) / h }
    : { x0: 0, y0: 0, x1: 1, y1: 1 };

  field = { w, h, V, RGB, px, crop, lumHist, empty };
  fieldKey = key;
  return field;
}

/* ---------------- puntos ---------------- */
/* Punto redondo recortado a su celda: radio para que tape exactamente v de la celda. */
const RINV = (() => {
  const area = (d) => (d <= 0.5 ? Math.PI * d * d
    : Math.PI * d * d - 4 * (d * d * Math.acos(0.5 / d) - 0.5 * Math.sqrt(d * d - 0.25)));
  const N = 1024, out = new Float32Array(N + 1), dmax = Math.SQRT1_2;
  let d = 0;
  for (let i = 0; i <= N; i++) {
    while (d < dmax && area(d) < i / N) d += dmax / 16384;
    out[i] = Math.min(d, dmax);
  }
  return out;
})();

/* Tamaño impreso: ancho en cm y alto según la proporción del diseño recortado. */
function printAspect() {
  const dims = srcDims();
  const c = field.crop;
  return (dims.h * (c.y1 - c.y0)) / (dims.w * (c.x1 - c.x0));
}
function printPixels() {
  const W = Math.round(S.widthCm / 2.54 * S.dpi);
  return { W, H: Math.round(W * printAspect()) };
}
const cellMm = () => 25.4 / S.lpi;

/* Dibuja los puntos en un ImageData de W x H (fondo transparente). */
function dotsImage(W, H) {
  const { w, h, V, RGB, crop } = field;
  const cell = W / (S.widthCm / 2.54 * S.lpi);     // tamaño de celda en píxeles de salida
  const th = S.angle * Math.PI / 180, c = Math.cos(th), s = Math.sin(th);
  const img = new ImageData(W, H);
  const data = img.data;
  const mono = S.ink === 'mono';
  const ink = hexToRgb(S.inkColor);
  const minV = S.minDot / 100, solidV = S.solid / 100;
  const kx = (crop.x1 - crop.x0) * w / W, ky = (crop.y1 - crop.y0) * h / H;
  const ox = crop.x0 * w, oy = crop.y0 * h;
  const shape = SHAPES.indexOf(S.shape);
  for (let y = 0; y < H; y++) {
    const py = y + 0.5;
    for (let x = 0; x < W; x++) {
      const pxx = x + 0.5;
      const u = (pxx * c + py * s) / cell, v = (-pxx * s + py * c) / cell;
      const iu = Math.floor(u), iv = Math.floor(v);
      const fx = u - iu - 0.5, fy = v - iv - 0.5;
      // centro de la celda en coordenadas de la imagen: ahí se lee el tono
      const cu = (iu + 0.5) * cell, cv = (iv + 0.5) * cell;
      const cx = cu * c - cv * s, cy = cu * s + cv * c;
      if (cx < 0 || cy < 0) continue;
      const ax = (ox + cx * kx) | 0, ay = (oy + cy * ky) | 0;
      if (ax >= w || ay >= h) continue;
      const fi = ay * w + ax;
      const val = V[fi];
      if (val < minV || val <= 0) continue;
      let a;
      if (val >= solidV) a = 1;
      else {
        let r, d;
        if (shape === 0) { d = Math.sqrt(fx * fx + fy * fy); r = RINV[(val * 1024) | 0]; }
        else if (shape === 1) { d = Math.max(Math.abs(fx), Math.abs(fy)); r = Math.sqrt(val) / 2; }
        else if (shape === 2) { d = Math.abs(fy); r = val / 2; }
        else { d = Math.abs(fx) + Math.abs(fy); r = val <= 0.5 ? Math.sqrt(val / 2) : 1 - Math.sqrt((1 - val) / 2); }
        a = (r - d) * cell + 0.5; // borde suavizado de un píxel
        if (a <= 0) continue;
        if (a > 1) a = 1;
      }
      const o = (y * W + x) * 4;
      if (mono) { data[o] = ink[0]; data[o + 1] = ink[1]; data[o + 2] = ink[2]; }
      else { data[o] = RGB[fi * 3]; data[o + 1] = RGB[fi * 3 + 1]; data[o + 2] = RGB[fi * 3 + 2]; }
      data[o + 3] = a * 255;
    }
  }
  return img;
}

function drawChecker(ctx, W, H, size) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = '#d9dce1';
  for (let y = 0; y < H; y += size) for (let x = ((y / size) & 1) * size; x < W; x += size * 2) ctx.fillRect(x, y, size, size);
}

/* ---------------- vista previa ---------------- */
const out = $('out');
const octx = out.getContext('2d');
const viewport = $('viewport');
const sheet = $('sheet');
const tmp = document.createElement('canvas');

function baseSize() {
  const a = printAspect();
  return a >= 1 ? { w: 720 / a, h: 720 } : { w: 720, h: 720 * a };
}
function fitZoom() {
  const b = baseSize();
  const cs = getComputedStyle(viewport);
  const aw = viewport.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const ah = viewport.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  return Math.max(0.05, Math.min(aw / b.w, ah / b.h));
}

const nf1 = new Intl.NumberFormat('es-MX', { maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf0 = new Intl.NumberFormat('es-MX');

function minDotMm() {
  const v = Math.max(S.minDot, 1) / 100, cm = cellMm();
  if (S.shape === 'round') return 2 * RINV[(v * 1024) | 0] * cm;
  if (S.shape === 'square') return Math.sqrt(v) * cm;
  if (S.shape === 'line') return v * cm;
  return Math.sqrt(2 * v) * cm;
}

function paint() {
  if (!src || !field) return;
  const t0 = performance.now();
  const b = baseSize();
  const z = fit ? fitZoom() : zoom;
  const dpr = window.devicePixelRatio || 1;
  let W = Math.round(b.w * z * dpr), H = Math.round(b.h * z * dpr);
  const k = Math.min(1, Math.sqrt(3.5e6 / (W * H)), 4096 / Math.max(W, H));
  W = Math.max(1, Math.round(W * k)); H = Math.max(1, Math.round(H * k));
  out.width = W; out.height = H;
  out.style.width = `${b.w * z}px`;
  out.style.height = `${b.h * z}px`;
  octx.setTransform(1, 0, 0, 1, 0, 0);
  if (S.checker) drawChecker(octx, W, H, Math.max(6, Math.round(10 * dpr)));
  else { octx.fillStyle = S.garment; octx.fillRect(0, 0, W, H); }
  tmp.width = W; tmp.height = H;
  tmp.getContext('2d').putImageData(dotsImage(W, H), 0, 0);
  octx.drawImage(tmp, 0, 0);

  const { W: pw, H: ph } = printPixels();
  const hCm = S.widthCm * printAspect();
  $('zoomFit').textContent = fit ? 'Ajustar' : `${Math.round(z * 100)} %`;
  $('stats').innerHTML = `<b>${nf1.format(S.widthCm)} × ${nf1.format(hCm)} cm</b> · ${nf0.format(pw)} × ${nf0.format(ph)} px · ${Math.max(1, Math.round(performance.now() - t0))} ms`;
  $('sizeInfo').textContent = `${nf1.format(S.widthCm)} × ${nf1.format(hCm)} cm`;
  $('exportNote').textContent = `PNG de ${nf0.format(pw)} × ${nf0.format(ph)} px a ${S.dpi} ppp, fondo transparente. Los ppp van guardados en el archivo.`;
  const md = minDotMm();
  $('cellInfo').textContent = `celda ${nf2.format(cellMm())} mm`;
  const note = $('dotNote');
  note.textContent = `Punto más chico: ${nf2.format(md)} mm.${md < 0.15 ? ' Muy fino: puede no transferirse; sube «Punto mínimo» o baja la lineatura.' : ''}`;
  note.classList.toggle('warn', md < 0.15);
  viewport.classList.toggle('pannable', !fit && (b.w * z > viewport.clientWidth - 20 || b.h * z > viewport.clientHeight - 20));
  updateCompare();
}

function render() {
  if (!src) return;
  getField();
  syncKeySwatch();
  paint();
}
let pending = 0;
function requestRender() {
  cancelAnimationFrame(pending);
  pending = requestAnimationFrame(render);
}

/* ---------------- comparar con el original ---------------- */
const origView = $('origView');
// Si la GPU se reinicia, el lienzo 2D se pierde (queda negro): redibujar al recuperarlo.
for (const c of [out, origView]) {
  c.addEventListener('contextlost', (e) => e.preventDefault());
  c.addEventListener('contextrestored', () => requestAnimationFrame(paint));
}
window.addEventListener('error', (e) => { console.error(e.error || e.message); toast(`Algo falló: ${e.message}`); });
window.addEventListener('unhandledrejection', (e) => { console.error(e.reason); toast(`Algo falló: ${e.reason?.message || e.reason}`); });
function updateCompare() {
  const show = !!(src && field && (holding || split));
  origView.hidden = !show;
  $('splitBar').hidden = !(show && split && !holding);
  sheet.classList.toggle('split', split);
  $('holdBtn').classList.toggle('on', holding);
  $('splitBtn').setAttribute('aria-pressed', split);
  if (!show) return;
  const cssW = parseFloat(out.style.width), cssH = parseFloat(out.style.height);
  const k = Math.min(window.devicePixelRatio || 1, 1600 / Math.max(cssW, cssH));
  const w = Math.max(1, Math.round(cssW * k)), h = Math.max(1, Math.round(cssH * k));
  if (origView.width !== w || origView.height !== h) { origView.width = w; origView.height = h; }
  const c = origView.getContext('2d');
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.fillStyle = S.garment;
  c.fillRect(0, 0, w, h);
  // el original con el mismo recorte que la vista previa
  const cr = field.crop;
  const fw = w / (cr.x1 - cr.x0), fh = h / (cr.y1 - cr.y0);
  c.save();
  c.translate(-cr.x0 * fw, -cr.y0 * fh);
  drawSourceInto(c, fw, fh);
  c.restore();
  origView.style.clipPath = split && !holding ? `inset(0 ${(1 - splitPos) * 100}% 0 0)` : 'none';
  $('splitBar').style.left = `${splitPos * 100}%`;
}
function setHolding(on) {
  if (holding === on) return;
  holding = on;
  updateCompare();
}

/* ---------------- gotero ---------------- */
function setPicking(on) {
  picking = on;
  sheet.classList.toggle('picking', on);
  $('pickHint').hidden = !on;
  $('pickBtn').setAttribute('aria-pressed', on);
}
function pickAt(e) {
  const r = sheet.getBoundingClientRect();
  const cr = field.crop;
  const x = clamp(Math.floor((cr.x0 + (e.clientX - r.left) / r.width * (cr.x1 - cr.x0)) * field.w), 0, field.w - 1);
  const y = clamp(Math.floor((cr.y0 + (e.clientY - r.top) / r.height * (cr.y1 - cr.y0)) * field.h), 0, field.h - 1);
  const p = (y * field.w + x) * 4;
  S.bgColor = rgbToHex(field.px[p], field.px[p + 1], field.px[p + 2]);
  S.bgAuto = false;
  S.bg = 'color';
  setPicking(false);
  syncUI();
  changed();
  toast(`Fondo: ${S.bgColor}`);
}

/* ---------------- exportar ---------------- */
function baseName() {
  return (src?.name || 'semitono').replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_-]+/gu, '-').slice(0, 60) || 'semitono';
}
function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/* Guarda los ppp en el PNG (bloque pHYs) para que el RIP lo abra al tamaño correcto. */
async function withDpi(blob, dpi) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const ppm = Math.round(dpi / 0.0254);
  const chunk = new Uint8Array(21);
  const dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9);
  chunk.set([0x70, 0x48, 0x59, 0x73], 4); // "pHYs"
  dv.setUint32(8, ppm);
  dv.setUint32(12, ppm);
  chunk[16] = 1; // unidad: metro
  dv.setUint32(17, crc32(chunk.subarray(4, 17)));
  // recorrer los bloques: reemplazar un pHYs existente o insertarlo después de IHDR
  const view = new DataView(buf.buffer);
  let pos = 8, ihdrEnd = 0;
  while (pos < buf.length) {
    const len = view.getUint32(pos);
    const type = String.fromCharCode(...buf.subarray(pos + 4, pos + 8));
    const end = pos + 12 + len;
    if (type === 'IHDR') ihdrEnd = end;
    if (type === 'pHYs') {
      const outBuf = new Uint8Array(buf.length - (end - pos) + 21);
      outBuf.set(buf.subarray(0, pos)); outBuf.set(chunk, pos); outBuf.set(buf.subarray(end), pos + 21);
      return new Blob([outBuf], { type: 'image/png' });
    }
    if (type === 'IDAT') break;
    pos = end;
  }
  const outBuf = new Uint8Array(buf.length + 21);
  outBuf.set(buf.subarray(0, ihdrEnd)); outBuf.set(chunk, ihdrEnd); outBuf.set(buf.subarray(ihdrEnd), ihdrEnd + 21);
  return new Blob([outBuf], { type: 'image/png' });
}

const canvasBlob = (c) => new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('png'))), 'image/png'));

async function exportDtf() {
  if (!src || !field) return;
  const { W, H } = printPixels();
  if (W * H > 90e6) { toast('Demasiado grande para el navegador: baja el ancho o los ppp'); return; }
  const btn = $('exportBtn');
  btn.classList.add('busy');
  btn.textContent = `Generando ${nf0.format(W)} × ${nf0.format(H)} px…`;
  await new Promise((r) => setTimeout(r, 40));
  try {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    c.getContext('2d').putImageData(dotsImage(W, H), 0, 0);
    const blob = await withDpi(await canvasBlob(c), S.dpi);
    download(blob, `${baseName()}-dtf-${S.widthCm}cm-${S.dpi}ppp.png`);
    toast(`PNG listo: ${nf1.format(S.widthCm)} cm a ${S.dpi} ppp`);
  } catch (e) {
    console.error(e);
    toast('No alcanzó la memoria. Baja el ancho o los ppp.');
  } finally {
    btn.classList.remove('busy');
    btn.textContent = 'Descargar PNG para DTF';
  }
}

async function exportMockup() {
  if (!src || !field) return;
  const a = printAspect();
  const W = a >= 1 ? Math.round(2000 / a) : 2000, H = Math.round(W * a);
  const pad = Math.round(Math.max(W, H) * 0.08);
  const c = document.createElement('canvas');
  c.width = W + pad * 2; c.height = H + pad * 2;
  const ctx = c.getContext('2d');
  ctx.fillStyle = S.garment;
  ctx.fillRect(0, 0, c.width, c.height);
  tmp.width = W; tmp.height = H;
  tmp.getContext('2d').putImageData(dotsImage(W, H), 0, 0);
  ctx.drawImage(tmp, pad, pad);
  download(await canvasBlob(c), `${baseName()}-maqueta.png`);
  toast('Maqueta descargada');
}

/* ---------------- carga de imágenes ---------------- */
function toWorkingCanvas(el, w, h) {
  const k = Math.min(1, MAX_SRC / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * k));
  c.height = Math.max(1, Math.round(h * k));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(el, 0, 0, c.width, c.height);
  return c;
}
function setSource(canvas, name, natW, natH) {
  src = { el: canvas, w: canvas.width, h: canvas.height, name, id: ++srcSeq };
  $('fileName').textContent = name;
  $('fileDims').textContent = `${natW || canvas.width} × ${natH || canvas.height} px`;
  fit = true;
  setPicking(false);
  if (S.bg === 'ai') {
    S.bg = 'color';
    $('aiStatus').textContent = 'Imagen nueva: pulsa «Detectar persona» otra vez.';
  }
  syncUI();
  requestRender();
}
function loadFile(file) {
  if (!file) return;
  if (!file.type.startsWith('image/')) { toast('Ese archivo no es una imagen'); return; }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    setSource(toWorkingCanvas(img, img.naturalWidth, img.naturalHeight), file.name || 'imagen pegada', img.naturalWidth, img.naturalHeight);
    URL.revokeObjectURL(url);
  };
  img.onerror = () => { toast('No se pudo leer la imagen'); URL.revokeObjectURL(url); };
  img.src = url;
}
function loadSample() {
  const img = new Image();
  img.onload = () => setSource(toWorkingCanvas(img, img.naturalWidth, img.naturalHeight), 'la-joven-de-la-perla.jpg');
  img.src = window.SEMITONO_SAMPLE;
}

/* ---------------- niveles automáticos ---------------- */
function autoTone() {
  if (!field) return;
  const hst = field.lumHist;
  let total = 0;
  for (let i = 0; i < 256; i++) total += hst[i];
  if (!total) return;
  const pct = (p) => { let acc = 0; for (let i = 0; i < 256; i++) { acc += hst[i]; if (acc >= p * total) return i / 255; } return 1; };
  const lo = pct(0.01), hi = pct(0.99), med = pct(0.5);
  if (hi - lo < 0.03) { toast('El diseño es casi de un solo tono'); return; }
  S.brightness = Math.round(clamp((0.5 - (lo + hi) / 2) * 200, -100, 100));
  S.contrast = Math.round(clamp(4 / Math.PI * Math.atan(1 / (hi - lo)) - 1, -1, 0.98) * 100);
  const k = Math.tan((S.contrast / 100 + 1) * Math.PI / 4);
  const m = clamp((med + S.brightness / 200 - 0.5) * k + 0.5, 0.02, 0.98);
  S.gamma = Math.round(clamp(100 / (Math.log(0.45) / Math.log(m)), 60, 180));
  syncUI();
  changed();
  toast('Tonos ajustados al diseño');
}

/* ---------------- interfaz ---------------- */
let toastTimer = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}
function setFill(input) {
  const min = +input.min, max = +input.max;
  input.style.setProperty('--fill', `${((input.value - min) / (max - min)) * 100}%`);
}
function arrowNav(e, container, sel) {
  const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  if (!(e.key in keys)) return;
  const items = [...container.querySelectorAll(sel)];
  const i = items.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  const next = items[(i + keys[e.key] + items.length) % items.length];
  next.focus();
  next.click();
}

const sign = (v) => (v > 0 ? `+${v}` : `${v}`);
const FORMAT = {
  widthCm: (v) => `${nf1.format(v)} cm`,
  tol: (v) => `${v}`,
  choke: (v) => `${v} px`,
  feather: (v) => `${v} px`,
  lpi: (v) => `${v} lpi`,
  angle: (v) => `${nf1.format(v)}°`,
  minDot: (v) => `${v} %`,
  solid: (v) => `${v} %`,
  brightness: sign,
  contrast: sign,
  gamma: (v) => (v / 100).toFixed(2),
  sat: (v) => `${v} %`,
  fadeEdge: (v) => `${v} %`,
  fadeBottom: (v) => `${v} %`,
};
const RANGES = Object.keys(FORMAT);
function syncRange(id) {
  const el = $(id);
  el.value = S[id];
  $(`${id}Out`).textContent = FORMAT[id](+el.value);
  setFill(el);
}
function bindRange(id) {
  const el = $(id);
  el.addEventListener('input', () => {
    S[id] = +el.value;
    $(`${id}Out`).textContent = FORMAT[id](+el.value);
    setFill(el);
    if (id === 'widthCm') fit = true;
    changed();
  });
  el.addEventListener('dblclick', () => { S[id] = DEFAULTS[id]; syncRange(id); changed(); });
}

function radioGroup(id, key, onPick) {
  const el = $(id);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]');
    if (!b || !el.contains(b)) return;
    S[key] = typeof DEFAULTS[key] === 'number' ? Number(b.dataset.v) : b.dataset.v;
    onPick?.(S[key]);
    syncUI();
    changed();
  });
  el.addEventListener('keydown', (e) => arrowNav(e, el, '[data-v]'));
}
function syncRadios(id, value) {
  const items = $(id).querySelectorAll('[data-v]');
  let any = false;
  items.forEach((b) => {
    const on = b.dataset.v === String(value);
    b.setAttribute('aria-checked', on);
    b.tabIndex = on ? 0 : -1;
    any = any || on;
  });
  if (!any && items[0]) items[0].tabIndex = 0;
}
function buildSwatches(id, list) {
  const el = $(id);
  for (const it of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw';
    b.setAttribute('role', 'radio');
    b.dataset.v = it.c;
    b.title = it.name;
    b.setAttribute('aria-label', it.name);
    b.style.background = it.c;
    el.appendChild(b);
  }
}

function syncKeySwatch() {
  const c = S.bgAuto ? rgbToHex(...detectedBg) : S.bgColor;
  $('keySwatch').style.background = c;
  $('keyText').textContent = `${S.bgAuto ? 'Detectado' : 'Elegido'} ${c}`;
  $('keyAutoBtn').setAttribute('aria-pressed', S.bgAuto);
}

function syncUI() {
  RANGES.forEach(syncRange);
  for (const [id, key] of [['dpi', 'dpi'], ['bg', 'bg'], ['shape', 'shape'], ['tone', 'tone'], ['ink', 'ink'], ['inkSwatches', 'inkColor'], ['garments', 'garment']]) {
    syncRadios(id, S[key]);
  }
  $('crop').checked = S.crop;
  $('connected').checked = S.connected;
  $('checker').checked = S.checker;
  $('inkColor').value = S.inkColor;
  $('garmentColor').value = S.garment;
  $('colorFields').hidden = S.bg !== 'color';
  $('aiFields').hidden = S.bg !== 'ai';
  $('edgeFields').hidden = S.bg === 'keep';
  $('inkFields').hidden = S.ink !== 'mono';
  $('satField').hidden = S.ink !== 'source';
  $('rotOut').textContent = `${S.rotate}°`;
  $('flipHBtn').setAttribute('aria-pressed', S.flipH);
  $('flipVBtn').setAttribute('aria-pressed', S.flipV);
  syncKeySwatch();
}

/* secciones plegables */
const collapsed = new Set(readJson('semitono:collapsed', []));
function toggleGroup(g, force) {
  const on = force ?? !g.classList.contains('collapsed');
  g.classList.toggle('collapsed', on);
  g.querySelector('.group-toggle').setAttribute('aria-expanded', !on);
  if (on) collapsed.add(g.dataset.group); else collapsed.delete(g.dataset.group);
  writeJson('semitono:collapsed', [...collapsed]);
}

/* zoom, desplazamiento y división */
function setZoom(z) {
  if (!field) return;
  zoom = clamp(z, 0.1, 12);
  fit = false;
  paint();
}
const zoomBy = (k) => field && setZoom((fit ? fitZoom() : zoom) * k);

function bindViewport() {
  let pan = null, dragSplit = false;
  const setSplitFrom = (clientX) => {
    const r = sheet.getBoundingClientRect();
    splitPos = clamp((clientX - r.left) / r.width, 0, 1);
    updateCompare();
  };
  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (picking && e.target.closest('.sheet')) { pickAt(e); return; }
    if (split && e.target.closest('.sheet')) {
      dragSplit = true;
      viewport.setPointerCapture(e.pointerId);
      setSplitFrom(e.clientX);
      return;
    }
    if (e.pointerType === 'touch' || !viewport.classList.contains('pannable')) return;
    pan = { x: e.clientX, y: e.clientY, l: viewport.scrollLeft, t: viewport.scrollTop };
    viewport.setPointerCapture(e.pointerId);
    viewport.classList.add('panning');
  });
  viewport.addEventListener('pointermove', (e) => {
    if (dragSplit) setSplitFrom(e.clientX);
    else if (pan) {
      viewport.scrollLeft = pan.l - (e.clientX - pan.x);
      viewport.scrollTop = pan.t - (e.clientY - pan.y);
    }
  });
  const end = () => { pan = null; dragSplit = false; viewport.classList.remove('panning'); };
  viewport.addEventListener('pointerup', end);
  viewport.addEventListener('pointercancel', end);
  viewport.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? 1.15 : 0.87);
  }, { passive: false });
  let resizeT = 0;
  new ResizeObserver(() => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (fit) paint(); }, 80);
  }).observe(viewport);
}

/* ---------------- arranque ---------------- */
function init() {
  buildSwatches('inkSwatches', INKS);
  buildSwatches('garments', GARMENTS);
  RANGES.forEach(bindRange);
  radioGroup('dpi', 'dpi');
  radioGroup('bg', 'bg', (v) => { if (v === 'ai' && !(ai.mask && ai.maskFor === src?.el)) detectPerson(); });
  radioGroup('shape', 'shape');
  radioGroup('tone', 'tone');
  radioGroup('ink', 'ink');
  radioGroup('inkSwatches', 'inkColor');
  radioGroup('garments', 'garment');
  $('inkColor').addEventListener('input', (e) => { S.inkColor = e.target.value; syncRadios('inkSwatches', S.inkColor); changed(); });
  $('garmentColor').addEventListener('input', (e) => { S.garment = e.target.value; syncRadios('garments', S.garment); changed(); });
  for (const id of ['crop', 'connected', 'checker']) {
    $(id).addEventListener('change', (e) => { S[id] = e.target.checked; fit = true; changed(); });
  }

  document.querySelectorAll('.group').forEach((g) => {
    if (collapsed.has(g.dataset.group)) toggleGroup(g, true);
    g.querySelector('.group-toggle').addEventListener('click', () => toggleGroup(g));
  });

  $('keyAutoBtn').addEventListener('click', () => { S.bgAuto = true; syncUI(); changed(); });
  $('pickBtn').addEventListener('click', () => setPicking(!picking));
  $('aiBtn').addEventListener('click', detectPerson);
  $('autoBtn').addEventListener('click', autoTone);
  $('resetTone').addEventListener('click', () => {
    for (const k of ['tone', 'brightness', 'contrast', 'gamma']) S[k] = DEFAULTS[k];
    syncUI();
    changed();
  });
  $('resetAll').addEventListener('click', () => {
    Object.assign(S, DEFAULTS);
    fit = true;
    syncUI();
    changed();
    toast('Ajustes restablecidos. Ctrl+Z para volver.');
  });
  $('rotBtn').addEventListener('click', () => { S.rotate = (S.rotate + 90) % 360; fit = true; syncUI(); changed(); });
  $('flipHBtn').addEventListener('click', () => { S.flipH = !S.flipH; syncUI(); changed(); });
  $('flipVBtn').addEventListener('click', () => { S.flipV = !S.flipV; syncUI(); changed(); });
  $('undoBtn').addEventListener('click', () => stepHistory(-1));
  $('redoBtn').addEventListener('click', () => stepHistory(1));
  $('exportBtn').addEventListener('click', exportDtf);
  $('mockBtn').addEventListener('click', exportMockup);

  // abrir, soltar, pegar
  $('openBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => { loadFile(e.target.files[0]); e.target.value = ''; });
  const dz = $('dropzone');
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    dragDepth++; dz.hidden = false;
  });
  window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dz.hidden = true; });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0; dz.hidden = true;
    const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
    if (f) loadFile(f); else toast('Suelta un archivo de imagen');
  });
  window.addEventListener('paste', (e) => {
    if (e.target.closest?.('input, textarea')) return;
    const item = [...(e.clipboardData?.items || [])].find((x) => x.type.startsWith('image/'));
    if (item) { e.preventDefault(); loadFile(item.getAsFile()); }
  });

  // vista
  bindViewport();
  $('zoomIn').addEventListener('click', () => zoomBy(1.25));
  $('zoomOut').addEventListener('click', () => zoomBy(0.8));
  $('zoomFit').addEventListener('click', () => { fit = true; paint(); });
  $('splitBtn').addEventListener('click', () => { split = !split; splitPos = 0.5; updateCompare(); });
  const hold = $('holdBtn');
  hold.addEventListener('pointerdown', (e) => { hold.setPointerCapture(e.pointerId); setHolding(true); });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((ev) => hold.addEventListener(ev, () => setHolding(false)));
  hold.addEventListener('keydown', (e) => { if (e.key === 'Enter') setHolding(true); });
  hold.addEventListener('keyup', (e) => { if (e.key === 'Enter') setHolding(false); });

  // atajos
  window.addEventListener('keydown', (e) => {
    const t = e.target;
    const typing = (t.tagName === 'INPUT' && t.type === 'text') || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA';
    if (typing) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); stepHistory(e.shiftKey ? 1 : -1); return; }
    if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); stepHistory(1); return; }
    if (mod || e.altKey) return;
    if (e.key === 'Escape' && picking) { setPicking(false); return; }
    if (e.code === 'Space' && t.tagName !== 'BUTTON') { e.preventDefault(); if (!e.repeat) setHolding(true); return; }
    const k = e.key.toLowerCase();
    if (k === 'o') $('openBtn').click();
    else if (k === 'g') setPicking(!picking);
    else if (k === 'd') $('splitBtn').click();
    else if (k === 'r') $('rotBtn').click();
    else if (e.key === '+' || e.key === '=') zoomBy(1.25);
    else if (e.key === '-') zoomBy(0.8);
    else if (e.key === '0') { fit = true; paint(); }
  });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') setHolding(false); });

  syncUI();
  pushHistory();
  loadSample();
}

init();
