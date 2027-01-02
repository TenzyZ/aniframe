import type {
  BrushDynamics,
  CspAngleDynamicsMode,
  CspBrush,
  CspSensorConfig,
  CspTipFlipMode,
} from '../types/editor';
import { DEFAULT_BRUSH_DYNAMICS } from '../types/editor';
import { encodeRgbaToPngDataUrl } from './abrPng';

// ============================================================================
// Untrusted-input safety caps
// ============================================================================

export const MAX_ABR_FILE_BYTES = 128 * 1024 * 1024;
export const MAX_ABR_TIPS = 1000;
export const MAX_ABR_TIP_DIM = 5000;
/**
 * Work limit for one file, counted in decoded samples. Only the tip being read and the shrunk
 * copies are ever in memory, so this bounds time; a pack of 100 tips of 2500 px needs 600 MB.
 */
export const MAX_ABR_DECODED_BYTES = 1024 * 1024 * 1024;

/** The engine's own largest tip (`MAX_TIP_UPLOAD_DIM`). */
const MAX_OUTPUT_TIP_DIM = 1024;
/** The brush size slider's end (`MAX_BRUSH_SIZE`). */
const MAX_IMPORTED_BRUSH_SIZE = 1000;
const MAX_DESC_DEPTH = 32;
/** One Photoshop preset takes 100 to 150 entries, so this holds the 1000 allowed. */
const MAX_DESC_ITEMS = 200_000;
const MAX_STRING_CHARS = 4096;

export interface AbrParseResult {
  version: number;
  subVersion?: number;
  brushes: CspBrush[];
  fileWarnings: string[];
}

class AbrBoundsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AbrBoundsError';
  }
}

class SafeReader {
  readonly view: DataView;
  readonly bytes: Uint8Array;
  offset: number;
  readonly end: number;

  constructor(bytes: Uint8Array, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.offset = start;
    this.end = Math.min(end, bytes.length);
  }

  remaining(): number {
    return Math.max(0, this.end - this.offset);
  }

  private ensure(n: number): void {
    if (n < 0 || !Number.isFinite(n) || this.offset + n > this.end) {
      throw new AbrBoundsError(`Unexpected end of .abr data (need ${n} bytes, have ${this.remaining()})`);
    }
  }

  skip(n: number): void {
    this.ensure(n);
    this.offset += n;
  }

  subReader(len: number): SafeReader {
    this.ensure(len);
    const start = this.offset;
    this.offset += len;
    return new SafeReader(this.bytes, start, start + len);
  }

  readU8(): number {
    this.ensure(1);
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  readI8(): number {
    this.ensure(1);
    const v = this.view.getInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readU16(): number {
    this.ensure(2);
    const v = this.view.getUint16(this.offset, false);
    this.offset += 2;
    return v;
  }

  readI16(): number {
    this.ensure(2);
    const v = this.view.getInt16(this.offset, false);
    this.offset += 2;
    return v;
  }

  readU32(): number {
    this.ensure(4);
    const v = this.view.getUint32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readI32(): number {
    this.ensure(4);
    const v = this.view.getInt32(this.offset, false);
    this.offset += 4;
    return v;
  }

  readF64(): number {
    this.ensure(8);
    const v = this.view.getFloat64(this.offset, false);
    this.offset += 8;
    return v;
  }

  readAscii(len: number): string {
    this.ensure(len);
    let s = '';
    for (let i = 0; i < len; i++) {
      s += String.fromCharCode(this.bytes[this.offset + i]);
    }
    this.offset += len;
    return s;
  }

  readBytes(len: number): Uint8Array {
    this.ensure(len);
    const slice = this.bytes.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  readPascalString(): string {
    const len = this.readU8();
    const raw = this.readAscii(len);
    return raw.replace(/\0+$/g, '').trim();
  }

  readUtf16BeString(): string {
    const charCount = this.readU32();
    if (charCount > MAX_STRING_CHARS) {
      throw new AbrBoundsError(`String length ${charCount} exceeds safe limit`);
    }
    this.ensure(charCount * 2);
    let out = '';
    for (let i = 0; i < charCount; i++) {
      const code = this.view.getUint16(this.offset + i * 2, false);
      if (code !== 0) out += String.fromCharCode(code);
    }
    this.offset += charCount * 2;
    return out.trim();
  }

  readKey(): string {
    const len = this.readU32();
    if (len === 0) return this.readAscii(4);
    if (len > 256) {
      throw new AbrBoundsError(`Descriptor key length ${len} exceeds safe limit`);
    }
    return this.readAscii(len);
  }
}

interface DecodeBudget {
  decodedBytes: number;
  maxBytes: number;
  hitLimit: boolean;
}

interface DecodedTip {
  dataUrl: string;
  width: number;
  height: number;
  alpha: Uint8Array;
}

function encodeAlphaToTipDataUrl(alpha: Uint8Array, width: number, height: number): string {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i];
    if (a > 0) {
      const o = i * 4;
      rgba[o] = 255;
      rgba[o + 1] = 255;
      rgba[o + 2] = 255;
      rgba[o + 3] = a;
    }
  }
  return encodeRgbaToPngDataUrl(rgba, width, height);
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function normalizeAngle(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180 && deg > 0) a = 180;
  return Math.round(a * 100) / 100 || 0;
}

/** Photoshop turns a tip anticlockwise on screen, the engine clockwise. */
function tipAngle(photoshopDeg: number): number {
  return normalizeAngle(-photoshopDeg);
}

/** Presets that ship with Photoshop carry a lookup key before the name: `$$$/Brushes/x=Soft Round`. */
function displayName(raw: string | undefined): string {
  if (!raw) return '';
  return (raw.startsWith('$$$/') ? raw.slice(raw.indexOf('=') + 1) : raw).trim();
}

function cleanPackName(fileName: string): string {
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.abr$/i, '').trim();
  return base || 'Photoshop Brushes';
}

function makeUniqueAbrId(packName: string, index: number, seed: number): string {
  let hash = 2166136261;
  const key = `${packName}#${index}#${seed}`;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `abr-${hash.toString(36)}-${index + 1}-${seed.toString(36)}`;
}

function downscaleAlphaBox(
  alpha: Uint8Array,
  srcW: number,
  srcH: number,
  maxDim: number
): { alpha: Uint8Array; width: number; height: number } {
  const maxSide = Math.max(srcW, srcH);
  if (maxSide <= maxDim) {
    return { alpha, width: srcW, height: srcH };
  }
  const scale = maxDim / maxSide;
  const dstW = Math.max(1, Math.round(srcW * scale));
  const dstH = Math.max(1, Math.round(srcH * scale));
  const out = new Uint8Array(dstW * dstH);
  const sx = srcW / dstW;
  const sy = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.min(srcH, Math.ceil((y + 1) * sy)));
    for (let x = 0; x < dstW; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.min(srcW, Math.ceil((x + 1) * sx)));
      let sum = 0;
      let count = 0;
      for (let yy = y0; yy < y1; yy++) {
        const rowOff = yy * srcW;
        for (let xx = x0; xx < x1; xx++) {
          sum += alpha[rowOff + xx];
          count++;
        }
      }
      out[y * dstW + x] = count > 0 ? Math.round(sum / count) : 0;
    }
  }
  return { alpha: out, width: dstW, height: dstH };
}

function decodeSampledTipAlpha(
  reader: SafeReader,
  top: number,
  left: number,
  bottom: number,
  right: number,
  depth: number,
  compression: number,
  budget: DecodeBudget,
  warnings: string[],
  label: string
): DecodedTip | null {
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) {
    warnings.push(`Skipped "${label}": empty or inverted tip bounds`);
    return null;
  }
  if (width > MAX_ABR_TIP_DIM || height > MAX_ABR_TIP_DIM) {
    warnings.push(
      `Skipped "${label}": tip dimension ${width}×${height} exceeds ${MAX_ABR_TIP_DIM} px limit`
    );
    return null;
  }
  if (depth !== 8 && depth !== 16) {
    warnings.push(`Skipped "${label}": unsupported tip bit depth ${depth}`);
    return null;
  }
  if (compression !== 0 && compression !== 1) {
    warnings.push(`Skipped "${label}": unsupported tip compression ${compression}`);
    return null;
  }

  const bytesPerSample = depth === 16 ? 2 : 1;
  const rowBytes = width * bytesPerSample;
  const pixelCount = width * height;
  const accountedBytes = rowBytes * height;
  if (budget.decodedBytes + accountedBytes > budget.maxBytes) {
    if (!budget.hitLimit) {
      budget.hitLimit = true;
      warnings.push(
        `Stopped decoding remaining tips: exceeded ${Math.round(budget.maxBytes / (1024 * 1024))} MB decoded pixel limit`
      );
    }
    return null;
  }

  const rawSamples = new Uint8Array(rowBytes * height);
  if (compression === 0) {
    if (reader.remaining() < rawSamples.length) {
      warnings.push(`Skipped "${label}": truncated uncompressed tip data`);
      return null;
    }
    rawSamples.set(reader.readBytes(rawSamples.length));
  } else {
    // PackBits RLE: `height` big-endian u16 scanline lengths followed by compressed scanlines
    if (reader.remaining() < height * 2) {
      warnings.push(`Skipped "${label}": truncated RLE scanline table`);
      return null;
    }
    const rowCounts = new Uint16Array(height);
    let totalCompressed = 0;
    for (let y = 0; y < height; y++) {
      const c = reader.readU16();
      rowCounts[y] = c;
      totalCompressed += c;
    }
    if (totalCompressed > reader.remaining()) {
      warnings.push(`Skipped "${label}": RLE scanline lengths exceed remaining file bytes`);
      return null;
    }
    for (let y = 0; y < height; y++) {
      const rowReader = reader.subReader(rowCounts[y]);
      const dstBase = y * rowBytes;
      let outPos = 0;
      while (rowReader.remaining() > 0 && outPos < rowBytes) {
        const n = rowReader.readI8();
        if (n === -128) {
          continue;
        }
        if (n >= 0) {
          const count = n + 1;
          if (rowReader.remaining() < count) {
            warnings.push(`Skipped "${label}": truncated PackBits literal run`);
            return null;
          }
          const src = rowReader.readBytes(count);
          const copyLen = Math.min(count, rowBytes - outPos);
          for (let k = 0; k < copyLen; k++) {
            rawSamples[dstBase + outPos + k] = src[k];
          }
          outPos += copyLen;
        } else {
          const count = 1 - n;
          if (rowReader.remaining() < 1) {
            warnings.push(`Skipped "${label}": truncated PackBits repeat run`);
            return null;
          }
          const val = rowReader.readU8();
          const fillLen = Math.min(count, rowBytes - outPos);
          rawSamples.fill(val, dstBase + outPos, dstBase + outPos + fillLen);
          outPos += fillLen;
        }
      }
    }
  }

  budget.decodedBytes += accountedBytes;

  const alpha8 = new Uint8Array(pixelCount);
  if (depth === 8) {
    alpha8.set(rawSamples);
  } else {
    for (let i = 0; i < pixelCount; i++) {
      const hi = rawSamples[i * 2];
      const lo = rawSamples[i * 2 + 1];
      alpha8[i] = Math.round((((hi << 8) | lo) * 255) / 65535);
    }
  }

  const fitted = downscaleAlphaBox(alpha8, width, height, MAX_OUTPUT_TIP_DIM);
  return {
    dataUrl: encodeAlphaToTipDataUrl(fitted.alpha, fitted.width, fitted.height),
    width: fitted.width,
    height: fitted.height,
    alpha: fitted.alpha,
  };
}

// ============================================================================
// ABR v1 & v2 parser
// ============================================================================

function parseAbrV1V2(
  reader: SafeReader,
  version: 1 | 2,
  packName: string,
  seed: number,
  maxBytes: number
): AbrParseResult {
  const fileWarnings: string[] = [];
  const rawCount = reader.readU16();
  let count = rawCount;
  if (count > MAX_ABR_TIPS) {
    fileWarnings.push(
      `Brush count (${rawCount}) exceeded the ${MAX_ABR_TIPS}-tip limit; importing first ${MAX_ABR_TIPS}`
    );
    count = MAX_ABR_TIPS;
  }

  const brushes: CspBrush[] = [];
  const budget: DecodeBudget = { decodedBytes: 0, maxBytes, hitLimit: false };

  for (let i = 0; i < count; i++) {
    if (reader.remaining() < 6) {
      fileWarnings.push(`File ended early after ${brushes.length} brush(es)`);
      break;
    }
    const brushType = reader.readU16();
    const brushSize = reader.readU32();
    if (brushSize > reader.remaining()) {
      fileWarnings.push(
        `Stopped at brush #${i + 1}: declared size (${brushSize} bytes) exceeds remaining file length`
      );
      break;
    }
    const entry = reader.subReader(brushSize);
    const defaultName = `${packName} ${i + 1}`;

    try {
      if (brushType === 1) {
        // Computed brush
        entry.skip(4); // misc
        const spacingPct = entry.readU16();
        const name = version === 2 ? entry.readUtf16BeString() || defaultName : defaultName;
        const diameter = entry.readU16();
        const roundnessPct = entry.readU16();
        const angle = entry.readI16();
        const hardnessPct = entry.readU16();

        brushes.push({
          id: makeUniqueAbrId(packName, i, seed),
          name,
          badge: 'ABR',
          desc: `Photoshop ABR v${version}`,
          size: clamp(diameter, 1, MAX_IMPORTED_BRUSH_SIZE),
          minSizeFactor: 0.1,
          opacity: 1,
          flow: 1,
          spacing: clamp(spacingPct / 100, 0.01, 5.0),
          hardness: clamp(hardnessPct / 100, 0, 1),
          thickness: clamp(roundnessPct / 100, 0.05, 1),
          angle: tipAngle(angle),
          usePressure: true,
          smoothing: true,
          stabilization: 0,
          importedAt: seed,
        });
      } else if (brushType === 2) {
        // Sampled brush
        entry.skip(4); // misc
        const spacingPct = entry.readU16();
        const name = version === 2 ? entry.readUtf16BeString() || defaultName : defaultName;
        entry.skip(1); // antialias flag
        entry.skip(8); // short bounds (4 x i16)
        const top = entry.readI32();
        const left = entry.readI32();
        const bottom = entry.readI32();
        const right = entry.readI32();
        const depth = entry.readU16();
        const compression = entry.readU8();

        const tip = decodeSampledTipAlpha(
          entry,
          top,
          left,
          bottom,
          right,
          depth,
          compression,
          budget,
          fileWarnings,
          name
        );
        if (!tip) continue;

        brushes.push({
          id: makeUniqueAbrId(packName, i, seed),
          name,
          badge: 'ABR',
          desc: `Photoshop ABR v${version}`,
          tipDataUrl: tip.dataUrl,
          tipWidth: tip.width,
          tipHeight: tip.height,
          size: clamp(Math.max(right - left, bottom - top), 1, MAX_IMPORTED_BRUSH_SIZE),
          minSizeFactor: 0.1,
          opacity: 1,
          flow: 1,
          spacing: clamp(spacingPct / 100, 0.01, 5.0),
          hardness: 1,
          thickness: 1,
          angle: 0,
          usePressure: true,
          smoothing: true,
          stabilization: 0,
          importedAt: seed,
        });
      } else {
        fileWarnings.push(`Skipped brush #${i + 1}: unknown ABR v${version} brush type ${brushType}`);
      }
    } catch (err) {
      fileWarnings.push(
        `Skipped malformed brush #${i + 1}: ${err instanceof Error ? err.message : 'parse error'}`
      );
    }
  }

  return { version, brushes, fileWarnings };
}

// ============================================================================
// Photoshop ActionDescriptor parser (clean-room, bounded)
// ============================================================================

type DescValue =
  | { kind: 'objc'; classId: string; items: Record<string, DescValue> }
  | { kind: 'list'; items: DescValue[] }
  | { kind: 'double'; value: number; unit?: string }
  | { kind: 'long'; value: number }
  | { kind: 'bool'; value: boolean }
  | { kind: 'text'; value: string }
  | { kind: 'enum'; typeId: string; value: string }
  | { kind: 'other' };

interface DescState {
  items: number;
}

function readDescriptorObject(reader: SafeReader, depth: number, state: DescState): {
  kind: 'objc';
  classId: string;
  items: Record<string, DescValue>;
} {
  if (depth > MAX_DESC_DEPTH) {
    throw new AbrBoundsError(`Descriptor nesting exceeded depth ${MAX_DESC_DEPTH}`);
  }
  reader.readUtf16BeString(); // display class name
  const classId = reader.readKey();
  const count = reader.readU32();
  if (count > MAX_DESC_ITEMS) {
    throw new AbrBoundsError(`Descriptor item count (${count}) exceeds safe limit`);
  }
  const items: Record<string, DescValue> = Object.create(null);
  for (let i = 0; i < count; i++) {
    state.items++;
    if (state.items > MAX_DESC_ITEMS) {
      throw new AbrBoundsError(`Total descriptor items exceeded safe limit (${MAX_DESC_ITEMS})`);
    }
    const key = reader.readKey();
    const val = readDescriptorValue(reader, depth + 1, state);
    items[key] = val;
  }
  return { kind: 'objc', classId, items };
}

function readDescriptorValue(reader: SafeReader, depth: number, state: DescState): DescValue {
  if (depth > MAX_DESC_DEPTH) {
    throw new AbrBoundsError(`Descriptor nesting exceeded depth ${MAX_DESC_DEPTH}`);
  }
  const osType = reader.readAscii(4);
  switch (osType) {
    case 'Objc':
    case 'GlbO':
      return readDescriptorObject(reader, depth + 1, state);
    case 'VlLs': {
      const count = reader.readU32();
      if (count > MAX_DESC_ITEMS) {
        throw new AbrBoundsError(`Descriptor list length (${count}) exceeds safe limit`);
      }
      const items: DescValue[] = [];
      for (let i = 0; i < count; i++) {
        state.items++;
        if (state.items > MAX_DESC_ITEMS) {
          throw new AbrBoundsError(`Total descriptor items exceeded safe limit (${MAX_DESC_ITEMS})`);
        }
        items.push(readDescriptorValue(reader, depth + 1, state));
      }
      return { kind: 'list', items };
    }
    case 'doub':
      return { kind: 'double', value: reader.readF64() };
    case 'UntF': {
      const unit = reader.readAscii(4);
      const value = reader.readF64();
      return { kind: 'double', value, unit };
    }
    case 'UnFl': {
      reader.skip(4); // unit
      const count = reader.readU32();
      if (count > MAX_DESC_ITEMS) {
        throw new AbrBoundsError(`UnFl array length (${count}) exceeds safe limit`);
      }
      reader.skip(count * 8);
      return { kind: 'other' };
    }
    case 'TEXT':
      return { kind: 'text', value: reader.readUtf16BeString() };
    case 'enum': {
      const typeId = reader.readKey();
      const value = reader.readKey();
      return { kind: 'enum', typeId, value };
    }
    case 'long':
      return { kind: 'long', value: reader.readI32() };
    case 'comp': {
      const hi = reader.readI32();
      const lo = reader.readU32();
      return { kind: 'long', value: hi * 4294967296 + lo };
    }
    case 'bool':
      return { kind: 'bool', value: reader.readU8() !== 0 };
    case 'type':
    case 'GlbC':
      reader.readUtf16BeString();
      reader.readKey();
      return { kind: 'other' };
    case 'alis':
    case 'tdta':
    case 'Pth ':
    case 'raw ': {
      const len = reader.readU32();
      reader.skip(len);
      return { kind: 'other' };
    }
    case 'obj ': {
      const count = reader.readU32();
      if (count > 1024) throw new AbrBoundsError('Descriptor reference count too large');
      for (let i = 0; i < count; i++) {
        const refType = reader.readAscii(4);
        switch (refType) {
          case 'prop':
            reader.readUtf16BeString();
            reader.readKey();
            reader.readKey();
            break;
          case 'Clss':
            reader.readUtf16BeString();
            reader.readKey();
            break;
          case 'Enmr':
            reader.readUtf16BeString();
            reader.readKey();
            reader.readKey();
            reader.readKey();
            break;
          case 'rele':
            reader.readUtf16BeString();
            reader.readKey();
            reader.skip(4);
            break;
          case 'Idnt':
          case 'indx':
            reader.skip(4);
            break;
          case 'name':
            reader.readUtf16BeString();
            reader.readKey();
            reader.readUtf16BeString();
            break;
          default:
            throw new AbrBoundsError(`Unknown descriptor reference type "${refType}"`);
        }
      }
      return { kind: 'other' };
    }
    case 'ObAr': {
      const count = reader.readU32();
      if (count > MAX_DESC_ITEMS) throw new AbrBoundsError('ObAr length too large');
      reader.readUtf16BeString();
      reader.readKey();
      const itemCount = reader.readU32();
      if (itemCount > MAX_DESC_ITEMS) throw new AbrBoundsError('ObAr itemCount too large');
      for (let i = 0; i < itemCount; i++) {
        reader.readKey();
        readDescriptorValue(reader, depth + 1, state);
      }
      return { kind: 'other' };
    }
    default:
      throw new AbrBoundsError(`Unknown ActionDescriptor value type "${osType}"`);
  }
}

function getObjc(
  obj: Record<string, DescValue> | undefined,
  ...keys: string[]
): { classId: string; items: Record<string, DescValue> } | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v?.kind === 'objc') return v;
  }
  return undefined;
}

function getNum(obj: Record<string, DescValue> | undefined, ...keys: string[]): number | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v?.kind === 'double' || v?.kind === 'long') return v.value;
  }
  return undefined;
}

function getBool(obj: Record<string, DescValue> | undefined, ...keys: string[]): boolean | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v?.kind === 'bool') return v.value;
  }
  return undefined;
}

function getText(obj: Record<string, DescValue> | undefined, ...keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v?.kind === 'text') return v.value;
  }
  return undefined;
}

/** Photoshop's `bVTy`: what drives a setting while painting. */
const CONTROL = {
  off: 0,
  fade: 1,
  penPressure: 2,
  penTilt: 3,
  stylusWheel: 4,
  initialDirection: 5,
  direction: 6,
  initialRotation: 7,
  rotation: 8,
} as const;

const CONTROL_LABELS: Record<number, string> = {
  1: 'Fade',
  2: 'Pen Pressure',
  3: 'Pen Tilt',
  4: 'Stylus Wheel',
  5: 'Initial Direction',
  6: 'Direction',
  7: 'Initial Rotation',
  8: 'Rotation',
};

function readDynControl(
  obj: Record<string, DescValue> | undefined,
  presetMinimum?: number
): { bVTy: number; jitter: number; minPct: number } | null {
  if (!obj) return null;
  const bVTy = Math.round(getNum(obj, 'bVTy') ?? 0);
  const jitter = getNum(obj, 'jitter') ?? 0;
  const minPct = presetMinimum ?? getNum(obj, 'Mnm ') ?? 0;
  return { bVTy, jitter, minPct };
}

function mapPresetDescriptorToBrush(
  preset: Record<string, DescValue>,
  tipsById: Map<string, DecodedTip>,
  fallbackTip: DecodedTip | undefined,
  packName: string,
  index: number,
  seed: number
): CspBrush {
  const warnings: string[] = [];
  const name = displayName(getText(preset, 'Nm  ', 'name')) || `${packName} ${index + 1}`;
  const brsh = getObjc(preset, 'Brsh', 'brush');
  const bItems = brsh?.items;
  const classId = brsh?.classId ?? '';

  let tip: DecodedTip | undefined;
  const sampledId = getText(bItems, 'sampledData');
  if (sampledId) {
    tip = tipsById.get(sampledId) ?? tipsById.get(sampledId.trim());
    if (!tip) {
      warnings.push('Referenced sampled tip was missing from the file; fell back to round tip');
    }
  } else if (classId === 'sampledBrush' && fallbackTip) {
    tip = fallbackTip;
  }

  if (classId === 'dBrush' || classId === 'dTips') {
    warnings.push('Photoshop bristle/erodible tip simulation is approximated as a round brush');
  }

  const diameter = getNum(bItems, 'Dmtr', 'diameter') ?? (tip ? Math.max(tip.width, tip.height) : 24);
  const spacingEnabled = getBool(bItems, 'Intr') !== false;
  const spacingPct = spacingEnabled ? (getNum(bItems, 'Spcn', 'spacing') ?? 25) : 5;
  const angle = getNum(bItems, 'Angl', 'angle') ?? 0;
  const roundnessPct = getNum(bItems, 'Rndn', 'roundness') ?? 100;
  const hardnessPct = getNum(bItems, 'Hrdn', 'hardness') ?? 100;
  if (diameter > MAX_IMPORTED_BRUSH_SIZE) {
    warnings.push(`Size ${Math.round(diameter)} px was reduced to ${MAX_IMPORTED_BRUSH_SIZE} px`);
  }

  let flipH: CspTipFlipMode | undefined;
  let flipV: CspTipFlipMode | undefined;
  const staticFlipX = getBool(bItems, 'flipX') === true;
  const staticFlipY = getBool(bItems, 'flipY') === true;
  if (staticFlipX || staticFlipY) {
    if (tip) {
      const flipped = new Uint8Array(tip.alpha.length);
      for (let y = 0; y < tip.height; y++) {
        const sy = staticFlipY ? tip.height - 1 - y : y;
        for (let x = 0; x < tip.width; x++) {
          const sx = staticFlipX ? tip.width - 1 - x : x;
          flipped[y * tip.width + x] = tip.alpha[sy * tip.width + sx];
        }
      }
      tip = {
        dataUrl: encodeAlphaToTipDataUrl(flipped, tip.width, tip.height),
        width: tip.width,
        height: tip.height,
        alpha: flipped,
      };
    } else {
      warnings.push('Static tip Flip X/Y on a computed tip is not supported');
    }
  }

  const dynamics: BrushDynamics = { ...DEFAULT_BRUSH_DYNAMICS };
  let hasDynamics = false;
  let usePressure = false;
  let useTilt = false;
  let minSizeFactor = 0.1;
  let sizeSensor: CspSensorConfig | undefined;
  let angleSensor: CspSensorConfig | undefined;
  let thicknessSensor: CspSensorConfig | undefined;
  let opacitySensor: CspSensorConfig | undefined;
  let densitySensor: CspSensorConfig | undefined;
  let angleDynamics: CspAngleDynamicsMode | undefined;

  // --- Shape Dynamics (`useTipDynamics`) ---
  if (getBool(preset, 'useTipDynamics')) {
    if (getBool(preset, 'flipX')) flipH = 'random';
    if (getBool(preset, 'flipY')) flipV = 'random';

    const sz = readDynControl(getObjc(preset, 'szVr')?.items, getNum(preset, 'minimumDiameter'));
    if (sz) {
      const jitter = clamp(sz.jitter / 100, 0, 1);
      const minFrac = clamp(sz.minPct / 100, 0.01, 1);
      if (jitter > 0) {
        dynamics.sizeJitter = jitter;
        hasDynamics = true;
      }
      if (sz.bVTy === CONTROL.penPressure) {
        usePressure = true;
        minSizeFactor = minFrac;
        sizeSensor = { usePressure: true, pressureMin: minFrac };
      } else if (sz.bVTy === CONTROL.penTilt) {
        useTilt = true;
        sizeSensor = { useTilt: true, tiltMin: minFrac };
      } else if (sz.bVTy !== CONTROL.off) {
        warnings.push(
          `Shape Dynamics Size control "${CONTROL_LABELS[sz.bVTy] ?? sz.bVTy}" is not supported`
        );
      }
    }

    const ang = readDynControl(getObjc(preset, 'angleDynamics')?.items);
    if (ang) {
      const jitter = clamp(ang.jitter / 100, 0, 1);
      if (jitter > 0) {
        dynamics.angleJitter = jitter;
        hasDynamics = true;
      }
      if (ang.bVTy === CONTROL.initialDirection) {
        angleDynamics = 'initial-direction';
      } else if (ang.bVTy === CONTROL.direction) {
        angleDynamics = 'direction';
      } else if (ang.bVTy === CONTROL.penTilt) {
        angleDynamics = 'tilt';
        useTilt = true;
      } else if (ang.bVTy === CONTROL.rotation || ang.bVTy === CONTROL.initialRotation) {
        angleDynamics = 'twist';
      } else if (ang.bVTy === CONTROL.penPressure) {
        angleSensor = { usePressure: true };
      } else if (ang.bVTy !== CONTROL.off) {
        warnings.push(
          `Shape Dynamics Angle control "${CONTROL_LABELS[ang.bVTy] ?? ang.bVTy}" is not supported`
        );
      }
    }

    const rnd = readDynControl(
      getObjc(preset, 'roundnessDynamics')?.items,
      getNum(preset, 'minimumRoundness')
    );
    if (rnd) {
      const jitter = clamp(rnd.jitter / 100, 0, 1);
      const minFrac = clamp(rnd.minPct / 100, 0.05, 1);
      if (jitter > 0) {
        dynamics.roundnessJitter = jitter;
        hasDynamics = true;
      }
      if (rnd.bVTy === CONTROL.penPressure) {
        thicknessSensor = { usePressure: true, pressureMin: minFrac };
      } else if (rnd.bVTy === CONTROL.penTilt) {
        useTilt = true;
        thicknessSensor = { useTilt: true, tiltMin: minFrac };
      } else if (rnd.bVTy !== CONTROL.off) {
        warnings.push(
          `Shape Dynamics Roundness control "${CONTROL_LABELS[rnd.bVTy] ?? rnd.bVTy}" is not supported`
        );
      }
    }
  }

  // --- Scattering (`useScatter`) ---
  if (getBool(preset, 'useScatter')) {
    const sc = readDynControl(getObjc(preset, 'scatterDynamics')?.items);
    if (sc && sc.jitter > 0) {
      dynamics.scatter = clamp(sc.jitter / 100, 0, 5);
      hasDynamics = true;
      if (sc.jitter > 500) warnings.push(`Scatter ${Math.round(sc.jitter)}% was reduced to 500%`);
      if (sc.bVTy !== 0) {
        warnings.push(
          `Scatter control "${CONTROL_LABELS[sc.bVTy] ?? sc.bVTy}" is approximated as constant scatter`
        );
      }
    }
    const bothAxes = getBool(preset, 'bothAxes');
    if (bothAxes) {
      dynamics.scatterBothAxes = true;
      hasDynamics = true;
    }
    const cnt = getNum(preset, 'Cnt ', 'count');
    if (cnt !== undefined && cnt > 1) {
      dynamics.count = clamp(Math.round(cnt), 1, 10);
      hasDynamics = true;
      if (cnt > 10) warnings.push(`Count ${Math.round(cnt)} was reduced to 10`);
    }
    const cntDyn = readDynControl(getObjc(preset, 'countDynamics')?.items);
    if (cntDyn && (cntDyn.jitter > 0 || cntDyn.bVTy !== 0)) {
      warnings.push('Photoshop Count Jitter dynamics are not reproduced');
    }
  }

  // --- Transfer / Paint Dynamics (`usePaintDynamics`) ---
  if (getBool(preset, 'usePaintDynamics')) {
    const op = readDynControl(getObjc(preset, 'opVr')?.items);
    if (op) {
      const jitter = clamp(op.jitter / 100, 0, 1);
      const minFrac = clamp(op.minPct / 100, 0, 1);
      // Opacity has no jitter of its own in `dynamics`, so its sensor carries it.
      if (op.bVTy === CONTROL.penPressure) {
        opacitySensor = {
          usePressure: true,
          pressureMin: minFrac,
          ...(jitter > 0 ? { useRandom: true, randomMin: clamp(1 - jitter, 0, 1) } : {}),
        };
      } else if (op.bVTy === CONTROL.penTilt) {
        useTilt = true;
        opacitySensor = {
          useTilt: true,
          tiltMin: minFrac,
          ...(jitter > 0 ? { useRandom: true, randomMin: clamp(1 - jitter, 0, 1) } : {}),
        };
      } else if (op.bVTy !== CONTROL.off) {
        warnings.push(
          `Opacity dynamics control "${CONTROL_LABELS[op.bVTy] ?? op.bVTy}" is not supported`
        );
      } else if (jitter > 0) {
        opacitySensor = { useRandom: true, randomMin: clamp(1 - jitter, 0, 1) };
      }
    }

    const fl = readDynControl(getObjc(preset, 'prVr')?.items);
    if (fl) {
      const jitter = clamp(fl.jitter / 100, 0, 1);
      const minFrac = clamp(fl.minPct / 100, 0, 1);
      if (jitter > 0) {
        dynamics.flowJitter = jitter;
        hasDynamics = true;
      }
      if (fl.bVTy === CONTROL.penPressure) {
        densitySensor = { usePressure: true, pressureMin: minFrac };
      } else if (fl.bVTy === CONTROL.penTilt) {
        useTilt = true;
        densitySensor = { useTilt: true, tiltMin: minFrac };
      } else if (fl.bVTy !== CONTROL.off) {
        warnings.push(
          `Flow dynamics control "${CONTROL_LABELS[fl.bVTy] ?? fl.bVTy}" is not supported`
        );
      }
    }
  }

  // --- Tool Options (opacity, flow, smoothing) ---
  const toolOpts = getObjc(preset, 'toolOptions')?.items;
  const opacity = clamp((getNum(toolOpts, 'Opct', 'opacity') ?? 100) / 100, 0.01, 1);
  const flow = clamp((getNum(toolOpts, 'flow', 'Flw ') ?? 100) / 100, 0.01, 1);
  // Photoshop stores its 0..100% smoothing as 0..255; the stabilizer goes to 50.
  const smoothing = getBool(toolOpts, 'smoothing') === false ? 0 : getNum(toolOpts, 'smoothingValue') ?? 0;
  const stabilization = clamp(Math.round((smoothing / 255) * 50), 0, 50);

  // --- Wet Edges (`Wtdg`) ---
  const hasWetEdge = Boolean(getBool(preset, 'Wtdg', 'wetEdges'));

  // --- Unsupported / partially supported Photoshop features ---
  const dualObj = getObjc(preset, 'dualBrush')?.items;
  if (getBool(dualObj, 'useDualBrush') || getBool(preset, 'useDualBrush')) {
    warnings.push('Photoshop Dual Brush is not reproduced; imported primary tip only');
  }
  if (getBool(preset, 'useTexture')) {
    warnings.push('Photoshop Texture pattern is not imported');
  }
  if (getBool(preset, 'useColorDynamics')) {
    const h = getNum(preset, 'H   ', 'hueJitter');
    const s = getNum(preset, 'Strt', 'saturationJitter');
    const b = getNum(preset, 'Brgh', 'brightnessJitter');
    const fgBg = getNum(getObjc(preset, 'clVr')?.items, 'jitter');
    if ((h ?? 0) > 0 || (s ?? 0) > 0 || (b ?? 0) > 0 || (fgBg ?? 0) > 0) {
      dynamics.colorJitterEnabled = true;
      dynamics.hueJitter = clamp((h ?? 0) / 100, 0, 1);
      dynamics.saturationJitter = clamp((s ?? 0) / 100, 0, 1);
      dynamics.brightnessJitter = clamp((b ?? 0) / 100, 0, 1);
      dynamics.foregroundBackgroundJitter = clamp((fgBg ?? 0) / 100, 0, 1);
      hasDynamics = true;
    }
    warnings.push(
      'Photoshop Color Dynamics (purity and per-tip rules) is not fully reproduced'
    );
  }
  if (getBool(preset, 'Nose', 'noise')) {
    warnings.push('Photoshop Noise option is not reproduced');
  }
  if (getBool(preset, 'Rpt ', 'repeat')) {
    warnings.push('Photoshop Build-up (Airbrush) option is approximated');
  }
  if (getBool(preset, 'useBrushPose')) {
    warnings.push('Photoshop Brush Pose overrides are not imported');
  }

  return {
    id: makeUniqueAbrId(packName, index, seed),
    name,
    badge: 'ABR',
    desc: 'Photoshop ABR',
    ...(tip ? { tipDataUrl: tip.dataUrl, tipWidth: tip.width, tipHeight: tip.height } : {}),
    size: clamp(diameter, 1, MAX_IMPORTED_BRUSH_SIZE),
    minSizeFactor,
    opacity,
    flow,
    spacing: clamp(spacingPct / 100, 0.01, 5.0),
    hardness: clamp(hardnessPct / 100, 0, 1),
    thickness: clamp(roundnessPct / 100, 0.05, 1),
    angle: tipAngle(angle),
    ...(angleDynamics ? { angleDynamics } : {}),
    ...(flipH ? { flipH } : {}),
    ...(flipV ? { flipV } : {}),
    usePressure,
    ...(useTilt ? { useTilt } : {}),
    smoothing: true,
    stabilization,
    ...(sizeSensor ? { sizeSensor } : {}),
    ...(angleSensor ? { angleSensor } : {}),
    ...(thicknessSensor ? { thicknessSensor } : {}),
    ...(opacitySensor ? { opacitySensor } : {}),
    ...(densitySensor ? { densitySensor } : {}),
    ...(hasDynamics ? { dynamics } : {}),
    ...(hasWetEdge
      ? {
          wetEdge: 0.45,
          wetEdgeRadius: 4,
          wetEdgeAlphaPower: 1.0,
          wetEdgeValuePower: 1.0,
        }
      : {}),
    ...(warnings.length > 0 ? { importWarnings: warnings } : {}),
    importedAt: seed,
  };
}

// ============================================================================
// ABR v6..v10 parser (8BIM samp + desc sections)
// ============================================================================

function parseSampleEntryV6(
  entry: SafeReader,
  subVersion: number,
  budget: DecodeBudget,
  warnings: string[],
  fallbackLabel: string
): { id: string; tip: DecodedTip } | null {
  const id = entry.readPascalString();
  const label = id || fallbackLabel;

  const tryDecodeAt = (extraSkip: number): DecodedTip | null => {
    const start = entry.offset + extraSkip;
    if (start + 19 > entry.end) return null;
    const probe = new SafeReader(entry.bytes, start, entry.end);
    const top = probe.readI32();
    const left = probe.readI32();
    const bottom = probe.readI32();
    const right = probe.readI32();
    const depth = probe.readU16();
    const compression = probe.readU8();
    if (
      bottom <= top ||
      right <= left ||
      (depth !== 8 && depth !== 16) ||
      (compression !== 0 && compression !== 1)
    ) {
      return null;
    }
    return decodeSampledTipAlpha(
      probe,
      top,
      left,
      bottom,
      right,
      depth,
      compression,
      budget,
      warnings,
      label
    );
  };

  if (subVersion === 1) {
    // v6.1: a short bounds rectangle and an unknown short (10 bytes) come before the real bounds.
    // Some old generators leave them out.
    const tip = tryDecodeAt(10) ?? tryDecodeAt(0);
    return tip ? { id, tip } : null;
  }

  // Photoshop 7.0+ (v6.2–v10.2): 264-byte sample header before bounds
  if (entry.remaining() < 264 + 19) {
    return null;
  }
  entry.skip(264);
  const top = entry.readI32();
  const left = entry.readI32();
  const bottom = entry.readI32();
  const right = entry.readI32();
  const depth = entry.readU16();
  const compression = entry.readU8();
  const tip = decodeSampledTipAlpha(
    entry,
    top,
    left,
    bottom,
    right,
    depth,
    compression,
    budget,
    warnings,
    label
  );
  return tip ? { id, tip } : null;
}

/** Reads the presets one by one, so those before a broken one are kept. */
function readPresetList(
  section: SafeReader,
  presets: Array<Record<string, DescValue>>,
  fileWarnings: string[]
): void {
  const state: DescState = { items: 0 };
  section.readUtf16BeString(); // display class name
  section.readKey(); // class ID
  const entries = section.readU32();
  for (let e = 0; e < entries; e++) {
    const key = section.readKey();
    const isBrushList =
      key === 'Brsh' &&
      section.remaining() >= 4 &&
      String.fromCharCode(...section.bytes.subarray(section.offset, section.offset + 4)) === 'VlLs';
    if (!isBrushList) {
      readDescriptorValue(section, 1, state);
      continue;
    }
    section.skip(4);
    const count = section.readU32();
    for (let i = 0; i < count; i++) {
      if (presets.length >= MAX_ABR_TIPS) {
        fileWarnings.push(
          `Brush preset count reached the ${MAX_ABR_TIPS}-tip limit; skipping remaining presets`
        );
        return;
      }
      const item = readDescriptorValue(section, 1, state);
      if (item.kind === 'objc') presets.push(item.items);
    }
  }
}

function parseAbrV6Plus(
  reader: SafeReader,
  version: number,
  packName: string,
  seed: number,
  maxBytes: number
): AbrParseResult {
  const fileWarnings: string[] = [];
  const subVersion = reader.readU16();
  if (subVersion !== 1 && subVersion !== 2) {
    fileWarnings.push(`Unrecognized ABR v${version} subversion ${subVersion}; attempting v6.2 layout`);
  }

  const tipsById = new Map<string, DecodedTip>();
  const orderedTips: Array<{ id: string; tip: DecodedTip }> = [];
  const presets: Array<Record<string, DescValue>> = [];
  const budget: DecodeBudget = { decodedBytes: 0, maxBytes, hitLimit: false };

  let sectionCount = 0;
  while (reader.remaining() >= 12) {
    sectionCount++;
    if (sectionCount > 256) {
      fileWarnings.push('Stopped scanning sections: exceeded section count limit');
      break;
    }
    const sig = reader.readAscii(4);
    if (sig !== '8BIM' && sig !== '8B64') {
      fileWarnings.push(`Stopped at unexpected section signature "${sig}"`);
      break;
    }
    const tag = reader.readAscii(4);
    const sectionLen = reader.readU32();
    if (sectionLen > reader.remaining()) {
      fileWarnings.push(
        `Section "${tag}" declared length (${sectionLen} bytes) exceeds remaining file length`
      );
      break;
    }
    const section = reader.subReader(sectionLen);
    // 8BIM sections in ABR are 4-byte padded if not already aligned
    const pad = (4 - (sectionLen % 4)) % 4;
    if (pad > 0 && reader.remaining() >= pad) {
      const nextIsSig =
        reader.remaining() >= 4 &&
        reader.bytes[reader.offset] === 0x38 && // '8'
        reader.bytes[reader.offset + 1] === 0x42; // 'B'
      if (!nextIsSig) {
        reader.skip(pad);
      }
    }

    if (tag === 'samp') {
      let sampleIdx = 0;
      while (section.remaining() >= 4) {
        if (orderedTips.length >= MAX_ABR_TIPS) {
          fileWarnings.push(
            `Sampled tip count reached the ${MAX_ABR_TIPS}-tip limit; skipping remaining tips`
          );
          break;
        }
        const entryLen = section.readU32();
        if (entryLen === 0) break;
        if (entryLen > section.remaining()) {
          fileWarnings.push(
            `Stopped reading "samp" at tip #${sampleIdx + 1}: declared length (${entryLen}) exceeds section bounds`
          );
          break;
        }
        const entry = section.subReader(entryLen);
        const entryPad = (4 - (entryLen % 4)) % 4;
        if (entryPad > 0 && section.remaining() >= entryPad) {
          section.skip(entryPad);
        }
        try {
          const decoded = parseSampleEntryV6(
            entry,
            subVersion,
            budget,
            fileWarnings,
            `${packName} ${sampleIdx + 1}`
          );
          if (decoded) {
            orderedTips.push(decoded);
            if (decoded.id) {
              tipsById.set(decoded.id, decoded.tip);
            }
          }
        } catch (err) {
          fileWarnings.push(
            `Skipped malformed tip #${sampleIdx + 1}: ${err instanceof Error ? err.message : 'parse error'}`
          );
        }
        sampleIdx++;
      }
    } else if (tag === 'desc') {
      try {
        const descVersion = section.readU32();
        if (descVersion !== 16) {
          fileWarnings.push(`Unexpected ActionDescriptor version ${descVersion} in "desc" section`);
        }
        readPresetList(section, presets, fileWarnings);
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'parse error';
        fileWarnings.push(
          presets.length > 0
            ? `Stopped after ${presets.length} brush settings (${reason})`
            : `Could not read the brush settings (${reason}); using the sampled tips alone`
        );
      }
    }
    // Other sections (e.g. 'patt', 'phry') are safely skipped.
  }

  const brushes: CspBrush[] = [];
  if (presets.length > 0) {
    for (let i = 0; i < presets.length; i++) {
      brushes.push(
        mapPresetDescriptorToBrush(
          presets[i],
          tipsById,
          orderedTips[i]?.tip,
          packName,
          i,
          seed
        )
      );
    }
  } else {
    // Fallback: emit brushes directly from decoded `samp` tips when `desc` is absent or unreadable
    for (let i = 0; i < orderedTips.length; i++) {
      const { tip } = orderedTips[i];
      brushes.push({
        id: makeUniqueAbrId(packName, i, seed),
        name: `${packName} ${i + 1}`,
        badge: 'ABR',
        desc: `Photoshop ABR v${version}`,
        tipDataUrl: tip.dataUrl,
        tipWidth: tip.width,
        tipHeight: tip.height,
        size: clamp(Math.max(tip.width, tip.height), 1, MAX_IMPORTED_BRUSH_SIZE),
        minSizeFactor: 0.1,
        opacity: 1,
        flow: 1,
        spacing: 0.25,
        hardness: 1,
        thickness: 1,
        angle: 0,
        usePressure: true,
        smoothing: true,
        stabilization: 0,
        importedAt: seed,
      });
    }
  }

  return { version, subVersion, brushes, fileWarnings };
}

// ============================================================================
// Public entry point
// ============================================================================

/**
 * Clean-room Photoshop `.abr` parser supporting versions 1, 2, and 6–10 (`samp` and `desc`).
 * Treats all input bytes as untrusted: validates every offset and length against the file,
 * enforces tip count / dimension / decoded-byte caps, and recovers valid brushes from
 * partially broken files whenever possible.
 */
export function parseAbrFile(
  buffer: ArrayBuffer,
  fileName = 'brushes.abr',
  maxDecodedBytes = MAX_ABR_DECODED_BYTES
): AbrParseResult {
  if (!buffer || buffer.byteLength < 4) {
    throw new Error('File is too small to be a Photoshop .abr brush file.');
  }
  if (buffer.byteLength > MAX_ABR_FILE_BYTES) {
    throw new Error(
      `Photoshop .abr file exceeds the ${Math.round(MAX_ABR_FILE_BYTES / (1024 * 1024))} MB size limit.`
    );
  }

  const bytes = new Uint8Array(buffer);
  const reader = new SafeReader(bytes);
  const version = reader.readU16();
  const packName = cleanPackName(fileName);
  const seed = Date.now();

  let result: AbrParseResult;
  if (version === 1 || version === 2) {
    result = parseAbrV1V2(reader, version, packName, seed, maxDecodedBytes);
  } else if (version >= 6 && version <= 10) {
    result = parseAbrV6Plus(reader, version, packName, seed, maxDecodedBytes);
  } else {
    throw new Error(`Unsupported Photoshop .abr version: ${version}.`);
  }

  if (result.brushes.length === 0) {
    const detail = result.fileWarnings[0] ? ` (${result.fileWarnings[0]})` : '';
    throw new Error(`No valid brushes were found in "${fileName}"${detail}.`);
  }

  return result;
}
