#!/usr/bin/env node
'use strict';

/**
 * 生成占位图标 icon.png（默认 1024×1024 RGBA）：玉绿圆角方块 + 暖纸色铜钱。
 * 纯 Node（zlib）手写 PNG 编码，不依赖任何图像库。
 *
 *   node tools/make-icon.js [尺寸] [输出路径]
 *
 * electron-builder 把单张 png 转成 icns 时要求不小于 512×512，所以默认 1024。
 * 正式发布前请用设计稿替换 desktop/icon.png。
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SIZE = Number(process.argv[2]) || 1024;
const OUT = process.argv[3] || path.join(__dirname, '..', 'icon.png');
const SS = 4; // 每边 4 个子采样做抗锯齿

const JADE = [0x25, 0x6b, 0x51];
const PAPER = [0xfa, 0xf8, 0xf3];

function sdRoundRect(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

function sdCircle(x, y, cx, cy, r) {
  return Math.hypot(x - cx, y - cy) - r;
}

function sdBox(x, y, cx, cy, hw, hh) {
  return Math.max(Math.abs(x - cx) - hw, Math.abs(y - cy) - hh);
}

/** 某一点的颜色（未抗锯齿）：返回 [r, g, b, a]，a ∈ {0, 1}。 */
function sample(x, y) {
  const s = SIZE;
  const cx = s / 2;
  const cy = s / 2;
  if (sdRoundRect(x, y, cx, cy, s * 0.44, s * 0.44, s * 0.2) > 0) return [0, 0, 0, 0];
  const coin = sdCircle(x, y, cx, cy, s * 0.27) <= 0;
  const hole = sdBox(x, y, cx, cy, s * 0.085, s * 0.085) <= 0;
  if (coin && !hole) return [PAPER[0], PAPER[1], PAPER[2], 1];
  return [JADE[0], JADE[1], JADE[2], 1];
}

function pixel(px, py) {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let sy = 0; sy < SS; sy++) {
    for (let sx = 0; sx < SS; sx++) {
      const c = sample(px + (sx + 0.5) / SS, py + (sy + 0.5) / SS);
      r += c[0] * c[3];
      g += c[1] * c[3];
      b += c[2] * c[3];
      a += c[3];
    }
  }
  if (a === 0) return [0, 0, 0, 0];
  return [Math.round(r / a), Math.round(g / a), Math.round(b / a), Math.round((a / (SS * SS)) * 255)];
}

// ── 最小 PNG 编码 ──
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(rgba, size) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter: none
    rgba.copy(raw, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const rgba = Buffer.alloc(SIZE * SIZE * 4);
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const [r, g, b, a] = pixel(x, y);
    const o = (y * SIZE + x) * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = a;
  }
}
const png = encodePng(rgba, SIZE);
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, png);
console.log(`wrote ${OUT} (${SIZE}x${SIZE}, ${png.length} bytes)`);
