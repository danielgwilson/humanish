// The JPEG a desktop frame goes to Claude as. The Messages API keeps no conversation, so every
// request carries each screenshot since the last compaction, and on photo-heavy pages PNG frames
// brought a request near the 32 MB limit before the server compacted at 60,000 tokens. Anthropic's
// computer-use reference sends JPEG at quality 75, the value its desktop app's encoder uses. The
// run bundle keeps the lossless frame; only the model's copy is lossy.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import encode, { init } from "@jsquash/jpeg/encode.js";
import { PNG } from "pngjs";

/**
 * Quality 75 with baseline coding and the standard quantization tables, as libjpeg writes it:
 * mozjpeg's progressive default took about twice as long for 12% fewer bytes. Chroma stays
 * subsampled 4:2:0, as in the reference.
 */
const OPTIONS = { quality: 75, progressive: false, quant_table: 0 } as const;

// Node defines WebAssembly; the ES2023 library this build types against does not.
declare const WebAssembly: { compile(bytes: Uint8Array): Promise<object> };

let ready: Promise<void> | undefined;

/** Loads the encoder from the package's own wasm file: the codec's default fetches it by URL. */
function readyEncoder(): Promise<void> {
  ready ??= readFile(
    createRequire(import.meta.url).resolve("@jsquash/jpeg/codec/enc/mozjpeg_enc.wasm"),
  )
    .then((wasm) => WebAssembly.compile(wasm))
    .then((module) => init(module));
  return ready;
}

/** Whether `bytes` begins with a JPEG `SOI` marker. */
export function isJpegBuffer(bytes: Buffer | undefined): bytes is Buffer {
  return bytes !== undefined && bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

/** Whether `bytes` begins with the 8-byte PNG signature. */
export function isPngBuffer(bytes: Buffer | undefined): bytes is Buffer {
  return (
    bytes !== undefined &&
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/** A JPEG's width and height from its `SOF` marker, or undefined when unreadable. */
export function jpegSize(bytes: Buffer | undefined): { width: number; height: number } | undefined {
  if (!isJpegBuffer(bytes)) return undefined;
  let offset = 2;
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.length) return undefined;
    const marker = bytes[offset]!;
    offset += 1;
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > bytes.length) return undefined;
    const segLen = bytes.readUInt16BE(offset);
    if (segLen < 2 || offset + segLen > bytes.length) return undefined;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (offset + 7 > bytes.length) return undefined;
      const height = bytes.readUInt16BE(offset + 3);
      const width = bytes.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : undefined;
    }
    offset += segLen;
  }
  return undefined;
}

/** The JPEG of a PNG frame, at the frame's own size. */
export async function screenJpeg(png: Buffer): Promise<Buffer> {
  await readyEncoder();
  const image = PNG.sync.read(png);
  // A copy, typed over a plain ArrayBuffer as the DOM ImageData the observer build checks against.
  const data = new Uint8ClampedArray(image.data);
  const jpeg = await encode(
    { data, width: image.width, height: image.height, colorSpace: "srgb" },
    OPTIONS,
  );
  return Buffer.from(jpeg);
}
