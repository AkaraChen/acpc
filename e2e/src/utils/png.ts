import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.allocUnsafe(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.allocUnsafe(4);
  crcBuf.writeUInt32BE(crc32(body) >>> 0, 0);
  return Buffer.concat([lenBuf, body, crcBuf]);
}

/**
 * Generates a valid RGB PNG buffer of the given dimensions.
 * Uses precomputed stripe scanlines so large images (e.g. 3000x1500) generate in ~50ms.
 */
export function createPngBuffer(width: number, height: number): Buffer {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const rowStride = 1 + width * 3;
  const bandRows: Buffer[] = [];
  for (let band = 0; band < 4; band++) {
    const row = Buffer.allocUnsafe(rowStride);
    row[0] = 0; // filter type None
    for (let x = 0; x < width; x++) {
      const tile = ((Math.floor(x / 64) + band) % 4);
      const offset = 1 + x * 3;
      if (tile === 0) {
        row[offset] = 34;
        row[offset + 1] = 197;
        row[offset + 2] = 94;
      } else if (tile === 1) {
        row[offset] = 59;
        row[offset + 1] = 130;
        row[offset + 2] = 246;
      } else if (tile === 2) {
        row[offset] = 234;
        row[offset + 1] = 179;
        row[offset + 2] = 8;
      } else {
        row[offset] = 239;
        row[offset + 1] = 68;
        row[offset + 2] = 68;
      }
    }
    bandRows.push(row);
  }

  const raw = Buffer.allocUnsafe(rowStride * height);
  for (let y = 0; y < height; y++) {
    const band = Math.floor(y / 64) % 4;
    bandRows[band].copy(raw, y * rowStride);
  }

  const compressed = deflateSync(raw, { level: 1 });

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function readPngDimensions(buf: Buffer): { width: number; height: number } {
  if (buf.length < 24) {
    throw new Error(`Invalid PNG buffer length: ${buf.length}`);
  }
  const sig = buf.subarray(0, 8);
  const expected = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (!sig.equals(expected)) {
    throw new Error("Buffer does not start with PNG signature");
  }
  const ihdrType = buf.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR") {
    throw new Error(`Expected IHDR chunk, got ${ihdrType}`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

export function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}
