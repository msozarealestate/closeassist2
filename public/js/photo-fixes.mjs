// Honest photo fixes for Listing Video. Whole-picture tone and level only:
//   brightness, exposure, straighten, and (OFF by default) a color boost to the
//   sky that is already in the photo.
// Nothing is added, removed, replaced, or retouched. Every tone change is a
// per-pixel mapping (the same input color always gives the same output color),
// so it cannot hide or invent anything; straighten only rotates and scales.
// The original photo is always kept by the page. Pure functions: tested in Node.
export const LIMITS = { brightness: [-30, 30], exposure: [-1, 1], straighten: [-5, 5] };
export const DEFAULT_FIX = { brightness: 0, exposure: 0, straighten: 0, sky_color: false };

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
export function cleanFix(f = {}) {
  const num = (v, [lo, hi]) => clamp(Number.isFinite(Number(v)) ? Number(v) : 0, lo, hi);
  return { brightness: num(f.brightness, LIMITS.brightness), exposure: num(f.exposure, LIMITS.exposure), straighten: num(f.straighten, LIMITS.straighten), sky_color: f.sky_color === true };
}
export const isNoop = (f) => { const c = cleanFix(f); return !c.brightness && !c.exposure && !c.straighten && !c.sky_color; };

// RGBA bytes in place. exposure in stops; brightness in percent of full scale.
export function applyTone(data, { brightness = 0, exposure = 0 } = {}) {
  const gain = Math.pow(2, exposure), add = (brightness / 100) * 255;
  if (gain === 1 && add === 0) return data;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = clamp(Math.round(data[i] * gain + add), 0, 255);
    data[i + 1] = clamp(Math.round(data[i + 1] * gain + add), 0, 255);
    data[i + 2] = clamp(Math.round(data[i + 2] * gain + add), 0, 255);
  }
  return data;
}

// Only pixels that are ALREADY sky-colored (bluish, fairly bright) in the top
// half of the picture get a mild blue boost. No sky is drawn or replaced.
export function isSkyPixel(r, g, b, y, h) { return y < h * 0.5 && b > r + 18 && b >= g && (r + g + b) / 3 > 120; }
export function applySkyColor(data, w, h, strength = 0.12) {
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, r = data[i], g = data[i + 1], b = data[i + 2];
    if (!isSkyPixel(r, g, b, y, h)) continue;
    data[i] = clamp(Math.round(r * (1 - strength * 0.6)), 0, 255);
    data[i + 1] = clamp(Math.round(g * (1 - strength * 0.2)), 0, 255);
    data[i + 2] = clamp(Math.round(b * (1 + strength * 0.4)), 0, 255);
  }
  return data;
}

// Scale that hides the blank corners after rotating by `deg` (so straighten crops a hair at the edges).
export function straightenScale(w, h, deg) {
  const a = Math.abs((deg * Math.PI) / 180);
  return Math.cos(a) + Math.sin(a) * Math.max(w / h, h / w);
}

// Browser: draw `img` with the fix applied -> canvas. `makeCanvas(w,h)` is injectable for tests.
export function renderFixed(img, fixIn, makeCanvas = (w, h) => Object.assign(document.createElement("canvas"), { width: w, height: h })) {
  const fix = cleanFix(fixIn), w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
  const c = makeCanvas(w, h), g = c.getContext("2d");
  g.save();
  if (fix.straighten) { g.translate(w / 2, h / 2); g.rotate((fix.straighten * Math.PI) / 180); const s = straightenScale(w, h, fix.straighten); g.scale(s, s); g.translate(-w / 2, -h / 2); }
  g.drawImage(img, 0, 0, w, h);
  g.restore();
  if (fix.brightness || fix.exposure || fix.sky_color) {
    const id = g.getImageData(0, 0, w, h);
    applyTone(id.data, fix);
    if (fix.sky_color) applySkyColor(id.data, w, h);
    g.putImageData(id, 0, 0);
  }
  return c;
}
