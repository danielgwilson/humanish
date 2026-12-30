import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command, CommanderError } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveAutomaticAnalysis } from "../../src/analysis/automatic-config.js";
import { createProgram } from "../../src/cli/program.js";
import { selectQuickBrain } from "../../src/cli/quick-brain.js";
import { resolveQuickRunMediaArtifacts } from "../../src/cli/quick-run-cache.js";
import {
  QUICK_RUN_SCHEMA,
  formatQuickRunHuman,
  type QuickRunResult,
} from "../../src/cli/quick-run-format.js";
import { setUserKey } from "../../src/keys/key-resolution.js";
import type { RunBundle } from "../../src/run/bundle.js";
import { runDryRun } from "../../src/run/dry-run.js";
import { missingFfmpegAudioHint } from "../../src/substrates/local-cdp/media.js";

const cleanup: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanup.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (cleanup.length > 0) {
    await rm(cleanup.pop()!, { recursive: true, force: true });
  }
});

async function runCli(
  args: string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let exitCode = 0;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const program = createProgram({
    writeOut: (text) => stdout.push(text),
    writeErr: (text) => stderr.push(text),
    setExitCode: (code) => {
      exitCode = code;
    },
  });
  const override = (command: Command): void => {
    command.exitOverride();
    command.commands.forEach(override);
  };
  override(program);
  try {
    await program.parseAsync(["node", "humanish", ...args], { from: "node" });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    exitCode = error.exitCode;
  }
  return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
}

describe("quick-run --voice selection and validation", () => {
  it("selects gemini-live-1 with --voice even when OPENAI_API_KEY is also set, and rejects missing key or conflicts", async () => {
    const cwd = await makeTempDir("humanish-voice-brain-");
    const bothKeys = await selectQuickBrain({
      cwd,
      env: {
        OPENAI_API_KEY: "synthetic-openai",
        GEMINI_API_KEY: "synthetic-gemini",
        HUMANISH_STRICT_KEYS: "1",
      },
      voice: true,
    });
    expect(bothKeys.ok).toBe(true);
    if (bothKeys.ok) {
      expect(bothKeys.brain).toMatchObject({
        vendor: "google",
        model: "gemini-live-1",
        effort: "low",
        keyName: "GEMINI_API_KEY",
        voice: true,
      });
    }

    const noGeminiKey = await selectQuickBrain({
      cwd,
      env: { OPENAI_API_KEY: "synthetic-openai", HUMANISH_STRICT_KEYS: "1" },
      voice: true,
    });
    expect(noGeminiKey).toMatchObject({ ok: false, code: "HUMANISH_QUICK_KEYS_MISSING" });
    if (!noGeminiKey.ok) expect(noGeminiKey.message).toContain("GEMINI_API_KEY");

    const badProvider = await selectQuickBrain({
      cwd,
      env: { GEMINI_API_KEY: "synthetic-gemini", HUMANISH_STRICT_KEYS: "1" },
      provider: "openai",
      voice: true,
    });
    expect(badProvider).toMatchObject({ ok: false, code: "HUMANISH_QUICK_INVALID_OPTION" });

    const badModel = await selectQuickBrain({
      cwd,
      env: { GEMINI_API_KEY: "synthetic-gemini", HUMANISH_STRICT_KEYS: "1" },
      model: "gemini-helium",
      voice: true,
    });
    expect(badModel).toMatchObject({ ok: false, code: "HUMANISH_QUICK_INVALID_OPTION" });

    const minimalEffort = await selectQuickBrain({
      cwd,
      env: { GEMINI_API_KEY: "synthetic-gemini", HUMANISH_STRICT_KEYS: "1" },
      effort: "minimal",
      voice: true,
    });
    expect(minimalEffort).toMatchObject({ ok: false, code: "HUMANISH_QUICK_INVALID_OPTION" });

    // Direct URL shorthand routes --voice cleanly to quick-run and reports missing Gemini key.
    vi.stubEnv("HUMANISH_STRICT_KEYS", "1");
    vi.stubEnv("OPENAI_API_KEY", "synthetic-openai");
    vi.stubEnv("GEMINI_API_KEY", "");
    vi.stubEnv("GOOGLE_API_KEY", "");
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const cliRes = await runCli(["http://127.0.0.1:1", "Try sign up", "--voice", "--json"]);
    expect(cliRes.exitCode).toBe(2);
    expect(JSON.parse(cliRes.stdout)).toMatchObject({
      schema: QUICK_RUN_SCHEMA,
      ok: false,
      error: { code: "HUMANISH_QUICK_KEYS_MISSING" },
    });
  });

  it("refuses native videoAnalysis on Anthropic while keeping Gemini and OpenAI supported", () => {
    const refused = resolveAutomaticAnalysis({
      provider: "anthropic",
      maxCostUsd: 5,
      videoAnalysis: true,
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.message).toContain("Anthropic");
  });
});

describe("quick-run MP4 recording and ffmpeg-absent WAV output formatting", () => {
  it("resolves recording.mp4 when present and preserves think-aloud.wav with install-ffmpeg hint when ffmpeg is absent", async () => {
    const bundleDir = await makeTempDir("humanish-quick-media-");
    const recDir = path.join(bundleDir, "recordings", "participant-1");
    await mkdir(recDir, { recursive: true });
    const wavPath = path.join(recDir, "think-aloud.wav");
    await writeFile(wavPath, Buffer.from("RIFF0000WAVE"));

    const wavOnly = await resolveQuickRunMediaArtifacts({
      bundleDir,
      participantId: "participant-1",
      warnings: [missingFfmpegAudioHint("recordings/participant-1/think-aloud.wav")],
    });
    expect(wavOnly).toEqual({
      audioPath: wavPath,
      ffmpegMissing: true,
      audioHint: missingFfmpegAudioHint(wavPath),
    });

    const formattedWav = formatQuickRunHuman({
      schema: QUICK_RUN_SCHEMA,
      ok: true,
      runId: "quick-2026-12-30T10-00-00Z-abcdef",
      url: "http://localhost:3000/",
      mission: "Try the form",
      brain: {
        vendor: "google",
        model: "gemini-live-1",
        effort: "low",
        keyName: "GEMINI_API_KEY",
        keySource: "process env",
        voice: true,
      },
      inputMode: "paced",
      wallTimeSec: 12.3,
      estimatedCostUsd: 0.012,
      steps: 4,
      findings: [],
      ...wavOnly,
      bundleDir,
    } satisfies QuickRunResult);
    expect(formattedWav).toContain("gemini-live-1 (google, voice, paced)");
    expect(formattedWav).toContain(`audio:    ${wavPath}`);
    expect(formattedWav).toContain(`hint:     ${missingFfmpegAudioHint(wavPath)}`);

    const mp4Path = path.join(recDir, "desktop.mp4");
    await writeFile(mp4Path, Buffer.from("ftypisom"));
    const withMp4 = await resolveQuickRunMediaArtifacts({
      bundleDir,
      participantId: "participant-1",
      recordingRelPath: "recordings/participant-1/desktop.mp4",
      warnings: [],
    });
    expect(withMp4).toEqual({ recordingPath: mp4Path });

    const formattedMp4 = formatQuickRunHuman({
      schema: QUICK_RUN_SCHEMA,
      ok: true,
      runId: "quick-2026-12-30T10-00-00Z-abcdef",
      url: "http://localhost:3000/",
      mission: "Try the form",
      brain: {
        vendor: "google",
        model: "gemini-live-1",
        effort: "low",
        keyName: "GEMINI_API_KEY",
        keySource: "process env",
        voice: true,
      },
      inputMode: "paced",
      wallTimeSec: 12.3,
      estimatedCostUsd: 0.012,
      steps: 4,
      findings: [],
      ...withMp4,
      bundleDir,
    } satisfies QuickRunResult);
    expect(formattedMp4).toContain(`video:    ${mp4Path}`);
  });
});

describe("stored-key analyze --video-analysis --dry-run vendor parity", () => {
  it("matches live OpenAI or Gemini video pricing when keys are stored in keys.env rather than process env", async () => {
    const cwd = await makeTempDir("humanish-dryrun-parity-");
    await cp(path.resolve("fixtures/minimal-app"), cwd, { recursive: true });
    await runDryRun({ cwd, dryRun: true, runId: "parity-study" });
    const runRoot = path.join(cwd, ".humanish/runs/parity-study");
    const bundle = JSON.parse(await readFile(path.join(runRoot, "run.json"), "utf8")) as RunBundle;
    bundle.mode = "live";
    bundle.streams[0]!.status = "complete";
    const rel = "recordings/p1/desktop.mp4";
    const ftyp = Buffer.from([
      0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02,
      0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
    ]);
    const mvhd = Buffer.alloc(28);
    mvhd.writeUInt32BE(28, 0);
    mvhd.write("mvhd", 4, "ascii");
    mvhd.writeUInt32BE(1000, 20);
    mvhd.writeUInt32BE(25_000, 24);
    const moov = Buffer.alloc(8 + mvhd.length);
    moov.writeUInt32BE(moov.length, 0);
    moov.write("moov", 4, "ascii");
    mvhd.copy(moov, 8);
    const mp4 = Buffer.concat([ftyp, moov, Buffer.alloc(512, 0x42)]);
    await mkdir(path.dirname(path.join(runRoot, rel)), { recursive: true });
    await writeFile(path.join(runRoot, rel), mp4);
    bundle.streams[0]!.recording = {
      schema: "humanish.desktop-recording.v1",
      path: rel,
      mimeType: "video/mp4",
      startedAt: "2026-12-30T07:00:00.000Z",
      durationMs: 25_000,
      bytes: mp4.byteLength,
      audioSources: ["speaker-output"],
      complete: true,
    };
    bundle.streams[0]!.artifacts.push({ label: "Desktop recording", path: rel, kind: "recording" });
    await writeFile(path.join(runRoot, "run.json"), JSON.stringify(bundle, null, 2) + "\n");
    await rm(path.join(runRoot, "status.json"), { force: true });

    // Stored-only OPENAI_API_KEY -> dry-run selects OpenAI (gpt-6.3-astra, 350 tok/s).
    const xdgOpenAi = await makeTempDir("humanish-xdg-oai-");
    setUserKey("OPENAI_API_KEY", "synthetic-stored-openai", { XDG_CONFIG_HOME: xdgOpenAi });
    vi.stubEnv("HUMANISH_STRICT_KEYS", "");
    vi.stubEnv("XDG_CONFIG_HOME", xdgOpenAi);
    vi.stubEnv("OPENAI_API_KEY", undefined);
    vi.stubEnv("GEMINI_API_KEY", undefined);
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    const oaiDry = await runCli([
      "analyze",
      "--run",
      "parity-study",
      "--cwd",
      cwd,
      "--max-cost",
      "5",
      "--video-analysis",
      "--dry-run",
      "--json",
    ]);
    expect(oaiDry.exitCode).toBe(0);
    expect(oaiDry.stderr).toContain("Analyst: openai");
    const oaiParsed = JSON.parse(oaiDry.stdout) as { admission?: { inputTokenAllowance?: number } };

    // Env OPENAI_API_KEY + stored-only GEMINI_API_KEY -> dry-run prefers Gemini (gemini-helium, 300 tok/s).
    const xdgGem = await makeTempDir("humanish-xdg-gem-");
    setUserKey("GEMINI_API_KEY", "synthetic-stored-gemini", { XDG_CONFIG_HOME: xdgGem });
    vi.stubEnv("XDG_CONFIG_HOME", xdgGem);
    vi.stubEnv("OPENAI_API_KEY", "synthetic-env-openai");
    const gemDry = await runCli([
      "analyze",
      "--run",
      "parity-study",
      "--cwd",
      cwd,
      "--max-cost",
      "5",
      "--video-analysis",
      "--dry-run",
      "--json",
    ]);
    expect(gemDry.exitCode).toBe(0);
    expect(gemDry.stderr).toContain("Analyst: gemini gemini-helium");
    const gemParsed = JSON.parse(gemDry.stdout) as { admission?: { inputTokenAllowance?: number } };
    expect(oaiParsed.admission?.inputTokenAllowance).toBeGreaterThan(
      gemParsed.admission?.inputTokenAllowance ?? 0,
    );
  });
});
