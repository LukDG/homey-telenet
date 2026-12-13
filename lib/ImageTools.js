'use strict';

const http = require('http');
const https = require('https');
const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');

const MAX_BYTES = 8 * 1024 * 1024;

/** Download an image over http or https (follows up to 3 redirects). */
function download(url, redirects = 3) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('http://') ? http : https;
    const req = lib.get(url, { timeout: 10000, headers: { 'user-agent': 'Mozilla/5.0 (Homey; be.lukdg.telenet)' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), redirects - 1));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} for image`));
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) req.destroy(new Error('Image too large'));
        else chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('Image download timeout')));
    req.on('error', reject);
  });
}

/** Decode JPEG or PNG to { width, height, data: RGBA }. */
function decode(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50) {
    const png = PNG.sync.read(buf);
    return { width: png.width, height: png.height, data: png.data };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    return jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 64, maxResolutionInMP: 9 });
  }
  const head = buf.slice(0, 64).toString('latin1');
  const kind = head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP' ? 'webp'
    : /<svg|<\?xml/i.test(head) ? 'svg' : head.startsWith('GIF') ? 'gif' : 'unknown';
  throw new Error(`Unsupported image format (${kind})`);
}

/**
 * Average colour of the opaque pixels along the edges, or null when the edges are transparent.
 * Used as background for app icons, so a square icon with rounded corners reads as one tile.
 */
function edgeColor(img) {
  const { width: w, height: h, data } = img;
  const band = Math.max(1, Math.round(Math.min(w, h) * 0.08));
  let r = 0; let g = 0; let b = 0; let n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (x >= band && x < w - band && y >= band && y < h - band) continue;
      const p = (y * w + x) * 4;
      if (data[p + 3] < 200) continue;
      r += data[p]; g += data[p + 1]; b += data[p + 2]; n++;
    }
  }
  return n > (w + h) * band * 0.3 ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : null;
}

/** Premultiplied sample of the source at (fx, fy): area average when shrinking, bilinear when enlarging. */
function sampler(img, scale) {
  const { width: sw, height: sh, data: src } = img;
  if (scale >= 1) {
    return (fx0, fy0) => {
      const x0 = Math.max(0, Math.floor(fx0));
      const y0 = Math.max(0, Math.floor(fy0));
      const x1 = Math.min(sw, Math.max(x0 + 1, Math.ceil(fx0 + scale)));
      const y1 = Math.min(sh, Math.max(y0 + 1, Math.ceil(fy0 + scale)));
      let r = 0; let g = 0; let b = 0; let a = 0; let n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let p = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, p += 4) {
          const al = src[p + 3];
          r += src[p] * al; g += src[p + 1] * al; b += src[p + 2] * al; a += al; n++;
        }
      }
      return [r, g, b, a, n];
    };
  }
  return (fx0, fy0) => {
    // centre of the target pixel in source coordinates
    const fx = Math.min(sw - 1, Math.max(0, fx0 + scale / 2 - 0.5));
    const fy = Math.min(sh - 1, Math.max(0, fy0 + scale / 2 - 0.5));
    const x0 = Math.floor(fx); const y0 = Math.floor(fy);
    const x1 = Math.min(sw - 1, x0 + 1); const y1 = Math.min(sh - 1, y0 + 1);
    const tx = fx - x0; const ty = fy - y0;
    let r = 0; let g = 0; let b = 0; let a = 0;
    for (const [xx, yy, wgt] of [[x0, y0, (1 - tx) * (1 - ty)], [x1, y0, tx * (1 - ty)], [x0, y1, (1 - tx) * ty], [x1, y1, tx * ty]]) {
      const p = (yy * sw + xx) * 4;
      const al = src[p + 3] * wgt;
      r += src[p] * al; g += src[p + 1] * al; b += src[p + 2] * al; a += al;
    }
    return [r, g, b, a, 1];
  };
}

/**
 * Make a square image of `size` px.
 *  mode 'crop': fill the square, cutting off the sides (16:9 TV picture -> centre part)
 *  mode 'fit' : the whole picture edge to edge, with bars above and below
 *  mode 'logo': an app icon or logo centred with margin, on the icon's own edge colour (or dark)
 */
function square(img, size, mode, bg = [24, 24, 28]) {
  const { width: sw, height: sh } = img;
  if (mode === 'logo') bg = edgeColor(img) || bg;
  const out = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    out[i * 4] = bg[0]; out[i * 4 + 1] = bg[1]; out[i * 4 + 2] = bg[2]; out[i * 4 + 3] = 255;
  }
  let scale; let sx0; let sy0; let dx0; let dy0; let dw; let dh;
  if (mode === 'crop') {
    scale = Math.min(sw, sh) / size; // source px per target px
    sx0 = (sw - size * scale) / 2;
    sy0 = (sh - size * scale) / 2;
    dx0 = 0; dy0 = 0; dw = size; dh = size;
  } else {
    const inner = mode === 'logo' ? Math.round(size * 0.8) : size;
    scale = Math.max(sw, sh) / inner;
    dw = Math.max(1, Math.round(sw / scale));
    dh = Math.max(1, Math.round(sh / scale));
    dx0 = Math.floor((size - dw) / 2);
    dy0 = Math.floor((size - dh) / 2);
    sx0 = 0; sy0 = 0;
  }
  const sample = sampler(img, scale);
  for (let y = 0; y < dh; y++) {
    for (let x = 0; x < dw; x++) {
      const [r, g, b, a, n] = sample(sx0 + x * scale, sy0 + y * scale);
      if (a <= 0) continue;
      const o = ((dy0 + y) * size + dx0 + x) * 4;
      const cov = a / (n * 255);
      out[o] = Math.round((r / a) * cov + bg[0] * (1 - cov));
      out[o + 1] = Math.round((g / a) * cov + bg[1] * (1 - cov));
      out[o + 2] = Math.round((b / a) * cov + bg[2] * (1 - cov));
    }
  }
  return { width: size, height: size, data: out };
}

/**
 * Encode RGBA as PNG. Not JPEG on purpose: the jpeg-js encoder builds ~100 MB of lookup tables on every
 * call, and that memory stays with the app process on the Homey. pngjs needs a fraction of it.
 */
function toPng(img) {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.isBuffer(img.data) ? img.data : Buffer.from(img.data);
  return PNG.sync.write(png, { colorType: 2 }); // RGB, no alpha
}

/** Width x height from the file header, without decoding. */
function dimensions(buf) {
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf.length > 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return null;
}

const MAX_PIXELS = 1.0e6; // 1280x720 still fits; a full-HD still would cost ~70 MB of RAM on the Homey

let placeholderCache = null;

/** Neutral square picture (dark background with an app-grid icon) for when there is no usable image. */
function placeholderPng(size = 500) {
  if (placeholderCache) return placeholderCache;
  const data = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const o = (y * size + x) * 4;
      const t = (x + y) / (2 * size);
      data[o] = Math.round(40 - 18 * t); data[o + 1] = Math.round(42 - 18 * t); data[o + 2] = Math.round(52 - 20 * t); data[o + 3] = 255;
    }
  }
  const cell = Math.round(size * 0.12);
  const gap = Math.round(size * 0.05);
  const start = Math.round((size - (3 * cell + 2 * gap)) / 2);
  const r = Math.round(cell * 0.28);
  for (let gy = 0; gy < 3; gy++) {
    for (let gx = 0; gx < 3; gx++) {
      const x0 = start + gx * (cell + gap);
      const y0 = start + gy * (cell + gap);
      for (let y = 0; y < cell; y++) {
        for (let x = 0; x < cell; x++) {
          const dx = Math.max(r - x, x - (cell - 1 - r), 0);
          const dy = Math.max(r - y, y - (cell - 1 - r), 0);
          const d = Math.sqrt(dx * dx + dy * dy) - r;
          if (d > 0.5) continue;
          const a = d > -0.5 ? 0.5 - d : 1;
          const o = ((y0 + y) * size + x0 + x) * 4;
          for (let c = 0; c < 3; c++) data[o + c] = Math.round(data[o + c] * (1 - a) + 150 * a);
        }
      }
    }
  }
  placeholderCache = toPng({ width: size, height: size, data });
  return placeholderCache;
}

/** Download, make square and encode as PNG. Refuses very large pictures (error code TOO_LARGE). */
async function squarePng(url, { size = 500, mode = 'crop' } = {}) {
  const buf = await download(url);
  const dim = dimensions(buf);
  if (dim && dim.width * dim.height > MAX_PIXELS) {
    const err = new Error(`Picture too large (${dim.width}x${dim.height})`);
    err.code = 'TOO_LARGE';
    throw err;
  }
  const out = toPng(square(decode(buf), size, mode));
  return { data: out, width: dim ? dim.width : null, height: dim ? dim.height : null };
}

module.exports = {
  download, decode, dimensions, square, squarePng, placeholderPng, toPng,
};
