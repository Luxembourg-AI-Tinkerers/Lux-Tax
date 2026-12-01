import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(__dirname, '..', 'assets');
fs.mkdirSync(assetsDir, { recursive: true });

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Renders a clean Lux-Tax rounded emblem (obsidian tile + sky-blue Luxembourg ledger bars). */
function renderEmblemPng(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const radius = Math.round(size * 0.22);

  const insideRoundedRect = (x, y) => {
    const cx = x < radius ? radius : x >= size - radius ? size - radius - 1 : x;
    const cy = y < radius ? radius : y >= size - radius ? size - radius - 1 : y;
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= radius * radius;
  };

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      if (!insideRoundedRect(x, y)) {
        rgba[idx + 3] = 0;
        continue;
      }

      const nx = x / size;
      const ny = y / size;

      // Subtle border glow
      const onEdge = nx < 0.05 || nx > 0.95 || ny < 0.05 || ny > 0.95;
      // Stylized geometric "L" + accent bar representing Luxembourg tax ledger
      const inLVertical = nx >= 0.23 && nx <= 0.36 && ny >= 0.22 && ny <= 0.78;
      const inLBase = nx >= 0.23 && nx <= 0.54 && ny >= 0.65 && ny <= 0.78;
      const inTTop = nx >= 0.48 && nx <= 0.79 && ny >= 0.22 && ny <= 0.35;
      const inTStem = nx >= 0.57 && nx <= 0.70 && ny >= 0.22 && ny <= 0.78;

      if (inLVertical || inLBase) {
        // Crisp white "L"
        rgba[idx] = 244;
        rgba[idx + 1] = 244;
        rgba[idx + 2] = 245;
        rgba[idx + 3] = 255;
      } else if (inTTop || inTStem) {
        // Sky-blue "T"
        rgba[idx] = 56;
        rgba[idx + 1] = 189;
        rgba[idx + 2] = 248;
        rgba[idx + 3] = 255;
      } else if (onEdge) {
        rgba[idx] = 45;
        rgba[idx + 1] = 52;
        rgba[idx + 2] = 68;
        rgba[idx + 3] = 255;
      } else {
        // Obsidian slate background
        rgba[idx] = 15;
        rgba[idx + 1] = 18;
        rgba[idx + 2] = 26;
        rgba[idx + 3] = 255;
      }
    }
  }

  const rawRows = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    rawRows[rowStart] = 0; // filter None
    rgba.copy(rawRows, rowStart + 1, y * size * 4, (y + 1) * size * 4);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(rawRows, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Encodes PNG frames inside a standard multi-resolution Windows ICO container. */
function buildIco(frames) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(frames.length, 4);

  const dirEntries = [];
  let offset = 6 + frames.length * 16;

  for (const { size, png } of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    dirEntries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...dirEntries, ...frames.map((f) => f.png)]);
}

const png256 = renderEmblemPng(256);
const png64 = renderEmblemPng(64);
const png32 = renderEmblemPng(32);
const png16 = renderEmblemPng(16);

const ico = buildIco([
  { size: 256, png: png256 },
  { size: 64, png: png64 },
  { size: 32, png: png32 },
  { size: 16, png: png16 },
]);

fs.writeFileSync(path.join(assetsDir, 'icon.ico'), ico);
fs.writeFileSync(path.join(assetsDir, 'tray-icon.png'), png32);
fs.writeFileSync(path.join(assetsDir, 'icon.png'), png256);
console.log(`Generated Lux-Tax desktop icons in ${assetsDir}`);
