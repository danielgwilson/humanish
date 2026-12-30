import type { AnalyzeResult } from "./service.js";
import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  physicalCwdOf,
  runIdOf,
  validatePreparedRunRootIdentity,
  type PreparedRunArtifactPaths,
} from "../run/paths.js";
import {
  assertPreparedSelectedOutputDirectory,
  bindExistingManagedHumanishOutputDirectory,
  prepareContainedOutputDirectoryRoot,
  writeContainedOutputFile,
  type PreparedSelectedOutputDirectory,
} from "../run/contained-output.js";
import { pathMissing, readBoundedFile } from "../run/evidence-files.js";
import { containsSensitive } from "../evidence/redaction.js";
import { readAnalysisVersion } from "./store.js";
import { readAnalysisExecution } from "./store-executions.js";
import { hashAnalysisValue } from "./validation.js";
import { ANALYSIS_ID_PATTERN, SHA256_HEX_PATTERN } from "./types.js";
import type { RefusedAnalysisCost } from "./admission.js";

export const AUTOMATIC_ANALYSIS_DIRECTORY = "analysis-automatic";
const AUTOMATIC_ANALYSIS_SCHEMA = "humanish.automatic-study-analysis.v1";
export const AUTOMATIC_ANALYSIS_STALE_MS = 15_000;

/** Execution metadata only. Never a participant outcome or permission to dispatch. */
const JOB_STATES = [
  "queued",
  "running",
  "complete",
  "partial",
  "failed",
  "cancelled",
  "skipped",
  "unknown",
] as const;

export interface AutomaticAnalysisView {
  state: (typeof JOB_STATES)[number];
  analysisId: string | null;
  /** Safe stable code, not provider text. */
  reason: string | null;
  updatedAt: string;
  /** What the analysis would have cost, when admission refused it for its cost. */
  admission?: RefusedAnalysisCost;
}

export interface AutomaticAnalysisOutcome {
  state: "complete" | "partial" | "failed" | "cancelled" | "skipped" | "unknown";
  reason: string | null;
  result?: AnalyzeResult;
}

export interface AutomaticAnalysisCancellation {
  requested: boolean;
  reason: string | null;
}

const JOB_FILE = "job.json";
const CANCEL_FILE = "cancel.json";
const MAX_JOB_BYTES = 8192;
const MAX_CANCEL_BYTES = 1024;
const CANCEL_SCHEMA = "humanish.automatic-study-analysis-cancellation.v1";
const reasons = [
  "AUTOMATIC_ANALYSIS_ALREADY_REQUESTED",
  "AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE",
  "AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN",
  "AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE",
  "AUTOMATIC_ANALYSIS_KEY_MISSING",
  "AUTOMATIC_ANALYSIS_GEMINI_KEY_MISSING",
  "AUTOMATIC_ANALYSIS_ANTHROPIC_KEY_MISSING",
  "AUTOMATIC_ANALYSIS_CODEX_UNAVAILABLE",
  "AUTOMATIC_ANALYSIS_ADMISSION_REFUSED",
  "AUTOMATIC_ANALYSIS_BUSY",
  "AUTOMATIC_ANALYSIS_CANCELLED",
  "AUTOMATIC_ANALYSIS_CANCELLATION_UNAVAILABLE",
  "AUTOMATIC_ANALYSIS_FAILED",
  "AUTOMATIC_ANALYSIS_PUBLICATION_FAILED",
  "AUTOMATIC_ANALYSIS_REUSED",
  "AUTOMATIC_ANALYSIS_LIMITATIONS",
  "AUTOMATIC_ANALYSIS_ADMISSION_EXCEEDED",
  "AUTOMATIC_ANALYSIS_ACTOR_CANCELLED",
  "AUTOMATIC_ANALYSIS_NO_PARTICIPANT_EVIDENCE",
  "AUTOMATIC_ANALYSIS_CLEANUP_UNCONFIRMED",
  // Only a read sets it, for a queued or running job whose owner stopped refreshing it.
  "AUTOMATIC_ANALYSIS_STOPPED",
] as const;

/** A route's reason not to analyze a run it recorded, persisted as the job's skip reason. */
export type AutomaticAnalysisRefusal = "AUTOMATIC_ANALYSIS_CLEANUP_UNCONFIRMED";
const id = z.string().regex(ANALYSIS_ID_PATTERN);
const date = z.iso.datetime();
const digest = z.string().regex(SHA256_HEX_PATTERN);
const usd = z.number().min(0).max(1e9);
const refusedCostSchema = z.strictObject({
  expectedCostUsd: usd,
  worstCaseCostUsd: usd,
  maxCostUsd: usd,
});
const jobSchema = z.strictObject({
  schema: z.literal(AUTOMATIC_ANALYSIS_SCHEMA),
  runId: id,
  claimId: z.uuid(),
  attemptId: id,
  state: z.enum(JOB_STATES),
  analysisId: id.nullable(),
  reason: z.enum(reasons).nullable(),
  createdAt: date,
  updatedAt: date,
  configDigest: digest,
  promptVersion: z.string().regex(/^[A-Za-z0-9_.-]{1,80}$/),
  sourceRunSha256: digest.nullable(),
  inputDigest: digest.nullable(),
  analysisSha256: digest.nullable(),
  receiptSha256: digest.nullable(),
  startedAt: date.nullable(),
  finishedAt: date.nullable(),
  admission: refusedCostSchema.optional(),
});
type JobRecord = z.infer<typeof jobSchema>;
const cancelSchema = z.strictObject({
  schema: z.literal(CANCEL_SCHEMA),
  runId: id,
  claimId: z.uuid(),
  requestedAt: date,
});
const pending = (state: AutomaticAnalysisView["state"]): boolean =>
  state === "queued" || state === "running";
const iso = (): string => new Date().toISOString();
const unknown = (updatedAt = iso()): AutomaticAnalysisView => ({
  state: "unknown",
  analysisId: null,
  reason: "AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN",
  updatedAt,
});

function parseJob(bytes: Buffer, runId: string): JobRecord {
  const record = jobSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  if (
    containsSensitive(JSON.stringify(record)) ||
    record.runId !== runId ||
    Date.parse(record.updatedAt) < Date.parse(record.createdAt) ||
    (pending(record.state) && record.finishedAt !== null) ||
    (!pending(record.state) && record.finishedAt === null) ||
    (record.analysisId !== null &&
      record.reason !== "AUTOMATIC_ANALYSIS_REUSED" &&
      record.analysisId !== record.attemptId) ||
    (record.reason === "AUTOMATIC_ANALYSIS_REUSED" &&
      (!["complete", "partial"].includes(record.state) ||
        record.startedAt !== null ||
        record.analysisId === null)) ||
    (record.state === "running" && record.startedAt === null) ||
    (record.startedAt !== null && Date.parse(record.startedAt) < Date.parse(record.createdAt)) ||
    (record.finishedAt !== null && Date.parse(record.finishedAt) < Date.parse(record.createdAt))
  ) {
    throw new Error("AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE");
  }
  return record;
}

/** Also guards direct HTML projection callers, not only the contained-file reader. */
export function projectAutomaticAnalysisView(value: unknown): AutomaticAnalysisView | undefined {
  if (value === undefined) return undefined;
  const parsed = jobSchema
    .pick({ state: true, analysisId: true, reason: true, updatedAt: true, admission: true })
    .safeParse(value);
  if (!parsed.success || containsSensitive(JSON.stringify(parsed.data))) return unknown();
  const { admission, ...view } = parsed.data;
  return admission === undefined ? view : { ...view, admission };
}

async function bindJob(
  prepared: PreparedRunArtifactPaths,
): Promise<PreparedSelectedOutputDirectory | null> {
  await validatePreparedRunRootIdentity(prepared);
  const cwd = physicalCwdOf(prepared);
  const root = await bindExistingManagedHumanishOutputDirectory(
    cwd,
    "runs",
    runIdOf(prepared),
    AUTOMATIC_ANALYSIS_DIRECTORY,
  );
  return root ? Object.freeze({ ...root, parentRun: prepared }) : null;
}

/** Minimal historical accounting, without source validation, execution or liveness inference. */
export async function readAutomaticAnalysisAccounting(prepared: PreparedRunArtifactPaths): Promise<
  | {
      attemptId: string;
      analysisId: string | null;
      started: boolean;
      reused: boolean;
      uncertain: boolean;
    }
  | "unknown"
  | undefined
> {
  try {
    const root = await bindJob(prepared);
    if (!root) return undefined;
    const bytes = await readBoundedFile(root, JOB_FILE, MAX_JOB_BYTES);
    if (!bytes) return "unknown";
    const record = parseJob(bytes, runIdOf(prepared));
    return {
      attemptId: record.attemptId,
      analysisId: record.analysisId,
      started: record.startedAt !== null,
      reused: record.reason === "AUTOMATIC_ANALYSIS_REUSED",
      uncertain: record.state === "unknown",
    };
  } catch {
    return "unknown";
  }
}

/** Read-only projection. A stale timestamp or persisted claim never authorizes execution. */
export async function readAutomaticAnalysisPrepared(
  prepared: PreparedRunArtifactPaths,
  now = Date.now(),
): Promise<AutomaticAnalysisView | undefined> {
  try {
    const root = await bindJob(prepared);
    if (!root) {
      const missing = await pathMissing(
        path.join(prepared.physicalRunRoot, AUTOMATIC_ANALYSIS_DIRECTORY),
      );
      return missing ? undefined : unknown();
    }
    const bytes = await readBoundedFile(root, JOB_FILE, MAX_JOB_BYTES);
    if (!bytes) return unknown();
    const record = parseJob(bytes, runIdOf(prepared));
    const view: AutomaticAnalysisView = {
      state: record.state,
      analysisId: record.analysisId,
      reason: record.reason,
      updatedAt: record.updatedAt,
      ...(record.admission === undefined ? {} : { admission: record.admission }),
    };
    const updated = Date.parse(record.updatedAt);
    if (updated > now)
      return { ...view, state: "unknown", reason: "AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN" };
    // A job its owner stopped refreshing: the process most likely ended during the analysis.
    if (pending(record.state) && now - updated > AUTOMATIC_ANALYSIS_STALE_MS)
      return { ...view, state: "unknown", reason: "AUTOMATIC_ANALYSIS_STOPPED" };
    if (!(await terminalResultMatches(prepared, record)))
      return { ...view, state: "unknown", reason: "AUTOMATIC_ANALYSIS_OUTCOME_UNKNOWN" };
    return view;
  } catch {
    return unknown();
  }
}

async function terminalResultMatches(
  prepared: PreparedRunArtifactPaths,
  record: JobRecord,
): Promise<boolean> {
  if (pending(record.state) || record.state === "unknown" || record.state === "skipped")
    return true;
  if (record.analysisId === null) return record.state === "cancelled" || record.state === "failed";
  const matches = (value: {
    id: string;
    runId: string;
    sourceRunSha256: string;
    inputDigest: string;
    configDigest: string;
    promptVersion: string;
  }): boolean =>
    value.id === record.analysisId &&
    value.runId === record.runId &&
    value.sourceRunSha256 === record.sourceRunSha256 &&
    value.inputDigest === record.inputDigest &&
    value.configDigest === record.configDigest &&
    value.promptVersion === record.promptVersion;
  const receipt = await readAnalysisExecution(prepared, record.analysisId);
  if (!receipt || !matches(receipt) || hashAnalysisValue(receipt) !== record.receiptSha256)
    return false;
  if (record.state === "failed" && record.reason === "AUTOMATIC_ANALYSIS_PUBLICATION_FAILED")
    return true;
  if (receipt.status !== record.state) return false;
  if (record.state === "failed" || record.state === "cancelled") return true;
  const entry = await readAnalysisVersion(prepared, record.analysisId);
  return (
    entry?.state === "ready" &&
    entry.analysis !== null &&
    matches(entry.analysis) &&
    entry.analysis.status === record.state &&
    hashAnalysisValue(entry.analysis) === record.analysisSha256
  );
}

export interface AutomaticAnalysisJob {
  readonly attemptId: string;
  /** Serialized, awaited durability boundary. A failed write must prevent dispatch. */
  update(
    update: Partial<
      Pick<
        JobRecord,
        | "state"
        | "analysisId"
        | "reason"
        | "sourceRunSha256"
        | "inputDigest"
        | "startedAt"
        | "analysisSha256"
        | "receiptSha256"
        | "admission"
      >
    >,
  ): Promise<void>;
  touch(): Promise<void>;
  cancellationRequested(): Promise<boolean>;
}

/** The directory is permanent, including after interrupted/failed writes. Never re-open it as a writer. */
export async function claimAutomaticAnalysis(
  prepared: PreparedRunArtifactPaths,
  metadata: { configDigest: string; promptVersion: string },
): Promise<AutomaticAnalysisJob | null> {
  await validatePreparedRunRootIdentity(prepared);
  const target = path.join(prepared.physicalRunRoot, AUTOMATIC_ANALYSIS_DIRECTORY);
  try {
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw error;
  }
  const identity = await lstat(target, { bigint: true });
  const root = await prepareContainedOutputDirectoryRoot(prepared, AUTOMATIC_ANALYSIS_DIRECTORY);
  if (
    root.identity.dev !== identity.dev ||
    root.identity.ino !== identity.ino ||
    root.identity.birthtimeNs !== identity.birthtimeNs
  ) {
    throw new Error("AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE");
  }
  const createdAt = iso();
  let record: JobRecord = {
    schema: AUTOMATIC_ANALYSIS_SCHEMA,
    runId: runIdOf(prepared),
    claimId: randomUUID(),
    attemptId: `analysis-${randomUUID()}`,
    state: "queued",
    analysisId: null,
    reason: null,
    createdAt,
    updatedAt: createdAt,
    ...metadata,
    sourceRunSha256: null,
    inputDigest: null,
    analysisSha256: null,
    receiptSha256: null,
    startedAt: null,
    finishedAt: null,
  };
  let writes: Promise<void> = Promise.resolve();
  const write = async (next: JobRecord): Promise<void> => {
    const bytes = Buffer.from(JSON.stringify(next) + "\n");
    parseJob(bytes, record.runId);
    if (bytes.length > MAX_JOB_BYTES) throw new Error("AUTOMATIC_ANALYSIS_STORAGE_UNAVAILABLE");
    await writeContainedOutputFile(root, JOB_FILE, bytes);
    record = next;
  };
  await write(record);
  const update: AutomaticAnalysisJob["update"] = (change) => {
    writes = writes.then(async () => {
      if (!pending(record.state)) return;
      const now = iso();
      const state = change.state ?? record.state;
      await write({
        ...record,
        ...change,
        state,
        updatedAt: now,
        finishedAt: pending(state) ? null : now,
      });
    });
    return writes;
  };
  return {
    attemptId: record.attemptId,
    update,
    touch: () => update({}),
    async cancellationRequested() {
      await assertPreparedSelectedOutputDirectory(root);
      const bytes = await readBoundedFile(root, CANCEL_FILE, MAX_CANCEL_BYTES);
      if (!bytes) {
        if (!(await pathMissing(path.join(root.physicalPath, CANCEL_FILE))))
          throw new Error("AUTOMATIC_ANALYSIS_CANCELLATION_UNAVAILABLE");
        return false;
      }
      const cancel = cancelSchema.parse(
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      );
      if (cancel.runId !== record.runId || cancel.claimId !== record.claimId)
        throw new Error("AUTOMATIC_ANALYSIS_CANCELLATION_UNAVAILABLE");
      return true;
    },
  };
}

/** A scoped cancellation request, never a PID signal and never permission to create a new job. */
export async function requestAutomaticAnalysisCancellationPrepared(
  prepared: PreparedRunArtifactPaths,
): Promise<AutomaticAnalysisCancellation> {
  try {
    const root = await bindJob(prepared);
    if (!root) return { requested: false, reason: "AUTOMATIC_ANALYSIS_SOURCE_UNAVAILABLE" };
    const bytes = await readBoundedFile(root, JOB_FILE, MAX_JOB_BYTES);
    if (!bytes) throw new Error("Unavailable job.");
    const record = parseJob(bytes, runIdOf(prepared));
    if (!pending(record.state)) return { requested: false, reason: null };
    const cancellation = {
      schema: CANCEL_SCHEMA,
      runId: record.runId,
      claimId: record.claimId,
      requestedAt: iso(),
    };
    await writeContainedOutputFile(root, CANCEL_FILE, JSON.stringify(cancellation) + "\n");
    return { requested: true, reason: null };
  } catch {
    return { requested: false, reason: "AUTOMATIC_ANALYSIS_CANCELLATION_UNAVAILABLE" };
  }
}
