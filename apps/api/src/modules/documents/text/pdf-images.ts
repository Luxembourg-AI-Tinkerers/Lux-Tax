/**
 * DA-10: page images out of a PDF, so a scanned certificate can reach OCR or a
 * vision model.
 *
 * Handles direct page image XObjects as well as images nested inside Form
 * XObjects, JPEG passthrough (`/DCTDecode`), and `/FlateDecode` images across
 * DeviceGray, DeviceRGB, DeviceCMYK, ICCBased, CalGray/CalRGB, Indexed
 * palettes, 1/2/4/8-bit depths, and valid PNG/TIFF predictors.
 */
import { deflateSync } from 'node:zlib';
import {
  extractInlineDict,
  readPdfHexString,
  readPdfLiteralString,
  unapplyPredictor,
} from './pdf-streams';
import {
  collectPageNumbers,
  decodeStream,
  indexObjectStreams,
  indexObjects,
  pageResources,
  readEntries,
  refNumber,
  resolveRef,
  streamBody,
  type PdfObject,
} from './pdf-text';

export interface PdfPageImage {
  /** Zero-based page number the image belongs to. */
  pageIndex: number;
  mimeType: 'image/jpeg' | 'image/png';
  data: Buffer;
  width: number;
  height: number;
}

export interface PdfImageInspection {
  readonly totalImages: number;
  readonly unsupportedFilters: readonly string[];
}

/** Images smaller than this are logos and rules, not the page content. */
const MIN_IMAGE_EDGE = 200;

/** A ceiling on the pixels decoded from one upload, to bound memory and OCR time. */
const MAX_TOTAL_PIXELS = 60_000_000;

const MAX_FORM_DEPTH = 8;

const CRC_TABLE = ((): Int32Array => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) {
      value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

/**
 * Wraps 8-bit samples in a lossless PNG.
 */
export function encodePng(width: number, height: number, channels: 1 | 3, pixels: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8); // bit depth
  header.writeUInt8(channels === 1 ? 0 : 2, 9); // colour type: grey / truecolour
  header.writeUInt8(0, 10); // deflate
  header.writeUInt8(0, 11); // adaptive filtering
  header.writeUInt8(0, 12); // no interlace

  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row += 1) {
    raw[row * (stride + 1)] = 0; // filter: none
    pixels.copy(raw, row * (stride + 1) + 1, row * stride, (row + 1) * stride);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function dictNumber(dictionary: string, key: string): number | null {
  const match = new RegExp(`/${key}(?![A-Za-z0-9#+._-])\\s+(\\d+)`).exec(dictionary);
  return match ? Number(match[1]) : null;
}

type ResolvedColorSpace =
  | { readonly kind: 'gray'; readonly channels: 1 }
  | { readonly kind: 'rgb'; readonly channels: 3 }
  | { readonly kind: 'cmyk'; readonly channels: 4 }
  | {
      readonly kind: 'indexed';
      readonly channels: 1;
      readonly baseChannels: 1 | 3;
      readonly palette: Buffer;
    };

function resolveColorSpace(
  dictionary: string,
  objects: Map<number, PdfObject>,
  depth = 0,
): ResolvedColorSpace | null {
  if (depth > 4) return null;

  const csMatch = /\/ColorSpace(?![A-Za-z0-9#+._-])\s*(?:(\/[A-Za-z0-9]+)|(\d+\s+\d+\s+R)|(\[[\s\S]*?\]))/.exec(
    dictionary,
  );
  if (!csMatch) return null;

  if (csMatch[1]) {
    return parseColorSpaceName(csMatch[1].slice(1));
  }
  if (csMatch[2]) {
    const num = refNumber(csMatch[2]);
    const target = num === null ? null : objects.get(num)?.body ?? null;
    if (!target) return null;
    return parseColorSpaceExpr(target.trim(), objects, depth + 1);
  }
  if (csMatch[3]) {
    return parseColorSpaceExpr(csMatch[3].trim(), objects, depth + 1);
  }
  return null;
}

function parseColorSpaceName(name: string): ResolvedColorSpace | null {
  if (name === 'DeviceGray' || name === 'G' || name === 'CalGray') {
    return { kind: 'gray', channels: 1 };
  }
  if (name === 'DeviceRGB' || name === 'RGB' || name === 'CalRGB') {
    return { kind: 'rgb', channels: 3 };
  }
  if (name === 'DeviceCMYK' || name === 'CMYK') {
    return { kind: 'cmyk', channels: 4 };
  }
  return null;
}

function parseColorSpaceExpr(
  expr: string,
  objects: Map<number, PdfObject>,
  depth: number,
): ResolvedColorSpace | null {
  if (depth > 4) return null;
  const directName = /^\/([A-Za-z0-9]+)/.exec(expr);
  if (directName) return parseColorSpaceName(directName[1]);

  if (!expr.startsWith('[')) return null;
  const inner = expr.slice(1, expr.lastIndexOf(']') >= 0 ? expr.lastIndexOf(']') : expr.length).trim();

  if (/^\/CalGray\b/.test(inner)) return { kind: 'gray', channels: 1 };
  if (/^\/CalRGB\b/.test(inner)) return { kind: 'rgb', channels: 3 };

  const iccMatch = /^\/ICCBased\s+(\d+)\s+\d+\s+R/.exec(inner);
  if (iccMatch) {
    const iccBody = objects.get(Number(iccMatch[1]))?.body ?? '';
    const n = dictNumber(iccBody, 'N');
    if (n === 1) return { kind: 'gray', channels: 1 };
    if (n === 3) return { kind: 'rgb', channels: 3 };
    if (n === 4) return { kind: 'cmyk', channels: 4 };
    const alt = /\/Alternate\s*\/([A-Za-z0-9]+)/.exec(iccBody)?.[1];
    return alt ? parseColorSpaceName(alt) : null;
  }

  const indexedMatch = /^\/(?:Indexed|I)\s+(\/[A-Za-z0-9]+|\[\s*\/ICCBased\s+\d+\s+\d+\s+R\s*\]|\d+\s+\d+\s+R)\s+(\d+)\s+([\s\S]+)$/.exec(
    inner,
  );
  if (indexedMatch) {
    const baseExpr = indexedMatch[1].trim();
    const baseRefNum = refNumber(baseExpr);
    const resolvedBase =
      baseRefNum !== null
        ? parseColorSpaceExpr((objects.get(baseRefNum)?.body ?? '').trim(), objects, depth + 1)
        : parseColorSpaceExpr(baseExpr, objects, depth + 1);
    if (!resolvedBase || (resolvedBase.kind !== 'rgb' && resolvedBase.kind !== 'gray')) {
      return null;
    }

    const lookupExpr = indexedMatch[3].trim();
    let palette: Buffer | null = null;
    const lookupRefNum = refNumber(lookupExpr);
    if (lookupRefNum !== null) {
      const lookupObj = objects.get(lookupRefNum);
      palette = lookupObj ? decodeStream(lookupObj.body, objects) : null;
    } else if (lookupExpr.startsWith('<') && !lookupExpr.startsWith('<<')) {
      palette = readPdfHexString(lookupExpr, 0).bytes;
    } else if (lookupExpr.startsWith('(')) {
      palette = readPdfLiteralString(lookupExpr, 0).bytes;
    }

    if (!palette || palette.length < resolvedBase.channels) return null;
    return {
      kind: 'indexed',
      channels: 1,
      baseChannels: resolvedBase.channels,
      palette,
    };
  }

  return null;
}

/** Expands 1/2/4-bit packed rows into 8-bit sample rows. */
function unpackSamplesTo8Bit(
  packed: Buffer,
  width: number,
  height: number,
  channels: number,
  bitsPerComponent: 1 | 2 | 4 | 8,
  scaleTo255: boolean,
): Buffer | null {
  const samplesPerRow = width * channels;
  const rowBytes = Math.ceil((samplesPerRow * bitsPerComponent) / 8);
  if (packed.length < rowBytes * height) return null;

  if (bitsPerComponent === 8) {
    return packed.subarray(0, samplesPerRow * height);
  }

  const out = Buffer.alloc(samplesPerRow * height);
  const mask = (1 << bitsPerComponent) - 1;
  const maxVal = mask;
  const samplesPerByte = 8 / bitsPerComponent;

  for (let y = 0; y < height; y += 1) {
    const srcRow = y * rowBytes;
    const dstRow = y * samplesPerRow;
    for (let s = 0; s < samplesPerRow; s += 1) {
      const byte = packed[srcRow + Math.floor(s / samplesPerByte)];
      const shift = 8 - bitsPerComponent - (s % samplesPerByte) * bitsPerComponent;
      const sample = (byte >>> shift) & mask;
      out[dstRow + s] = scaleTo255 ? Math.round((sample * 255) / maxVal) : sample;
    }
  }
  return out;
}

function convertCmykToRgb(cmyk: Buffer, width: number, height: number, inverted: boolean): Buffer {
  const pixels = width * height;
  const rgb = Buffer.alloc(pixels * 3);
  for (let i = 0; i < pixels; i += 1) {
    const base = i * 4;
    const c = inverted ? 255 - cmyk[base] : cmyk[base];
    const m = inverted ? 255 - cmyk[base + 1] : cmyk[base + 1];
    const y = inverted ? 255 - cmyk[base + 2] : cmyk[base + 2];
    const k = inverted ? 255 - cmyk[base + 3] : cmyk[base + 3];
    const invK = 255 - k;
    rgb[i * 3] = Math.round(((255 - c) * invK) / 255);
    rgb[i * 3 + 1] = Math.round(((255 - m) * invK) / 255);
    rgb[i * 3 + 2] = Math.round(((255 - y) * invK) / 255);
  }
  return rgb;
}

function expandIndexedPalette(
  indices: Buffer,
  width: number,
  height: number,
  baseChannels: 1 | 3,
  palette: Buffer,
): Buffer {
  const pixels = width * height;
  const out = Buffer.alloc(pixels * baseChannels);
  const maxEntry = Math.floor(palette.length / baseChannels) - 1;
  for (let i = 0; i < pixels; i += 1) {
    const idx = Math.min(indices[i], maxEntry);
    const srcOffset = idx * baseChannels;
    const dstOffset = i * baseChannels;
    for (let c = 0; c < baseChannels; c += 1) {
      out[dstOffset + c] = palette[srcOffset + c];
    }
  }
  return out;
}

/**
 * Turns one image XObject into JPEG or PNG bytes Tesseract and vision models can read.
 */
function decodeImageXObject(
  body: string,
  objects: Map<number, PdfObject>,
): { mimeType: 'image/jpeg' | 'image/png'; data: Buffer } | null {
  const stream = streamBody(body);
  if (!stream) return null;

  const { dictionary, raw } = stream;
  const width = dictNumber(dictionary, 'Width');
  const height = dictNumber(dictionary, 'Height');
  if (!width || !height) return null;
  if (width * height > MAX_TOTAL_PIXELS) return null;

  const filter = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dictionary)?.[1] ?? '';

  if (/DCTDecode/.test(filter)) {
    // Pass raw JPEG through untouched unless wrapped in Flate/ASCII85 first.
    if (/FlateDecode|ASCII85Decode|ASCIIHexDecode/.test(filter)) {
      return null;
    }
    return raw.length > 0 ? { mimeType: 'image/jpeg', data: raw } : null;
  }

  if (/FlateDecode|Fl\b/.test(filter) || filter === '') {
    const bits = dictNumber(dictionary, 'BitsPerComponent') ?? 8;
    if (bits !== 1 && bits !== 2 && bits !== 4 && bits !== 8) return null;

    const colorSpace = resolveColorSpace(dictionary, objects);
    if (!colorSpace) return null;

    const decoded = filter === '' ? raw : decodeStream(body, objects);
    if (!decoded) return null;

    let sampleBytes = decoded;
    const predictor = dictNumber(dictionary, 'Predictor') ?? 1;
    if (predictor > 1) {
      const columns = dictNumber(dictionary, 'Columns') ?? width;
      const colors = dictNumber(dictionary, 'Colors') ?? colorSpace.channels;
      const unpredicted = unapplyPredictor(decoded, {
        predictor,
        columns,
        colors,
        bitsPerComponent: bits,
        expectedRows: height,
      });
      if (!unpredicted) return null;
      sampleBytes = unpredicted;
    }

    const scaleSamples = colorSpace.kind !== 'indexed';
    const unpacked = unpackSamplesTo8Bit(
      sampleBytes,
      width,
      height,
      colorSpace.channels,
      bits,
      scaleSamples,
    );
    if (!unpacked) return null;

    if (colorSpace.kind === 'gray') {
      const inverted = /\/Decode\s*\[\s*1\s+0\s*\]/.test(dictionary);
      if (inverted) {
        const flipped = Buffer.alloc(unpacked.length);
        for (let i = 0; i < unpacked.length; i += 1) flipped[i] = 255 - unpacked[i];
        return { mimeType: 'image/png', data: encodePng(width, height, 1, flipped) };
      }
      return { mimeType: 'image/png', data: encodePng(width, height, 1, unpacked) };
    }

    if (colorSpace.kind === 'rgb') {
      return { mimeType: 'image/png', data: encodePng(width, height, 3, unpacked) };
    }

    if (colorSpace.kind === 'cmyk') {
      const inverted = /\/Decode\s*\[\s*1\s+0\s+1\s+0\s+1\s+0\s+1\s+0\s*\]/.test(dictionary);
      const rgb = convertCmykToRgb(unpacked, width, height, inverted);
      return { mimeType: 'image/png', data: encodePng(width, height, 3, rgb) };
    }

    const expanded = expandIndexedPalette(
      unpacked,
      width,
      height,
      colorSpace.baseChannels,
      colorSpace.palette,
    );
    return {
      mimeType: 'image/png',
      data: encodePng(width, height, colorSpace.baseChannels, expanded),
    };
  }

  return null;
}

function collectPageCandidateImages(
  objects: Map<number, PdfObject>,
  resources: string | null,
  pageIndex: number,
  visitedForms: Set<number>,
  depth: number,
  out: PdfPageImage[],
  unsupportedFilters?: Set<string>,
  imageCount?: { value: number },
): void {
  if (!resources || depth > MAX_FORM_DEPTH) return;

  const xObjects =
    extractInlineDict(resources, 'XObject') ?? resolveRef(objects, resources, 'XObject');
  if (!xObjects) return;

  for (const [, reference] of readEntries(xObjects)) {
    const number = refNumber(reference);
    const body = number === null ? null : objects.get(number)?.body ?? null;
    if (!body) continue;

    if (/\/Subtype\s*\/Form(?![A-Za-z0-9])/.test(body)) {
      if (visitedForms.has(number!)) continue;
      const nextVisited = new Set(visitedForms);
      nextVisited.add(number!);
      const formResources =
        extractInlineDict(body, 'Resources') ?? resolveRef(objects, body, 'Resources');
      collectPageCandidateImages(
        objects,
        formResources,
        pageIndex,
        nextVisited,
        depth + 1,
        out,
        unsupportedFilters,
        imageCount,
      );
      continue;
    }

    if (!/\/Subtype\s*\/Image(?![A-Za-z0-9])/.test(body)) continue;

    const width = dictNumber(body, 'Width') ?? 0;
    const height = dictNumber(body, 'Height') ?? 0;
    if (width < MIN_IMAGE_EDGE || height < MIN_IMAGE_EDGE) continue;
    if (imageCount) imageCount.value += 1;

    const decoded = decodeImageXObject(body, objects);
    if (!decoded) {
      if (unsupportedFilters) {
        const filterMatch = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(body);
        const names = filterMatch ? filterMatch[1].match(/\/([A-Za-z0-9]+)/g) ?? [] : [];
        for (const name of names) {
          unsupportedFilters.add(name.slice(1));
        }
      }
      continue;
    }

    out.push({ pageIndex, ...decoded, width, height });
  }
}

/**
 * Inspects a PDF to report page-sized image XObjects and any unsupported image
 * compression filters (such as CCITTFaxDecode, JBIG2Decode, or JPXDecode).
 */
export function inspectPdfImages(buffer: Buffer): PdfImageInspection {
  if (!buffer || buffer.length === 0) {
    return { totalImages: 0, unsupportedFilters: [] };
  }
  const src = buffer.toString('latin1');
  if (src.slice(0, 1024).indexOf('%PDF') < 0) {
    return { totalImages: 0, unsupportedFilters: [] };
  }

  const objects = indexObjects(src);
  indexObjectStreams(objects);
  indexObjectStreams(objects);

  const pageNumbers = collectPageNumbers(objects);
  const unsupported = new Set<string>();
  const imageCount = { value: 0 };

  for (let pageIndex = 0; pageIndex < Math.min(pageNumbers.length, 10); pageIndex += 1) {
    const page = objects.get(pageNumbers[pageIndex]);
    if (!page) continue;
    const resources = pageResources(objects, page.body);
    collectPageCandidateImages(
      objects,
      resources,
      pageIndex,
      new Set(),
      0,
      [],
      unsupported,
      imageCount,
    );
  }

  return {
    totalImages: imageCount.value,
    unsupportedFilters: [...unsupported],
  };
}

/**
 * The page-sized images of a PDF, one per page at most.
 *
 * A scan often carries a full-page image plus a small logo; the largest image on
 * the page is the content. Walks both direct page `/XObject` dictionaries and
 * nested `/Subtype /Form` XObjects.
 */
export function extractPdfPageImages(
  buffer: Buffer,
  options: { maxPages?: number } = {},
): PdfPageImage[] {
  if (!buffer || buffer.length === 0) return [];

  const src = buffer.toString('latin1');
  if (src.slice(0, 1024).indexOf('%PDF') < 0) return [];

  const objects = indexObjects(src);
  indexObjectStreams(objects);
  indexObjectStreams(objects);

  const pageNumbers = collectPageNumbers(objects);
  const maxPages = options.maxPages ?? 10;
  const images: PdfPageImage[] = [];
  let totalPixels = 0;

  for (let pageIndex = 0; pageIndex < pageNumbers.length && pageIndex < maxPages; pageIndex += 1) {
    const page = objects.get(pageNumbers[pageIndex]);
    if (!page) continue;

    const resources = pageResources(objects, page.body);
    if (!resources) continue;

    const candidates: PdfPageImage[] = [];
    collectPageCandidateImages(objects, resources, pageIndex, new Set(), 0, candidates);

    let best: PdfPageImage | null = null;
    for (const candidate of candidates) {
      if (!best || candidate.width * candidate.height > best.width * best.height) {
        best = candidate;
      }
    }

    if (!best) continue;

    totalPixels += best.width * best.height;
    if (totalPixels > MAX_TOTAL_PIXELS) break;
    images.push(best);
  }

  return images;
}
