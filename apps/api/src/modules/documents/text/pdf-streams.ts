/**
 * Low-level PDF dictionary, string, encoding, and filter decoding helpers.
 *
 * Kept dependency-free alongside `pdf-text.ts` and `pdf-images.ts` so every
 * PDF helper stays focused, testable, and well below the file-size ceiling.
 */

export const CP1252: Readonly<Record<number, string>> = {
  0x80: '€',
  0x82: '‚',
  0x83: 'ƒ',
  0x84: '„',
  0x85: '…',
  0x86: '†',
  0x87: '‡',
  0x88: 'ˆ',
  0x89: '‰',
  0x8a: 'Š',
  0x8b: '‹',
  0x8c: 'Œ',
  0x8e: 'Ž',
  0x91: '‘',
  0x92: '’',
  0x93: '“',
  0x94: '”',
  0x95: '•',
  0x96: '–',
  0x97: '—',
  0x98: '˜',
  0x99: '™',
  0x9a: 'š',
  0x9b: '›',
  0x9c: 'œ',
  0x9e: 'ž',
  0x9f: 'Ÿ',
};

export function decodeWinAnsiByte(code: number): string {
  if (code >= 0x20 && code <= 0x7e) return String.fromCharCode(code);
  if (CP1252[code] !== undefined) return CP1252[code];
  if (code >= 0xa0 && code <= 0xff) return String.fromCharCode(code);
  return '';
}

/** Common Adobe Glyph List names encountered in French/German/Luxembourg PDFs. */
const GLYPH_TO_CHAR: Readonly<Record<string, string>> = {
  space: ' ',
  nbspace: ' ',
  nonbreakingspace: ' ',
  exclam: '!',
  quotedbl: '"',
  numbersign: '#',
  dollar: '$',
  percent: '%',
  ampersand: '&',
  quotesingle: "'",
  quoteright: '’',
  quoteleft: '‘',
  quotedblleft: '“',
  quotedblright: '”',
  guillemotleft: '«',
  guillemotright: '»',
  parenleft: '(',
  parenright: ')',
  asterisk: '*',
  plus: '+',
  comma: ',',
  hyphen: '-',
  minus: '-',
  endash: '–',
  emdash: '—',
  period: '.',
  slash: '/',
  colon: ':',
  semicolon: ';',
  less: '<',
  equal: '=',
  greater: '>',
  question: '?',
  at: '@',
  bracketleft: '[',
  backslash: '\\',
  bracketright: ']',
  underscore: '_',
  bullet: '•',
  degree: '°',
  section: '§',
  Euro: '€',
  euro: '€',
  zero: '0',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  Agrave: 'À',
  Aacute: 'Á',
  Acircumflex: 'Â',
  Adieresis: 'Ä',
  Ccedilla: 'Ç',
  Egrave: 'È',
  Eacute: 'É',
  Ecircumflex: 'Ê',
  Edieresis: 'Ë',
  Igrave: 'Ì',
  Iacute: 'Í',
  Icircumflex: 'Î',
  Idieresis: 'Ï',
  Ograve: 'Ò',
  Oacute: 'Ó',
  Ocircumflex: 'Ô',
  Odieresis: 'Ö',
  OE: 'Œ',
  Ugrave: 'Ù',
  Uacute: 'Ú',
  Ucircumflex: 'Û',
  Udieresis: 'Ü',
  agrave: 'à',
  aacute: 'á',
  acircumflex: 'â',
  adieresis: 'ä',
  ccedilla: 'ç',
  egrave: 'è',
  eacute: 'é',
  ecircumflex: 'ê',
  edieresis: 'ë',
  igrave: 'ì',
  iacute: 'í',
  icircumflex: 'î',
  idieresis: 'ï',
  ograve: 'ò',
  oacute: 'ó',
  ocircumflex: 'ô',
  odieresis: 'ö',
  oe: 'œ',
  ugrave: 'ù',
  uacute: 'ú',
  ucircumflex: 'û',
  udieresis: 'ü',
  germandbls: 'ß',
  fi: 'fi',
  fl: 'fl',
};

export function glyphNameToUnicode(name: string): string | null {
  if (GLYPH_TO_CHAR[name] !== undefined) return GLYPH_TO_CHAR[name];
  if (name.length === 1) return name;
  const uni = /^uni([0-9A-Fa-f]{4})$/.exec(name);
  if (uni) {
    const code = parseInt(uni[1], 16);
    if (code > 0) return String.fromCharCode(code);
  }
  return null;
}

/**
 * Extracts a balanced `<< ... >>` dictionary starting at `openIndex` (pointing
 * at the first `<`), skipping nested `<< ... >>` blocks and `(...)` strings.
 */
export function extractBalancedDict(src: string, openIndex: number): string | null {
  if (src[openIndex] !== '<' || src[openIndex + 1] !== '<') return null;
  let depth = 0;
  let i = openIndex;

  while (i < src.length) {
    const ch = src[i];
    if (ch === '(') {
      let strDepth = 1;
      i += 1;
      while (i < src.length && strDepth > 0) {
        if (src[i] === '\\') {
          i += 2;
          continue;
        }
        if (src[i] === '(') strDepth += 1;
        else if (src[i] === ')') strDepth -= 1;
        i += 1;
      }
      continue;
    }
    if (ch === '<' && src[i + 1] === '<') {
      depth += 1;
      i += 2;
      continue;
    }
    if (ch === '>' && src[i + 1] === '>') {
      depth -= 1;
      i += 2;
      if (depth === 0) {
        return src.slice(openIndex + 2, i - 2);
      }
      continue;
    }
    i += 1;
  }

  return null;
}

/**
 * Finds `/Key << ... >>` with balanced dictionary nesting, or returns `null`.
 */
export function extractInlineDict(body: string, key: string): string | null {
  const rx = new RegExp(`/${key}(?![A-Za-z0-9#+._-])\\s*<<`);
  const match = rx.exec(body);
  if (!match) return null;
  const openAt = match.index + match[0].length - 2;
  return extractBalancedDict(body, openAt);
}

/**
 * Extracts inline sub-entries `/Name << ... >>` from a dictionary body (e.g.
 * `/Font << /F1 << /Type /Font ... >> >>`).
 */
export function readInlineDictEntries(dictionary: string): Map<string, string> {
  const result = new Map<string, string>();
  const keyRx = /\/([A-Za-z0-9#+._-]+)\s*<</g;
  let match: RegExpExecArray | null;

  while ((match = keyRx.exec(dictionary)) !== null) {
    const openAt = match.index + match[0].length - 2;
    const inner = extractBalancedDict(dictionary, openAt);
    if (inner !== null) {
      result.set(match[1], inner);
      keyRx.lastIndex = openAt + inner.length + 4;
    }
  }

  return result;
}

/** Reads a `( ... )` literal string starting at `start` (which points at `(`). */
export function readPdfLiteralString(content: string, start: number): { bytes: Buffer; next: number } {
  const out: number[] = [];
  let depth = 1;
  let i = start + 1;

  while (i < content.length) {
    const char = content[i];

    if (char === '\\') {
      const next = content[i + 1];
      if (next === undefined) break;
      if (next === 'n') { out.push(0x0a); i += 2; continue; }
      if (next === 'r') { out.push(0x0d); i += 2; continue; }
      if (next === 't') { out.push(0x09); i += 2; continue; }
      if (next === 'b') { out.push(0x08); i += 2; continue; }
      if (next === 'f') { out.push(0x0c); i += 2; continue; }
      if (next === '(' || next === ')' || next === '\\') { out.push(next.charCodeAt(0)); i += 2; continue; }
      if (next === '\r') { i += content[i + 2] === '\n' ? 3 : 2; continue; }
      if (next === '\n') { i += 2; continue; }
      const octal = /^[0-7]{1,3}/.exec(content.slice(i + 1, i + 4));
      if (octal) {
        out.push(parseInt(octal[0], 8) & 0xff);
        i += 1 + octal[0].length;
        continue;
      }
      out.push(next.charCodeAt(0));
      i += 2;
      continue;
    }

    if (char === '(') { depth += 1; out.push(0x28); i += 1; continue; }
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return { bytes: Buffer.from(out), next: i + 1 };
      out.push(0x29);
      i += 1;
      continue;
    }

    out.push(char.charCodeAt(0) & 0xff);
    i += 1;
  }

  return { bytes: Buffer.from(out), next: i };
}

/** Reads a `< ... >` hex string starting at `start` (which points at `<`). */
export function readPdfHexString(content: string, start: number): { bytes: Buffer; next: number } {
  const end = content.indexOf('>', start + 1);
  if (end < 0) return { bytes: Buffer.alloc(0), next: content.length };
  const hex = content.slice(start + 1, end).replace(/[^0-9A-Fa-f]/g, '');
  const even = hex.length % 2 === 0 ? hex : `${hex}0`;
  return { bytes: Buffer.from(even, 'hex'), next: end + 1 };
}

/** Decodes a PDF text string (AcroForm `/T`, `/V`, etc.) handling UTF-16BE BOM and WinAnsi. */
export function decodePdfTextBytes(bytes: Buffer): string {
  if (bytes.length === 0) return '';
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      const code = (bytes[i] << 8) | bytes[i + 1];
      if (code !== 0) out += String.fromCharCode(code);
    }
    return out;
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return bytes.subarray(3).toString('utf8');
  }
  let out = '';
  for (const byte of bytes) {
    if (byte === 0x0a || byte === 0x0d || byte === 0x09) {
      out += ' ';
    } else {
      out += decodeWinAnsiByte(byte);
    }
  }
  return out;
}

/** Extracts a literal `(...)` or hex `<...>` string value for `/Key` in a PDF dictionary. */
export function readDictStringValue(body: string, key: string): string | null {
  const rx = new RegExp(`/${key}(?![A-Za-z0-9#+._-])\\s*([(<])`);
  const match = rx.exec(body);
  if (!match) return null;
  const start = match.index + match[0].length - 1;
  if (match[1] === '<' && body[start + 1] === '<') return null;
  const parsed =
    match[1] === '(' ? readPdfLiteralString(body, start) : readPdfHexString(body, start);
  return decodePdfTextBytes(parsed.bytes).trim();
}

/** Decodes an Adobe ASCII85Decode stream (`~>` end marker, `z` = 4 zero bytes). */
export function decodeAscii85(raw: Buffer): Buffer | null {
  const text = raw.toString('latin1');
  const out: number[] = [];
  const tuple: number[] = [];

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 32) continue;
    if (text[i] === '~' && text[i + 1] === '>') break;
    if (text[i] === 'z') {
      if (tuple.length !== 0) return null;
      out.push(0, 0, 0, 0);
      continue;
    }
    if (code < 33 || code > 117) return null;
    tuple.push(code - 33);
    if (tuple.length === 5) {
      let value = 0;
      for (const digit of tuple) value = value * 85 + digit;
      if (value > 0xffffffff) return null;
      out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
      tuple.length = 0;
    }
  }

  if (tuple.length === 1) return null;
  if (tuple.length > 1) {
    const count = tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let value = 0;
    for (const digit of tuple) value = value * 85 + digit;
    const bytes = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    for (let k = 0; k < count - 1; k += 1) out.push(bytes[k]);
  }

  return Buffer.from(out);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Un-applies PDF PNG row predictors (10–15) or TIFF horizontal differencing (2).
 *
 * Returns `null` when the buffer does not match the expected predicted row layout
 * so a corrupted or unpredicted stream is never decoded into wrong pixels.
 */
export function unapplyPredictor(
  data: Buffer,
  params: {
    readonly predictor: number;
    readonly columns: number;
    readonly colors: number;
    readonly bitsPerComponent: number;
    readonly expectedRows?: number;
  },
): Buffer | null {
  const { predictor, columns, colors, bitsPerComponent, expectedRows } = params;
  if (predictor <= 1) return data;
  if (columns <= 0 || colors <= 0 || bitsPerComponent <= 0) return null;

  const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);
  const bytesPerPixel = Math.max(1, Math.ceil((colors * bitsPerComponent) / 8));

  if (predictor === 2) {
    if (bitsPerComponent !== 8) return null;
    const rows = expectedRows ?? Math.floor(data.length / rowBytes);
    if (rows <= 0 || data.length < rows * rowBytes) return null;
    const out = Buffer.alloc(rows * rowBytes);
    for (let y = 0; y < rows; y += 1) {
      const rowStart = y * rowBytes;
      for (let x = 0; x < rowBytes; x += 1) {
        const left = x >= bytesPerPixel ? out[rowStart + x - bytesPerPixel] : 0;
        out[rowStart + x] = (data[rowStart + x] + left) & 0xff;
      }
    }
    return out;
  }

  if (predictor >= 10 && predictor <= 15) {
    const stride = rowBytes + 1;
    const rows = expectedRows ?? Math.floor(data.length / stride);
    if (rows <= 0 || data.length < rows * stride) return null;
    // When expectedRows is not provided (e.g. XRef/ObjStm), require exact multiple.
    if (expectedRows === undefined && data.length % stride !== 0) return null;

    const out = Buffer.alloc(rows * rowBytes);
    for (let y = 0; y < rows; y += 1) {
      const srcRow = y * stride;
      const dstRow = y * rowBytes;
      const filterType = data[srcRow];
      if (filterType > 4) return null;

      for (let x = 0; x < rowBytes; x += 1) {
        const rawByte = data[srcRow + 1 + x];
        const left = x >= bytesPerPixel ? out[dstRow + x - bytesPerPixel] : 0;
        const up = y > 0 ? out[dstRow - rowBytes + x] : 0;
        const upLeft = y > 0 && x >= bytesPerPixel ? out[dstRow - rowBytes + x - bytesPerPixel] : 0;

        let decoded: number;
        switch (filterType) {
          case 0:
            decoded = rawByte;
            break;
          case 1:
            decoded = (rawByte + left) & 0xff;
            break;
          case 2:
            decoded = (rawByte + up) & 0xff;
            break;
          case 3:
            decoded = (rawByte + ((left + up) >>> 1)) & 0xff;
            break;
          default:
            decoded = (rawByte + paethPredictor(left, up, upLeft)) & 0xff;
            break;
        }
        out[dstRow + x] = decoded;
      }
    }
    return out;
  }

  return null;
}

/** Parses `/Encoding << /Differences [...] >>` into a byte-code → Unicode map. */
export function parseEncodingDifferences(encodingBody: string): Map<number, string> {
  const map = new Map<number, string>();
  const diffMatch = /\/Differences\s*\[([\s\S]*?)\]/.exec(encodingBody);
  if (!diffMatch) return map;

  const tokens = diffMatch[1].match(/\d+|\/[A-Za-z0-9._-]+/g) ?? [];
  let currentCode = 0;
  for (const token of tokens) {
    if (token.startsWith('/')) {
      const ch = glyphNameToUnicode(token.slice(1));
      if (ch !== null && currentCode >= 0 && currentCode <= 255) {
        map.set(currentCode, ch);
      }
      currentCode += 1;
    } else {
      currentCode = Number(token);
    }
  }
  return map;
}
