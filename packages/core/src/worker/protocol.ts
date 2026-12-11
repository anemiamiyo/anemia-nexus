import path from 'node:path';

import { z } from 'zod';

import {
  ERROR_META,
  isNexusError,
  mapUnknownError,
  nexusError,
  type ErrorCode,
} from '../errors.js';
import type { LoadedConfig } from '../config/load.js';
import type { EffectiveRootConfig } from '../config/merge.js';
import type { RootCandidate } from '../discovery/roots.js';
import type { WorkspaceRootInfo } from '../graph/cross-root.js';
import type { RootChangePlan } from '../index/invalidation.js';
import type { DegradationFlags, ResourceSummary } from '../scheduler.js';

/**
 * Internal parent <-> root-worker IPC protocol (Phase 08).
 *
 * Both directions are validated with Zod: an IPC payload is untrusted input
 * even when the sender is our own process. Errors are serialized into a plain,
 * bounded shape because `Error` instances and `Set` values do not survive IPC.
 */
export const ROOT_WORKER_PROTOCOL_VERSION = 1;

const errorCodeSchema = z
  .string()
  .refine((value): value is ErrorCode => Object.hasOwn(ERROR_META, value), {
    message: 'unknown error code',
  });

const stringArray = z.array(z.string());

const rootCandidateSchema = z.looseObject({
  rootId: z.string().min(1),
  rootPath: z.string(),
  absolutePath: z.string().min(1),
  packageName: z.string().nullable(),
  tsconfigRelativePath: z.string().nullable(),
  tsconfig: z.unknown().nullable(),
  indexable: z.boolean(),
  reasons: stringArray,
  sources: stringArray,
});

const effectiveRootSchema = z.looseObject({
  rootId: z.string().min(1),
  ignore: z.looseObject({
    dirs: stringArray,
    files: stringArray,
    globs: stringArray,
    include: stringArray,
    modes: z.array(z.enum(['build', 'update', 'watch'])),
    pruneWatcher: z.boolean(),
  }),
  configHash: z.string(),
  ignoreHash: z.string(),
});

const loadedConfigSchema = z.looseObject({
  config: z.record(z.string(), z.unknown()).nullable(),
  sourcePath: z.string().nullable(),
  sourceKind: z.enum(['json', 'ts', 'none']),
  contentHash: z.string().nullable(),
  authorization: z.enum(['none', 'flag', 'trust-file']),
  loadDurationMs: z.number(),
});

const workspaceRootSchema = z.looseObject({
  rootId: z.string().min(1),
  rootPath: z.string(),
  packageName: z.string().nullable(),
  dependencies: stringArray,
});

const changePlanSchema = z.looseObject({
  rootId: z.string().min(1),
  mode: z.enum(['fresh', 'incremental', 'full']),
  reasons: stringArray,
  files: z.array(z.looseObject({ kind: z.string(), path: z.string() })),
  counts: z.looseObject({
    added: z.number(),
    modified: z.number(),
    deleted: z.number(),
    renamed: z.number(),
    total: z.number(),
  }),
  invalidatedFiles: stringArray,
  invalidatedTruncated: z.boolean(),
  previousBuildId: z.string().nullable(),
});

const degradationFlagsSchema = z.strictObject({
  disableCalls: z.boolean(),
  chunked: z.boolean(),
  reduceVueProjection: z.boolean(),
  serialized: z.boolean(),
  abort: z.boolean(),
});

export const rootBuildTaskSchema = z.looseObject({
  taskId: z.string().min(1),
  projectRoot: z.string().min(1),
  root: rootCandidateSchema,
  effective: effectiveRootSchema,
  loadedConfig: loadedConfigSchema,
  workspaceRoots: z.array(workspaceRootSchema),
  sqliteVersion: z.string(),
  rootSetHash: z.string(),
  startedAt: z.string(),
  mode: z.enum(['full', 'incremental']),
  changePlan: changePlanSchema.nullable(),
  flags: degradationFlagsSchema,
  gitCommit: z.string().nullable(),
  lockWaitMs: z.number().optional(),
  resourceInfo: z.unknown().optional(),
});

export type RootBuildTaskWire = z.infer<typeof rootBuildTaskSchema>;

/** Serializable task consumed by both the in-process and child executors. */
export interface RootBuildTask {
  taskId: string;
  projectRoot: string;
  root: RootCandidate;
  effective: EffectiveRootConfig;
  loadedConfig: LoadedConfig;
  workspaceRoots: WorkspaceRootInfo[];
  sqliteVersion: string;
  rootSetHash: string;
  startedAt: string;
  mode: 'full' | 'incremental';
  changePlan: RootChangePlan | null;
  flags: DegradationFlags;
  gitCommit: string | null;
  lockWaitMs?: number;
  /** Snapshot stored in the root manifest for observability (5.10). */
  resourceInfo?: ResourceSummary;
}

export function toWireTask(task: RootBuildTask): RootBuildTaskWire {
  return {
    ...task,
    workspaceRoots: task.workspaceRoots.map((root) => ({
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
      dependencies: [...root.dependencies],
    })),
  } as unknown as RootBuildTaskWire;
}

/** Restores `Set` fields that JSON IPC cannot represent. */
export function fromWireTask(task: RootBuildTaskWire): RootBuildTask {
  return {
    ...task,
    resourceInfo: task.resourceInfo as ResourceSummary | undefined,
    workspaceRoots: task.workspaceRoots.map((root) => ({
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
      dependencies: new Set(root.dependencies),
    })),
  } as unknown as RootBuildTask;
}

export const buildProgressEventSchema = z.strictObject({
  type: z.enum([
    'root-start',
    'scan',
    'vue',
    'scip',
    'write',
    'root-done',
    'root-failed',
    'workspace-done',
  ]),
  rootId: z.string(),
  message: z.string().max(8192),
});

// ANX-C15: worker output is untrusted input. Counts are bounded non-negative
// integers, `coverage`/`vue`/`changed` get explicit shapes, and `rootId`
// identity is checked against the dispatched task in worker/client.ts.
const countSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const rssSchema = z.number().nonnegative().max(1_000_000);

const coverageSchema = z.looseObject({
  filesCovered: countSchema,
  filesSkipped: countSchema,
  filesIgnored: countSchema,
  filesFailed: countSchema,
  resolved: countSchema,
  unresolved: countSchema,
  unmapped: countSchema,
  filteredInternal: countSchema,
  semanticCoverage: z.number().min(0).max(1).nullable(),
  filesSkippedBySize: countSchema,
  filesOutsideRoot: countSchema,
  hashCollisions: countSchema,
  styleFiles: countSchema.optional(),
  styleEdges: countSchema.optional(),
  styleResolved: countSchema.optional(),
  styleUnresolved: countSchema.optional(),
  dependencies: countSchema.optional(),
  calls: countSchema.optional(),
  crossRootEdges: countSchema.optional(),
  architectureViolations: countSchema.optional(),
});

const propsCoverageSchema = z.strictObject({
  resolved: countSchema,
  total: countSchema,
  unresolved: z
    .array(
      z.strictObject({
        name: z.string().max(1024),
        typeText: z.string().max(4096),
        reason: z.string().max(2048),
      }),
    )
    .max(10_000),
});

const vueSummarySchema = z.strictObject({
  files: countSchema,
  projected: countSchema,
  failed: countSchema,
  symbols: countSchema,
  mappedSymbols: countSchema,
  unmappedSymbols: countSchema,
  filteredInternal: countSchema,
  components: countSchema,
  propsCoverage: propsCoverageSchema,
  templateEdges: z.strictObject({
    total: countSchema,
    certain: countSchema,
    heuristic: countSchema,
    dynamicUnresolved: countSchema,
  }),
  unmappedReasons: z.record(z.string().max(512), countSchema),
  errors: z.array(z.string().max(4096)).max(1000),
});

const changedSchema = z.strictObject({
  added: countSchema,
  modified: countSchema,
  deleted: countSchema,
  renamed: countSchema,
  total: countSchema,
  reasons: z.array(z.string().max(512)).max(1000),
  files: z.array(z.string().max(4096)).max(1_000_000).optional(),
});

export const rootBuildOutcomeSchema = z.looseObject({
  rootId: z.string().min(1).max(512),
  ok: z.literal(true),
  buildId: z.string().min(1).max(512),
  buildFingerprint: z.string().min(1).max(512),
  files: countSchema,
  symbols: countSchema,
  references: countSchema,
  dependencies: countSchema,
  calls: countSchema,
  tests: countSchema,
  coverage: coverageSchema,
  vue: vueSummarySchema,
  degraded: z.array(z.string().max(256)).max(100),
  peakRssMB: rssSchema,
  mode: z.enum(['full', 'incremental']),
  changed: changedSchema,
  invalidatedFiles: z.array(z.string().max(4096)).max(1_000_000),
});

export type WireRootBuildOutcome = z.infer<typeof rootBuildOutcomeSchema>;

/**
 * ANX-C15: a worker may only report the root it was dispatched for. Returns a
 * bounded reason string on mismatch so the caller can fail the root.
 */
export function validateRootOutcomeIdentity(
  outcome: Pick<WireRootBuildOutcome, 'rootId'>,
  expectedRootId: string,
): string | null {
  if (expectedRootId === '') return 'expected rootId is empty';
  if (outcome.rootId !== expectedRootId) {
    return `result rootId ${outcome.rootId} does not match dispatched root ${expectedRootId}`;
  }
  return null;
}

export const serializedBuildErrorSchema = z.strictObject({
  code: errorCodeSchema,
  message: z.string().max(8192),
  reason: z.string().max(8192),
  suggestion: z.string().max(8192),
  file: z.string().max(4096).nullable(),
  evidence: z.record(z.string(), z.unknown()).optional(),
  recoverable: z.boolean(),
  /** Whether the worker had already begun executing side effects. */
  started: z.boolean(),
  /** Whether temp/lock/database state may need recovery. */
  tempResourcesPossible: z.boolean(),
});

export type SerializedBuildError = z.infer<typeof serializedBuildErrorSchema>;

const protocolVersion = z.literal(ROOT_WORKER_PROTOCOL_VERSION);

export const parentMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('worker-init'),
    protocolVersion,
    probe: z.boolean().optional(),
    task: rootBuildTaskSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('build-root'), protocolVersion }),
  z.strictObject({
    type: z.literal('cancel'),
    protocolVersion,
    reason: z.string().max(2048),
  }),
  z.strictObject({ type: z.literal('shutdown'), protocolVersion }),
]);

export type ParentMessage = z.infer<typeof parentMessageSchema>;

const resourceReportSchema = z.strictObject({
  rootId: z.string(),
  rssMB: z.number(),
  phase: z.string().max(64),
});

export const childMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('worker-ready'),
    protocolVersion,
    pid: z.number(),
  }),
  z.strictObject({
    type: z.literal('root-start'),
    protocolVersion,
    rootId: z.string().min(1),
  }),
  z.strictObject({
    type: z.literal('root-progress'),
    protocolVersion,
    event: buildProgressEventSchema,
  }),
  z.strictObject({
    type: z.literal('root-result'),
    protocolVersion,
    result: rootBuildOutcomeSchema,
  }),
  z.strictObject({
    type: z.literal('root-error'),
    protocolVersion,
    error: serializedBuildErrorSchema,
  }),
  z.strictObject({
    type: z.literal('resource-report'),
    protocolVersion,
    report: resourceReportSchema,
  }),
  z.strictObject({
    type: z.literal('worker-exit'),
    protocolVersion,
    code: z.number(),
    reason: z.string().max(4096),
  }),
]);

export type ChildMessage = z.infer<typeof childMessageSchema>;

/** Validation errors never include raw IPC payloads; they stay bounded. */
export function parseChildMessage(
  value: unknown,
): { ok: true; message: ChildMessage } | { ok: false; reason: string } {
  const parsed = childMessageSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues.map((issue) => issue.message).join('; ') };
  }
  return { ok: true, message: parsed.data };
}

export function parseParentMessage(
  value: unknown,
): { ok: true; message: ParentMessage } | { ok: false; reason: string } {
  const parsed = parentMessageSchema.safeParse(value);
  if (!parsed.success) {
    return { ok: false, reason: parsed.error.issues.map((issue) => issue.message).join('; ') };
  }
  return { ok: true, message: parsed.data };
}

/** Reject tasks whose root escapes the project root before any filesystem work. */
export function validateTaskRoot(task: RootBuildTask): string | null {
  if (!path.isAbsolute(task.projectRoot)) return 'projectRoot must be absolute';
  if (!path.isAbsolute(task.root.absolutePath)) return 'root.absolutePath must be absolute';
  if (task.root.rootId !== task.effective.rootId) return 'rootId mismatch between root and config';
  const relative = path.relative(
    path.resolve(task.projectRoot),
    path.resolve(task.root.absolutePath),
  );
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return 'root must be inside the project root';
  }
  return null;
}

const RECOVERABLE_CODES = new Set<ErrorCode>(['E08', 'E10', 'E20', 'E22']);

export function serializeBuildError(
  error: unknown,
  context: { started: boolean },
): SerializedBuildError {
  const nexus = mapUnknownError(error);
  return {
    code: nexus.code,
    message: nexus.message.slice(0, 8192),
    reason: nexus.reason.slice(0, 8192),
    suggestion: nexus.suggestion.slice(0, 8192),
    file: nexus.file === null ? null : nexus.file.slice(0, 4096),
    evidence: boundedEvidence(nexus.evidence),
    recoverable: RECOVERABLE_CODES.has(nexus.code),
    started: context.started,
    tempResourcesPossible: context.started,
  };
}

function boundedEvidence(evidence: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    const text = JSON.stringify(evidence);
    if (text === '{}') return undefined;
    if (text.length > 16_384) return { truncated: true };
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { serialization: 'failed' };
  }
}

export interface DeserializedBuildError {
  error: ReturnType<typeof nexusError>;
  started: boolean;
  tempResourcesPossible: boolean;
}

export function deserializeBuildError(value: SerializedBuildError): DeserializedBuildError {
  return {
    error: nexusError(value.code, value.message, {
      reason: value.reason,
      suggestion: value.suggestion,
      file: value.file,
      evidence: value.evidence,
    }),
    started: value.started,
    tempResourcesPossible: value.tempResourcesPossible,
  };
}

export function isSerializedBuildError(value: unknown): value is SerializedBuildError {
  return serializedBuildErrorSchema.safeParse(value).success;
}

export function isNexusLike(value: unknown): value is Error {
  return isNexusError(value) || value instanceof Error;
}
