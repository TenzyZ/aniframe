import { readAbr } from 'ag-psd';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_ABR_DECODED_BYTES,
  MAX_ABR_TIP_DIM,
  MAX_ABR_TIPS,
  parseAbrFile,
} from '../abrParser';
import {
  importBrushPackFile,
  isSupportedBrushFileName,
} from '../inkbBrushFormat';
import { useSubToolGroupStore } from '../../stores';

// ---------------------------------------------------------------------------
// Synthetic ABR byte-by-byte builders (clean-room test fixtures)
// ---------------------------------------------------------------------------

class ByteWriter {
  private parts: number[] = [];

  u8(v: number): this {
    this.parts.push(v & 0xff);
    return this;
  }

  i8(v: number): this {
    this.parts.push(v & 0xff);
    return this;
  }

  u16(v: number): this {
    this.parts.push((v >>> 8) & 0xff, v & 0xff);
    return this;
  }

  i16(v: number): this {
    return this.u16(v & 0xffff);
  }

  u32(v: number): this {
    this.parts.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
    return this;
  }

  i32(v: number): this {
    return this.u32(v | 0);
  }

  f64(v: number): this {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v, false);
    this.bytes(new Uint8Array(buf));
    return this;
  }

  ascii(s: string): this {
    for (let i = 0; i < s.length; i++) this.parts.push(s.charCodeAt(i) & 0xff);
    return this;
  }

  bytes(arr: ArrayLike<number>): this {
    for (let i = 0; i < arr.length; i++) this.parts.push(arr[i] & 0xff);
    return this;
  }

  zeros(count: number): this {
    for (let i = 0; i < count; i++) this.parts.push(0);
    return this;
  }

  utf16StringWithNull(s: string): this {
    this.u32(s.length + 1);
    for (let i = 0; i < s.length; i++) this.u16(s.charCodeAt(i));
    this.u16(0);
    return this;
  }

  pascalString(s: string): this {
    this.u8(s.length);
    this.ascii(s);
    return this;
  }

  key(k: string): this {
    if (k.length === 4) {
      this.u32(0);
      this.ascii(k);
    } else {
      this.u32(k.length);
      this.ascii(k);
    }
    return this;
  }

  toBytes(): Uint8Array {
    return new Uint8Array(this.parts);
  }

  toArrayBuffer(): ArrayBuffer {
    const out = new ArrayBuffer(this.parts.length);
    new Uint8Array(out).set(this.parts);
    return out;
  }
}

function packBitsRow(row: Uint8Array): Uint8Array {
  const out: number[] = [];
  let i = 0;
  while (i < row.length) {
    // Check run of identical bytes (>= 2)
    let run = 1;
    while (i + run < row.length && run < 128 && row[i + run] === row[i]) {
      run++;
    }
    if (run >= 2) {
      out.push((257 - run) & 0xff, row[i]);
      i += run;
    } else {
      const start = i;
      let lit = 0;
      while (i < row.length && lit < 128) {
        if (i + 1 < row.length && row[i] === row[i + 1]) break;
        i++;
        lit++;
      }
      out.push((lit - 1) & 0xff);
      for (let k = 0; k < lit; k++) out.push(row[start + k]);
    }
  }
  return new Uint8Array(out);
}

function encodeRleRows(rows: Uint8Array[]): Uint8Array {
  const compressed = rows.map(packBitsRow);
  const w = new ByteWriter();
  for (const r of compressed) w.u16(r.length);
  for (const r of compressed) w.bytes(r);
  return w.toBytes();
}

function buildSampledTipPayload(
  width: number,
  height: number,
  depth: 8 | 16,
  compression: 0 | 1,
  pixelAlpha: (x: number, y: number) => number
): Uint8Array {
  const w = new ByteWriter();
  const rows: Uint8Array[] = [];
  const bytesPerSample = depth === 16 ? 2 : 1;
  for (let y = 0; y < height; y++) {
    const row = new Uint8Array(width * bytesPerSample);
    for (let x = 0; x < width; x++) {
      const a8 = pixelAlpha(x, y) & 0xff;
      if (depth === 8) {
        row[x] = a8;
      } else {
        const a16 = (a8 << 8) | a8;
        row[x * 2] = (a16 >>> 8) & 0xff;
        row[x * 2 + 1] = a16 & 0xff;
      }
    }
    rows.push(row);
  }
  if (compression === 0) {
    for (const r of rows) w.bytes(r);
  } else {
    w.bytes(encodeRleRows(rows));
  }
  return w.toBytes();
}

function buildAbrV1Fixture(): ArrayBuffer {
  const file = new ByteWriter();
  file.u16(1).u16(3); // version 1, 3 brushes

  // Brush 1: Computed brush (type = 1)
  const comp = new ByteWriter();
  comp
    .u32(0) // misc
    .u16(35) // spacing 35%
    .u16(48) // diameter 48px
    .u16(60) // roundness 60%
    .i16(25) // angle 25 deg
    .u16(80); // hardness 80%
  const compBytes = comp.toBytes();
  file.u16(1).u32(compBytes.length).bytes(compBytes);

  // Brush 2: Sampled 8-bit uncompressed (type = 2)
  const s1 = new ByteWriter();
  s1.u32(0) // misc
    .u16(20) // spacing 20%
    .u8(1) // antialias
    .i16(0).i16(0).i16(8).i16(8) // short bounds
    .i32(0).i32(0).i32(8).i32(8) // long bounds (top, left, bottom, right)
    .u16(8) // depth
    .u8(0) // raw
    .bytes(buildSampledTipPayload(8, 8, 8, 0, (x, y) => (x >= 2 && x < 6 && y >= 2 && y < 6 ? 255 : 0)));
  const s1Bytes = s1.toBytes();
  file.u16(2).u32(s1Bytes.length).bytes(s1Bytes);

  // Brush 3: Sampled 8-bit PackBits RLE (type = 2)
  const s2 = new ByteWriter();
  s2.u32(0)
    .u16(15)
    .u8(1)
    .i16(0).i16(0).i16(10).i16(10)
    .i32(0).i32(0).i32(10).i32(10)
    .u16(8)
    .u8(1) // RLE
    .bytes(buildSampledTipPayload(10, 10, 8, 1, (x, y) => ((x + y) % 2 === 0 ? 220 : 80)));
  const s2Bytes = s2.toBytes();
  file.u16(2).u32(s2Bytes.length).bytes(s2Bytes);

  return file.toArrayBuffer();
}

function buildAbrV2Fixture(): ArrayBuffer {
  const file = new ByteWriter();
  file.u16(2).u16(2); // version 2, 2 brushes

  // Brush 1: v2 Computed brush with UTF-16BE name
  const comp = new ByteWriter();
  comp
    .u32(0)
    .u16(12)
    .utf16StringWithNull('Soft Ink V2')
    .u16(32)
    .u16(100)
    .i16(-15)
    .u16(45);
  const compBytes = comp.toBytes();
  file.u16(1).u32(compBytes.length).bytes(compBytes);

  // Brush 2: v2 Sampled 16-bit PackBits RLE with UTF-16BE name
  const s = new ByteWriter();
  s.u32(0)
    .u16(25)
    .utf16StringWithNull('Chalk 16-Bit')
    .u8(1)
    .i16(0).i16(0).i16(6).i16(8)
    .i32(0).i32(0).i32(6).i32(8) // 8x6 tip
    .u16(16) // 16-bit depth!
    .u8(1) // RLE
    .bytes(buildSampledTipPayload(8, 6, 16, 1, (x, y) => (x >= 1 && x < 7 && y >= 1 && y < 5 ? 240 : 0)));
  const sBytes = s.toBytes();
  file.u16(2).u32(sBytes.length).bytes(sBytes);

  return file.toArrayBuffer();
}

function writeUntF(w: ByteWriter, key: string, unit: string, val: number): void {
  w.key(key).ascii('UntF').ascii(unit).f64(val);
}

function writeBool(w: ByteWriter, key: string, val: boolean): void {
  w.key(key).ascii('bool').u8(val ? 1 : 0);
}

function writeLong(w: ByteWriter, key: string, val: number): void {
  w.key(key).ascii('long').i32(val);
}

function writeText(w: ByteWriter, key: string, val: string): void {
  w.key(key).ascii('TEXT').utf16StringWithNull(val);
}

function writeObjc(w: ByteWriter, key: string, classId: string, buildItems: (inner: ByteWriter) => number): void {
  const inner = new ByteWriter();
  const count = buildItems(inner);
  w.key(key)
    .ascii('Objc')
    .utf16StringWithNull('') // class name
    .key(classId)
    .u32(count)
    .bytes(inner.toBytes());
}

function writeDynamicsObjc(
  w: ByteWriter,
  key: string,
  opts: { bVTy: number; jitter: number }
): void {
  // Photoshop writes all four, and leaves 'Mnm ' at 0 where the preset has its own minimum.
  writeObjc(w, key, 'brVr', (d) => {
    writeLong(d, 'bVTy', opts.bVTy);
    writeLong(d, 'fStp', 25);
    writeUntF(d, 'jitter', '#Prc', opts.jitter);
    writeUntF(d, 'Mnm ', '#Prc', 0);
    return 4;
  });
}

function pad4(n: number): number {
  return (4 - (n % 4)) % 4;
}

function buildAbrV6Fixture(options: { version?: number; subVersion?: 1 | 2 } = {}): ArrayBuffer {
  const version = options.version ?? 6;
  const subVersion = options.subVersion ?? 2;
  const uuid = 'a1b2c3d4-0001-4000-8000-000000000001';

  // --- samp section ---
  const sampleEntry = new ByteWriter();
  sampleEntry.pascalString(uuid);
  // Before the bounds: a short rectangle and an unknown short in 6.1, 264 unknown bytes later on.
  if (subVersion === 2) sampleEntry.zeros(264);
  else sampleEntry.i16(0).i16(0).i16(12).i16(12).i16(0);
  sampleEntry
    .i32(0).i32(0).i32(12).i32(12) // 12x12 sampled tip
    .u16(8)
    .u8(1) // RLE
    .bytes(
      buildSampledTipPayload(12, 12, 8, 1, (x, y) => {
        const dx = x - 5.5;
        const dy = y - 5.5;
        return dx * dx + dy * dy <= 20 ? 255 : 0;
      })
    );
  const sampleBytes = sampleEntry.toBytes();
  const sampSection = new ByteWriter();
  sampSection.u32(sampleBytes.length).bytes(sampleBytes).zeros(pad4(sampleBytes.length));
  const sampBytes = sampSection.toBytes();

  // --- desc section ---
  const preset1 = new ByteWriter();
  let p1Count = 0;
  writeText(preset1, 'Nm  ', '$$$/Brushes/Test/Painterly=Painterly Scatter Wet');
  p1Count++;
  writeObjc(preset1, 'Brsh', 'sampledBrush', (b) => {
    let n = 0;
    writeUntF(b, 'Dmtr', '#Pxl', 44);
    n++;
    writeUntF(b, 'Spcn', '#Prc', 18);
    n++;
    writeBool(b, 'Intr', true);
    n++;
    writeUntF(b, 'Angl', '#Ang', 30);
    n++;
    writeUntF(b, 'Rndn', '#Prc', 75);
    n++;
    writeBool(b, 'flipX', true);
    n++;
    writeBool(b, 'flipY', false);
    n++;
    writeText(b, 'sampledData', uuid);
    n++;
    return n;
  });
  p1Count++;
  // Shape dynamics: pen pressure size + min diameter 20% + size jitter 15%, angle jitter 40%, direction, random flipY
  writeBool(preset1, 'useTipDynamics', true);
  p1Count++;
  writeBool(preset1, 'flipY', true);
  p1Count++;
  writeUntF(preset1, 'minimumDiameter', '#Prc', 20);
  p1Count++;
  writeUntF(preset1, 'minimumRoundness', '#Prc', 30);
  p1Count++;
  writeDynamicsObjc(preset1, 'szVr', { bVTy: 2, jitter: 15 });
  p1Count++;
  writeDynamicsObjc(preset1, 'angleDynamics', { bVTy: 6, jitter: 40 });
  p1Count++;
  writeDynamicsObjc(preset1, 'roundnessDynamics', { bVTy: 2, jitter: 25 });
  p1Count++;
  // Scattering
  writeBool(preset1, 'useScatter', true);
  p1Count++;
  writeBool(preset1, 'bothAxes', true);
  p1Count++;
  writeDynamicsObjc(preset1, 'scatterDynamics', { bVTy: 0, jitter: 120 });
  p1Count++;
  writeDynamicsObjc(preset1, 'countDynamics', { bVTy: 0, jitter: 0 });
  p1Count++;
  writeLong(preset1, 'Cnt ', 3);
  p1Count++;
  // Transfer (pen pressure opacity + flow)
  writeBool(preset1, 'usePaintDynamics', true);
  p1Count++;
  writeDynamicsObjc(preset1, 'opVr', { bVTy: 2, jitter: 10 });
  p1Count++;
  writeDynamicsObjc(preset1, 'prVr', { bVTy: 2, jitter: 5 });
  p1Count++;
  for (const key of ['wtVr', 'mxVr', 'clVr']) {
    writeDynamicsObjc(preset1, key, { bVTy: 0, jitter: 0 });
    p1Count++;
  }
  writeObjc(preset1, 'toolOptions', 'PbTl', (t) => {
    writeLong(t, 'Opct', 85);
    writeLong(t, 'flow', 60);
    writeBool(t, 'smoothing', true);
    writeLong(t, 'smoothingValue', 51); // 20%
    return 4;
  });
  p1Count++;
  // Wet edges
  writeBool(preset1, 'Wtdg', true);
  p1Count++;
  // Unsupported Photoshop features -> must appear in per-brush importWarnings!
  writeObjc(preset1, 'dualBrush', 'dualBrush', (db) => {
    writeBool(db, 'useDualBrush', true);
    writeObjc(db, 'Brsh', 'computedBrush', (b) => {
      writeUntF(b, 'Dmtr', '#Pxl', 9);
      return 1;
    });
    db.key('BlnM').ascii('enum').key('BlnM').key('Mltp');
    writeDynamicsObjc(db, 'countDynamics', { bVTy: 0, jitter: 0 });
    writeDynamicsObjc(db, 'scatterDynamics', { bVTy: 0, jitter: 0 });
    return 5;
  });
  p1Count++;
  writeBool(preset1, 'useTexture', true);
  p1Count++;
  writeBool(preset1, 'useColorDynamics', true);
  p1Count++;
  writeBool(preset1, 'Nose', true);
  p1Count++;

  const descSection = new ByteWriter();
  descSection
    .u32(16) // descriptor version
    .utf16StringWithNull('') // root class name
    .key('null')
    .u32(1) // 1 key: Brsh list
    .key('Brsh')
    .ascii('VlLs')
    .u32(1) // 1 preset
    .ascii('Objc')
    .utf16StringWithNull('')
    .key('brushPreset')
    .u32(p1Count)
    .bytes(preset1.toBytes());
  const descBytes = descSection.toBytes();

  const file = new ByteWriter();
  file.u16(version).u16(subVersion);
  // samp 8BIM
  file.ascii('8BIM').ascii('samp').u32(sampBytes.length).bytes(sampBytes).zeros(pad4(sampBytes.length));
  // desc 8BIM
  file.ascii('8BIM').ascii('desc').u32(descBytes.length).bytes(descBytes).zeros(pad4(descBytes.length));
  return file.toArrayBuffer();
}

describe('abrParser (Photoshop .abr clean-room parser)', () => {
  it('parses ABR v1 computed and sampled (8-bit raw + PackBits RLE) brushes', () => {
    const res = parseAbrFile(buildAbrV1Fixture(), 'ClassicV1.abr');
    expect(res.version).toBe(1);
    expect(res.brushes).toHaveLength(3);

    // Brush 1: computed
    expect(res.brushes[0].badge).toBe('ABR');
    expect(res.brushes[0].size).toBe(48);
    expect(res.brushes[0].spacing).toBeCloseTo(0.35, 2);
    expect(res.brushes[0].thickness).toBeCloseTo(0.6, 2);
    expect(res.brushes[0].angle).toBe(-25);
    expect(res.brushes[0].hardness).toBeCloseTo(0.8, 2);
    expect(res.brushes[0].tipDataUrl).toBeUndefined();

    // Brush 2: sampled raw 8x8
    expect(res.brushes[1].tipDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(res.brushes[1].tipWidth).toBe(8);
    expect(res.brushes[1].tipHeight).toBe(8);
    expect(res.brushes[1].spacing).toBeCloseTo(0.2, 2);

    // Brush 3: sampled RLE 10x10
    expect(res.brushes[2].tipDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(res.brushes[2].tipWidth).toBe(10);
    expect(res.brushes[2].tipHeight).toBe(10);
    expect(res.brushes[2].spacing).toBeCloseTo(0.15, 2);
  });

  it('parses ABR v2 brushes including UTF-16BE names and 16-bit RLE sampled tips', () => {
    const res = parseAbrFile(buildAbrV2Fixture(), 'LegacyV2.abr');
    expect(res.version).toBe(2);
    expect(res.brushes).toHaveLength(2);

    expect(res.brushes[0].name).toBe('Soft Ink V2');
    expect(res.brushes[0].size).toBe(32);
    expect(res.brushes[0].angle).toBe(15);
    expect(res.brushes[0].hardness).toBeCloseTo(0.45, 2);

    expect(res.brushes[1].name).toBe('Chalk 16-Bit');
    expect(res.brushes[1].tipDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(res.brushes[1].tipWidth).toBe(8);
    expect(res.brushes[1].tipHeight).toBe(6);
  });

  it('parses ABR v6 (subversion 1 & 2) and v10 with full settings mapping and per-brush unsupported warnings', () => {
    for (const [version, subVersion] of [
      [6, 1],
      [6, 2],
      [10, 2],
    ] as const) {
      const res = parseAbrFile(buildAbrV6Fixture({ version, subVersion }), `PackV${version}.abr`);
      expect(res.version).toBe(version);
      expect(res.brushes).toHaveLength(1);

      const b = res.brushes[0];
      expect(b.name).toBe('Painterly Scatter Wet');
      expect(b.badge).toBe('ABR');
      expect(b.tipDataUrl).toMatch(/^data:image\/png;base64,/);
      expect(b.tipWidth).toBe(12);
      expect(b.tipHeight).toBe(12);
      expect(b.size).toBe(44);
      expect(b.spacing).toBeCloseTo(0.18, 2);
      expect(b.angle).toBe(-30); // Photoshop turns anticlockwise
      expect(b.thickness).toBeCloseTo(0.75, 2);
      // Static flipX is baked into the sampled tip pixels (valid CspTipFlipMode is none|random|alternate),
      // while random flipY from shape dynamics maps to flipV = 'random'.
      expect(b.flipH).toBeUndefined();
      expect(b.flipV).toBe('random');
      // Shape dynamics + pen pressure size
      expect(b.usePressure).toBe(true);
      expect(b.minSizeFactor).toBeCloseTo(0.2, 2);
      expect(b.sizeSensor).toEqual({ usePressure: true, pressureMin: 0.2 });
      expect(b.dynamics?.sizeJitter).toBeCloseTo(0.15, 2); // jitter once, not in the sensor too
      expect(b.dynamics?.angleJitter).toBeCloseTo(0.4, 2);
      expect(b.angleDynamics).toBe('direction');
      expect(b.dynamics?.roundnessJitter).toBeCloseTo(0.25, 2);
      expect(b.thicknessSensor).toEqual({ usePressure: true, pressureMin: 0.3 });
      expect(b.stabilization).toBe(10); // 20% of a stabilizer that goes to 50
      // Scatter
      expect(b.dynamics?.scatter).toBeCloseTo(1.2, 2);
      expect(b.dynamics?.scatterBothAxes).toBe(true);
      expect(b.dynamics?.count).toBe(3);
      // Transfer: pen pressure opacity & flow
      expect(b.opacity).toBeCloseTo(0.85, 2);
      expect(b.flow).toBeCloseTo(0.6, 2);
      expect(b.opacitySensor?.usePressure).toBe(true);
      expect(b.densitySensor).toEqual({ usePressure: true, pressureMin: 0 });
      // Wet edges
      expect(b.wetEdge).toBeGreaterThan(0.2);

      // Per-brush warnings for unsupported Photoshop features
      const warningsText = (b.importWarnings ?? []).join(' | ').toLowerCase();
      expect(warningsText).toContain('dual brush');
      expect(warningsText).toContain('texture');
      expect(warningsText).toContain('color dynamics');
      expect(warningsText).toContain('noise');
    }
  });

  it('agrees with an independent reader about the same file', () => {
    for (const subVersion of [1, 2] as const) {
      const file = buildAbrV6Fixture({ version: 6, subVersion });
      const other = readAbr(new Uint8Array(file));
      const sample = other.samples[0];
      const theirs = other.brushes[0];
      const ours = parseAbrFile(file, 'Pack.abr').brushes[0];

      expect([ours.tipWidth, ours.tipHeight]).toEqual([sample.bounds.w, sample.bounds.h]);
      expect(ours.size).toBe(theirs.shape.size);
      expect(ours.angle).toBe(-theirs.shape.angle);
      expect(theirs.shapeDynamics?.sizeDynamics.control).toBe('pen pressure');
      expect(ours.minSizeFactor).toBeCloseTo(theirs.shapeDynamics!.minimumDiameter);
      expect(ours.thicknessSensor?.pressureMin).toBeCloseTo(theirs.shapeDynamics!.minimumRoundness);
      expect(ours.angleDynamics).toBe(theirs.shapeDynamics!.angleDynamics.control);
      expect(ours.dynamics?.scatter).toBeCloseTo(theirs.scatter!.scatterDynamics.jitter);
      expect(ours.dynamics?.count).toBe(theirs.scatter!.count);
      expect(ours.opacity * 100).toBeCloseTo(theirs.toolOptions!.opacity);
      expect(ours.flow * 100).toBeCloseTo(theirs.toolOptions!.flow);
      expect(theirs.dualBrush).toBeDefined();
      expect(theirs.wetEdges).toBe(true);
    }
  });

  it('keeps the settings read before a broken one', () => {
    const file = new Uint8Array(buildAbrV6Fixture());
    const at = (text: string) =>
      file.findIndex((_, i) => [...text].every((c, k) => file[i + k] === c.charCodeAt(0)));
    // The list says three brushes; the second one starts with a type that does not exist.
    file[at('VlLs') + 7] = 3;
    const res = parseAbrFile(file.buffer, 'Broken.abr');
    expect(res.brushes.map((b) => b.name)).toEqual(['Painterly Scatter Wet']);
    expect(res.fileWarnings.join(' ')).toContain('Stopped after 1 brush settings');
  });

  it('reads every tip of a big pack at full slider size', () => {
    // 12 tips of 2500 px: far over the 64 MB that once stopped this after two.
    const row = packBitsRow(new Uint8Array(2500).fill(200));
    const tip = new ByteWriter().u32(0).u16(25).u8(1).zeros(8).i32(0).i32(0).i32(2500).i32(2500).u16(8).u8(1);
    for (let y = 0; y < 2500; y++) tip.u16(row.length);
    for (let y = 0; y < 2500; y++) tip.bytes(row);
    const entry = tip.toBytes();
    const file = new ByteWriter().u16(1).u16(12);
    for (let i = 0; i < 12; i++) file.u16(2).u32(entry.length).bytes(entry);
    const res = parseAbrFile(file.toArrayBuffer(), 'Big.abr');
    expect(res.fileWarnings).toEqual([]);
    expect(res.brushes).toHaveLength(12);
    expect(res.brushes[0].tipWidth).toBe(1024);
    expect(res.brushes[0].size).toBe(1000);
  });

  it('recovers valid brushes from a truncated file instead of losing everything or hanging', () => {
    const full = new Uint8Array(buildAbrV1Fixture());
    // Truncate midway through the 3rd brush so brushes 1 & 2 are intact and brush 3 is cut off
    const truncated = full.slice(0, full.length - 12);
    const res = parseAbrFile(
      truncated.buffer.slice(truncated.byteOffset, truncated.byteOffset + truncated.byteLength),
      'HalfBroken.abr'
    );
    expect(res.brushes.length).toBeGreaterThanOrEqual(2);
    expect(res.fileWarnings.length).toBeGreaterThan(0);
  });

  it('rejects or safely caps lying lengths, oversized dimensions, excessive tip counts, and decoded byte budget', () => {
    // 1. Lying 8BIM section length (claims 0x7FFFFFFF bytes in a 40-byte file)
    const lyingSection = new ByteWriter();
    lyingSection.u16(6).u16(2).ascii('8BIM').ascii('samp').u32(0x7fffffff).zeros(16);
    expect(() => parseAbrFile(lyingSection.toArrayBuffer(), 'LyingSection.abr')).toThrow();

    // 2. Lying v1 brush entry size (first brush valid, second claims 0x7FFFFFFF bytes)
    const lyingV1 = new ByteWriter();
    lyingV1.u16(1).u16(2);
    const comp = new ByteWriter().u32(0).u16(25).u16(20).u16(100).i16(0).u16(100).toBytes();
    lyingV1.u16(1).u32(comp.length).bytes(comp);
    lyingV1.u16(2).u32(0x7fffffff).zeros(12);
    const recovered = parseAbrFile(lyingV1.toArrayBuffer(), 'LyingEntry.abr');
    expect(recovered.brushes).toHaveLength(1);
    expect(recovered.fileWarnings.length).toBeGreaterThan(0);

    // 3. Oversized tip dimension (> MAX_ABR_TIP_DIM = 5000) — must NOT allocate!
    const hugeDim = new ByteWriter();
    hugeDim.u16(1).u16(2);
    hugeDim.u16(1).u32(comp.length).bytes(comp);
    const badSample = new ByteWriter()
      .u32(0)
      .u16(20)
      .u8(1)
      .i16(0).i16(0).i16(10).i16(10)
      .i32(0).i32(0).i32(MAX_ABR_TIP_DIM + 100).i32(MAX_ABR_TIP_DIM + 100)
      .u16(8)
      .u8(0)
      .zeros(16)
      .toBytes();
    hugeDim.u16(2).u32(badSample.length).bytes(badSample);
    const dimRes = parseAbrFile(hugeDim.toArrayBuffer(), 'HugeDim.abr');
    expect(dimRes.brushes).toHaveLength(1);
    expect(dimRes.fileWarnings.join(' ').toLowerCase()).toContain('dimension');

    // 4. Excessive tip count (> MAX_ABR_TIPS = 1000) — capped cleanly
    const many = new ByteWriter();
    many.u16(1).u16(MAX_ABR_TIPS + 50);
    for (let i = 0; i < MAX_ABR_TIPS + 50; i++) {
      many.u16(1).u32(comp.length).bytes(comp);
    }
    const manyRes = parseAbrFile(many.toArrayBuffer(), 'TooMany.abr');
    expect(manyRes.brushes).toHaveLength(MAX_ABR_TIPS);
    expect(manyRes.fileWarnings.join(' ').toLowerCase()).toContain('limit');

    // 5. Lying RLE row length (row claims 65000 bytes in a tiny buffer) -> never loops or OOMs
    const badRle = new ByteWriter();
    badRle.u16(1).u16(2);
    badRle.u16(1).u32(comp.length).bytes(comp);
    const rleEntry = new ByteWriter()
      .u32(0)
      .u16(20)
      .u8(1)
      .i16(0).i16(0).i16(4).i16(4)
      .i32(0).i32(0).i32(4).i32(4)
      .u16(8)
      .u8(1)
      .u16(65000).u16(65000).u16(65000).u16(65000)
      .bytes([0x80, 0x80, 0x00])
      .toBytes();
    badRle.u16(2).u32(rleEntry.length).bytes(rleEntry);
    const rleRes = parseAbrFile(badRle.toArrayBuffer(), 'BadRle.abr');
    expect(rleRes.brushes).toHaveLength(1);
    expect(rleRes.fileWarnings.length).toBeGreaterThan(0);

    // 6. Work limit for the whole file: 2000 × 2000 tips are tiny in PackBits and 4 MB each once
    // decoded, so a 16 MB limit lets four through and says why it stopped.
    const hugeRow = packBitsRow(new Uint8Array(2000).fill(200));
    const rle2000 = new ByteWriter();
    for (let y = 0; y < 2000; y++) rle2000.u16(hugeRow.length);
    for (let y = 0; y < 2000; y++) rle2000.bytes(hugeRow);
    const rle2000Bytes = rle2000.toBytes();
    const bigEntry = new ByteWriter()
      .u32(0)
      .u16(25)
      .u8(1)
      .i16(0).i16(0).i16(2000).i16(2000)
      .i32(0).i32(0).i32(2000).i32(2000)
      .u16(8)
      .u8(1)
      .bytes(rle2000Bytes)
      .toBytes();
    const budgetFile = new ByteWriter();
    budgetFile.u16(1).u16(6);
    for (let i = 0; i < 6; i++) {
      budgetFile.u16(2).u32(bigEntry.length).bytes(bigEntry);
    }
    const budgetRes = parseAbrFile(budgetFile.toArrayBuffer(), 'BudgetCap.abr', 16_000_000);
    expect(budgetRes.brushes).toHaveLength(4);
    expect(budgetRes.fileWarnings.join(' ').toLowerCase()).toContain('decoded pixel limit');

    // 7. Exported constants match spec
    expect(MAX_ABR_TIPS).toBe(1000);
    expect(MAX_ABR_TIP_DIM).toBe(5000);
    expect(MAX_ABR_DECODED_BYTES).toBe(1024 * 1024 * 1024);
  });
});

describe('ABR import integration (file detection, new group, existing presets untouched)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('recognizes .abr alongside .inkb and .sut in isSupportedBrushFileName', () => {
    expect(isSupportedBrushFileName('Watercolors.abr')).toBe(true);
    expect(isSupportedBrushFileName('PACK.ABR')).toBe(true);
    expect(isSupportedBrushFileName('Ink.inkb')).toBe(true);
    expect(isSupportedBrushFileName('Pen.sut')).toBe(true);
    expect(isSupportedBrushFileName('photo.png')).toBe(false);
  });

  it('creates a new group named after the .abr file and never replaces existing custom brushes', async () => {
    const brushStorage = await import('../brushStorage');
    const existingBrush = {
      id: 'existing-brush-1',
      name: 'Painterly Scatter Wet', // SAME name as the brush in buildAbrV6Fixture!
      size: 12,
      minSizeFactor: 0.1,
      opacity: 1,
      flow: 1,
      spacing: 0.1,
      hardness: 1,
      thickness: 1,
      angle: 0,
      usePressure: true,
      smoothing: true,
      stabilization: 0,
      importedAt: 1,
    };

    const savedBrushes: Array<{ id: string; name: string }> = [existingBrush];
    const deleteSpy = vi.spyOn(brushStorage, 'deleteCustomBrush').mockResolvedValue(undefined);
    vi.spyOn(brushStorage, 'loadCustomBrushes').mockImplementation(async () => [...savedBrushes] as any);
    vi.spyOn(brushStorage, 'saveCustomBrush').mockImplementation(async (b) => {
      savedBrushes.push(b);
    });

    const bytes = new Uint8Array(buildAbrV6Fixture());
    const file = {
      name: 'Studio Oils.abr',
      arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    } as unknown as File;

    const groupsBefore = useSubToolGroupStore.getState().groups.length;
    const imported = await importBrushPackFile(file);

    expect(imported.brushes).toHaveLength(1);
    expect(imported.groupName).toBe('Studio Oils');
    expect(imported.groupId).toBeTruthy();

    // Existing brush with the SAME name was NEVER deleted or overwritten!
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(savedBrushes).toHaveLength(2);
    expect(savedBrushes[0].id).toBe('existing-brush-1');
    expect(savedBrushes[1].id).not.toBe('existing-brush-1');

    // New group named after the file exists and contains the imported brush ID
    const groupsAfter = useSubToolGroupStore.getState().groups;
    expect(groupsAfter.length).toBe(groupsBefore + 1);
    const created = groupsAfter.find((g) => g.id === imported.groupId);
    expect(created?.name).toBe('Studio Oils');
    expect(created?.brushIds).toEqual([imported.brushes[0].id]);
  });
});
