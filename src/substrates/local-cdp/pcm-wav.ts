// Wall-clock aligned 16-bit mono PCM audio recorder and RIFF/WAVE builder for spoken think-aloud sessions.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

/** Finalized WAV file summary produced by `SyncPcmRecorder.finalizeWav`. */
export interface WavSummary {
  readonly path: string;
  readonly durationSec: number;
  readonly speechDurationSec: number;
  readonly totalBytes: number;
}

/**
 * Wall-clock aligned mono 16-bit PCM recorder. Pads exact silence gaps between spoken
 * utterances so the finalized WAV aligns cleanly with the browser video timeline.
 */
export class SyncPcmRecorder {
  readonly sampleRate: number;
  private startMs: number;
  private readonly chunks: Buffer[] = [];
  private cursorSamples = 0;
  private speechBytes = 0;

  constructor(sampleRate = 24_000, startMs = Date.now()) {
    if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
      throw new RangeError("sampleRate must be a positive integer.");
    }
    this.sampleRate = sampleRate;
    this.startMs = startMs;
  }

  resetStart(startMs = Date.now()): void {
    this.startMs = startMs;
  }

  appendPcm(buf: Buffer, nowMs = Date.now()): void {
    if (buf.length === 0) return;
    const clean = buf.length % 2 === 0 ? buf : buf.subarray(0, buf.length - 1);
    if (clean.length === 0) return;
    const elapsedSec = Math.max(0, (nowMs - this.startMs) / 1000);
    const targetSample = Math.floor(elapsedSec * this.sampleRate);
    if (targetSample > this.cursorSamples + Math.floor(this.sampleRate * 0.12)) {
      const gapSamples = targetSample - this.cursorSamples;
      this.chunks.push(Buffer.alloc(gapSamples * 2));
      this.cursorSamples += gapSamples;
    }
    this.chunks.push(Buffer.from(clean));
    this.cursorSamples += clean.length / 2;
    this.speechBytes += clean.length;
  }

  finalizeWav(outPath: string, totalWallMs = Date.now() - this.startMs): WavSummary {
    const clampedWallMs = Number.isFinite(totalWallMs) ? Math.max(1_000, totalWallMs) : 1_000;
    const targetTotalSamples = Math.max(
      this.cursorSamples,
      Math.floor((clampedWallMs / 1000) * this.sampleRate),
    );
    if (targetTotalSamples > this.cursorSamples) {
      this.chunks.push(Buffer.alloc((targetTotalSamples - this.cursorSamples) * 2));
      this.cursorSamples = targetTotalSamples;
    }
    const pcm = Buffer.concat(this.chunks);
    const wav = buildWavBuffer(pcm, this.sampleRate, 1, 16);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, wav);
    return {
      path: outPath,
      durationSec: Number((this.cursorSamples / this.sampleRate).toFixed(2)),
      speechDurationSec: Number((this.speechBytes / 2 / this.sampleRate).toFixed(2)),
      totalBytes: wav.length,
    };
  }
}

export function buildWavBuffer(
  pcmBuf: Buffer,
  sampleRate = 24_000,
  channels = 1,
  bitsPerSample = 16,
): Buffer {
  const byteRate = (sampleRate * channels * bitsPerSample) / 8;
  const blockAlign = (channels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBuf.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBuf.length, 40);
  return Buffer.concat([header, pcmBuf]);
}
