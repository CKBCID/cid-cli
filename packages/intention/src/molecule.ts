/**
 * Minimal molecule codec matching serde_molecule table / FixVec rules used by CID.
 * Tables: total_size || offsets... || fields (RFC 0008).
 * FixVec of bytes: little-endian u32 length || bytes.
 */

export function u32Le(n: number): Uint8Array {
  const buf = new Uint8Array(4);
  const view = new DataView(buf.buffer);
  view.setUint32(0, n >>> 0, true);
  return buf;
}

export function readU32Le(data: Uint8Array, offset = 0): number {
  if (data.length < offset + 4) {
    throw new Error("molecule: truncated u32");
  }
  return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true);
}

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

/** Molecule table from already-serialized field bodies. */
export function assembleTable(parts: Uint8Array[]): Uint8Array {
  const headerLen = parts.length + 1;
  const header = new Array<number>(headerLen);
  let offset = headerLen * 4;
  for (let i = 1; i < headerLen; i += 1) {
    header[i] = offset;
    offset += parts[i - 1]!.length;
  }
  header[0] = offset;
  const headerBytes = concatBytes(...header.map((n) => u32Le(n)));
  return concatBytes(headerBytes, ...parts);
}

/** FixVec of bytes (molecule Bytes). */
export function assembleFixVecBytes(data: Uint8Array): Uint8Array {
  return concatBytes(u32Le(data.length), data);
}

export function disassembleTable(data: Uint8Array): Uint8Array[] {
  const totalSize = readU32Le(data, 0);
  if (data.length !== totalSize) {
    throw new Error(`molecule table length mismatch: got ${data.length}, header ${totalSize}`);
  }
  if (totalSize === 4) {
    return [];
  }
  if (totalSize < 8) {
    throw new Error("molecule table too short");
  }
  const firstOffset = readU32Le(data, 4);
  if (firstOffset % 4 !== 0 || firstOffset < 8 || totalSize < firstOffset) {
    throw new Error("molecule table invalid header");
  }
  const count = firstOffset / 4 - 1;
  const offsets: number[] = [firstOffset];
  for (let i = 1; i < count; i += 1) {
    offsets.push(readU32Le(data, 4 + i * 4));
  }
  const fields: Uint8Array[] = [];
  for (let i = 0; i < count; i += 1) {
    const start = offsets[i]!;
    const end = i + 1 < count ? offsets[i + 1]! : totalSize;
    if (start > end || end > data.length) {
      throw new Error("molecule table invalid field bounds");
    }
    fields.push(data.subarray(start, end));
  }
  return fields;
}

export function disassembleFixVecBytes(data: Uint8Array): Uint8Array {
  const len = readU32Le(data, 0);
  if (data.length !== 4 + len) {
    throw new Error(`molecule fixvec length mismatch: got ${data.length}, expected ${4 + len}`);
  }
  return data.subarray(4);
}

export function encodeByte(n: number): Uint8Array {
  return Uint8Array.of(n & 0xff);
}

export function encodeU32(n: number): Uint8Array {
  return u32Le(n);
}

export function encodeByte32(bytes: Uint8Array): Uint8Array {
  if (bytes.length !== 32) {
    throw new Error(`expected 32 bytes, got ${bytes.length}`);
  }
  return bytes;
}
