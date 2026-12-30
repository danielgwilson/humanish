// Perceptual 32x18 luma-grid idle-frame diff-gate and post-action JPEG deduplicator for
// Google Gemini Live (`gemini-live-1`) sessions. Prevents blind 1 frames-per-second idle
// duplicates and double-sending identical post-action JPEGs in both `realtimeInput` and
// `FunctionResponse.parts`.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";

import decode, { init as initDecoder } from "@jsquash/jpeg/decode.js";

import { isJpegBuffer } from "./screen-jpeg.js";

/** Minimum idle heartbeat interval when explicitly enabled: keeps unchanged idle screens at or below 0.33 frames per second. */
const MIN_IDLE_HEARTBEAT_MS = 3_000;
/** Default disables unchanged-screen heartbeats (`0`) so identical `realtimeInput` frames never invalidate Gemini Live's implicit prefix cache. */
export const DEFAULT_IDLE_HEARTBEAT_MS = 0;
const MIN_ACTIVE_FRAME_INTERVAL_MS = 920;

const DIFF_GRID_COLS = 32;
const DIFF_GRID_ROWS = 18;
const DEFAULT_BLOCK_DIFF_TOLERANCE = 10;
const DEFAULT_MIN_CHANGED_BLOCKS = 2;

// Node defines WebAssembly; the ES2023 library this build types against does not.
declare const WebAssembly: { compile(bytes: Uint8Array): Promise<object> };

let decoderReady: Promise<void> | undefined;

function readyJpegDecoder(): Promise<void> {
  decoderReady ??= readFile(
    createRequire(import.meta.url).resolve("@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm"),
  )
    .then((wasm) => WebAssembly.compile(wasm))
    .then((module) => initDecoder(module));
  return decoderReady;
}

export interface FrameDiffGateOptions {
  /** Minimum interval in ms between heartbeat sends on an unchanged idle screen (clamped >= 3000 ms when positive). */
  readonly idleHeartbeatMs?: number;
  /** Minimum interval in ms between two consecutive realtime video frames. */
  readonly minActiveIntervalMs?: number;
  /** Per-block grayscale luminance delta (0..255) that marks a block as changed. */
  readonly blockDiffTolerance?: number;
  /** Minimum changed blocks (out of 576) required to treat a frame as visually changed. */
  readonly minChangedBlocks?: number;
  /** Injectable JPEG-to-luma-grid decoder for deterministic offline tests. */
  readonly decodeGridFn?: (bytes: Buffer) => Promise<Uint8Array | null>;
}

type IdleFrameDecision =
  | {
      readonly send: true;
      readonly reason: "initial" | "changed" | "heartbeat";
      readonly changedBlocks: number;
      /** Commit the sent frame to diff-gate state; already applied when `autoCommit` is true. */
      readonly commit: () => void;
    }
  | {
      readonly send: false;
      readonly reason: "throttled" | "zoom_hold" | "diff_gate";
      readonly changedBlocks: number;
    };

export interface FrameDiffGateMetrics {
  readonly framesSent: number;
  readonly realtimeFramesSent: number;
  readonly toolResponseFramesSent: number;
  readonly framesSkippedDiffGate: number;
  readonly framesSuppressedDuplicate: number;
  readonly heartbeatsSent: number;
}

/** Downsample a decoded RGBA buffer into a deterministic 32x18 grayscale mean-luma grid. */
export function rgbaToLumaGrid(
  data: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  const grid = new Uint8Array(DIFF_GRID_COLS * DIFF_GRID_ROWS);
  if (width <= 0 || height <= 0) return grid;
  const xRatio = width / DIFF_GRID_COLS;
  const yRatio = height / DIFF_GRID_ROWS;
  for (let row = 0; row < DIFF_GRID_ROWS; row += 1) {
    const y0 = Math.floor(row * yRatio);
    const y1 = Math.min(height, Math.max(y0 + 1, Math.floor((row + 1) * yRatio)));
    for (let col = 0; col < DIFF_GRID_COLS; col += 1) {
      const x0 = Math.floor(col * xRatio);
      const x1 = Math.min(width, Math.max(x0 + 1, Math.floor((col + 1) * xRatio)));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        for (let x = x0; x < x1; x += 1) {
          const offset = (y * width + x) * 4;
          const r = data[offset] ?? 0;
          const g = data[offset + 1] ?? 0;
          const b = data[offset + 2] ?? 0;
          sum += (r * 77 + g * 150 + b * 29) >> 8;
          count += 1;
        }
      }
      grid[row * DIFF_GRID_COLS + col] = count > 0 ? Math.round(sum / count) : 0;
    }
  }
  return grid;
}

/** Decode JPEG bytes into a 32x18 luma grid, or null when the bytes are not a valid JPEG. */
export async function decodeJpegToLumaGrid(bytes: Buffer): Promise<Uint8Array | null> {
  if (!isJpegBuffer(bytes)) return null;
  try {
    await readyJpegDecoder();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const decoded = await decode(copy.buffer);
    if (!decoded || decoded.width <= 0 || decoded.height <= 0) return null;
    return rgbaToLumaGrid(decoded.data, decoded.width, decoded.height);
  } catch {
    return null;
  }
}

/** Count blocks whose mean grayscale luminance differs by more than `tolerance`. */
export function countChangedBlocks(
  previous: Uint8Array,
  current: Uint8Array,
  tolerance: number,
): number {
  const len = Math.min(previous.length, current.length);
  let changed = 0;
  for (let i = 0; i < len; i += 1) {
    if (Math.abs(previous[i]! - current[i]!) > tolerance) changed += 1;
  }
  return changed;
}

function sha256Base64(b64: string): string {
  return createHash("sha256").update(b64).digest("hex");
}

/**
 * Perceptual/pixel diff-gate and post-action deduplicator for Gemini Live video frames.
 * Eliminates the 12.5% implicit-cache cliff caused by blind 1 frames-per-second duplicates and
 * double-sending identical post-action frames in both `realtimeInput` and `FunctionResponse.parts`.
 */
export class FrameDiffGate {
  private readonly idleHeartbeatMs: number;
  private readonly minActiveIntervalMs: number;
  private readonly blockDiffTolerance: number;
  private readonly minChangedBlocks: number;
  private readonly decodeGridFn: (bytes: Buffer) => Promise<Uint8Array | null>;

  private lastSentHash: string | null = null;
  private lastSentGrid: Uint8Array | null = null;
  private lastSentAtMs = 0;
  private holdZoomUntilMs = 0;

  private framesSent = 0;
  private realtimeFramesSent = 0;
  private toolResponseFramesSent = 0;
  private framesSkippedDiffGate = 0;
  private framesSuppressedDuplicate = 0;
  private heartbeatsSent = 0;
  private decodeFailuresCount = 0;

  get decodeFailures(): number {
    return this.decodeFailuresCount;
  }

  constructor(options: FrameDiffGateOptions = {}) {
    const requestedHeartbeat = options.idleHeartbeatMs ?? DEFAULT_IDLE_HEARTBEAT_MS;
    this.idleHeartbeatMs =
      requestedHeartbeat > 0 ? Math.max(MIN_IDLE_HEARTBEAT_MS, requestedHeartbeat) : 0;
    this.minActiveIntervalMs = Math.max(
      250,
      options.minActiveIntervalMs ?? MIN_ACTIVE_FRAME_INTERVAL_MS,
    );
    this.blockDiffTolerance = Math.max(
      1,
      options.blockDiffTolerance ?? DEFAULT_BLOCK_DIFF_TOLERANCE,
    );
    this.minChangedBlocks = Math.max(1, options.minChangedBlocks ?? DEFAULT_MIN_CHANGED_BLOCKS);
    this.decodeGridFn = options.decodeGridFn ?? decodeJpegToLumaGrid;
  }

  /** Record a frame sent directly over `realtimeInput.video` (for example Frame 0). */
  async recordDirectFrame(frameB64: string, nowMs: number): Promise<void> {
    const hash = sha256Base64(frameB64);
    const grid = await this.decodeGridFn(Buffer.from(frameB64, "base64"));
    this.lastSentHash = hash;
    this.lastSentGrid = grid;
    this.lastSentAtMs = nowMs;
    this.framesSent += 1;
    this.realtimeFramesSent += 1;
  }

  /**
   * Prepare the crisp post-action (or 2x zoom crop) frame sent inside `FunctionResponse.parts`
   * without committing diff-gate state until the caller confirms the message is transmitted.
   */
  async prepareToolResponseFrame(
    frameB64: string,
    nowMs: number,
    holdZoomMs = 0,
  ): Promise<{ readonly commit: () => void }> {
    const hash = sha256Base64(frameB64);
    const grid = await this.decodeGridFn(Buffer.from(frameB64, "base64"));
    let committed = false;
    return {
      commit: () => {
        if (committed) return;
        committed = true;
        if (grid === null) this.decodeFailuresCount += 1;
        this.lastSentHash = hash;
        this.lastSentGrid = grid;
        this.lastSentAtMs = nowMs;
        if (holdZoomMs > 0) {
          this.holdZoomUntilMs = Math.max(this.holdZoomUntilMs, nowMs + holdZoomMs);
        }
        this.framesSent += 1;
        this.toolResponseFramesSent += 1;
      },
    };
  }

  /**
   * Record the crisp post-action (or 2x zoom crop) frame sent inside `FunctionResponse.parts`.
   * Updating the gate here prevents the background loop from double-sending the identical frame
   * over `realtimeInput.video`.
   */
  async recordToolResponseFrame(frameB64: string, nowMs: number, holdZoomMs = 0): Promise<void> {
    const prepared = await this.prepareToolResponseFrame(frameB64, nowMs, holdZoomMs);
    prepared.commit();
  }

  /** Whether `frameB64` is byte-identical to the most recently transmitted frame. */
  isDuplicateOfLastSent(frameB64: string): boolean {
    if (this.lastSentHash === null) return false;
    return sha256Base64(frameB64) === this.lastSentHash;
  }

  /** Record that a duplicate realtime frame push was suppressed. */
  noteSuppressedDuplicate(): void {
    this.framesSuppressedDuplicate += 1;
  }

  /**
   * Decide whether an idle-tick candidate frame should be sent over `realtimeInput.video`.
   * Sends when visual block diff exceeds threshold, or when an explicit heartbeat (>= 3000 ms) elapsed.
   * Pass `autoCommit = false` when the caller must re-check transport state before calling `commit()`.
   */
  async evaluateIdleFrame(
    frameB64: string,
    nowMs: number,
    autoCommit = true,
  ): Promise<IdleFrameDecision> {
    if (nowMs < this.holdZoomUntilMs) {
      return { send: false, reason: "zoom_hold", changedBlocks: 0 };
    }
    if (this.lastSentAtMs > 0 && nowMs - this.lastSentAtMs < this.minActiveIntervalMs) {
      return { send: false, reason: "throttled", changedBlocks: 0 };
    }

    const hash = sha256Base64(frameB64);
    if (this.lastSentHash === null) {
      const grid = await this.decodeGridFn(Buffer.from(frameB64, "base64"));
      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        if (grid === null) this.decodeFailuresCount += 1;
        this.lastSentHash = hash;
        this.lastSentGrid = grid;
        this.lastSentAtMs = nowMs;
        this.framesSent += 1;
        this.realtimeFramesSent += 1;
      };
      if (autoCommit) commit();
      return {
        send: true,
        reason: "initial",
        changedBlocks: DIFF_GRID_COLS * DIFF_GRID_ROWS,
        commit,
      };
    }

    let changedBlocks = 0;
    let grid: Uint8Array | null = this.lastSentGrid;
    let decodeFailed = false;
    let visuallyChanged = false;

    if (hash !== this.lastSentHash) {
      grid = await this.decodeGridFn(Buffer.from(frameB64, "base64"));
      if (grid === null) decodeFailed = true;
      if (grid !== null && this.lastSentGrid !== null) {
        changedBlocks = countChangedBlocks(this.lastSentGrid, grid, this.blockDiffTolerance);
        visuallyChanged = changedBlocks >= this.minChangedBlocks;
      } else {
        // Non-JPEG fallback (e.g. synthetic test frames): distinct hashes count as changed.
        changedBlocks = this.minChangedBlocks;
        visuallyChanged = true;
      }
    }

    if (visuallyChanged) {
      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        if (decodeFailed) this.decodeFailuresCount += 1;
        this.lastSentHash = hash;
        this.lastSentGrid = grid;
        this.lastSentAtMs = nowMs;
        this.framesSent += 1;
        this.realtimeFramesSent += 1;
      };
      if (autoCommit) commit();
      return { send: true, reason: "changed", changedBlocks, commit };
    }

    if (this.idleHeartbeatMs > 0 && nowMs - this.lastSentAtMs >= this.idleHeartbeatMs) {
      let committed = false;
      const commit = () => {
        if (committed) return;
        committed = true;
        if (decodeFailed) this.decodeFailuresCount += 1;
        this.lastSentHash = hash;
        if (grid !== null) this.lastSentGrid = grid;
        this.lastSentAtMs = nowMs;
        this.framesSent += 1;
        this.realtimeFramesSent += 1;
        this.heartbeatsSent += 1;
      };
      if (autoCommit) commit();
      return { send: true, reason: "heartbeat", changedBlocks, commit };
    }

    this.framesSkippedDiffGate += 1;
    if (hash === this.lastSentHash) {
      this.framesSuppressedDuplicate += 1;
    }
    return { send: false, reason: "diff_gate", changedBlocks };
  }

  snapshot(): FrameDiffGateMetrics {
    return {
      framesSent: this.framesSent,
      realtimeFramesSent: this.realtimeFramesSent,
      toolResponseFramesSent: this.toolResponseFramesSent,
      framesSkippedDiffGate: this.framesSkippedDiffGate,
      framesSuppressedDuplicate: this.framesSuppressedDuplicate,
      heartbeatsSent: this.heartbeatsSent,
    };
  }
}
