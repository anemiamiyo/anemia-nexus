import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import ts from 'typescript';

import type { LoadedConfig } from '../config/load.js';
import { resolveRootConfig, type EffectiveRootConfig } from '../config/merge.js';
import { nexusError, mapUnknownError } from '../errors.js';
import { isInside, relativePosix } from '../util/paths.js';
import { stableStringify } from '../util/stable-json.js';
import { discoverRoots, type RootCandidate } from '../discovery/roots.js';
import { IgnoreMatcher } from '../discovery/ignore.js';
import {
  scanFiles,
  filesHash,
  statHash,
  type ScanResult,
  type ScannedFile,
} from '../discovery/scan.js';
import { readTsconfig } from '../discovery/tsconfig.js';
import { ANALYZER_VERSION, VUE_LANGUAGE_CORE_VERSION, VUE_PROJECTOR_VERSION } from './analyzer.js';
import { collectDeclarations, createSyntaxProgram } from './declarations.js';
import type {
  ComponentRecord,
  DeclarationRecord,
  ReferenceRecord,
  VueAnalysisSummary,
  VueFileMetaRecord,
} from '../model.js';
import {
  assignIdentities,
  mapSymbolsAndReferences,
  symbolsFromAssignments,
  locatorKey,
  type IdentityAssignment,
  type MappingResult,
  type MappingStats,
  type PreviousIdentity,
} from './mapping.js';
import { computeImportAliasRedirect } from './alias.js';
import { collectVueImportReferences } from '../graph/vue-imports.js';
import {
  computeBuildFingerprint,
  computeIgnoreFingerprintHash,
  computeRootSetHash,
  platformId,
  SCHEMA_VERSION,
  type BuildFingerprintFields,
} from './fingerprint.js';
import { readScipIndex, runScipIndex, type ScipDocument, type ScipIndexData } from './scip.js';
import {
  commitBuild,
  readPreviousIdentities,
  recoverPending,
  type MappingRow,
} from '../store/commit.js';
import { probeSqlite } from '../store/db.js';
import {
  databasePath,
  dbSizes,
  manifestPath,
  readManifest,
  rootDirectory,
  writeManifestAtomic,
  type RootManifest,
} from '../store/manifest.js';
import { withRootLock, clearDeadRootLock } from '../store/lock.js';
import { crashPoint } from '../store/inject.js';
import {
  beginIndexing,
  clearStaleIndexingMarker,
  endIndexing,
  updateIndexingPhase,
} from '../store/state.js';
import { recoverWorkspace } from '../store/recovery.js';
import {
  buildWorkspaceSnapshot,
  readWorkspace,
  reconcileWorkspace,
  writeWorkspaceAtomic,
} from '../store/workspace.js';
import {
  GlobalResourceCoordinator,
  computeResourceBudget,
  computeRootDependencies,
  computeRootWeights,
  detectAvailableMemoryMB,
  orderRootsByDependencies,
  type DegradationFlags,
  type ResourceSummary,
} from '../scheduler.js';
import {
  computePackageHash,
  computeTsconfigHash,
  planRootChange,
  tsconfigStat,
  type RootChangePlan,
} from './invalidation.js';
import { headCommit } from '../audit/git.js';
import {
  collectAmbientContextFiles,
  evaluateFastPath,
  previousSymbolIdsFor,
  runSingleFileScip,
  scipDocumentMatches,
  writeFastPathSnapshot,
  type FastPathEvaluation,
} from './fastpath-runtime.js';
import { fileFastPathEnabled } from './fastpath.js';
import { projectVueFile, type VueProjection } from '../vue/project.js';
import {
  collectVueSymbols,
  type ComponentDraft,
  type VueDeclaration,
} from '../vue/declarations.js';
import { mapVueSymbolsAndReferences, type VueMappingResult } from '../vue/references.js';
import { writeShadowProject, type ShadowProject } from '../vue/shadow.js';
import { buildSurface } from '../surface/builder.js';
import { writeSurface } from '../surface/store.js';
import type { SurfaceRootSnapshot } from '../surface/types.js';
import { buildGraph, type GraphBuildResult } from '../graph/builder.js';
import { collectVueScriptCalls, type VueCallCandidate } from '../graph/calls.js';
import {
  CrossRootResolver,
  loadWorkspaceRootInfo,
  type WorkspaceRootInfo,
} from '../graph/cross-root.js';
import type { RootBuildTask } from '../worker/protocol.js';
import {
  RootWorkerClient,
  WorkerRunError,
  WorkerUnavailableError,
  type WorkerSpawner,
} from '../worker/client.js';

export interface BuildProgressEvent {
  type:
    | 'root-start'
    | 'scan'
    | 'vue'
    | 'scip'
    | 'write'
    | 'root-done'
    | 'root-failed'
    | 'workspace-done';
  rootId: string;
  message: string;
}

export interface RootBuildResult {
  rootId: string;
  ok: boolean;
  buildId: string | null;
  buildFingerprint: string | null;
  files: number;
  symbols: number;
  references: number;
  dependencies?: number;
  calls?: number;
  tests?: number;
  durationMs: number;
  errorCode: string | null;
  errorMessage: string | null;
  /** Actionable next step, e.g. the environment hint for a spawn failure. */
  errorSuggestion?: string | null;
  coverage: RootManifest['coverage'] | null;
  vue?: VueAnalysisSummary;
  degraded: string[];
  /** Phase 06 */
  mode?: 'fresh' | 'incremental' | 'full';
  skipped?: boolean;
  changed?: RootManifest['changed'];
  peakRssMB?: number;
  degradedStages?: string[];
  invalidatedFiles?: string[];
}

export interface BuildResult {
  roots: RootBuildResult[];
  failedRoots: string[];
  totalMs: number;
  resources?: ResourceSummary;
  execution?: BuildExecutionInfo;
  recovery?: {
    repaired: string[];
    invalid: string[];
  };
}

export type BuildExecutionMode = 'process-parallel' | 'process-fallback' | 'serial';

export interface BuildExecutionInfo {
  mode: BuildExecutionMode;
  scope: 'process' | 'in-process';
  concurrency: number;
  roots: number;
  reason: string;
  fallbackReason?: string;
  processWorkers: number;
  /** PIDs of distinct child workers used for this build (process mode). */
  workerPids: number[];
  inProcessRoots: number;
  serialRoots: number;
  spawnFailures: number;
}

export interface BuildExecutionEvent {
  type: 'mode-decided' | 'fallback' | 'concurrency-adjusted';
  mode: BuildExecutionMode;
  concurrency: number;
  roots: number;
  reason: string;
  fallbackReason?: string;
}

export interface BuildOptions {
  projectRoot: string;
  loadedConfig: LoadedConfig;
  onProgress?: (event: BuildProgressEvent) => void;
  serial?: boolean;
  /**
   * Test/perf override. `auto` (default) probes child-process capability and
   * falls back automatically; `process` requires a worker; `in-process`
   * skips workers; `serial` forces concurrency 1.
   */
  executionMode?: 'auto' | 'process' | 'in-process' | 'serial';
  /** Test hook for spawning the internal worker; production uses fork(). */
  workerSpawner?: WorkerSpawner;
  /** Per-root timeout in the child process; defaults to 30 minutes (5.10.3). */
  rootTimeoutMs?: number;
  /** CLI `--concurrency N`: overrides the configured upper bound for this run. */
  concurrency?: number;
  onExecution?: (event: BuildExecutionEvent) => void;
  /** All selected roots; used only for declared-package boundary resolution. */
  workspaceRoots?: readonly WorkspaceRootInfo[];
  /** Phase 06: `update` skips fresh roots and classifies each root first. */
  mode?: 'build' | 'update';
  /** Only build these roots (already validated against discovery). */
  selectedRootIds?: readonly string[];
  /** `--rebuild-affected`: force a full rebuild for every changed root. */
  forceFull?: boolean;
  /** `--files <glob>`: treat matching files as changed. */
  forcedGlobs?: readonly string[];
  /** `--budget-mb`: per-root budget hint (capped by the global budget). */
  budgetMB?: number;
  /** Cancellation (docs/05-data-model.md 5.10.3). */
  signal?: AbortSignal;
  /** Coordinator snapshot for the manifest (set by buildWorkspace). */
  resourceInfo?: ResourceSummary;
  /**
   * MCP refresh guardrail (docs/14-agent-integration.md 14.1.1). When set, the
   * whole update is rejected before any write if a selected root needs a full
   * rebuild or the changed-file count exceeds the limit.
   */
  refreshGuard?: {
    maxChangedFiles: number;
    rejectFullRebuild?: boolean;
  };
  /** Lock wait in ms; MCP refresh uses 0 to fail fast with E08 (14.1.1). */
  lockWaitMs?: number;
}

/**
 * Result of the experimental narrow file fast path for one root build. It is
 * reported as a progress/log line only: no manifest field is added by it
 * (docs/24-implementation-status.md §24.4).
 */
export interface FastPathSummary {
  status: 'disabled' | 'applied' | 'fallback';
  reasonCode: string | null;
  detail: string;
  changedPath: string | null;
  singleScipMs: number | null;
}

interface RootAnalysis {
  scan: ScanResult;
  tsconfigOk: boolean;
  assignments: IdentityAssignment[];
  collisions: number;
  mapping: MappingResult;
  vueMapping: VueMappingResult | null;
  vueDeclarationSet: ReadonlySet<DeclarationRecord>;
  components: ComponentRecord[];
  vueFileMeta: VueFileMetaRecord[];
  surface: SurfaceRootSnapshot;
  graph: GraphBuildResult;
  vue: VueAnalysisSummary;
  degraded: string[];
  fastPath: FastPathSummary | null;
  /** Present when the experimental flag is on and the root is cacheable. */
  cacheableScip: { metadata: ScipIndexData['metadata']; documents: ScipDocument[] } | null;
  timings: {
    scanMs: number;
    analyzeMs: number;
    vueMs: number;
    scipMs: number;
    mapMs: number;
    graphMs: number;
  };
}

function emit(options: BuildOptions, event: BuildProgressEvent): void {
  options.onProgress?.(event);
}

function memorySampler(): { stop: () => number } {
  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => {
    const current = process.memoryUsage().rss;
    if (current > peak) peak = current;
  }, 50);
  return {
    stop: () => {
      clearInterval(timer);
      return Math.round((peak / (1024 * 1024)) * 10) / 10;
    },
  };
}

/** Delete the whole `.nexus/tmp` tree. Only explicit repair may use this. */
export function clearTmp(projectRoot: string): void {
  const tmp = path.join(projectRoot, '.nexus', 'tmp');
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    // tmp is disposable; doctor reports leftovers
  }
}

/**
 * ANX-C08: atomic writers leave `<file>.<pid>.tmp` next to the target when the
 * process is killed mid-write. `manifest.json`/`surface.json`/`workspace.json`
 * are all safe to regenerate, so stale temp files are removed at build start.
 * Fresh files are left alone: another live process may be writing them.
 */
export function pruneStaleAtomicTempFiles(
  projectRoot: string,
  maxAgeMs = 60 * 60 * 1000,
): string[] {
  const root = path.join(projectRoot, '.nexus');
  const removed: string[] = [];
  const now = Date.now();
  const visit = (directory: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'cache' || entry.name === 'tmp') continue;
        visit(target, depth + 1);
        continue;
      }
      if (!entry.name.endsWith('.tmp')) continue;
      try {
        if (now - fs.statSync(target).mtimeMs < maxAgeMs) continue;
        fs.rmSync(target, { force: true });
        removed.push(path.relative(projectRoot, target));
      } catch {
        // best effort
      }
    }
  };
  visit(root, 0);
  return removed;
}

/**
 * ANX-C09/B07: remove only *stale* temp tokens before a build. A concurrent
 * build (another process) may have live token directories in `.nexus/tmp`;
 * wiping the whole tree at startup or shutdown deleted another writer's files.
 * Every build removes its own token directory in its `finally` block, so a
 * leftover older than `maxAgeMs` can only belong to a killed process.
 */
export function pruneStaleTmp(projectRoot: string, maxAgeMs = 60 * 60 * 1000): string[] {
  const tmp = path.join(projectRoot, '.nexus', 'tmp');
  const removed: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(tmp, { withFileTypes: true });
  } catch {
    return removed;
  }
  const now = Date.now();
  for (const entry of entries) {
    const target = path.join(tmp, entry.name);
    try {
      const stats = fs.statSync(target);
      if (now - stats.mtimeMs < maxAgeMs) continue;
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // best effort: another process may be racing the same stale token
    }
  }
  return removed;
}

function normalizeScipPaths(index: ScipIndexData, rootPath: string): ScipIndexData {
  const prefix = rootPath === '.' ? '' : rootPath.replace(/\/+$/, '');
  if (prefix === '') return index;
  return {
    ...index,
    documents: index.documents.map((document) => ({
      ...document,
      path: `${prefix}/${document.path.replace(/^\.\//, '')}`,
    })),
  };
}

function sourceFileMap(
  program: ts.Program,
  rootAbs: string,
  projectRoot: string,
): Map<string, ts.SourceFile> {
  const map = new Map<string, ts.SourceFile>();
  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) continue;
    if (!isInside(rootAbs, sourceFile.fileName)) continue;
    map.set(relativePosix(projectRoot, sourceFile.fileName), sourceFile);
  }
  return map;
}

function toPreviousIdentities(
  rows: Map<
    string,
    {
      symbolId: string;
      confidence: string;
      evidence: string[];
      path?: string;
      kind?: string;
      nameChain?: string;
      signature?: string;
      visibility?: string;
      exportKind?: string;
    }
  >,
): Map<string, PreviousIdentity> {
  const map = new Map<string, PreviousIdentity>();
  for (const [key, row] of rows) {
    map.set(key, {
      locatorKey: key,
      symbolId: row.symbolId,
      confidence:
        row.confidence === 'high' || row.confidence === 'medium' || row.confidence === 'low'
          ? row.confidence
          : 'high',
      evidence: row.evidence,
      path: row.path ?? '',
      kind: row.kind ?? '',
      nameChain: row.nameChain ?? '',
      signature: row.signature ?? '',
      visibility: row.visibility ?? '',
      exportKind: row.exportKind ?? '',
    });
  }
  return map;
}

function* mappingRows(input: {
  assignments: readonly IdentityAssignment[];
  vueDeclarationSet: ReadonlySet<DeclarationRecord>;
  vueMapping: VueMappingResult | null;
}): Generator<MappingRow> {
  for (const assignment of input.assignments) {
    const declaration = assignment.declaration;
    const quality = assignment.mappingQuality;
    if (input.vueDeclarationSet.has(declaration)) {
      const vueDeclaration = declaration as VueDeclaration;
      const anchor = vueDeclaration.generatedAnchor;
      const anchorRef =
        anchor === null
          ? `vue:${vueDeclaration.path}#component`
          : `vue:${vueDeclaration.path}#${anchor.nameLine}:${anchor.nameCol}`;
      const scipSymbol = input.vueMapping?.scipSymbolBySymbolId.get(assignment.symbolId) ?? null;
      yield {
        symbolId: assignment.symbolId,
        engine: 'scip',
        engineRef: scipSymbol ?? '',
        matchQuality: quality,
        evidence: {
          anchor: `${vueDeclaration.path}:${vueDeclaration.nameLine}:${vueDeclaration.nameCol}`,
          descriptor: scipSymbol === null ? '' : scipSymbol.slice(-160),
        },
        analyzerVersion: ANALYZER_VERSION.scip,
      };
      yield {
        symbolId: assignment.symbolId,
        engine: 'ts',
        engineRef: anchorRef,
        matchQuality: anchor === null ? 'unmapped' : quality,
        evidence: { projector: VUE_PROJECTOR_VERSION, synthetic: anchor === null },
        analyzerVersion: ANALYZER_VERSION.typescript,
      };
      yield {
        symbolId: assignment.symbolId,
        engine: 'vue',
        engineRef: anchorRef,
        matchQuality: anchor === null ? 'exact' : quality,
        evidence: {
          projector: VUE_PROJECTOR_VERSION,
          languageCoreVersion: VUE_LANGUAGE_CORE_VERSION,
        },
        analyzerVersion: VUE_LANGUAGE_CORE_VERSION,
      };
      continue;
    }
    const scipSymbol = input.vueMapping?.scipSymbolBySymbolId.get(assignment.symbolId) ?? null;
    void scipSymbol;
    yield {
      symbolId: assignment.symbolId,
      engine: 'scip',
      engineRef: assignment.scipSymbol ?? '',
      matchQuality: quality,
      evidence: {
        anchor: `${declaration.path}:${declaration.nameLine}:${declaration.nameCol}`,
        descriptor: assignment.scipSymbol === null ? '' : assignment.scipSymbol.slice(-160),
      },
      analyzerVersion: ANALYZER_VERSION.scip,
    };
    yield {
      symbolId: assignment.symbolId,
      engine: 'ts',
      engineRef: locatorKey(declaration),
      matchQuality: quality,
      evidence: { kind: declaration.kind, nameChain: declaration.nameChain },
      analyzerVersion: ANALYZER_VERSION.typescript,
    };
  }
}

function emptyStats(eligible = 0): MappingStats {
  return {
    eligible,
    exact: 0,
    structural: 0,
    conflict: 0,
    ambiguous: 0,
    unmapped: eligible,
    mappingSuccessRate: 0,
    falseMatchCount: 0,
    collisions: 0,
  };
}

function unmappedMapping(
  assignments: readonly IdentityAssignment[],
  reason: string,
): MappingResult {
  return {
    symbols: symbolsFromAssignments(assignments, 'unmapped'),
    references: [],
    scipSymbolBySymbolId: new Map(assignments.map((assignment) => [assignment.symbolId, null])),
    scipSymbolToSymbolId: new Map(),
    stats: emptyStats(assignments.length),
    unmappedReasonCounts: { [reason]: assignments.length },
    externalReferences: 0,
    localOrUnmappedReferences: 0,
  };
}

function mergeMappings(
  ts: MappingResult,
  vue: MappingResult | null,
  collisions: number,
): MappingResult {
  if (vue === null) {
    const stats = { ...ts.stats, collisions };
    stats.mappingSuccessRate =
      stats.eligible === 0 ? 0 : (stats.exact + stats.structural) / stats.eligible;
    return {
      ...ts,
      stats,
      scipSymbolBySymbolId: new Map(ts.scipSymbolBySymbolId),
      scipSymbolToSymbolId: new Map(ts.scipSymbolToSymbolId),
    };
  }
  const stats: MappingStats = {
    eligible: ts.stats.eligible + vue.stats.eligible,
    exact: ts.stats.exact + vue.stats.exact,
    structural: ts.stats.structural + vue.stats.structural,
    conflict: ts.stats.conflict + vue.stats.conflict,
    ambiguous: ts.stats.ambiguous + vue.stats.ambiguous,
    unmapped: ts.stats.unmapped + vue.stats.unmapped,
    mappingSuccessRate: 0,
    falseMatchCount: ts.stats.falseMatchCount + vue.stats.falseMatchCount,
    collisions,
  };
  stats.mappingSuccessRate =
    stats.eligible === 0 ? 0 : (stats.exact + stats.structural) / stats.eligible;
  const unmappedReasonCounts: Record<string, number> = { ...ts.unmappedReasonCounts };
  for (const [reason, count] of Object.entries(vue.unmappedReasonCounts)) {
    unmappedReasonCounts[reason] = (unmappedReasonCounts[reason] ?? 0) + count;
  }
  const symbols = [...ts.symbols, ...vue.symbols].sort((left, right) =>
    left.symbolId < right.symbolId ? -1 : left.symbolId > right.symbolId ? 1 : 0,
  );
  const references = [...ts.references, ...vue.references].sort(compareReferences);
  return {
    symbols,
    references,
    scipSymbolBySymbolId: new Map([...ts.scipSymbolBySymbolId, ...vue.scipSymbolBySymbolId]),
    scipSymbolToSymbolId: new Map([...ts.scipSymbolToSymbolId, ...vue.scipSymbolToSymbolId]),
    stats,
    unmappedReasonCounts,
    externalReferences: ts.externalReferences + vue.externalReferences,
    localOrUnmappedReferences: ts.localOrUnmappedReferences + vue.localOrUnmappedReferences,
  };
}

/**
 * Yield array entries while releasing each slot, so the write phase does not
 * keep a second full copy alive next to the SQLite statements
 * (docs/21-phase-00.md: compute-while-writing).
 */
function* drain<T>(items: T[]): Generator<T> {
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] as T;
    items[index] = undefined as unknown as T;
    yield item;
  }
  items.length = 0;
}

function* withBuildId(
  references: Iterable<ReferenceRecord>,
  buildId: string,
): Generator<ReferenceRecord> {
  for (const reference of references) {
    yield { ...reference, buildId };
  }
}

function compareReferences(left: ReferenceRecord, right: ReferenceRecord): number {
  if (left.sourceFile !== right.sourceFile) return left.sourceFile < right.sourceFile ? -1 : 1;
  if (left.line !== right.line) return left.line - right.line;
  if (left.col !== right.col) return left.col - right.col;
  const leftTarget = left.targetSymbolId ?? '';
  const rightTarget = right.targetSymbolId ?? '';
  return leftTarget < rightTarget ? -1 : leftTarget > rightTarget ? 1 : 0;
}

function zeroVueSummary(files: number): VueAnalysisSummary {
  return {
    files,
    projected: 0,
    failed: 0,
    symbols: 0,
    mappedSymbols: 0,
    unmappedSymbols: 0,
    filteredInternal: 0,
    components: 0,
    propsCoverage: { resolved: 0, total: 0, unresolved: [] },
    templateEdges: { total: 0, certain: 0, heuristic: 0, dynamicUnresolved: 0 },
    unmappedReasons: {},
    errors: [],
  };
}

function buildVueSummary(input: {
  vueFiles: number;
  projections: readonly VueProjection[];
  declarations: readonly VueDeclaration[];
  components: readonly ComponentDraft[];
  vueMapping: VueMappingResult | null;
  declarationFilteredInternal: number;
  errors: readonly string[];
}): VueAnalysisSummary {
  const syntheticComponents = input.declarations.filter(
    (declaration) => declaration.syntheticComponent,
  ).length;
  const stats = input.vueMapping?.stats;
  const propsCoverage: VueAnalysisSummary['propsCoverage'] = {
    resolved: 0,
    total: 0,
    unresolved: [],
  };
  for (const component of input.components) {
    propsCoverage.resolved += component.propsCoverage.resolved;
    propsCoverage.total += component.propsCoverage.total;
    for (const entry of component.propsCoverage.unresolved) {
      propsCoverage.unresolved.push({ ...entry, name: `${component.name}.${entry.name}` });
    }
  }
  return {
    files: input.vueFiles,
    projected: input.projections.length,
    failed: input.vueFiles - input.projections.length,
    symbols: input.declarations.length,
    mappedSymbols: (stats?.exact ?? 0) + (stats?.structural ?? 0),
    unmappedSymbols: (stats?.unmapped ?? 0) + syntheticComponents,
    filteredInternal: input.declarationFilteredInternal + (input.vueMapping?.filteredInternal ?? 0),
    components: input.components.length,
    propsCoverage,
    templateEdges: input.vueMapping?.templateEdges ?? {
      total: 0,
      certain: 0,
      heuristic: 0,
      dynamicUnresolved: 0,
    },
    unmappedReasons: {
      ...(input.vueMapping?.unmappedReasonCounts ?? {}),
      'synthetic-component':
        input.vueMapping?.unmappedReasonCounts['synthetic-component'] ?? syntheticComponents,
    },
    errors: input.errors.slice(0, 20),
  };
}

function emptySurface(root: RootCandidate, warnings: string[] = []): SurfaceRootSnapshot {
  return {
    surfaceVersion: 1,
    rootId: root.rootId,
    rootPath: root.rootPath,
    packageName: root.packageName,
    buildId: '',
    buildFingerprint: '',
    packageVersion: null,
    surfaceHash: 'sh_aaaaaaaaaaaaaaaa',
    entries: [],
    internal: [],
    opaque: [],
    deprecated: [],
    warnings,
  };
}

/**
 * Cheap inputs the build layer hands to `analyzeRoot` so the experimental
 * narrow file fast path can validate the previous build state against the
 * current one. `null` means the flag is off and the code path is untouched.
 */
export interface FastPathRequest {
  rootSetHash: string;
  tsconfigHash: string;
  changePlan: RootChangePlan | null;
  mode: 'full' | 'incremental';
}

async function analyzeRoot(
  root: RootCandidate,
  effective: EffectiveRootConfig,
  options: BuildOptions,
  tmpToken: string,
  startedAt: string,
  flags: DegradationFlags,
  fastPathRequest: FastPathRequest | null = null,
  cacheFastPathSnapshot = false,
): Promise<RootAnalysis> {
  const rootAbs = root.absolutePath;
  const ignore = new IgnoreMatcher(effective.ignore);
  const tsconfig = readTsconfig(
    rootAbs,
    root.tsconfigRelativePath ?? `${root.rootPath}/tsconfig.json`,
  );
  const degraded: string[] = [];
  if (!tsconfig.ok) degraded.push('syntax-only');

  const scanStarted = Date.now();
  const scan = scanFiles({
    projectRoot: options.projectRoot,
    rootPath: rootAbs,
    absoluteRoot: rootAbs,
    ignore,
    tsconfigFileNames: tsconfig.ok ? tsconfig.fileNames : undefined,
  });
  const scanMs = Date.now() - scanStarted;
  if (scan.filesFailed.length > 0) degraded.push('files-failed');
  if (scan.filesSkippedBySize > 0) degraded.push('files-skipped-by-size');
  if (options.signal?.aborted) {
    throw nexusError('E20', 'build cancelled', {
      reason: 'abort signal received after scan',
      suggestion: 'Re-run update; the previous committed index is untouched.',
    });
  }
  const tsFiles = scan.files.filter((file) => file.language !== 'vue');
  const vueFiles = scan.files.filter((file) => file.language === 'vue');
  emit(options, {
    type: 'scan',
    rootId: root.rootId,
    message: `${scan.files.length} files (${tsFiles.length} TS/TSX, ${vueFiles.length} Vue; ${scan.filesIgnored} ignored, ${scan.filesFailed.length} failed)`,
  });

  // --- Experimental narrow file fast path: eligibility (no analysis) --------
  let fastPathEvaluation: Extract<FastPathEvaluation, { status: 'eligible' }> | null = null;
  let fastPathStatus: FastPathSummary['status'] | null =
    fastPathRequest === null ? null : 'disabled';
  let fastPathReasonCode: string | null = null;
  let fastPathDetail = '';
  let fastPathChangedPath: string | null = null;
  let fastPathSingleScipMs: number | null = null;
  if (fastPathRequest !== null && !tsconfig.ok) {
    fastPathStatus = 'fallback';
    fastPathReasonCode = 'old-build-mismatch';
    fastPathDetail = 'tsconfig is not usable (syntax-only root)';
  } else if (fastPathRequest !== null) {
    try {
      const evaluation = evaluateFastPath({
        projectRoot: options.projectRoot,
        rootId: root.rootId,
        rootPath: root.rootPath,
        rootSetHash: fastPathRequest.rootSetHash,
        configHash: effective.configHash,
        tsconfigHash: fastPathRequest.tsconfigHash,
        changePlan: fastPathRequest.changePlan,
        mode: fastPathRequest.mode,
        hasVueFiles: vueFiles.length > 0,
        previousSymbolIds: previousSymbolIdsFor(options.projectRoot, root.rootId),
      });
      if (evaluation.status === 'eligible') {
        fastPathEvaluation = evaluation;
        fastPathStatus = 'fallback';
        fastPathReasonCode = 'scip-single-file-failed';
        fastPathDetail = 'eligible; single-file SCIP not executed';
        fastPathChangedPath = evaluation.changedPath;
      } else {
        fastPathStatus = 'fallback';
        fastPathReasonCode = evaluation.reasonCode;
        fastPathDetail = evaluation.detail;
        fastPathChangedPath = evaluation.changedPath;
      }
    } catch (error) {
      fastPathStatus = 'fallback';
      fastPathReasonCode = 'fastpath-error';
      fastPathDetail = error instanceof Error ? error.message : String(error);
    }
  }

  const analyzeStarted = Date.now();
  const scannedNames = new Set(tsFiles.map((file) => file.absolutePath));
  const fileNames = tsconfig.ok
    ? tsconfig.fileNames.filter((fileName) => scannedNames.has(path.resolve(fileName)))
    : tsFiles.map((file) => file.absolutePath);
  const program = createSyntaxProgram(fileNames, tsconfig.options);
  const semanticProgram = tsconfig.ok
    ? ts.createProgram({
        rootNames: [...fileNames],
        options: {
          ...(tsconfig.options as ts.CompilerOptions),
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
      })
    : program;
  const checker = semanticProgram.getTypeChecker();
  const tsDeclarations = collectDeclarations(program, rootAbs, options.projectRoot, root.rootId);

  const projections: VueProjection[] = [];
  let shadow: ShadowProject | null = null;
  let vueDeclarations: VueDeclaration[] = [];
  let vueComponentDrafts: ComponentDraft[] = [];
  let vueDeclarationFilteredInternal = 0;
  let vueMapping: VueMappingResult | null = null;
  let vueScriptCalls: VueCallCandidate[] = [];
  let tsIndex: ScipIndexData | null = null;
  let shadowDocuments: ScipDocument[] = [];
  let vueFilteredByFile = new Map<string, number>();
  let scipMs = 0;
  const vueErrors: string[] = [];

  const vueStarted = Date.now();
  if (tsconfig.ok && vueFiles.length > 0) {
    const projectionStarted = Date.now();
    for (const file of vueFiles) {
      const result = projectVueFile({
        projectRoot: options.projectRoot,
        rootAbsolutePath: rootAbs,
        filePath: file.absolutePath,
        compilerOptions: tsconfig.options as ts.CompilerOptions,
      });
      if (result.ok) projections.push(result.projection);
      else {
        degraded.push('vue-projection-failed');
        vueErrors.push(`${result.error.path}: ${result.error.reason}`);
      }
    }
    emit(options, {
      type: 'vue',
      rootId: root.rootId,
      message: `${projections.length}/${vueFiles.length} SFCs projected in ${Date.now() - projectionStarted}ms`,
    });
    if (projections.length > 0) {
      try {
        shadow = writeShadowProject({
          projectRoot: options.projectRoot,
          rootAbsolutePath: rootAbs,
          tmpToken,
          projections,
          tsconfigFileNames: tsconfig.fileNames,
          compilerOptions: tsconfig.options as ts.CompilerOptions,
        });
        const scipStarted = Date.now();
        const run = await runScipIndex({
          projectRoot: options.projectRoot,
          rootPath: rootAbs,
          outputPath: path.join(shadow.shadowRoot, 'index.scip'),
          tsconfigPath: shadow.tsconfigPath,
        });
        const rawIndex = readScipIndex(run.indexPath);
        scipMs = Date.now() - scipStarted;
        const prefix = shadow.documentPrefix.replace(/\/+$/, '');
        const isShadowDocument = (documentPath: string): boolean =>
          documentPath === prefix || documentPath.startsWith(`${prefix}/`);
        const tsDocuments = rawIndex.documents.filter(
          (document) => !isShadowDocument(document.path),
        );
        shadowDocuments = rawIndex.documents.filter((document) => isShadowDocument(document.path));
        tsIndex = normalizeScipPaths({ ...rawIndex, documents: tsDocuments }, root.rootPath);
        const shadowProgram = ts.createProgram({
          rootNames: [...tsconfig.fileNames, ...shadow.shadowFiles],
          options: {
            ...(tsconfig.options as ts.CompilerOptions),
            allowArbitraryExtensions: true,
            noEmit: true,
            rootDirs: [
              shadow.shadowRoot,
              rootAbs,
              ...((tsconfig.options as ts.CompilerOptions).rootDirs ?? []),
            ],
          },
        });
        const collected = collectVueSymbols({
          program: shadowProgram,
          projectRoot: options.projectRoot,
          rootAbs,
          rootId: root.rootId,
          projections,
          shadowAbsoluteByProjectPath: shadow.shadowAbsoluteByProjectPath,
          shadowDocPathByProjectPath: shadow.shadowDocPathByProjectPath,
        });
        vueDeclarations = collected.declarations;
        vueComponentDrafts = collected.components;
        vueDeclarationFilteredInternal = collected.filteredInternal;
        vueFilteredByFile = collected.filteredInternalByFile;
        if (!flags.disableCalls) {
          // Extract while the shadow program is still alive; only the mapped
          // `.vue` candidates survive the cleanup below.
          vueScriptCalls = collectVueScriptCalls({
            program: shadowProgram,
            projectRoot: options.projectRoot,
            rootAbs,
            projections,
            shadowAbsoluteByProjectPath: shadow.shadowAbsoluteByProjectPath,
          });
        }
        if (collected.errors.length > 0) {
          degraded.push('vue-projection-failed');
          for (const error of collected.errors) vueErrors.push(error);
        }
        emit(options, {
          type: 'vue',
          rootId: root.rootId,
          message: `${vueDeclarations.length} Vue declarations, ${vueComponentDrafts.length} components`,
        });
      } finally {
        shadow?.cleanup();
      }
    }
  } else if (vueFiles.length > 0) {
    degraded.push('vue-syntax-only');
  }
  // Phase 01 path: no usable SFC projection (or no `.vue` files) still needs the
  // TS/TSX SCIP index.
  if (tsIndex === null && tsconfig.ok) {
    const scipStarted = Date.now();
    if (fastPathEvaluation !== null) {
      // Experimental narrow fast path: index only the changed file and replay
      // the previous build's documents for every other file. Any doubt (spawn
      // failure, document mismatch, abort) degrades to the normal full run.
      try {
        const fresh = await runSingleFileScip({
          projectRoot: options.projectRoot,
          rootAbsolutePath: rootAbs,
          absoluteFilePath: fastPathEvaluation.absolutePath,
          compilerOptions: (tsconfig.options ?? {}) as ts.CompilerOptions,
          tmpDir: path.join(options.projectRoot, '.nexus', 'tmp', tmpToken, 'fastpath'),
          // Ambient/global declarations keep the single-file program's
          // resolution equal to the full program (ANX-A02): tsconfig `.d.ts`
          // files plus ordinary `.ts`/`.tsx` modules with global augmentations
          // (e.g. `declare global` in src/env.ts).
          declarationFiles: [
            ...(tsconfig.ok
              ? tsconfig.fileNames.filter((fileName) => fileName.endsWith('.d.ts'))
              : []),
            ...collectAmbientContextFiles(scan.files),
          ],
        });
        if (options.signal?.aborted) {
          throw nexusError('E20', 'build cancelled', {
            reason: 'abort signal received during single-file SCIP',
            suggestion: 'Re-run update; the previous committed index is untouched.',
          });
        }
        const cachedDocument = fastPathEvaluation.snapshot.documents.find(
          (document) => document.path === fastPathEvaluation?.changedPath,
        );
        const normalized = normalizeScipPaths(
          {
            metadata: fastPathEvaluation.snapshot.metadata,
            documents: [fresh.document],
            externalSymbols: [],
          },
          root.rootPath,
        ).documents[0];
        if (
          cachedDocument === undefined ||
          normalized === undefined ||
          normalized.path !== cachedDocument.path
        ) {
          fastPathStatus = 'fallback';
          fastPathReasonCode = 'scip-document-mismatch';
          fastPathDetail = 'cached SCIP document for the changed file is missing';
        } else if (!scipDocumentMatches(cachedDocument, normalized)) {
          fastPathStatus = 'fallback';
          fastPathReasonCode = 'scip-document-mismatch';
          fastPathDetail = 'single-file SCIP resolved project definitions differently';
        } else {
          const documents = fastPathEvaluation.snapshot.documents.map((document) =>
            document.path === cachedDocument.path ? normalized : document,
          );
          tsIndex = {
            metadata: fastPathEvaluation.snapshot.metadata,
            documents,
            externalSymbols: [],
          };
          scipMs = Date.now() - scipStarted;
          fastPathStatus = 'applied';
          fastPathReasonCode = null;
          fastPathDetail = 'per-file SCIP document replayed from the previous build';
          fastPathSingleScipMs = fresh.durationMs;
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        fastPathStatus = 'fallback';
        fastPathReasonCode = 'scip-single-file-failed';
        fastPathDetail = error instanceof Error ? error.message : String(error);
      }
    }
    if (tsIndex === null) {
      const scipOutput = path.join(options.projectRoot, '.nexus', 'tmp', tmpToken, 'index.scip');
      const run = await runScipIndex({
        projectRoot: options.projectRoot,
        rootPath: rootAbs,
        outputPath: scipOutput,
      });
      tsIndex = normalizeScipPaths(readScipIndex(run.indexPath), root.rootPath);
      scipMs = Date.now() - scipStarted;
    }
    emit(options, {
      type: 'scip',
      rootId: root.rootId,
      message: `${tsIndex.documents.length} documents in ${scipMs}ms`,
    });
  }
  const vueMs = Math.max(Date.now() - vueStarted - scipMs, 0);
  if (options.signal?.aborted) {
    throw nexusError('E20', 'build cancelled', {
      reason: 'abort signal received after semantic analysis',
      suggestion: 'Re-run update; the previous committed index is untouched.',
    });
  }

  const previous = toPreviousIdentities(
    readPreviousIdentities(databasePath(options.projectRoot, root.rootId)),
  );
  const allDeclarations = [...tsDeclarations, ...vueDeclarations];
  const { assignments, collisions } = assignIdentities(allDeclarations, root.rootId, previous);
  const alias = computeImportAliasRedirect(assignments);
  if (collisions > 0) degraded.push('hash-collisions');
  const vueDeclarationSet = new Set<DeclarationRecord>(vueDeclarations);
  const tsAssignments = assignments.filter(
    (assignment) => !vueDeclarationSet.has(assignment.declaration),
  );
  const vueAssignments = assignments.filter((assignment) =>
    vueDeclarationSet.has(assignment.declaration),
  );

  const mapStarted = Date.now();
  const tsMapping =
    tsIndex === null
      ? unmappedMapping(tsAssignments, tsconfig.ok ? 'no-scip-index' : 'syntax-only')
      : mapSymbolsAndReferences({
          index: tsIndex,
          assignments: tsAssignments,
          sourceFiles: sourceFileMap(program, rootAbs, options.projectRoot),
          buildId: '',
        });
  if (tsMapping.stats.conflict > 0) degraded.push('mapping-conflicts');
  if (tsIndex !== null && vueAssignments.length > 0 && shadowDocuments.length > 0) {
    const currentTsMapping = tsMapping;
    vueMapping = mapVueSymbolsAndReferences({
      buildId: '',
      projections,
      documents: shadowDocuments,
      assignments: vueAssignments,
      tsScipSymbolToSymbolId: currentTsMapping.scipSymbolToSymbolId,
      components: vueComponentDrafts,
      aliasRedirect: alias.redirect,
    });
    if (vueMapping.stats.conflict > 0) degraded.push('vue-mapping-conflicts');
    if (vueMapping.stats.unmapped > 0) degraded.push('vue-unmapped');
  }
  const mapping = mergeMappings(tsMapping, vueMapping, collisions);
  if (vueMapping !== null && vueMapping.componentSymbolByPath.size > 0) {
    // `.vue` imports in TS/TSX files are invisible to `ts.resolveModuleName`, so
    // the SCIP symbol pass cannot emit them; add the certain import edges here.
    const scannedPaths = new Set(scan.files.map((file) => file.path));
    const vueImports = collectVueImportReferences({
      projectRoot: options.projectRoot,
      rootAbs,
      buildId: '',
      program: semanticProgram,
      compilerOptions: tsconfig.options as ts.CompilerOptions,
      scannedPaths,
      componentSymbolByPath: vueMapping.componentSymbolByPath,
    });
    if (vueImports.length > 0) {
      const seen = new Set(
        mapping.references.map(
          (reference) =>
            `${reference.sourceFile}\u0000${reference.line}\u0000${reference.col}\u0000${reference.targetSymbolId ?? ''}`,
        ),
      );
      for (const reference of vueImports) {
        const key = `${reference.sourceFile}\u0000${reference.line}\u0000${reference.col}\u0000${reference.targetSymbolId ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        mapping.references.push(reference);
      }
      mapping.references.sort(compareReferences);
    }
  }
  const mapMs = Date.now() - mapStarted;
  const graphStarted = Date.now();
  const callerInfo =
    options.workspaceRoots?.find((entry) => entry.rootId === root.rootId) ??
    loadWorkspaceRootInfo({
      projectRoot: options.projectRoot,
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
    });
  const graph = buildGraph({
    projectRoot: options.projectRoot,
    rootAbs,
    rootId: root.rootId,
    rootPath: root.rootPath,
    files: scan.files,
    program: semanticProgram,
    checker,
    assignments,
    crossRoot: new CrossRootResolver({
      projectRoot: options.projectRoot,
      caller: callerInfo,
      roots: options.workspaceRoots ?? [],
    }),
    architecture: effective.architecture,
    style: {
      aliases: effective.style.aliases,
      extensions: effective.style.extensions,
    },
    coverage: {
      filesIgnored: scan.filesIgnored,
      filesSkippedBySize: scan.filesSkippedBySize,
      filesFailed: scan.filesFailed.map((entry) => entry.path),
      unmappedSymbols: mapping.stats.unmapped,
    },
    skipCalls: flags.disableCalls,
    vueScriptCalls,
  });
  const graphMs = Date.now() - graphStarted;
  if (graph.warnings.length > 0) degraded.push('architecture-warnings');

  const vue = buildVueSummary({
    vueFiles: vueFiles.length,
    projections,
    declarations: vueDeclarations,
    components: vueComponentDrafts,
    vueMapping,
    declarationFilteredInternal: vueDeclarationFilteredInternal,
    errors: vueErrors,
  });
  const components: ComponentRecord[] = [];
  if (vueMapping !== null) {
    const assignmentByDeclaration = new Map<DeclarationRecord, IdentityAssignment>();
    for (const assignment of vueAssignments) {
      assignmentByDeclaration.set(assignment.declaration, assignment);
    }
    for (const draft of vueComponentDrafts) {
      const assignment = assignmentByDeclaration.get(draft.declaration);
      if (assignment === undefined) continue;
      components.push({
        symbolId: assignment.symbolId,
        name: draft.name,
        props: draft.props,
        emits: draft.emits,
        slots: draft.slots,
        propsCoverage: draft.propsCoverage,
        analysisEngine: draft.analysisEngine,
        source: draft.source,
      });
    }
  }
  const vueFileMeta: VueFileMetaRecord[] = projections.map((projection) => ({
    path: projection.path,
    sourceHash: projection.sourceHash,
    projectorVersion: projection.projectorVersion,
    languageCoreVersion: projection.languageCoreVersion,
    generatedBytes: projection.generatedBytes,
    generatedAt: startedAt,
    filteredInternal:
      (vueMapping?.perFile.get(projection.path)?.filteredInternal ?? 0) +
      (vueFilteredByFile.get(projection.path) ?? 0),
    templateEdges: vueMapping?.perFile.get(projection.path)?.templateEdges ?? 0,
  }));
  if (vueErrors.length > 0) {
    // Errors are already reflected by `vue-projection-failed`; keep a bounded
    // reason list in the manifest warnings only.
    degraded.push('vue-errors');
  }
  const rootPrefix =
    root.rootPath === '.' || root.rootPath === ''
      ? ''
      : `${root.rootPath.replace(/^\.\//, '').replace(/\/+$/, '')}/`;
  const rootRelativeFiles = scan.files.map((file) =>
    rootPrefix !== '' && file.path.startsWith(rootPrefix)
      ? file.path.slice(rootPrefix.length)
      : file.path,
  );
  let surface: SurfaceRootSnapshot;
  try {
    surface = buildSurface({
      projectRoot: options.projectRoot,
      rootAbs,
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
      buildId: '',
      buildFingerprint: '',
      programs: program,
      files: rootRelativeFiles,
      symbols: mapping.symbols,
      components,
      config: effective.surface,
      moduleByPath: graph.moduleByPath,
    });
    if (surface.warnings.length > 0) {
      degraded.push('surface-warnings');
    }
  } catch (error) {
    degraded.push('surface-failed');
    surface = emptySurface(root, [
      `surface build failed: ${error instanceof Error ? error.message : String(error)}`,
    ]);
  }
  return {
    scan,
    tsconfigOk: tsconfig.ok,
    assignments,
    collisions,
    mapping,
    vueMapping,
    vueDeclarationSet,
    components,
    vueFileMeta,
    surface,
    graph,
    vue,
    degraded: [...new Set(degraded)].sort(),
    fastPath:
      fastPathStatus === null
        ? null
        : {
            status: fastPathStatus,
            reasonCode: fastPathReasonCode,
            detail: fastPathDetail,
            changedPath: fastPathChangedPath,
            singleScipMs: fastPathSingleScipMs,
          },
    cacheableScip:
      cacheFastPathSnapshot && vueFiles.length === 0 && tsIndex !== null
        ? { metadata: tsIndex.metadata, documents: tsIndex.documents }
        : null,
    timings: {
      scanMs,
      analyzeMs: Date.now() - analyzeStarted,
      vueMs: Math.max(vueMs, 0),
      scipMs,
      mapMs,
      graphMs,
    },
  };
}

export interface RootBuildOutcome {
  rootId: string;
  ok: true;
  buildId: string;
  buildFingerprint: string;
  files: number;
  symbols: number;
  references: number;
  dependencies: number;
  calls: number;
  tests: number;
  coverage: RootManifest['coverage'];
  vue: VueAnalysisSummary;
  degraded: string[];
  peakRssMB: number;
  mode: 'full' | 'incremental';
  changed: RootManifest['changed'];
  invalidatedFiles: string[];
}

function coverageOf(analysis: RootAnalysis): RootManifest['coverage'] {
  const resolved = analysis.mapping.references.filter(
    (reference) => reference.relationClass === 'certain',
  ).length;
  const unresolved = analysis.mapping.references.filter(
    (reference) => reference.relationClass !== 'certain',
  ).length;
  const eligible = analysis.mapping.stats.eligible;
  return {
    filesCovered: analysis.scan.files.length,
    filesSkipped: analysis.scan.outsideRoot.length,
    filesIgnored: analysis.scan.filesIgnored,
    filesFailed: analysis.scan.filesFailed.length,
    resolved,
    unresolved,
    unmapped: analysis.mapping.stats.unmapped,
    filteredInternal: analysis.vue.filteredInternal,
    semanticCoverage:
      analysis.tsconfigOk && eligible > 0 ? analysis.mapping.stats.mappingSuccessRate : null,
    filesSkippedBySize: analysis.scan.filesSkippedBySize,
    filesOutsideRoot: analysis.scan.outsideRoot.length,
    hashCollisions: analysis.collisions,
    styleFiles: analysis.graph.stats.style.files,
    styleEdges: analysis.graph.stats.style.edges,
    styleResolved: analysis.graph.stats.style.resolved,
    styleUnresolved: analysis.graph.stats.style.unresolved,
    dependencies: analysis.graph.dependencies.length,
    calls: analysis.graph.calls.length,
    crossRootEdges: analysis.graph.stats.crossRootEdges,
    architectureViolations: analysis.graph.architectureViolations.length,
  };
}

function configLoads(projectRoot: string, loaded: LoadedConfig): RootManifest['configLoads'] {
  if (loaded.sourcePath === null || loaded.contentHash === null) return [];
  return [
    {
      path: relativePosix(projectRoot, loaded.sourcePath),
      contentHash: loaded.contentHash,
      authorization: loaded.authorization,
      durationMs: loaded.loadDurationMs,
      result: 'ok',
    },
  ];
}

async function buildRoot(input: {
  root: RootCandidate;
  effective: EffectiveRootConfig;
  options: BuildOptions;
  sqliteVersion: string;
  rootSetHash: string;
  startedAt: string;
  mode: 'full' | 'incremental';
  changePlan: RootChangePlan | null;
  flags: DegradationFlags;
  gitCommit: string | null;
}): Promise<RootBuildOutcome> {
  const { root, options, sqliteVersion, rootSetHash, startedAt, mode, changePlan, flags } = input;
  const projectRoot = options.projectRoot;
  recoverPending(databasePath(projectRoot, root.rootId));
  beginIndexing(projectRoot, root.rootId, 'scan');
  const sampler = memorySampler();
  const totalStarted = Date.now();
  const tmpToken = `${root.rootId}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  try {
    if (options.signal?.aborted) {
      throw nexusError('E20', 'build cancelled', {
        reason: 'abort signal received before analysis',
        suggestion: 'Re-run update when the interruption is over; the previous index is intact.',
      });
    }
    updateIndexingPhase(projectRoot, root.rootId, 'analyze');
    // The experimental fast path is opt-in twice over: configuration
    // (`experimental.fileFastPath`) or the internal `NEXUS_FILE_FASTPATH=1`
    // probe variable. Both default off; nothing changes when neither is set.
    const fastPathEnabled =
      fileFastPathEnabled() || options.loadedConfig.config?.experimental.fileFastPath === true;
    const fastPathRequest: FastPathRequest | null =
      fastPathEnabled && mode === 'incremental'
        ? {
            rootSetHash,
            tsconfigHash: computeTsconfigHash(
              root.absolutePath,
              root.tsconfigRelativePath ?? `${root.rootPath}/tsconfig.json`,
            ),
            changePlan,
            mode,
          }
        : null;
    if (fastPathEnabled && fastPathRequest === null) {
      emit(options, {
        type: 'scip',
        rootId: root.rootId,
        message: `fastpath-disabled reason=not-an-incremental-update mode=${mode}`,
      });
    }
    const analysis = await analyzeRoot(
      root,
      input.effective,
      options,
      tmpToken,
      startedAt,
      flags,
      fastPathRequest,
      fastPathEnabled,
    );
    if (analysis.fastPath !== null) {
      // Structured log only (docs/20-prohibitions.md 20.6 / docs/24 §24.4):
      // no manifest field is added, and nothing is printed when the internal
      // flag is off.
      const summary = analysis.fastPath;
      emit(options, {
        type: 'scip',
        rootId: root.rootId,
        message:
          `fastpath-${summary.status}` +
          (summary.reasonCode === null ? '' : ` reason=${summary.reasonCode}`) +
          (summary.changedPath === null ? '' : ` file=${summary.changedPath}`) +
          (summary.singleScipMs === null ? '' : ` singleScipMs=${summary.singleScipMs}`) +
          ` detail=${summary.detail}`,
      });
    }
    updateIndexingPhase(projectRoot, root.rootId, 'write');
    const degraded = [...new Set(analysis.degraded)].sort();
    if (flags.disableCalls) degraded.push('calls-off');
    if (flags.chunked) degraded.push('chunked');
    if (flags.reduceVueProjection) degraded.push('vue-projection-reduced');
    const sortedDegraded = [...new Set(degraded)].sort();
    const tsconfigHash = computeTsconfigHash(
      root.absolutePath,
      root.tsconfigRelativePath ?? `${root.rootPath}/tsconfig.json`,
    );
    // ANX-A01: dependency manifests are fingerprint inputs (docs/12 §12.1).
    const packageHash = computePackageHash(options.projectRoot, root.absolutePath);
    // ANX-A12: effective ignore rules + built-in baseline (docs/12 §12.5).
    const ignoreFingerprintHash = computeIgnoreFingerprintHash(input.effective.ignoreHash);
    const fields: BuildFingerprintFields = {
      filesHash: filesHash(analysis.scan.files),
      configHash: input.effective.configHash,
      tsconfigHash,
      packageHash,
      ignoreHash: ignoreFingerprintHash,
      schemaVersion: SCHEMA_VERSION,
      analyzerVersion: ANALYZER_VERSION,
      rootSetHash,
      nodeVersion: process.versions.node,
      sqliteVersion,
      platform: platformId(),
      degraded: sortedDegraded,
    };
    const buildFingerprint = computeBuildFingerprint(fields);
    const buildId = `b_${buildFingerprint.slice(3, 11)}_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const coverage = coverageOf(analysis);
    const writeStarted = Date.now();
    emit(options, {
      type: 'write',
      rootId: root.rootId,
      // Keep the summary ("N symbols, M references") for `root-done` only: a
      // non-TTY reporter prints every event, and duplicating the counts per
      // root was user-visible noise.
      message: `committing ${analysis.scan.files.length} files`,
    });
    const committed = commitBuild({
      dbPath: databasePath(projectRoot, root.rootId),
      rootId: root.rootId,
      buildId,
      buildFingerprint,
      startedAt,
      finishedAt: new Date().toISOString(),
      fields,
      files: analysis.scan.files,
      symbols: drain(analysis.mapping.symbols),
      references: withBuildId(drain(analysis.mapping.references), buildId),
      dependencies: analysis.graph.dependencies,
      calls: analysis.graph.calls,
      architectureModules: analysis.graph.architectureModules,
      architectureViolations: analysis.graph.architectureViolations,
      mappingRows: mappingRows({
        assignments: analysis.assignments,
        vueDeclarationSet: analysis.vueDeclarationSet,
        vueMapping: analysis.vueMapping,
      }),
      components: analysis.components,
      vueFileMeta: analysis.vueFileMeta,
    });
    const surface = {
      ...analysis.surface,
      buildId,
      buildFingerprint,
      warnings: [...analysis.surface.warnings],
    };
    crashPoint('after-flip-before-manifest');
    const writeMs = Date.now() - writeStarted;
    const builtAt = new Date().toISOString();
    const sizes = dbSizes(databasePath(projectRoot, root.rootId));
    const peakRssMB = sampler.stop();
    const byType: Record<string, number> = {};
    const byConfidence: Record<string, number> = {};
    for (const dependency of analysis.graph.dependencies) {
      byType[dependency.depType] = (byType[dependency.depType] ?? 0) + 1;
      byConfidence[dependency.confidence] = (byConfidence[dependency.confidence] ?? 0) + 1;
    }
    for (const call of analysis.graph.calls) {
      byType.call = (byType.call ?? 0) + 1;
      byConfidence[call.confidence] = (byConfidence[call.confidence] ?? 0) + 1;
    }
    const manifest: RootManifest = {
      schemaVersion: SCHEMA_VERSION,
      indexVersion: 2,
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
      tsconfig: root.tsconfigRelativePath,
      buildId,
      buildFingerprint,
      filesHash: fields.filesHash,
      configHash: input.effective.configHash,
      tsconfigHash,
      packageHash,
      fingerprintIgnoreHash: ignoreFingerprintHash,
      tsconfigMtimeMs: tsconfigStat(root.absolutePath).mtimeMs,
      tsconfigSize: tsconfigStat(root.absolutePath).size,
      statHash: statHash(analysis.scan.files),
      rootSetHash,
      ignoreHash: input.effective.ignoreHash,
      analyzerVersion: ANALYZER_VERSION,
      nodeVersion: process.versions.node,
      sqliteVersion,
      platform: platformId(),
      state: 'ready',
      staleness: 'fresh',
      counts: {
        files: committed.counts.files,
        symbols: committed.counts.symbols,
        references: committed.counts.references,
        unresolvedReferences: coverage.unresolved,
        dependencies: committed.counts.dependencies,
        calls: committed.counts.calls,
        tests: committed.counts.tests,
      },
      coverage,
      graph: {
        dependencies: analysis.graph.dependencies.length,
        calls: analysis.graph.calls.length,
        tests: committed.counts.tests,
        styleEdges: analysis.graph.stats.style.edges,
        crossRootEdges: analysis.graph.stats.crossRootEdges,
        architectureViolations: analysis.graph.architectureViolations.length,
        byConfidence,
        byType,
      },
      blindSpots: analysis.graph.blindSpots,
      vue: analysis.vue,
      stats: {
        exact: analysis.mapping.stats.exact,
        structural: analysis.mapping.stats.structural,
        conflict: analysis.mapping.stats.conflict,
        unmapped: analysis.mapping.stats.unmapped,
        externalReferences: analysis.mapping.externalReferences,
        localOrUnmappedReferences: analysis.mapping.localOrUnmappedReferences,
        mappingSuccessRate: analysis.mapping.stats.mappingSuccessRate,
        falseMatchCount: analysis.mapping.stats.falseMatchCount,
      },
      timings: {
        scanMs: analysis.timings.scanMs,
        analyzeMs: analysis.timings.analyzeMs,
        vueMs: analysis.timings.vueMs,
        scipMs: analysis.timings.scipMs,
        mapMs: analysis.timings.mapMs,
        graphMs: analysis.timings.graphMs,
        writeMs,
        writeBatches: committed.writeBatches,
        totalMs: Date.now() - totalStarted,
      },
      memory: {
        peakRssMB,
        scipPeakRssMB: null,
        scipPeakRssUnavailableReason:
          'SCIP runs in a child process; child RSS sampling is not provided in Phase 01/02/03',
      },
      dbBytes: sizes.dbBytes,
      walBytes: sizes.walBytes,
      surfaceHash: surface.surfaceHash,
      surfaceEntries: surface.entries.length,
      degraded: sortedDegraded,
      warnings: [
        ...sortedDegraded.map((entry) => ({
          code: entry === 'syntax-only' ? 'E03' : entry.startsWith('vue') ? 'E11' : 'E11',
          message: `degraded: ${entry}`,
          severity: 'warning' as const,
        })),
        ...surface.warnings.map((message) => ({
          code: 'E11' as const,
          message: `surface: ${message}`,
          severity: 'warning' as const,
        })),
      ],
      configLoads: configLoads(projectRoot, options.loadedConfig),
      gitCommit: input.gitCommit,
      mode,
      changed:
        changePlan === null
          ? undefined
          : {
              ...changePlan.counts,
              reasons: changePlan.reasons,
              files: changePlan.files.slice(0, 50).map((entry) => entry.path),
            },
      invalidatedFiles: changePlan?.invalidatedFiles.slice(0, 200) ?? [],
      lastIntegrityCheck:
        readManifest(manifestPath(projectRoot, root.rootId)).manifest?.lastIntegrityCheck ?? null,
      recoveryEvents:
        readManifest(manifestPath(projectRoot, root.rootId)).manifest?.recoveryEvents ?? [],
      recovered: false,
      resources: options.resourceInfo,
      builtAt,
      lastSuccessAt: builtAt,
      lastFailureAt: null,
      lastFailureCode: null,
    };
    writeManifestAtomic(manifestPath(projectRoot, root.rootId), manifest);
    crashPoint('after-manifest-before-surface');
    writeSurface(projectRoot, surface);
    if (fastPathEnabled && analysis.cacheableScip !== null) {
      // Disposable derived data (docs/12-indexing.md 12.3.4): only written when
      // the experimental flag is on, never read for correctness without the
      // buildId/filesHash match, and never used to answer a query.
      const snapshot = writeFastPathSnapshot({
        projectRoot,
        rootId: root.rootId,
        manifest,
        metadata: analysis.cacheableScip.metadata,
        documents: analysis.cacheableScip.documents,
        files: analysis.scan.files.map((file) => ({
          path: file.path,
          sourceHash: file.sourceHash,
          absolutePath: file.absolutePath,
        })),
      });
      if (!snapshot.written) {
        emit(options, {
          type: 'scip',
          rootId: root.rootId,
          message: `fastpath-cache-skipped reason=${snapshot.reason ?? 'unknown'}`,
        });
      }
    }
    crashPoint('after-surface-before-workspace');
    fs.rmSync(path.join(projectRoot, '.nexus', 'tmp', tmpToken), { recursive: true, force: true });
    return {
      rootId: root.rootId,
      ok: true,
      buildId,
      buildFingerprint,
      files: committed.counts.files,
      symbols: committed.counts.symbols,
      references: committed.counts.references,
      dependencies: committed.counts.dependencies,
      calls: committed.counts.calls,
      tests: committed.counts.tests,
      coverage,
      vue: analysis.vue,
      degraded: sortedDegraded,
      peakRssMB,
      mode,
      changed:
        changePlan === null
          ? { added: 0, modified: 0, deleted: 0, renamed: 0, total: 0, reasons: ['full-build'] }
          : { ...changePlan.counts, reasons: changePlan.reasons },
      invalidatedFiles: changePlan?.invalidatedFiles ?? [],
    };
  } catch (error) {
    sampler.stop();
    fs.rmSync(path.join(projectRoot, '.nexus', 'tmp', tmpToken), { recursive: true, force: true });
    throw error;
  } finally {
    endIndexing(projectRoot, root.rootId);
  }
}

export interface RootBuildRuntime {
  signal?: AbortSignal;
  onProgress?: (event: BuildProgressEvent) => void;
  resourceInfo?: ResourceSummary;
}

/**
 * Single execution boundary shared by the in-process executor and the child
 * worker. Both paths acquire the same per-root lock and call the same
 * `buildRoot`; no build logic is duplicated for the fallback mode.
 */
export async function executeRootBuildTask(
  task: RootBuildTask,
  runtime: RootBuildRuntime = {},
): Promise<RootBuildOutcome> {
  const options: BuildOptions = {
    projectRoot: task.projectRoot,
    loadedConfig: task.loadedConfig,
    workspaceRoots: task.workspaceRoots,
    onProgress: runtime.onProgress,
    signal: runtime.signal,
    resourceInfo: runtime.resourceInfo ?? task.resourceInfo,
    lockWaitMs: task.lockWaitMs,
  };
  return withRootLock(
    rootDirectory(task.projectRoot, task.root.rootId),
    async () =>
      buildRoot({
        root: task.root,
        effective: task.effective,
        options,
        sqliteVersion: task.sqliteVersion,
        rootSetHash: task.rootSetHash,
        startedAt: task.startedAt,
        mode: task.mode,
        changePlan: task.changePlan,
        flags: task.flags,
        gitCommit: task.gitCommit,
      }),
    task.lockWaitMs,
  );
}

function zerosCoverage(): RootManifest['coverage'] {
  return {
    filesCovered: 0,
    filesSkipped: 0,
    filesIgnored: 0,
    filesFailed: 0,
    resolved: 0,
    unresolved: 0,
    unmapped: 0,
    filteredInternal: 0,
    semanticCoverage: null,
    filesSkippedBySize: 0,
    filesOutsideRoot: 0,
    hashCollisions: 0,
  };
}

function recordFailure(
  projectRoot: string,
  root: RootCandidate,
  error: ReturnType<typeof mapUnknownError>,
  startedAtMs: number,
): void {
  const manifestFile = manifestPath(projectRoot, root.rootId);
  const existing = readManifest(manifestFile).manifest;
  const now = new Date().toISOString();
  const base: RootManifest = existing ?? {
    schemaVersion: SCHEMA_VERSION,
    indexVersion: 2,
    rootId: root.rootId,
    rootPath: root.rootPath,
    packageName: root.packageName,
    tsconfig: root.tsconfigRelativePath,
    buildId: '',
    buildFingerprint: '',
    filesHash: '',
    configHash: '',
    rootSetHash: '',
    ignoreHash: '',
    analyzerVersion: ANALYZER_VERSION,
    nodeVersion: process.versions.node,
    sqliteVersion: '',
    platform: platformId(),
    state: 'failed',
    staleness: 'failed',
    counts: { files: 0, symbols: 0, references: 0, unresolvedReferences: 0, tests: 0 },
    coverage: zerosCoverage(),
    vue: zeroVueSummary(0),
    stats: {
      exact: 0,
      structural: 0,
      conflict: 0,
      unmapped: 0,
      externalReferences: 0,
      localOrUnmappedReferences: 0,
      mappingSuccessRate: 0,
      falseMatchCount: 0,
    },
    timings: {
      scanMs: 0,
      analyzeMs: 0,
      vueMs: 0,
      scipMs: 0,
      mapMs: 0,
      writeMs: 0,
      writeBatches: 0,
      totalMs: 0,
    },
    memory: { peakRssMB: 0, scipPeakRssMB: null, scipPeakRssUnavailableReason: null },
    dbBytes: 0,
    walBytes: 0,
    degraded: [],
    warnings: [],
    configLoads: [],
    builtAt: now,
    lastSuccessAt: '',
    lastFailureAt: now,
    lastFailureCode: error.code,
  };
  const failure: RootManifest = {
    ...base,
    state: existing === null ? 'failed' : 'stale',
    staleness: existing === null ? 'failed' : 'stale',
    lastFailureAt: now,
    lastFailureCode: error.code,
    warnings: [
      ...base.warnings.filter((warning) => warning.message !== `last failure ${error.code}`),
      { code: error.code, message: error.reason, severity: 'warning' as const },
    ],
  };
  try {
    writeManifestAtomic(manifestFile, failure);
  } catch {
    // The original index and manifest remain authoritative; status reports the
    // missing manifest as a diagnosable state instead of crashing.
  }
  void startedAtMs;
}

function scanFilesForChange(
  projectRoot: string,
  root: RootCandidate,
  effective: EffectiveRootConfig,
): ScannedFile[] {
  const tsconfig = readTsconfig(
    root.absolutePath,
    root.tsconfigRelativePath ?? `${root.rootPath}/tsconfig.json`,
  );
  const ignore = new IgnoreMatcher(effective.ignore);
  return scanFiles({
    projectRoot,
    rootPath: root.absolutePath,
    absoluteRoot: root.absolutePath,
    ignore,
    tsconfigFileNames: tsconfig.ok ? tsconfig.fileNames : undefined,
  }).files;
}

function skippedResult(
  root: RootCandidate,
  manifest: RootManifest | null,
  durationMs: number,
): RootBuildResult {
  return {
    rootId: root.rootId,
    ok: true,
    buildId: manifest?.buildId ?? null,
    buildFingerprint: manifest?.buildFingerprint ?? null,
    files: manifest?.counts.files ?? 0,
    symbols: manifest?.counts.symbols ?? 0,
    references: manifest?.counts.references ?? 0,
    dependencies: manifest?.counts.dependencies ?? 0,
    calls: manifest?.counts.calls ?? 0,
    tests: manifest?.counts.tests ?? 0,
    durationMs,
    errorCode: null,
    errorMessage: null,
    coverage: manifest?.coverage ?? null,
    vue: manifest?.vue,
    degraded: manifest?.degraded ?? [],
    mode: 'fresh',
    skipped: true,
    changed: { added: 0, modified: 0, deleted: 0, renamed: 0, total: 0, reasons: [] },
    peakRssMB: 0,
    degradedStages: [],
    invalidatedFiles: [],
  };
}

export async function buildWorkspace(options: BuildOptions): Promise<BuildResult> {
  const config = options.loadedConfig.config;
  if (config === null) {
    throw nexusError('E17', 'configuration is missing', {
      reason: 'no .nexus/nexus.config.json found',
      suggestion: 'Run `nex init --yes` first, then `nex build`.',
    });
  }
  const projectRoot = path.resolve(options.projectRoot);
  const mode = options.mode ?? 'build';

  // ANX-C09/B07: clear only stale temp tokens; concurrent writers keep theirs.
  pruneStaleTmp(projectRoot);
  // ANX-C08: remove orphan atomic-write temp files left by a killed process.
  pruneStaleAtomicTempFiles(projectRoot);

  // 12.3.3: recovery runs before any scan/write, and before queries (the query
  // layer calls the same function).
  const recovery = recoverWorkspace(projectRoot);
  // ANX-C04: a corrupt/unreadable index must stop the build instead of being
  // silently rebuilt on top of an unusable database (docs/12 12.3.3/12.4).
  const corrupt = recovery.roots.filter((root) => root.outcome === 'corrupt');
  if (corrupt.length > 0) {
    throw nexusError('E07', 'index database is corrupt', {
      reason: `${corrupt.map((root) => root.rootId).join(', ')} failed integrity/schema checks`,
      suggestion: 'Run `nex doctor --repair` to delete and rebuild the affected root index.',
      evidence: { roots: corrupt.map((root) => root.rootId) },
    });
  }
  const invalid = recovery.roots.filter((root) => root.outcome === 'invalid');
  if (invalid.length > 0) {
    throw nexusError('E19', 'index state is unrecoverable', {
      reason: `${invalid.map((root) => root.rootId).join(', ')} has no resolvable committed build`,
      suggestion: 'Run `nex doctor --repair` to rebuild the affected root index.',
      evidence: { roots: invalid.map((root) => root.rootId) },
    });
  }
  const retryable = recovery.roots.filter((root) => root.outcome === 'retryable');
  if (retryable.length > 0) {
    const first = retryable[0] as (typeof retryable)[number];
    const code =
      first.errorCode === 'E08' || first.errorCode === 'E22' || first.errorCode === 'E10'
        ? first.errorCode
        : 'E22';
    throw nexusError(code, 'index recovery is temporarily blocked', {
      reason: `${retryable.map((root) => `${root.rootId}:${root.errorCode ?? 'unknown'}`).join(', ')}`,
      suggestion: 'Retry once the current writer finishes; no repair was attempted.',
      evidence: { roots: retryable.map((root) => root.rootId) },
    });
  }

  const selected = config.workspaces.roots.length > 0 ? config.workspaces.roots : undefined;
  const discovery = discoverRoots({
    projectRoot,
    selectedRootIds: selected,
    configSource: 'configuration',
    exclude: config.workspaces.exclude,
  });
  const effectiveConfigs = discovery.roots.map((root) =>
    resolveRootConfig(config, root.rootId, config.roots[root.rootId]),
  );
  const rootSetHash = computeRootSetHash(
    discovery.roots.map((root, index) => ({
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
      configHash: effectiveConfigs[index]?.configHash ?? '',
    })),
  );
  const sqliteProbe = probeSqlite();
  if (!sqliteProbe.ok) {
    throw nexusError('E14', 'node:sqlite is not usable', {
      reason: sqliteProbe.reason,
      suggestion: 'Run on Node >= 22.16.0; no fallback SQLite driver is provided.',
      evidence: { nodeVersion: process.versions.node },
    });
  }

  const workspaceRoots: WorkspaceRootInfo[] = discovery.roots.map((root) =>
    loadWorkspaceRootInfo({
      projectRoot,
      rootId: root.rootId,
      rootPath: root.rootPath,
      packageName: root.packageName,
    }),
  );
  const buildOptions: BuildOptions = { ...options, workspaceRoots };

  let roots = [...discovery.roots];
  if (options.selectedRootIds !== undefined && options.selectedRootIds.length > 0) {
    const wanted = new Set(options.selectedRootIds);
    roots = roots.filter((root) => wanted.has(root.rootId));
    if (roots.length === 0) {
      throw nexusError('E16', 'selected roots are not part of this workspace', {
        reason: `none of ${[...wanted].join(', ')} is a known root`,
        suggestion: 'Run `nex status` and pass --root/--roots with a known rootId.',
      });
    }
  }
  const effectiveByRoot = new Map(
    discovery.roots.map((root, index) => [
      root.rootId,
      effectiveConfigs[index] as EffectiveRootConfig,
    ]),
  );

  const initialManifests = new Map(
    discovery.roots.map((root) => [
      root.rootId,
      readManifest(manifestPath(projectRoot, root.rootId)).manifest,
    ]),
  );
  reconcileWorkspace({
    projectRoot,
    roots: discovery.roots,
    effective: effectiveConfigs,
    rootSetHash,
    manifests: initialManifests,
  });

  const previousPeaks = new Map<string, number>();
  for (const [rootId, manifest] of initialManifests) {
    if (manifest !== null && manifest.memory.peakRssMB > 0) {
      previousPeaks.set(rootId, manifest.memory.peakRssMB);
    }
  }
  const previousPeakValues = [...previousPeaks.values()];
  const estimatedPeakMB =
    previousPeakValues.length === 0
      ? undefined
      : Math.round(
          previousPeakValues.reduce((sum, value) => sum + value, 0) / previousPeakValues.length,
        );

  // --- Execution strategy decision (Phase 08) --------------------------------
  const requestedExecution = options.executionMode ?? 'auto';
  const configuredConcurrency = options.concurrency ?? config.defaults.resources.concurrency;
  const serialConfigured = configuredConcurrency === 1;
  let executionMode: BuildExecutionMode;
  let executionReason: string;
  let fallbackReason: string | undefined;
  let spawnFailures = 0;
  const abortAlreadyRequested = options.signal?.aborted === true;

  if (options.serial === true || requestedExecution === 'serial' || serialConfigured) {
    executionMode = 'serial';
    executionReason =
      options.serial === true || requestedExecution === 'serial'
        ? 'forced serial execution'
        : 'concurrency=1 configured';
  } else if (requestedExecution === 'auto' && roots.length < 2) {
    executionMode = 'serial';
    executionReason = 'single root; parallel scheduling has no work to overlap';
  } else if (requestedExecution === 'in-process') {
    executionMode = 'process-fallback';
    executionReason = 'in-process execution requested';
    fallbackReason = 'in-process execution requested by caller';
  } else if (abortAlreadyRequested) {
    executionMode = 'serial';
    executionReason = 'build cancelled before dispatch';
  } else {
    try {
      await RootWorkerClient.probe({
        projectRoot,
        spawner: options.workerSpawner,
        signal: options.signal,
      });
      executionMode = 'process-parallel';
      executionReason = 'automatic resource allocation';
    } catch (error) {
      const unavailable =
        error instanceof WorkerUnavailableError
          ? { code: error.code, reason: error.reason }
          : (() => {
              const mapped = mapUnknownError(error);
              return { code: mapped.code, reason: mapped.reason };
            })();
      if (requestedExecution === 'process') {
        throw nexusError('E22', 'root worker could not be started', {
          reason: `${unavailable.reason} (${unavailable.code})`,
          suggestion:
            'The environment blocked child-process creation. Grant process-spawn permission or run with in-process execution.',
          evidence: { spawnError: unavailable.code },
        });
      }
      spawnFailures += 1;
      executionMode = 'process-fallback';
      executionReason = `child process unavailable (${unavailable.code})`;
      fallbackReason = `child process creation denied (${unavailable.code}): ${unavailable.reason}`;
    }
  }

  const availableMemory = detectAvailableMemoryMB();
  const budgetConfig = {
    ...config.defaults.resources,
    concurrency: executionMode === 'serial' ? (1 as const) : configuredConcurrency,
  };
  const processBudget = computeResourceBudget({
    config: budgetConfig,
    rootCount: roots.length,
    estimatedPeakMB: options.budgetMB ?? estimatedPeakMB,
    availableMemMB: availableMemory.availableMemMB,
    workerOverheadMB: 64,
  });
  const inProcessBudget = computeResourceBudget({
    config: budgetConfig,
    rootCount: roots.length,
    estimatedPeakMB: options.budgetMB ?? estimatedPeakMB,
    availableMemMB: availableMemory.availableMemMB,
    inProcessMemoryFactor: 0.75,
  });
  const budget =
    executionMode === 'process-parallel'
      ? processBudget
      : executionMode === 'serial'
        ? { ...inProcessBudget, concurrency: 1 }
        : inProcessBudget;
  const weights = computeRootWeights({
    roots,
    previousPeakMB: previousPeaks,
    globalBudgetMB: budget.globalBudgetMB,
  });
  const coordinator = new GlobalResourceCoordinator({
    budget,
    weights,
    executionScope: executionMode === 'process-parallel' ? 'process' : 'in-process',
    executionMode,
    onEvent: (event) => {
      emit(options, {
        type: 'write',
        rootId: '',
        message: `degraded ${event.stage}: ${event.reason} (peak ${event.peakMB}MB / budget ${event.budgetMB}MB)`,
      });
    },
  });

  const ordered = orderRootsByDependencies(roots);
  const dependencyEdges = computeRootDependencies(roots);
  const gitCommit = headCommit(projectRoot);

  // --- Change plans (computed before any write for the MCP guard) -------------
  const changePlans = new Map<string, RootChangePlan | null>();
  if (mode === 'update') {
    for (const root of ordered) {
      const effective = effectiveByRoot.get(root.rootId) as EffectiveRootConfig;
      const currentFiles = scanFilesForChange(projectRoot, root, effective);
      const plan = planRootChange(
        {
          rootId: root.rootId,
          previousManifest: initialManifests.get(root.rootId) ?? null,
          currentFiles,
          currentConfigHash: effective.configHash,
          currentTsconfigHash: computeTsconfigHash(
            root.absolutePath,
            root.tsconfigRelativePath ?? `${root.rootPath}/tsconfig.json`,
          ),
          currentIgnoreHash: effective.ignoreHash,
          currentIgnoreFingerprintHash: computeIgnoreFingerprintHash(effective.ignoreHash),
          currentRootSetHash: rootSetHash,
          currentPackageHash: computePackageHash(projectRoot, root.absolutePath),
          forceFull: options.forceFull === true,
          forcedGlobs: options.forcedGlobs,
        },
        projectRoot,
      );
      if (options.refreshGuard !== undefined && plan.mode !== 'fresh') {
        if (plan.mode === 'full' && options.refreshGuard.rejectFullRebuild !== false) {
          throw nexusError('E13', 'refresh cannot perform a full rebuild', {
            reason: `root ${root.rootId} requires a full rebuild (${plan.reasons.join(', ')})`,
            suggestion: 'Run `nex update` in a terminal; MCP refresh is incremental only.',
            evidence: { rootId: root.rootId, reasons: plan.reasons },
          });
        }
        if (plan.counts.total > options.refreshGuard.maxChangedFiles) {
          throw nexusError('E13', 'refresh exceeds the changed-file limit', {
            reason: `${plan.counts.total} changed files in root ${root.rootId}, limit ${options.refreshGuard.maxChangedFiles}`,
            suggestion: 'Run `nex update` in a terminal.',
            evidence: { rootId: root.rootId, changed: plan.counts.total },
          });
        }
      }
      changePlans.set(root.rootId, plan);
    }
  }

  // --- Ready-queue scheduler --------------------------------------------------
  type TaskState = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  interface ScheduledTask {
    root: RootCandidate;
    effective: EffectiveRootConfig;
    plan: RootChangePlan | null;
    state: TaskState;
    startedMs: number;
    result?: RootBuildResult;
  }
  interface Settled {
    rootId: string;
    kind: 'ok' | 'error' | 'unavailable';
    outcome?: RootBuildOutcome;
    error?: unknown;
    durationMs: number;
  }

  const tasks = new Map<string, ScheduledTask>();
  for (const root of ordered) {
    tasks.set(root.rootId, {
      root,
      effective: effectiveByRoot.get(root.rootId) as EffectiveRootConfig,
      plan: changePlans.get(root.rootId) ?? null,
      state: 'pending',
      startedMs: 0,
    });
  }
  const resultsByRoot = new Map<string, RootBuildResult>();
  const running = new Map<string, Promise<Settled>>();
  const workers = new Map<string, RootWorkerClient>();
  let processDispatchEnabled = executionMode === 'process-parallel';
  let cancelled = abortAlreadyRequested;
  let processWorkers = 0;
  const workerPids: number[] = [];
  let inProcessRoots = 0;
  let serialRoots = 0;
  let cycleBreaks = 0;

  const currentExecution = (): BuildExecutionInfo => ({
    mode: executionMode,
    scope: executionMode === 'process-parallel' ? 'process' : 'in-process',
    concurrency: executionMode === 'serial' ? 1 : coordinator.concurrency,
    roots: roots.length,
    reason: executionReason,
    fallbackReason,
    processWorkers,
    workerPids: [...workerPids],
    inProcessRoots,
    serialRoots,
    spawnFailures,
  });
  const emitExecution = (type: BuildExecutionEvent['type']): void => {
    const info = currentExecution();
    options.onExecution?.({
      type,
      mode: info.mode,
      concurrency: info.concurrency,
      roots: info.roots,
      reason: info.reason,
      fallbackReason: info.fallbackReason,
    });
  };
  emitExecution('mode-decided');

  const maxParallel = (): number => {
    if (executionMode === 'serial') return 1;
    if (executionMode === 'process-fallback') {
      return Math.max(1, Math.min(coordinator.concurrency, inProcessBudget.concurrency));
    }
    return Math.max(1, coordinator.concurrency);
  };

  const onAbort = (): void => {
    if (cancelled) return;
    cancelled = true;
    for (const client of workers.values()) {
      client.cancel('build cancelled');
      const timer = setTimeout(() => client.kill(), 15_000);
      timer.unref?.();
    }
  };
  if (options.signal !== undefined) {
    if (options.signal.aborted) onAbort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }

  const makeTask = (record: ScheduledTask): RootBuildTask => ({
    taskId: `${record.root.rootId}-${Date.now().toString(36)}`,
    projectRoot,
    root: record.root,
    effective: record.effective,
    loadedConfig: buildOptions.loadedConfig,
    workspaceRoots,
    sqliteVersion: sqliteProbe.version,
    rootSetHash,
    startedAt,
    mode: record.plan?.mode === 'full' ? 'full' : mode === 'update' ? 'incremental' : 'full',
    changePlan: record.plan,
    flags: coordinator.flags(),
    gitCommit,
    lockWaitMs: options.lockWaitMs,
    resourceInfo: coordinator.resourceSummary(),
  });

  const cancelledResult = (record: ScheduledTask, reason: string): RootBuildResult => ({
    rootId: record.root.rootId,
    ok: false,
    buildId: null,
    buildFingerprint: null,
    files: 0,
    symbols: 0,
    references: 0,
    durationMs: 0,
    errorCode: 'E20',
    errorMessage: reason,
    coverage: null,
    degraded: coordinator.currentStages(),
    mode: record.plan?.mode === 'full' ? 'full' : 'incremental',
    peakRssMB: 0,
    degradedStages: coordinator.currentStages(),
    invalidatedFiles: record.plan?.invalidatedFiles ?? [],
  });

  const settle = async (settled: Settled): Promise<void> => {
    running.delete(settled.rootId);
    const record = tasks.get(settled.rootId);
    if (record === undefined) return;
    const rootStarted = record.startedMs;
    if (settled.kind === 'unavailable') {
      // The worker never received build-root, so the root is still unexecuted.
      // Safe to requeue; no lock, DB write or temp directory can exist yet.
      coordinator.release(settled.rootId);
      record.state = 'pending';
      spawnFailures += 1;
      const message =
        settled.error instanceof WorkerUnavailableError
          ? settled.error.reason
          : mapUnknownError(settled.error).reason;
      processDispatchEnabled = false;
      if (executionMode !== 'process-fallback') {
        executionMode = 'process-fallback';
        executionReason = 'child process became unavailable during dispatch';
        fallbackReason = `child process creation denied: ${message}`;
        emitExecution('fallback');
      }
      return;
    }
    if (settled.kind === 'ok' && settled.outcome !== undefined) {
      const outcome = settled.outcome;
      // Child RSS belongs to one worker and is safe to attribute to its root.
      // In-process concurrency shares the parent heap, so the same number is
      // process-wide; using it for a per-root admission/degradation decision
      // would falsely abort later roots. Only use it when a single in-process
      // root is active (serial or a bounded pool of one).
      const attributableToRoot =
        executionMode === 'process-parallel' ||
        executionMode === 'serial' ||
        (executionMode === 'process-fallback' && inProcessBudget.concurrency <= 1);
      let observed: { degraded: boolean; stage: string | null } = {
        degraded: false,
        stage: null,
      };
      if (executionMode === 'process-parallel') {
        coordinator.reportLivePeak(settled.rootId, outcome.peakRssMB);
        observed = coordinator.observePeak(settled.rootId, outcome.peakRssMB);
      } else if (attributableToRoot) {
        observed = coordinator.observePeak(settled.rootId, outcome.peakRssMB);
      }
      coordinator.release(settled.rootId);
      const result: RootBuildResult = {
        ...outcome,
        durationMs: Date.now() - rootStarted,
        errorCode: null,
        errorMessage: null,
        degradedStages: coordinator.currentStages(),
      };
      record.state = 'succeeded';
      record.result = result;
      resultsByRoot.set(settled.rootId, result);
      emit(options, {
        type: 'root-done',
        rootId: settled.rootId,
        message: `${outcome.symbols} symbols, ${outcome.references} references${observed.degraded ? `; degraded ${observed.stage}` : ''}`,
      });
      return;
    }

    coordinator.release(settled.rootId);
    let nexus =
      settled.error instanceof WorkerRunError
        ? settled.error.nexus
        : mapUnknownError(settled.error);
    if (cancelled && nexus.code !== 'E20') {
      nexus = nexusError('E20', 'build cancelled', {
        reason: nexus.reason,
        suggestion: 'Re-run the build when the interruption is over; committed roots are intact.',
      });
    }
    if (settled.error instanceof WorkerRunError && settled.error.started) {
      // A dead worker can leave a lock directory or indexing marker behind.
      clearDeadRootLock(rootDirectory(projectRoot, settled.rootId));
      clearStaleIndexingMarker(projectRoot, settled.rootId);
    }
    recordFailure(projectRoot, record.root, nexus, rootStarted);
    const result: RootBuildResult = {
      rootId: record.root.rootId,
      ok: false,
      buildId: null,
      buildFingerprint: null,
      files: 0,
      symbols: 0,
      references: 0,
      durationMs: Date.now() - rootStarted,
      errorCode: nexus.code,
      errorMessage: nexus.reason,
      errorSuggestion: nexus.suggestion === '' ? null : nexus.suggestion,
      coverage: null,
      degraded: coordinator.currentStages(),
      mode: record.plan?.mode === 'full' ? 'full' : 'incremental',
      peakRssMB: 0,
      degradedStages: coordinator.currentStages(),
      invalidatedFiles: record.plan?.invalidatedFiles ?? [],
    };
    record.state = 'failed';
    record.result = result;
    resultsByRoot.set(settled.rootId, result);
    emit(options, {
      type: 'root-failed',
      rootId: settled.rootId,
      message: `${nexus.code}: ${nexus.reason}`,
    });
  };

  const startInProcess = (record: ScheduledTask, task: RootBuildTask): Promise<Settled> => {
    const startedMs = record.startedMs;
    if (executionMode === 'serial') serialRoots += 1;
    else inProcessRoots += 1;
    return executeRootBuildTask(task, {
      signal: options.signal,
      onProgress: (event) => emit(options, event),
    }).then(
      (outcome) => ({
        rootId: record.root.rootId,
        kind: 'ok' as const,
        outcome,
        durationMs: Date.now() - startedMs,
      }),
      (error: unknown) => ({
        rootId: record.root.rootId,
        kind: 'error' as const,
        error,
        durationMs: Date.now() - startedMs,
      }),
    );
  };

  const startProcess = (record: ScheduledTask, task: RootBuildTask): Promise<Settled> => {
    const startedMs = record.startedMs;
    return (async (): Promise<Settled> => {
      let client: RootWorkerClient;
      try {
        client = await RootWorkerClient.start(task, {
          projectRoot,
          spawner: options.workerSpawner,
          signal: options.signal,
          timeoutMs: options.rootTimeoutMs,
          onStarted: () =>
            emit(options, {
              type: 'root-start',
              rootId: record.root.rootId,
              message: record.root.rootPath,
            }),
          onProgress: (event) => emit(options, event),
          onResource: (report) => coordinator.reportLivePeak(record.root.rootId, report.rssMB),
        });
      } catch (error) {
        if (error instanceof WorkerUnavailableError) {
          return {
            rootId: record.root.rootId,
            kind: 'unavailable',
            error,
            durationMs: Date.now() - startedMs,
          };
        }
        return {
          rootId: record.root.rootId,
          kind: 'error',
          error,
          durationMs: Date.now() - startedMs,
        };
      }
      workers.set(record.root.rootId, client);
      processWorkers += 1;
      if (client.pid !== undefined) workerPids.push(client.pid);
      try {
        const outcome = await client.run();
        return {
          rootId: record.root.rootId,
          kind: 'ok',
          outcome,
          durationMs: Date.now() - startedMs,
        };
      } catch (error) {
        return {
          rootId: record.root.rootId,
          kind: 'error',
          error,
          durationMs: Date.now() - startedMs,
        };
      } finally {
        workers.delete(record.root.rootId);
        await client.shutdown();
      }
    })();
  };

  const readyRecords = (): ScheduledTask[] =>
    ordered
      .map((root) => tasks.get(root.rootId))
      .filter((record): record is ScheduledTask => record?.state === 'pending')
      .filter((record) => {
        const edges = dependencyEdges.get(record.root.rootId) ?? new Set<string>();
        for (const dependencyId of edges) {
          const dependency = tasks.get(dependencyId);
          if (dependency === undefined) continue;
          if (dependency.state === 'pending' || dependency.state === 'running') return false;
        }
        return true;
      });

  /**
   * Dispatch one ready root. Returns `blocked` when memory admission rejects
   * it (another root must finish first), and `dispatched`/`skipped` otherwise.
   */
  const dispatch = (record: ScheduledTask, force = false): 'dispatched' | 'skipped' | 'blocked' => {
    const plan = record.plan;
    record.startedMs = Date.now();
    if (mode === 'update' && plan !== null && plan.mode === 'fresh') {
      emit(options, {
        type: 'root-start',
        rootId: record.root.rootId,
        message: record.root.rootPath,
      });
      record.state = 'succeeded';
      const result = skippedResult(
        record.root,
        initialManifests.get(record.root.rootId) ?? null,
        Date.now() - record.startedMs,
      );
      record.result = result;
      resultsByRoot.set(record.root.rootId, result);
      emit(options, {
        type: 'root-done',
        rootId: record.root.rootId,
        message: 'fresh (no changes)',
      });
      return 'skipped';
    }

    const flags = coordinator.flags();
    if (flags.abort) {
      const result = cancelledResult(record, 'aborted by resource coordinator');
      record.state = 'failed';
      record.result = result;
      resultsByRoot.set(record.root.rootId, result);
      emit(options, {
        type: 'root-failed',
        rootId: record.root.rootId,
        message: `E20: ${result.errorMessage ?? ''}`,
      });
      return 'skipped';
    }

    const admission = coordinator.reserve(record.root.rootId);
    if (!admission.ok && !force) return 'blocked';
    if (admission.forced) {
      emitExecution('concurrency-adjusted');
    }
    record.state = 'running';
    const task = makeTask(record);
    const useProcess = processDispatchEnabled && executionMode === 'process-parallel';
    if (!useProcess) {
      emit(options, {
        type: 'root-start',
        rootId: record.root.rootId,
        message: record.root.rootPath,
      });
    }
    const promise = useProcess ? startProcess(record, task) : startInProcess(record, task);
    running.set(record.root.rootId, promise);
    return 'dispatched';
  };

  const cancelPending = (): void => {
    for (const record of tasks.values()) {
      if (record.state !== 'pending') continue;
      record.state = 'cancelled';
      const result = cancelledResult(record, 'build cancelled');
      record.result = result;
      resultsByRoot.set(record.root.rootId, result);
      emit(options, {
        type: 'root-failed',
        rootId: record.root.rootId,
        message: 'E20: build cancelled',
      });
    }
  };

  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const sampler = memorySampler();

  // Main dispatch loop: ready queue + bounded concurrency + memory admission.
  while (true) {
    if (!cancelled) {
      let progress = true;
      while (progress && running.size < maxParallel()) {
        progress = false;
        const ready = readyRecords();
        if (ready.length === 0) break;
        for (const record of ready) {
          const outcome = dispatch(record);
          if (outcome === 'blocked') continue;
          progress = true;
          break;
        }
      }
      if (running.size === 0) {
        const pending = ordered
          .map((root) => tasks.get(root.rootId))
          .filter((record): record is ScheduledTask => record?.state === 'pending');
        if (pending.length > 0) {
          // A dependency cycle must never deadlock the build: break it in
          // stable discovery order. Cycles are malformed package graphs, so
          // the break is logged, not silently treated as normal scheduling.
          cycleBreaks += 1;
          const forced = pending[0] as ScheduledTask;
          emit(options, {
            type: 'write',
            rootId: forced.root.rootId,
            message: 'dependency cycle detected in root graph; breaking it in stable order',
          });
          dispatch(forced, true);
        }
      }
    }

    if (running.size === 0) {
      if (cancelled) cancelPending();
      break;
    }
    const settled = await Promise.race(running.values());
    await settle(settled);
    if (cancelled) {
      // Stop dispatching new roots; already running ones finish or cancel.
      for (const client of workers.values()) client.cancel('build cancelled');
    }
  }

  if (options.signal !== undefined) options.signal.removeEventListener('abort', onAbort);

  const results = discovery.roots
    .filter((root) => resultsByRoot.has(root.rootId))
    .map((root) => resultsByRoot.get(root.rootId) as RootBuildResult);
  const finalPeakRssMB = sampler.stop();
  coordinator.setParentPeak(finalPeakRssMB);
  const totalMs = Date.now() - startedMs;

  if (!cancelled) {
    const finalManifests = new Map(
      discovery.roots.map((root) => [
        root.rootId,
        readManifest(manifestPath(projectRoot, root.rootId)).manifest,
      ]),
    );
    const snapshot = buildWorkspaceSnapshot({
      roots: discovery.roots,
      effective: effectiveConfigs,
      rootSetHash,
      manifests: finalManifests,
    });
    // ANX-F05: a no-op `update` must not rewrite `.nexus/workspace.json` (it is
    // derived data). Only persist when the derived content actually changed;
    // `updatedAt` alone is not a reason to touch the file.
    const previous = readWorkspace(projectRoot).workspace;
    const withoutTimestamp = (value: typeof snapshot): unknown => {
      const rest: Record<string, unknown> = { ...value };
      delete rest.updatedAt;
      return rest;
    };
    const unchanged =
      previous !== null &&
      stableStringify(withoutTimestamp(previous)) === stableStringify(withoutTimestamp(snapshot));
    if (!unchanged) {
      writeWorkspaceAtomic(projectRoot, {
        ...snapshot,
        updatedAt: new Date().toISOString(),
      });
    }
    crashPoint('workspace-before-cleanup');
  }

  emit(options, {
    type: 'workspace-done',
    rootId: '',
    message: `${results.filter((result) => result.ok).length}/${results.length} roots ok in ${totalMs}ms, mode ${executionMode}, peak RSS ${finalPeakRssMB}MB${cycleBreaks > 0 ? `, ${cycleBreaks} cycle break(s)` : ''}`,
  });
  return {
    roots: results,
    failedRoots: results.filter((result) => !result.ok).map((result) => result.rootId),
    totalMs,
    resources: coordinator.resourceSummary(),
    execution: currentExecution(),
    recovery: { repaired: recovery.repaired, invalid: recovery.invalid },
  };
}
