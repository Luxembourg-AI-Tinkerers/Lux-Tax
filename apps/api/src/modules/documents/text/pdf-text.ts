import { constants as zlibConstants, inflateRawSync, inflateSync } from 'node:zlib';
import {
  decodeAscii85,
  decodeWinAnsiByte,
  extractInlineDict,
  parseEncodingDifferences,
  readDictStringValue,
  readInlineDictEntries,
  readPdfHexString,
  readPdfLiteralString,
  unapplyPredictor,
} from './pdf-streams';

/**
 * A dependency-free reader for the *text layer* (including Form XObjects and
 * filled AcroForm widget fields) of a PDF.
 *
 * Scope:
 *  - classic and cross-reference-stream PDFs (`/ObjStm`);
 *  - FlateDecode, ASCII85Decode, ASCIIHexDecode content streams & predictors;
 *  - `/ToUnicode` CMaps (`bfchar` + `bfrange`), Identity-H two-byte codes,
 *    simple fonts with WinAnsi/Latin-1 and `/Encoding /Differences`;
 *  - Form XObjects (`/Subtype /Form` invoked via `Do`) and filled AcroForm `/V` values;
 *  - text positioning operators for clean line breaks.
 *
 * Out of scope, and reported rather than guessed: encryption, image-only
 * pages, and non-text scan filters (handled by `pdf-images.ts`, vision models, or OCR).
 */

/** What a caller needs to decide between "we read it" and "this is a scan". */
export interface PdfTextResult {
  /** Text of all pages, pages separated by a form feed. */
  text: string;
  /** Text per page, in page order. */
  pages: string[];
  pageCount: number;
  /** True when the file declares an `/Encrypt` dictionary. */
  encrypted: boolean;
  /** Number of content streams decoded. */
  streamsDecoded: number;
  /** Number of streams that used an unsupported filter and were skipped. */
  streamsSkipped: number;
  /** Fonts that had a usable ToUnicode CMap. */
  fontsWithCMap: number;
  /** Fonts that fell back to WinAnsi / Latin-1. */
  fontsWithoutCMap: number;
  /** Composite 2-byte glyphs that decoded via a CMap. */
  mappedGlyphs?: number;
  /** Composite 2-byte glyphs silently dropped because no CMap entry existed. */
  unmappedGlyphs?: number;
}

/** Heuristic verdict on whether a text layer is worth feeding to the parser. */
export interface TextQuality {
  characters: number;
  /** Share of characters that are letters, digits, punctuation or whitespace. */
  printableRatio: number;
  /** True when there is too little text to classify a document from. */
  looksLikeScan: boolean;
}

/** Below this many non-space characters a page is treated as "no text layer". */
export const MIN_TEXT_LAYER_CHARACTERS = 40;

/** Below this printable ratio the "text" is font garbage, not language. */
export const MIN_PRINTABLE_RATIO = 0.75;

const MAX_FORM_RECURSION_DEPTH = 8;

export interface PdfObject {
  num: number;
  body: string;
}

interface FontInfo {
  /** 2 for Identity-H composite fonts, 1 for simple fonts. */
  bytesPerCode: 1 | 2;
  /** Glyph code → Unicode text. Empty when the font has no usable CMap or Differences. */
  map: Map<number, string>;
  hasCMap: boolean;
}

/** Font resource name (`F1`) → resolved font. */
type FontTable = Map<string, FontInfo>;

const EMPTY_FONT: FontInfo = { bytesPerCode: 1, map: new Map(), hasCMap: false };

/**
 * Maps every `N G obj` in the file to its body. Bodies are latin-1 strings, so
 * one character is one byte and string offsets stay usable as byte offsets.
 * Respects stream lengths so stray `endobj` sequences inside binary streams do
 * not truncate the enclosing object.
 */
export function indexObjects(src: string): Map<number, PdfObject> {
  const objects = new Map<number, PdfObject>();
  const header = /(\d+)\s+(\d+)\s+obj\b/g;
  let match: RegExpExecArray | null;

  while ((match = header.exec(src)) !== null) {
    const start = match.index + match[0].length;
    let searchEndFrom = start;

    const firstEndObj = src.indexOf('endobj', start);
    if (firstEndObj < 0) break;

    const headSlice = src.slice(start, Math.min(firstEndObj, start + 8192));
    const streamMatch = /(?<![A-Za-z0-9_])stream(?:\r\n|\n|\r)/.exec(headSlice);
    if (streamMatch) {
      const dictPart = headSlice.slice(0, streamMatch.index);
      const dataStart = start + streamMatch.index + streamMatch[0].length;
      const lengthMatch = /\/Length\s+(\d+)(?!\s+\d+\s+R)/.exec(dictPart);
      if (lengthMatch) {
        const declaredLen = Number(lengthMatch[1]);
        if (declaredLen >= 0 && dataStart + declaredLen <= src.length) {
          const endStreamAfterLen = src.indexOf('endstream', dataStart + declaredLen);
          if (endStreamAfterLen >= 0 && endStreamAfterLen - (dataStart + declaredLen) <= 64) {
            searchEndFrom = endStreamAfterLen + 'endstream'.length;
          }
        }
      }
      if (searchEndFrom === start) {
        const endStreamAt = src.indexOf('endstream', dataStart);
        if (endStreamAt >= 0) {
          searchEndFrom = endStreamAt + 'endstream'.length;
        }
      }
    }

    const end = src.indexOf('endobj', searchEndFrom);
    if (end < 0) break;
    objects.set(Number(match[1]), { num: Number(match[1]), body: src.slice(start, end) });
    header.lastIndex = end + 'endobj'.length;
  }

  return objects;
}

/** Body of the stream in an object, or `null` when the object carries none. */
export function streamBody(body: string): { raw: Buffer; dictionary: string } | null {
  const streamMatch = /(?<![A-Za-z0-9_])stream(?:\r\n|\n|\r)/.exec(body);
  if (!streamMatch) {
    const fallbackAt = body.indexOf('stream');
    if (fallbackAt < 0) return null;
    let start = fallbackAt + 'stream'.length;
    if (body[start] === '\r') start += 1;
    if (body[start] === '\n') start += 1;
    const end = body.lastIndexOf('endstream');
    if (end < start) return null;
    return {
      raw: Buffer.from(body.slice(start, end), 'latin1'),
      dictionary: body.slice(0, fallbackAt),
    };
  }

  const start = streamMatch.index + streamMatch[0].length;
  const end = body.lastIndexOf('endstream');
  if (end < start) return null;

  return {
    raw: Buffer.from(body.slice(start, end), 'latin1'),
    dictionary: body.slice(0, streamMatch.index),
  };
}

/**
 * Adds the objects that live inside `/Type /ObjStm` streams to the index.
 */
export function indexObjectStreams(objects: Map<number, PdfObject>): void {
  const packed = [...objects.values()].filter((object) => /\/Type\s*\/ObjStm/.test(object.body));

  for (const container of packed) {
    const decoded = decodeStream(container.body, objects);
    if (!decoded) continue;

    const text = decoded.toString('latin1');
    const count = Number(/\/N\s+(\d+)/.exec(container.body)?.[1] ?? 0);
    const first = Number(/\/First\s+(\d+)/.exec(container.body)?.[1] ?? 0);
    if (!count || !first || first > text.length) continue;

    const header = text
      .slice(0, first)
      .trim()
      .split(/\s+/)
      .map(Number);

    for (let i = 0; i < count; i += 1) {
      const num = header[i * 2];
      const offset = header[i * 2 + 1];
      const nextOffset = i + 1 < count ? header[(i + 1) * 2 + 1] : text.length - first;
      if (!Number.isFinite(num) || !Number.isFinite(offset)) continue;
      if (objects.has(num)) continue;
      objects.set(num, {
        num,
        body: text.slice(first + offset, first + Math.min(nextOffset, text.length - first)),
      });
    }
  }
}

function inflate(raw: Buffer): Buffer | null {
  const attempts: Array<() => Buffer> = [
    () => inflateSync(raw),
    () => inflateRawSync(raw),
    () => inflateSync(raw, { finishFlush: zlibConstants.Z_SYNC_FLUSH }),
  ];

  for (const attempt of attempts) {
    try {
      return attempt();
    } catch {
      // try the next variant; a truncated tail is common in linearised files
    }
  }
  return null;
}

function extractFilterNames(dictionary: string, objects?: Map<number, PdfObject>): string[] {
  const direct = /\/Filter\s*(\[[^\]]*\]|\/[A-Za-z0-9]+)/.exec(dictionary);
  let filterExpr = direct ? direct[1] : '';

  if (!filterExpr && objects) {
    const resolved = resolveRef(objects, dictionary, 'Filter');
    if (resolved) filterExpr = resolved;
  }
  if (!filterExpr) return [];

  const names = filterExpr.match(/\/([A-Za-z0-9]+)/g) ?? [];
  return names.map((token) => token.slice(1));
}

function maybeUnapplyStreamPredictor(data: Buffer, dictionary: string): Buffer {
  const predictor = Number(/\/Predictor\s+(\d+)/.exec(dictionary)?.[1] ?? 1);
  if (!Number.isFinite(predictor) || predictor <= 1) return data;

  const columns = Number(/\/Columns\s+(\d+)/.exec(dictionary)?.[1] ?? 1);
  const colors = Number(/\/Colors\s+(\d+)/.exec(dictionary)?.[1] ?? 1);
  const bitsPerComponent = Number(/\/BitsPerComponent\s+(\d+)/.exec(dictionary)?.[1] ?? 8);
  const unpredicted = unapplyPredictor(data, { predictor, columns, colors, bitsPerComponent });
  return unpredicted ?? data;
}

/**
 * Decodes a stream according to its `/Filter` pipeline (FlateDecode, ASCII85Decode,
 * ASCIIHexDecode). Returns `null` for an image codec or unsupported filter.
 */
export function decodeStream(body: string, objects?: Map<number, PdfObject>): Buffer | null {
  const stream = streamBody(body);
  if (!stream) return null;

  const { dictionary, raw } = stream;
  const filters = extractFilterNames(dictionary, objects);
  if (filters.length === 0) return raw;

  let current: Buffer = raw;
  const isImage = /\/Subtype\s*\/Image/.test(dictionary);

  for (const filter of filters) {
    if (filter === 'FlateDecode' || filter === 'Fl') {
      const inflated = inflate(current);
      if (!inflated) return null;
      current = isImage ? inflated : maybeUnapplyStreamPredictor(inflated, dictionary);
      continue;
    }
    if (filter === 'ASCII85Decode' || filter === 'A85') {
      const decoded = decodeAscii85(current);
      if (!decoded) return null;
      current = decoded;
      continue;
    }
    if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
      const hex = current.toString('latin1').replace(/>[\s\S]*$/, '').replace(/[^0-9A-Fa-f]/g, '');
      const even = hex.length % 2 === 0 ? hex : `${hex}0`;
      current = Buffer.from(even, 'hex');
      continue;
    }
    return null;
  }

  return current;
}

/** Resolves `/Key N 0 R` in an object body to the referenced object's body. */
export function resolveRef(objects: Map<number, PdfObject>, body: string, key: string): string | null {
  const ref = new RegExp(`/${key}(?![A-Za-z0-9#+._-])\\s+(\\d+)\\s+\\d+\\s+R`).exec(body);
  if (!ref) return null;
  const target = objects.get(Number(ref[1]));
  return target ? target.body : null;
}

/** `<< /Name 12 0 R /Other 13 0 R >>` → `{ Name: '12 0 R', … }`. */
export function readEntries(dictionary: string): Map<string, string> {
  const entries = new Map<string, string>();
  const entry = /\/([A-Za-z0-9#+._-]+)\s+(\d+\s+\d+\s+R)/g;
  let match: RegExpExecArray | null;
  while ((match = entry.exec(dictionary)) !== null) {
    entries.set(match[1], match[2]);
  }
  return entries;
}

export function refNumber(reference: string | undefined): number | null {
  if (!reference) return null;
  const match = /^(\d+)\s+\d+\s+R$/.exec(reference.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Parses a `/ToUnicode` CMap into a code → text map.
 */
function parseToUnicodeCMap(cmap: string): { map: Map<number, string>; bytesPerCode: 1 | 2 } {
  const map = new Map<number, string>();
  let bytesPerCode: 1 | 2 = 1;

  const sourceLength = (hex: string): number => hex.replace(/\s+/g, '').length / 2;

  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
  let block: RegExpExecArray | null;
  while ((block = bfchar.exec(cmap)) !== null) {
    const pair = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]*)>/g;
    let entry: RegExpExecArray | null;
    while ((entry = pair.exec(block[1])) !== null) {
      const bytes = sourceLength(entry[1]);
      if (bytes === 2) bytesPerCode = 2;
      map.set(parseInt(entry[1].replace(/\s+/g, ''), 16), utf16be(entry[2]));
    }
  }

  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((block = bfrange.exec(cmap)) !== null) {
    const simple = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]*)>/g;
    let entry: RegExpExecArray | null;
    while ((entry = simple.exec(block[1])) !== null) {
      const bytes = sourceLength(entry[1]);
      if (bytes === 2) bytesPerCode = 2;
      const low = parseInt(entry[1].replace(/\s+/g, ''), 16);
      const high = parseInt(entry[2].replace(/\s+/g, ''), 16);
      const base = utf16be(entry[3]);
      if (high < low || high - low > 0x4000) continue;
      for (let code = low; code <= high; code += 1) {
        map.set(code, shiftLastCodePoint(base, code - low));
      }
    }

    const arrayForm = /<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*\[([\s\S]*?)\]/g;
    while ((entry = arrayForm.exec(block[1])) !== null) {
      const bytes = sourceLength(entry[1]);
      if (bytes === 2) bytesPerCode = 2;
      const low = parseInt(entry[1].replace(/\s+/g, ''), 16);
      const destinations = entry[3].match(/<([0-9A-Fa-f\s]*)>/g) ?? [];
      destinations.forEach((destination, index) => {
        map.set(low + index, utf16be(destination.replace(/[<>]/g, '')));
      });
    }
  }

  return { map, bytesPerCode };
}

/** UTF-16BE hex (`0052 00e9`) → `Ré`, as a CMap destination is written. */
function utf16be(hex: string): string {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length === 0) return '';
  const even = clean.length % 2 === 0 ? clean : `${clean}0`;
  let out = '';
  for (let i = 0; i < even.length; i += 4) {
    const unit = parseInt(even.slice(i, i + 4).padEnd(4, '0'), 16);
    if (!Number.isNaN(unit) && unit !== 0) out += String.fromCharCode(unit);
  }
  return out;
}

/** Increments the last code point of `text`, for a bfrange continuation. */
function shiftLastCodePoint(text: string, delta: number): string {
  if (delta === 0 || text.length === 0) return text;
  const head = text.slice(0, -1);
  return head + String.fromCharCode(text.charCodeAt(text.length - 1) + delta);
}

function parseFontObject(objects: Map<number, PdfObject>, fontBody: string): FontInfo {
  const isComposite = /\/Subtype\s*\/Type0/.test(fontBody);
  const cmapBody = resolveRef(objects, fontBody, 'ToUnicode');
  const decoded = cmapBody ? decodeStream(cmapBody, objects) : null;

  if (decoded) {
    const { map, bytesPerCode } = parseToUnicodeCMap(decoded.toString('latin1'));
    return {
      bytesPerCode: isComposite ? 2 : bytesPerCode,
      map,
      hasCMap: map.size > 0,
    };
  }

  if (!isComposite) {
    const encodingBody =
      extractInlineDict(fontBody, 'Encoding') ?? resolveRef(objects, fontBody, 'Encoding');
    if (encodingBody && /\/Differences\s*\[/.test(encodingBody)) {
      const diffMap = parseEncodingDifferences(encodingBody);
      if (diffMap.size > 0) {
        return { bytesPerCode: 1, map: diffMap, hasCMap: false };
      }
    }
  }

  return { bytesPerCode: isComposite ? 2 : 1, map: new Map(), hasCMap: false };
}

/**
 * Builds the font table for one resource dictionary (page or Form XObject).
 */
function buildFontTable(
  objects: Map<number, PdfObject>,
  resources: string | null,
): FontTable {
  const table: FontTable = new Map();
  if (!resources) return table;

  const fontDictionary =
    extractInlineDict(resources, 'Font') ?? resolveRef(objects, resources, 'Font') ?? '';
  if (!fontDictionary) return table;

  for (const [name, reference] of readEntries(fontDictionary)) {
    const fontNumber = refNumber(reference);
    const fontBody = fontNumber === null ? null : objects.get(fontNumber)?.body ?? null;
    table.set(name, fontBody ? parseFontObject(objects, fontBody) : EMPTY_FONT);
  }

  for (const [name, inlineBody] of readInlineDictEntries(fontDictionary)) {
    if (!table.has(name)) {
      table.set(name, parseFontObject(objects, inlineBody));
    }
  }

  return table;
}

/** Resolves `/XObject` name → object number from a resource dictionary. */
function buildXObjectRefs(
  objects: Map<number, PdfObject>,
  resources: string | null,
): Map<string, number> {
  const map = new Map<string, number>();
  if (!resources) return map;

  const xObjectDict =
    extractInlineDict(resources, 'XObject') ?? resolveRef(objects, resources, 'XObject') ?? '';
  if (!xObjectDict) return map;

  for (const [name, reference] of readEntries(xObjectDict)) {
    const num = refNumber(reference);
    if (num !== null) map.set(name, num);
  }
  return map;
}

/** Decodes the bytes of one PDF string using the active font. */
function decodeTextString(
  bytes: Buffer,
  font: FontInfo,
  glyphStats?: { mappedGlyphs: number; unmappedGlyphs: number },
): string {
  let out = '';

  if (font.bytesPerCode === 2) {
    for (let i = 0; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      const mapped = font.map.get(code);
      if (mapped !== undefined) {
        out += mapped;
        if (glyphStats) glyphStats.mappedGlyphs += 1;
      } else if (code < 0x20) {
        out += ' ';
      } else if (glyphStats) {
        glyphStats.unmappedGlyphs += 1;
      }
    }
    return out;
  }

  for (const byte of bytes) {
    const mapped = font.map.get(byte);
    out += mapped ?? decodeWinAnsiByte(byte);
    if (glyphStats && byte >= 0x20) glyphStats.mappedGlyphs += 1;
  }
  return out;
}

function isWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
}

/** Tokens that can appear in a content stream where we care about them. */
interface Operand {
  kind: 'name' | 'string' | 'number';
  text: string;
  bytes?: Buffer;
}

type Matrix6 = [number, number, number, number, number, number];

interface PositionedRun {
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
  text: string;
  readonly seq: number;
}

interface ContentWalkContext {
  readonly objects: Map<number, PdfObject>;
  readonly xObjects: Map<string, number>;
  readonly visitedForms: Set<number>;
  readonly depth: number;
  readonly counters: {
    streamsDecoded: number;
    streamsSkipped: number;
    mappedGlyphs: number;
    unmappedGlyphs: number;
  };
  readonly initialCtm?: Matrix6;
}

function multiplyMatrix(a: Matrix6, b: Matrix6): Matrix6 {
  return [
    a[0] * b[0] + a[1] * b[2],
    a[0] * b[1] + a[1] * b[3],
    a[2] * b[0] + a[3] * b[2],
    a[2] * b[1] + a[3] * b[3],
    a[4] * b[0] + a[5] * b[2] + b[4],
    a[4] * b[1] + a[5] * b[3] + b[5],
  ];
}

function parseFormMatrix(formBody: string): Matrix6 | null {
  const match = /\/Matrix\s*\[\s*([-+.\d]+)\s+([-+.\d]+)\s+([-+.\d]+)\s+([-+.\d]+)\s+([-+.\d]+)\s+([-+.\d]+)\s*\]/.exec(
    formBody,
  );
  if (!match) return null;
  const nums = match.slice(1, 7).map(Number);
  return nums.every(Number.isFinite) ? (nums as Matrix6) : null;
}

function estimateRunWidth(text: string, fontSize: number): number {
  let width = 0;
  for (const ch of text) {
    if (ch === ' ') width += 0.28;
    else if (/[ilI.,:;!'’|]/.test(ch)) width += 0.28;
    else if (/[MWm@]/.test(ch)) width += 0.78;
    else if (/\d/.test(ch)) width += 0.54;
    else width += 0.50;
  }
  return width * fontSize;
}

/**
 * Reassembles positioned text runs into reading-order lines: same visual row
 * (`|dy|` within baseline tolerance) stays on one line sorted left-to-right so
 * multi-column PDF tables keep labels attached to their Euro amounts.
 */
function assemblePositionedRuns(runs: readonly PositionedRun[], hasCoordinates: boolean): string {
  const nonEmpty = runs.filter((run) => run.text.length > 0);
  if (nonEmpty.length === 0) return '';

  if (!hasCoordinates) {
    return nonEmpty.map((run) => run.text).join('\n');
  }

  interface RowBucket {
    y: number;
    fontSize: number;
    items: PositionedRun[];
  }

  const rows: RowBucket[] = [];
  for (const run of nonEmpty) {
    const tol = Math.max(3, Math.min(12, run.fontSize * 0.45));
    let target: RowBucket | null = null;
    for (const row of rows) {
      if (Math.abs(row.y - run.y) <= Math.max(tol, row.fontSize * 0.45)) {
        target = row;
        break;
      }
    }
    if (target) {
      target.items.push(run);
    } else {
      rows.push({ y: run.y, fontSize: run.fontSize, items: [run] });
    }
  }

  rows.sort((a, b) => b.y - a.y);

  const lines: string[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => (Math.abs(a.x - b.x) > 0.5 ? a.x - b.x : a.seq - b.seq));
    let line = '';
    let prevEnd = -Infinity;
    let prevRun: PositionedRun | null = null;

    for (const item of row.items) {
      // Skip faux-bold overprint duplicates drawn at virtually identical coordinates.
      if (
        prevRun &&
        prevRun.text === item.text &&
        Math.abs(item.x - prevRun.x) <= 1.2 &&
        Math.abs(item.y - prevRun.y) <= 1.2
      ) {
        continue;
      }

      if (line.length > 0 && prevRun) {
        const gap = item.x - prevEnd;
        const spaceThreshold = Math.max(1.5, Math.min(prevRun.fontSize, item.fontSize) * 0.2);
        const alreadySpaced = /\s$/.test(line) || /^\s/.test(item.text);
        if (!alreadySpaced && gap > spaceThreshold) {
          line += ' ';
        }
      }

      line += item.text;
      prevEnd = item.x + estimateRunWidth(item.text, item.fontSize);
      prevRun = item;
    }

    const trimmed = line.trim();
    if (trimmed) lines.push(trimmed);
  }

  return lines.join('\n');
}

/**
 * Walks a content stream (and any `/Subtype /Form` XObjects it invokes via `Do`)
 * and returns positioned text runs so multi-column rows stay intact.
 */
function collectContentRuns(
  content: string,
  fonts: FontTable,
  ctx: ContentWalkContext | undefined,
  runs: PositionedRun[],
  state: { seq: number; hasCoordinates: boolean },
): void {
  let currentFont: FontInfo = EMPTY_FONT;
  let fontSize = 11;
  let leading = 14;
  let ctm: Matrix6 = ctx?.initialCtm ? [...ctx.initialCtm] : [1, 0, 0, 1, 0, 0];
  const ctmStack: Matrix6[] = [];
  let tm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let tlm: Matrix6 = [1, 0, 0, 1, 0, 0];
  let currentRun: PositionedRun | null = null;
  const operands: Operand[] = [];
  let i = 0;

  const numericOperands = (): number[] =>
    operands.filter((op) => op.kind === 'number').map((op) => Number(op.text));

  const currentPosition = (): { x: number; y: number; effSize: number } => {
    const combined = multiplyMatrix(tm, ctm);
    const scaleY = Math.hypot(combined[2], combined[3]);
    const scaleX = Math.hypot(combined[0], combined[1]);
    const scale = scaleY > 0.01 ? scaleY : scaleX > 0.01 ? scaleX : 1;
    const effSize = Math.max(4, Math.min(72, fontSize * scale));
    return { x: combined[4], y: combined[5], effSize };
  };

  const emitText = (decoded: string): void => {
    if (!decoded) return;
    if (currentRun) {
      currentRun.text += decoded;
      return;
    }
    const { x, y, effSize } = currentPosition();
    currentRun = { x, y, fontSize: effSize, text: decoded, seq: state.seq++ };
    runs.push(currentRun);
  };

  const breakRun = (): void => {
    currentRun = null;
  };

  const showString = (bytes: Buffer | undefined): void => {
    if (!bytes) return;
    emitText(decodeTextString(bytes, currentFont, ctx?.counters));
  };

  const moveTextLine = (tx: number, ty: number): void => {
    tlm = multiplyMatrix([1, 0, 0, 1, tx, ty], tlm);
    tm = [...tlm];
    if (tx !== 0 || ty !== 0) {
      state.hasCoordinates = true;
    }
    breakRun();
  };

  while (i < content.length) {
    const char = content[i];

    if (isWhitespace(char.charCodeAt(0))) { i += 1; continue; }

    if (char === '%') {
      const eol = content.indexOf('\n', i);
      i = eol < 0 ? content.length : eol + 1;
      continue;
    }

    if (char === '(') {
      const { bytes, next } = readPdfLiteralString(content, i);
      operands.push({ kind: 'string', text: '', bytes });
      i = next;
      continue;
    }

    if (char === '<') {
      if (content[i + 1] === '<') {
        let depth = 0;
        let j = i;
        while (j < content.length) {
          if (content[j] === '<' && content[j + 1] === '<') { depth += 1; j += 2; continue; }
          if (content[j] === '>' && content[j + 1] === '>') {
            depth -= 1;
            j += 2;
            if (depth === 0) break;
            continue;
          }
          j += 1;
        }
        i = j;
        continue;
      }
      const { bytes, next } = readPdfHexString(content, i);
      operands.push({ kind: 'string', text: '', bytes });
      i = next;
      continue;
    }

    if (char === '[' || char === ']') {
      operands.push({ kind: 'name', text: char });
      i += 1;
      continue;
    }

    if (char === '/') {
      let j = i + 1;
      while (j < content.length && !/[\s/<>[\]()]/.test(content[j])) j += 1;
      operands.push({ kind: 'name', text: content.slice(i + 1, j) });
      i = j;
      continue;
    }

    if (char === '-' || char === '+' || char === '.' || (char >= '0' && char <= '9')) {
      let j = i;
      while (j < content.length && /[-+.\d]/.test(content[j])) j += 1;
      operands.push({ kind: 'number', text: content.slice(i, j) });
      i = j;
      continue;
    }

    let j = i;
    while (j < content.length && !/[\s/<>[\]()%]/.test(content[j])) j += 1;
    const operator = content.slice(i, j);
    i = j;

    switch (operator) {
      case 'q': {
        ctmStack.push([...ctm]);
        break;
      }
      case 'Q': {
        const popped = ctmStack.pop();
        if (popped) ctm = popped;
        break;
      }
      case 'cm': {
        const nums = numericOperands();
        if (nums.length >= 6) {
          const m = nums.slice(-6) as Matrix6;
          if (m.every(Number.isFinite)) {
            ctm = multiplyMatrix(m, ctm);
          }
        }
        break;
      }
      case 'BT': {
        tm = [1, 0, 0, 1, 0, 0];
        tlm = [1, 0, 0, 1, 0, 0];
        breakRun();
        break;
      }
      case 'ET': {
        breakRun();
        break;
      }
      case 'Tf': {
        const name = [...operands]
          .reverse()
          .find((operand) => operand.kind === 'name' && operand.text !== '[' && operand.text !== ']');
        currentFont = (name && fonts.get(name.text)) || EMPTY_FONT;
        const nums = numericOperands();
        const lastSize = nums[nums.length - 1];
        if (Number.isFinite(lastSize) && lastSize > 0) {
          fontSize = lastSize;
        }
        break;
      }
      case 'TL': {
        const nums = numericOperands();
        const val = nums[nums.length - 1];
        if (Number.isFinite(val)) leading = val;
        break;
      }
      case 'Tm': {
        const nums = numericOperands();
        if (nums.length >= 6) {
          const m = nums.slice(-6) as Matrix6;
          if (m.every(Number.isFinite)) {
            tm = [...m];
            tlm = [...m];
            state.hasCoordinates = true;
          }
        }
        breakRun();
        break;
      }
      case 'Td': {
        const nums = numericOperands();
        if (nums.length >= 2) {
          const tx = nums[nums.length - 2];
          const ty = nums[nums.length - 1];
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            moveTextLine(tx, ty);
          }
        } else {
          breakRun();
        }
        break;
      }
      case 'TD': {
        const nums = numericOperands();
        if (nums.length >= 2) {
          const tx = nums[nums.length - 2];
          const ty = nums[nums.length - 1];
          if (Number.isFinite(tx) && Number.isFinite(ty)) {
            leading = -ty;
            moveTextLine(tx, ty);
          }
        } else {
          breakRun();
        }
        break;
      }
      case 'T*': {
        moveTextLine(0, -leading);
        break;
      }
      case 'Tj':
      case "'":
      case '"': {
        if (operator !== 'Tj') moveTextLine(0, -leading);
        const string = [...operands].reverse().find((operand) => operand.kind === 'string');
        showString(string?.bytes);
        break;
      }
      case 'TJ': {
        for (const operand of operands) {
          if (operand.kind !== 'string') {
            if (operand.kind === 'number' && Number(operand.text) < -180) emitText(' ');
            continue;
          }
          showString(operand.bytes);
        }
        break;
      }
      case 'Do': {
        if (ctx && ctx.depth < MAX_FORM_RECURSION_DEPTH) {
          const xObjName = [...operands]
            .reverse()
            .find((operand) => operand.kind === 'name' && operand.text !== '[' && operand.text !== ']');
          const objNum = xObjName ? ctx.xObjects.get(xObjName.text) : undefined;
          if (objNum !== undefined && !ctx.visitedForms.has(objNum)) {
            const formObj = ctx.objects.get(objNum);
            if (formObj && /\/Subtype\s*\/Form(?![A-Za-z0-9])/.test(formObj.body)) {
              const decoded = decodeStream(formObj.body, ctx.objects);
              if (decoded) {
                ctx.counters.streamsDecoded += 1;
                const formResources =
                  extractInlineDict(formObj.body, 'Resources') ??
                  resolveRef(ctx.objects, formObj.body, 'Resources');
                const formFonts = new Map(fonts);
                for (const [k, v] of buildFontTable(ctx.objects, formResources)) {
                  formFonts.set(k, v);
                }
                const formXObjects = new Map(ctx.xObjects);
                for (const [k, v] of buildXObjectRefs(ctx.objects, formResources)) {
                  formXObjects.set(k, v);
                }
                const nextVisited = new Set(ctx.visitedForms);
                nextVisited.add(objNum);
                const formMatrix = parseFormMatrix(formObj.body);
                const nestedCtm = formMatrix ? multiplyMatrix(formMatrix, ctm) : [...ctm] as Matrix6;
                breakRun();
                collectContentRuns(
                  decoded.toString('latin1'),
                  formFonts,
                  {
                    objects: ctx.objects,
                    xObjects: formXObjects,
                    visitedForms: nextVisited,
                    depth: ctx.depth + 1,
                    counters: ctx.counters,
                    initialCtm: nestedCtm,
                  },
                  runs,
                  state,
                );
                breakRun();
              } else {
                ctx.counters.streamsSkipped += 1;
              }
            }
          }
        }
        break;
      }
      default:
        break;
    }

    operands.length = 0;
  }
}

/** Normalises the raw extraction: CRLF, collapsed runs of spaces, no empty lines. */
function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0\u202f]+/g, ' ').trim())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1].length > 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Collects page object numbers by walking the page tree; falls back to scan order. */
export function collectPageNumbers(objects: Map<number, PdfObject>): number[] {
  const catalog = [...objects.values()].find((object) => /\/Type\s*\/Catalog/.test(object.body));
  const pagesRef = catalog ? refNumber(readEntries(catalog.body).get('Pages')) : null;
  const ordered: number[] = [];
  const seen = new Set<number>();

  const walk = (number: number | null, depth: number): void => {
    if (number === null || depth > 32 || seen.has(number)) return;
    seen.add(number);
    const object = objects.get(number);
    if (!object) return;

    if (/\/Type\s*\/Page(?![a-zA-Z])/.test(object.body)) {
      ordered.push(number);
      return;
    }

    const kids = /\/Kids\s*\[([\s\S]*?)\]/.exec(object.body);
    if (!kids) return;
    const references = kids[1].match(/\d+\s+\d+\s+R/g) ?? [];
    for (const reference of references) walk(refNumber(reference), depth + 1);
  };

  walk(pagesRef, 0);

  if (ordered.length > 0) return ordered;

  return [...objects.values()]
    .filter((object) => /\/Type\s*\/Page(?![a-zA-Z])/.test(object.body))
    .map((object) => object.num);
}

/** `/Resources` on the page, or the nearest ancestor that defines one. */
export function pageResources(
  objects: Map<number, PdfObject>,
  pageBody: string,
): string | null {
  const inline = extractInlineDict(pageBody, 'Resources');
  if (inline !== null) return inline;

  const direct = resolveRef(objects, pageBody, 'Resources');
  if (direct) return direct;

  let current = pageBody;
  for (let depth = 0; depth < 8; depth += 1) {
    const parentRef = refNumber(readEntries(current).get('Parent'));
    if (parentRef === null) return null;
    const parent = objects.get(parentRef);
    if (!parent) return null;
    const resources =
      extractInlineDict(parent.body, 'Resources') ??
      resolveRef(objects, parent.body, 'Resources');
    if (resources) return resources;
    current = parent.body;
  }

  return null;
}

/** Content stream bodies of a page, in draw order. */
function pageContentStreams(objects: Map<number, PdfObject>, pageBody: string): string[] {
  const contents = /\/Contents\s*(\[[^\]]*\]|\d+\s+\d+\s+R)/.exec(pageBody);
  if (!contents) return [];

  const references = contents[1].match(/\d+\s+\d+\s+R/g) ?? [];
  return references
    .map((reference) => {
      const number = refNumber(reference);
      return number === null ? null : objects.get(number)?.body ?? null;
    })
    .filter((body): body is string => body !== null);
}

/**
 * Extracts non-empty AcroForm field values (`/V`) from interactive forms such
 * as filled official Luxembourg Modèle 160 salary certificates.
 */
function extractAcroFormLines(objects: Map<number, PdfObject>): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();

  for (const object of objects.values()) {
    const body = object.body;
    const isFieldLike =
      /\/Subtype\s*\/Widget(?![A-Za-z0-9])/.test(body) ||
      /\/FT\s*\/(?:Tx|Ch)(?![A-Za-z0-9])/.test(body);
    if (!isFieldLike) continue;
    if (/\/FT\s*\/Btn(?![A-Za-z0-9])/.test(body)) continue;

    const rawValue = readDictStringValue(body, 'V');
    if (!rawValue) continue;
    if (rawValue === 'Off' || rawValue === 'Yes' || rawValue === 'On') continue;

    let fieldName = readDictStringValue(body, 'T');
    if (!fieldName) {
      const parentBody = resolveRef(objects, body, 'Parent');
      if (parentBody) fieldName = readDictStringValue(parentBody, 'T');
    }

    const line = fieldName ? `${fieldName}: ${rawValue}` : rawValue;
    if (!seen.has(line)) {
      seen.add(line);
      lines.push(line);
    }
  }

  return lines;
}

/**
 * Reads the text layer of a PDF (page content streams, Form XObjects, and
 * filled AcroForm field values). Never throws on malformed input.
 */
export function extractPdfText(buffer: Buffer): PdfTextResult {
  const empty: PdfTextResult = {
    text: '',
    pages: [],
    pageCount: 0,
    encrypted: false,
    streamsDecoded: 0,
    streamsSkipped: 0,
    fontsWithCMap: 0,
    fontsWithoutCMap: 0,
  };

  if (!buffer || buffer.length === 0) return empty;

  const src = buffer.toString('latin1');
  const headerAt = src.slice(0, 1024).indexOf('%PDF');
  if (headerAt < 0) return empty;

  const encrypted = /\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(src);
  const objects = indexObjects(src);
  indexObjectStreams(objects);
  indexObjectStreams(objects);
  const pageNumbers = collectPageNumbers(objects);
  const pages: string[] = [];
  const counters = { streamsDecoded: 0, streamsSkipped: 0, mappedGlyphs: 0, unmappedGlyphs: 0 };
  let fontsWithCMap = 0;
  let fontsWithoutCMap = 0;

  for (const pageNumber of pageNumbers) {
    const page = objects.get(pageNumber);
    if (!page) continue;

    const resources = pageResources(objects, page.body);
    const fonts = buildFontTable(objects, resources);
    const xObjects = buildXObjectRefs(objects, resources);
    for (const font of fonts.values()) {
      if (font.hasCMap) fontsWithCMap += 1;
      else fontsWithoutCMap += 1;
    }

    const pageRuns: PositionedRun[] = [];
    const runState = { seq: 0, hasCoordinates: false };
    for (const streamObjectBody of pageContentStreams(objects, page.body)) {
      const decoded = decodeStream(streamObjectBody, objects);
      if (!decoded) {
        counters.streamsSkipped += 1;
        continue;
      }
      counters.streamsDecoded += 1;
      collectContentRuns(
        decoded.toString('latin1'),
        fonts,
        {
          objects,
          xObjects,
          visitedForms: new Set(),
          depth: 0,
          counters,
        },
        pageRuns,
        runState,
      );
    }

    pages.push(normaliseText(assemblePositionedRuns(pageRuns, runState.hasCoordinates)));
  }

  const formLines = extractAcroFormLines(objects);
  const allParts = [...pages];
  if (formLines.length > 0) {
    allParts.push(formLines.join('\n'));
  }

  return {
    text: normaliseText(allParts.join('\n\n')),
    pages,
    pageCount: pages.length,
    encrypted,
    streamsDecoded: counters.streamsDecoded,
    streamsSkipped: counters.streamsSkipped,
    fontsWithCMap,
    fontsWithoutCMap,
    mappedGlyphs: counters.mappedGlyphs,
    unmappedGlyphs: counters.unmappedGlyphs,
  };
}

/**
 * Decides whether extracted text is worth classifying a document from.
 *
 * Counts Unicode letters, numbers, punctuation (including French guillemets,
 * curly apostrophes, and dashes), currency symbols, and whitespace as printable,
 * while rejecting control bytes and U+FFFD replacement runs.
 */
export function assessTextQuality(text: string): TextQuality {
  const characters = text.replace(/\s+/g, '').length;
  if (characters === 0) {
    return { characters: 0, printableRatio: 0, looksLikeScan: true };
  }

  let printable = 0;
  for (const char of text) {
    if (/[\p{L}\p{N}\p{P}\p{Sc}\s°§•·=<>+|~]/u.test(char)) printable += 1;
  }

  const printableRatio = printable / text.length;
  return {
    characters,
    printableRatio,
    looksLikeScan: characters < MIN_TEXT_LAYER_CHARACTERS || printableRatio < MIN_PRINTABLE_RATIO,
  };
}
