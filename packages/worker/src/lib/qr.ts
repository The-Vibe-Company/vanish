/**
 * Minimal QR Code encoder (ISO/IEC 18004), byte mode, error correction level M.
 *
 * Generated server-side so the showcase shell can embed an inline SVG QR code
 * without any external request or third-party script. Structure follows the
 * reference algorithm by Project Nayuki (MIT): build codewords, add Reed-Solomon
 * ECC, interleave, draw function patterns, then pick the lowest-penalty mask.
 */

const MIN_VERSION = 1;
const MAX_VERSION = 40;
const QUIET_ZONE = 4;

// Error correction level M: format bits and per-version block layout.
const ECL_M_FORMAT_BITS = 0;
const ECC_CODEWORDS_PER_BLOCK_M = [
  -1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26,
  26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28,
];
const NUM_ERROR_CORRECTION_BLOCKS_M = [
  -1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16,
  17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49,
];

const PENALTY_N1 = 3;
const PENALTY_N2 = 3;
const PENALTY_N3 = 40;
const PENALTY_N4 = 10;

export interface QrMatrix {
  size: number;
  /** modules[y][x] is true for a dark module. */
  modules: boolean[][];
}

export class QrTooLongError extends Error {
  constructor() {
    super('Data too long for a QR code');
    this.name = 'QrTooLongError';
  }
}

/** Encodes `text` (UTF-8) into a QR matrix using the smallest version that fits. */
export function encodeQr(text: string): QrMatrix {
  const data = new TextEncoder().encode(text);

  let version = MIN_VERSION;
  for (; version <= MAX_VERSION; version++) {
    const capacityBits = getNumDataCodewords(version) * 8;
    if (segmentBitLength(data.length, version) <= capacityBits) {
      break;
    }
  }
  if (version > MAX_VERSION) {
    throw new QrTooLongError();
  }

  const codewords = addEccAndInterleave(buildDataCodewords(data, version), version);
  return drawSymbol(codewords, version);
}

/**
 * Renders `text` as a standalone SVG QR code (dark modules on a light quiet zone).
 * Colours default to `currentColor` on transparent so callers can theme it via CSS.
 */
export function qrSvg(text: string, options: { title?: string; className?: string } = {}): string {
  const cacheKey = `${options.title ?? ''}\u0000${options.className ?? ''}\u0000${text}`;
  const cached = svgCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const svg = renderQrSvg(text, options);
  if (svgCache.size >= SVG_CACHE_LIMIT) {
    svgCache.delete(svgCache.keys().next().value as string);
  }
  svgCache.set(cacheKey, svg);
  return svg;
}

// Per-isolate memo: the same demo URL is rendered on every top-level visit.
const SVG_CACHE_LIMIT = 256;
const svgCache = new Map<string, string>();

function renderQrSvg(text: string, options: { title?: string; className?: string }): string {
  const { size, modules } = encodeQr(text);
  const dim = size + QUIET_ZONE * 2;
  let path = '';
  for (let y = 0; y < size; y++) {
    let x = 0;
    while (x < size) {
      if (!modules[y][x]) {
        x++;
        continue;
      }
      const start = x;
      while (x < size && modules[y][x]) x++;
      path += `M${start + QUIET_ZONE} ${y + QUIET_ZONE}h${x - start}v1h-${x - start}z`;
    }
  }

  const title = options.title ? `<title>${escapeXml(options.title)}</title>` : '';
  const role = options.title ? ' role="img"' : ' aria-hidden="true"';
  const cls = options.className ? ` class="${escapeXml(options.className)}"` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}"${cls}${role} shape-rendering="crispEdges">${title}<path fill="currentColor" d="${path}"/></svg>`;
}

function segmentBitLength(byteCount: number, version: number): number {
  const countBits = version <= 9 ? 8 : 16;
  if (byteCount >= 1 << countBits) {
    return Number.POSITIVE_INFINITY;
  }
  return 4 + countBits + byteCount * 8;
}

function buildDataCodewords(data: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const append = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };

  append(0x4, 4); // byte mode
  append(data.length, version <= 9 ? 8 : 16);
  for (const byte of data) append(byte, 8);

  const capacityBits = getNumDataCodewords(version) * 8;
  append(0, Math.min(4, capacityBits - bits.length));
  append(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) {
    append(pad, 8);
  }

  const codewords: number[] = new Array(bits.length / 8).fill(0);
  bits.forEach((bit, i) => {
    codewords[i >>> 3] |= bit << (7 - (i & 7));
  });
  return codewords;
}

function addEccAndInterleave(data: number[], version: number): number[] {
  const numBlocks = NUM_ERROR_CORRECTION_BLOCKS_M[version];
  const blockEccLen = ECC_CODEWORDS_PER_BLOCK_M[version];
  const rawCodewords = Math.floor(getNumRawDataModules(version) / 8);
  const numShortBlocks = numBlocks - (rawCodewords % numBlocks);
  const shortBlockLen = Math.floor(rawCodewords / numBlocks);

  const divisor = reedSolomonComputeDivisor(blockEccLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < numBlocks; i++) {
    const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
    k += dat.length;
    const ecc = reedSolomonComputeRemainder(dat, divisor);
    if (i < numShortBlocks) dat.push(0);
    blocks.push(dat.concat(ecc));
  }

  const result: number[] = [];
  for (let i = 0; i < blocks[0].length; i++) {
    blocks.forEach((block, j) => {
      if (i !== shortBlockLen - blockEccLen || j >= numShortBlocks) {
        result.push(block[i]);
      }
    });
  }
  return result;
}

function drawSymbol(codewords: number[], version: number): QrMatrix {
  const size = version * 4 + 17;
  const modules: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const setFunction = (x: number, y: number, dark: boolean) => {
    modules[y][x] = dark;
    isFunction[y][x] = true;
  };

  // Timing patterns.
  for (let i = 0; i < size; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  // Finder patterns with separators.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < size && y >= 0 && y < size) {
          setFunction(x, y, dist !== 2 && dist !== 4);
        }
      }
    }
  }

  // Alignment patterns.
  const alignPositions = getAlignmentPatternPositions(version, size);
  const last = alignPositions.length - 1;
  alignPositions.forEach((px, i) => {
    alignPositions.forEach((py, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) {
        return;
      }
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFunction(px + dx, py + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    });
  });

  // Reserve format areas (overwritten with real bits once the mask is chosen).
  drawFormatBits(0, size, setFunction);
  drawVersion(version, size, setFunction);

  // Data codewords in the zig-zag order.
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunction[y][x] && bitIndex < totalBits) {
          modules[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) === 1;
          bitIndex++;
        }
      }
    }
  }

  // Choose the mask with the lowest penalty score.
  let bestMask = 0;
  let minPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask, modules, isFunction);
    drawFormatBits(mask, size, setFunction);
    const penalty = getPenaltyScore(modules, size);
    if (penalty < minPenalty) {
      bestMask = mask;
      minPenalty = penalty;
    }
    applyMask(mask, modules, isFunction); // XOR again to undo
  }
  applyMask(bestMask, modules, isFunction);
  drawFormatBits(bestMask, size, setFunction);

  return { size, modules };
}

function drawFormatBits(mask: number, size: number, set: (x: number, y: number, dark: boolean) => void): void {
  const data = (ECL_M_FORMAT_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((data << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((bits >>> i) & 1) === 1;

  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));

  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
  set(8, size - 8, true); // always-dark module
}

function drawVersion(version: number, size: number, set: (x: number, y: number, dark: boolean) => void): void {
  if (version < 7) return;
  let rem = version;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  const bits = (version << 12) | rem;
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    set(a, b, dark);
    set(b, a, dark);
  }
}

function applyMask(mask: number, modules: boolean[][], isFunction: boolean[][]): void {
  const size = modules.length;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (isFunction[y][x]) continue;
      let invert: boolean;
      switch (mask) {
        case 0: invert = (x + y) % 2 === 0; break;
        case 1: invert = y % 2 === 0; break;
        case 2: invert = x % 3 === 0; break;
        case 3: invert = (x + y) % 3 === 0; break;
        case 4: invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; break;
        case 5: invert = ((x * y) % 2) + ((x * y) % 3) === 0; break;
        case 6: invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0; break;
        default: invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; break;
      }
      if (invert) modules[y][x] = !modules[y][x];
    }
  }
}

function getPenaltyScore(modules: boolean[][], size: number): number {
  let result = 0;

  for (let pass = 0; pass < 2; pass++) {
    const horizontal = pass === 0;
    for (let i = 0; i < size; i++) {
      // N1: runs of five or more same-colour modules.
      let runColor = horizontal ? modules[i][0] : modules[0][i];
      let runLength = 1;
      for (let k = 1; k < size; k++) {
        const color = horizontal ? modules[i][k] : modules[k][i];
        if (color === runColor) {
          runLength++;
          continue;
        }
        if (runLength >= 5) result += PENALTY_N1 + (runLength - 5);
        runColor = color;
        runLength = 1;
      }
      if (runLength >= 5) result += PENALTY_N1 + (runLength - 5);

      // N3: finder-like 1:1:3:1:1 patterns with four light modules on one side
      // (the line is treated as padded with four light modules at each end).
      for (let start = -4; start + 11 <= size + 4; start++) {
        if (finderLikeAt(modules, size, i, start, horizontal, FINDER_LIKE_A)
          || finderLikeAt(modules, size, i, start, horizontal, FINDER_LIKE_B)) {
          result += PENALTY_N3;
        }
      }
    }
  }

  // N2: 2x2 blocks of the same colour.
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const color = modules[y][x];
      if (color === modules[y][x + 1] && color === modules[y + 1][x] && color === modules[y + 1][x + 1]) {
        result += PENALTY_N2;
      }
    }
  }

  // N4: balance of dark and light modules.
  let dark = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (modules[y][x]) dark++;
    }
  }
  const total = size * size;
  const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
  result += Math.max(0, k) * PENALTY_N4;
  return result;
}

const FINDER_LIKE_A = [true, false, true, true, true, false, true, false, false, false, false];
const FINDER_LIKE_B = [false, false, false, false, true, false, true, true, true, false, true];

function finderLikeAt(
  modules: boolean[][],
  size: number,
  line: number,
  start: number,
  horizontal: boolean,
  pattern: boolean[],
): boolean {
  for (let j = 0; j < pattern.length; j++) {
    const k = start + j;
    const color = k < 0 || k >= size ? false : horizontal ? modules[line][k] : modules[k][line];
    if (color !== pattern[j]) return false;
  }
  return true;
}

function getAlignmentPatternPositions(version: number, size: number): number[] {
  if (version === 1) return [];
  const numAlign = Math.floor(version / 7) + 2;
  const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2;
  const result = [6];
  for (let pos = size - 7; result.length < numAlign; pos -= step) {
    result.splice(1, 0, pos);
  }
  return result;
}

function getNumRawDataModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2;
    result -= (25 * numAlign - 10) * numAlign - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}

function getNumDataCodewords(version: number): number {
  return Math.floor(getNumRawDataModules(version) / 8)
    - ECC_CODEWORDS_PER_BLOCK_M[version] * NUM_ERROR_CORRECTION_BLOCKS_M[version];
}

function reedSolomonComputeDivisor(degree: number): number[] {
  const result: number[] = new Array(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < result.length; j++) {
      result[j] = reedSolomonMultiply(result[j], root);
      if (j + 1 < result.length) result[j] ^= result[j + 1];
    }
    root = reedSolomonMultiply(root, 0x02);
  }
  return result;
}

function reedSolomonComputeRemainder(data: number[], divisor: number[]): number[] {
  const result: number[] = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (result.shift() as number);
    result.push(0);
    divisor.forEach((coef, i) => {
      result[i] ^= reedSolomonMultiply(coef, factor);
    });
  }
  return result;
}

function reedSolomonMultiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
