import path from 'node:path';

import type {
  ComponentRecord,
  Counts,
  Coverage,
  DependencyRecord,
  QueryEnvelope,
  ReferenceRecord,
  RootGroup,
  StalenessState,
  SymbolRecord,
} from '../model.js';
import { nexusError } from '../errors.js';
import { loadConfig, type LoadedConfig } from '../config/load.js';
import { statusReport, type RootStatus, type StatusReport, type WarningItem } from '../status.js';
import { resolveQueryScope, type ScopeSelection } from './routing.js';
import { compareSymbolPosition, importAliasKeyOf, selectSymbolMatch } from './symbol-select.js';
import { databasePath, manifestPath, readManifest } from '../store/manifest.js';
import { recoverWorkspace, needsRecovery } from '../store/recovery.js';
import {
  diagnoseReadStore,
  findSymbolsByName,
  openReadStore,
  readAllSymbols,
  readArchitectureModules,
  readArchitectureViolations,
  readCalls,
  readComponent,
  readDependencies,
  readFileRecords,
  readReferencesTo,
  readSymbolById,
  searchSymbols,
  fileCovered,
  type ReadStore,
} from '../store/read.js';
import { readHistory } from '../store/history.js';
import { targetPathCandidates } from '../util/paths.js';
import { readSurface } from '../surface/store.js';
import { buildSurfaceLookup, type SurfaceLookup } from '../surface/service.js';
import type { SurfaceEntry, SurfaceInternalRecord } from '../surface/types.js';
import {
  classifySearch,
  matchPathFilter,
  scoreFile,
  scoreSymbol,
  sortFileMatches,
  sortSymbolMatches,
  type FileMatch,
  type SearchQueryInfo,
  type ScoredSymbol,
} from './fuzzy.js';

export interface QueryOptions {
  projectRoot: string;
  cwd: string;
  rootId?: string | null;
  roots?: string | 'all' | null;
  trustConfig?: boolean;
}

export interface SymbolItem {
  rootId: string;
  symbolId: string;
  name: string;
  nameChain: string;
  kind: string;
  path: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
  nameLine: number;
  nameCol: number;
  signature: string;
  visibility: string;
  exportKind: string;
  isPublic: boolean;
  surface: 'public' | 'internal' | 'opaque' | 'unknown';
  api?: SurfaceEntry;
  internalApi?: SurfaceInternalRecord;
  analysisEngine: string;
  isTypeOnly: boolean;
  identityConfidence: string;
  identityEvidence: string[];
  volatile: boolean;
  anonymous: boolean;
  mappingQuality: string;
  /**
   * Search hits only: the match kind returned by the fuzzy ranker
   * (exact/prefix/substring/subsequence/fuzzy/path/file) and its score, so a
   * low-confidence fallback hit is distinguishable from an exact hit
   * (ANX-D16, docs/07 §0.1.0).
   */
  match?: string;
  score?: number;
  component?: ComponentRecord;
  history?: Array<{
    validFromBuild: string;
    validToBuild: string | null;
    status: string;
    confidence: string;
    evidence: unknown;
  }>;
}

export interface ReferenceItem {
  rootId: string;
  path: string;
  line: number;
  col: number;
  kind: string;
  symbolId: string;
  symbolName: string | null;
  sourceSymbolId: string | null;
  sourceName: string | null;
  reason: string;
  relationClass: string;
  confidence: string;
  role: string;
  analysisEngine: string;
}

export type SearchItem = SymbolItem;

export interface PreparedContext {
  status: StatusReport;
  loadedConfig: LoadedConfig | null;
  roots: RootStatus[];
  warnings: WarningItem[];
  budget: { layer: string; maxTokens: number | null; maxFiles: number | null };
}

export async function prepareContext(options: QueryOptions): Promise<PreparedContext> {
  let loadedConfig: LoadedConfig | null = null;
  const warnings: WarningItem[] = [];
  // 12.3.3: recover interrupted commits before serving any query. The cheap
  // marker pre-check avoids a full DB open on every steady-state query.
  try {
    if (needsRecovery(options.projectRoot)) {
      recoverWorkspace(options.projectRoot, { integrityCheck: false });
    }
  } catch (error) {
    warnings.push({
      code: 'E19',
      message: `recovery failed: ${error instanceof Error ? error.message : String(error)}`,
      severity: 'warning',
    });
  }
  try {
    loadedConfig = await loadConfig({
      projectRoot: options.projectRoot,
      trustConfig: options.trustConfig === true,
    });
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'E17';
    warnings.push({
      code,
      message: error instanceof Error ? error.message : String(error),
      severity: 'warning',
    });
  }
  const status = await statusReport({
    projectRoot: options.projectRoot,
    cwd: options.cwd,
    trustConfig: options.trustConfig === true,
    self: {
      serverVersion: '',
      packageName: '',
      binaryPath: '',
      projectRoot: '.',
      nodeVersion: process.versions.node,
    },
  });
  warnings.push(...status.warnings);
  const config = loadedConfig?.config;
  return {
    status,
    loadedConfig,
    roots: status.roots,
    warnings,
    budget: {
      layer: 'summary',
      maxTokens: config?.defaults.budgets.maxTokens ?? null,
      maxFiles: config?.defaults.budgets.maxFiles ?? null,
    },
  };
}

export function selectScope(context: PreparedContext, options: QueryOptions): ScopeSelection {
  return resolveQueryScope(context.status, {
    projectRoot: options.projectRoot,
    rootId: options.rootId,
    roots: options.roots,
    cwd: options.cwd,
  });
}

export function selectRoots(context: PreparedContext, options: QueryOptions): RootStatus[] {
  return selectScope(context, options).roots;
}

function worstStaleness(roots: readonly RootStatus[]): StalenessState {
  if (roots.some((root) => root.staleness === 'failed')) return 'failed';
  if (roots.some((root) => root.staleness === 'stale')) return 'stale';
  if (roots.some((root) => root.staleness === 'dirty')) return 'dirty';
  if (roots.some((root) => root.staleness === 'indexing')) return 'indexing';
  return 'fresh';
}

function aggregateCoverage(roots: readonly RootStatus[]): Coverage {
  const coverage: Coverage = {
    filesCovered: 0,
    filesSkipped: 0,
    filesIgnored: 0,
    filesFailed: 0,
    resolved: 0,
    unresolved: 0,
    unmapped: 0,
    filteredInternal: 0,
  };
  for (const root of roots) {
    coverage.filesCovered += root.coverage.filesCovered;
    coverage.filesSkipped += root.coverage.filesSkipped;
    coverage.filesIgnored += root.coverage.filesIgnored;
    coverage.filesFailed += root.coverage.filesFailed;
    coverage.resolved += root.coverage.resolved;
    coverage.unresolved += root.coverage.unresolved;
    coverage.unmapped += root.coverage.unmapped;
    coverage.filteredInternal += root.coverage.filteredInternal ?? 0;
  }
  return coverage;
}

/** No-result reason codes required by docs/07 §3 (ANX-D12). */
export type NoResultReasonCode = 'not-found' | 'not-covered' | 'analysis-failed' | 'stale';

export interface NoResultReason {
  code: NoResultReasonCode;
  detail: string;
  coverage: Coverage;
}

/**
 * Classify why a name query returned nothing. `not-found` is only claimed when
 * every selected root is fully covered and successfully analyzed; ignored /
 * skipped files give `not-covered`, failed analysis gives `analysis-failed`,
 * and an index that is not fresh gives `stale` (ANX-D12, docs/07 §3).
 */
export function classifyNoResult(roots: readonly RootStatus[]): NoResultReason {
  const coverage = aggregateCoverage(roots);
  if (roots.some((root) => root.staleness === 'failed') || coverage.filesFailed > 0) {
    return {
      code: 'analysis-failed',
      detail: `${coverage.filesFailed} file(s) failed analysis; the index cannot confirm the symbol is absent`,
      coverage,
    };
  }
  if (roots.some((root) => root.staleness !== 'fresh')) {
    return {
      code: 'stale',
      detail: `the index is not fresh (${roots
        .map((root) => `${root.rootId}=${root.staleness}`)
        .join(', ')}); the symbol may exist in the changed working tree`,
      coverage,
    };
  }
  if (coverage.filesIgnored > 0 || coverage.filesSkipped > 0) {
    return {
      code: 'not-covered',
      detail: `${coverage.filesIgnored} ignored and ${coverage.filesSkipped} skipped file(s) are not indexed; absence is not confirmed`,
      coverage,
    };
  }
  return {
    code: 'not-found',
    detail: 'the symbol is absent from a fully covered, successfully analyzed index',
    coverage,
  };
}

/** Structured evidence attached to E05 and empty search results. */
export function noResultEvidence(roots: readonly RootStatus[]): {
  reasonCode: NoResultReasonCode;
  covered: boolean;
  reason: string;
  coverage: Coverage;
  roots: string[];
} {
  const classified = classifyNoResult(roots);
  return {
    reasonCode: classified.code,
    covered: classified.code === 'not-found',
    reason: classified.detail,
    coverage: classified.coverage,
    roots: roots.map((root) => root.rootId),
  };
}

function loadSurfaceLookup(
  projectRoot: string,
  rootId: string,
  context: PreparedContext,
): SurfaceLookup {
  const read = readSurface(projectRoot, rootId);
  if (read.surface === null || !read.matchesManifest) {
    context.warnings.push({
      code: 'E11',
      message: `root ${rootId}: API Surface is unavailable (${read.error ?? 'surface.json does not match manifest'}); surface is reported as unknown`,
      severity: 'warning',
    });
    return buildSurfaceLookup(null);
  }
  return buildSurfaceLookup(read.surface);
}

function toSymbolItem(
  store: ReadStore,
  rootId: string,
  symbol: SymbolRecord,
  withHistory: boolean,
  surface: SurfaceLookup,
): SymbolItem {
  const publicEntries = [...(surface.entriesBySymbolId.get(symbol.symbolId) ?? [])].sort(
    (left, right) => {
      const rank = {
        'manual-override': 0,
        'package-exports': 1,
        'explicit-entry': 2,
        'barrel-derived': 3,
        none: 4,
      } as const;
      const difference = rank[left.primaryEvidenceSource] - rank[right.primaryEvidenceSource];
      if (difference !== 0) return difference;
      return (left.entryPath ?? '') < (right.entryPath ?? '') ? -1 : 1;
    },
  );
  const publicEntry = publicEntries[0];
  const internal = surface.internalBySymbolId.get(symbol.symbolId);
  const item: SymbolItem = {
    rootId,
    symbolId: symbol.symbolId,
    name: symbol.name,
    nameChain: symbol.nameChain,
    kind: symbol.kind,
    path: symbol.path,
    startLine: symbol.declarationLocator.startLine,
    startCol: symbol.declarationLocator.startCol,
    endLine: symbol.declarationLocator.endLine,
    endCol: symbol.declarationLocator.endCol,
    nameLine: symbol.nameLine,
    nameCol: symbol.nameCol,
    signature: symbol.signature,
    visibility: symbol.visibility,
    exportKind: symbol.exportKind,
    isPublic: symbol.isPublic,
    surface: publicEntry !== undefined ? 'public' : internal !== undefined ? 'internal' : 'unknown',
    analysisEngine: symbol.analysisEngine,
    isTypeOnly: symbol.isTypeOnly,
    identityConfidence: symbol.identityConfidence,
    identityEvidence: symbol.identityEvidence,
    volatile: symbol.volatile,
    anonymous: symbol.anonymous,
    mappingQuality: symbol.mappingQuality,
  };
  if (publicEntry !== undefined) item.api = publicEntry;
  if (internal !== undefined) item.internalApi = internal;
  if (symbol.kind === 'component') {
    const component = readComponent(store, symbol.symbolId);
    if (component !== null) item.component = component;
  }
  if (withHistory) {
    item.history = readHistory(store.db, symbol.symbolId).map((row) => ({
      validFromBuild: row.validFromBuild,
      validToBuild: row.validToBuild,
      status: row.status,
      confidence: row.confidence,
      evidence: row.evidence,
    }));
  }
  return item;
}

function isIdentityAmbiguous(record: {
  identityConfidence: string;
  volatile: boolean;
  identityEvidence: readonly string[];
}): boolean {
  // ANX-A03 (Lead identity model): a low-confidence identity or explicit
  // identity evidence codes must surface as identityAmbiguous, in addition to
  // the original volatile/non-high rule.
  if (record.identityConfidence === 'low') return true;
  if (record.identityEvidence.includes('identityAmbiguous')) return true;
  if (record.identityEvidence.includes('identityLowConfidence')) return true;
  return record.volatile && record.identityConfidence !== 'high';
}

function resolveSymbol(
  store: ReadStore,
  identifier: string,
  roots: readonly RootStatus[],
): SymbolRecord {
  const noResult = noResultEvidence(roots);
  if (identifier.startsWith('s_')) {
    const symbol = readSymbolById(store, identifier);
    if (symbol === null) {
      throw nexusError('E05', 'symbol does not exist', {
        reason: `symbolId ${identifier} is not present in this index: ${noResult.reason}`,
        suggestion: 'Run `nex search <name>` or rebuild the index.',
        evidence: noResult,
      });
    }
    return symbol;
  }
  const matches = findSymbolsByName(store, identifier);
  if (matches.length === 0) {
    throw nexusError('E05', 'symbol does not exist', {
      reason: `no symbol named ${identifier}: ${noResult.reason}`,
      suggestion:
        noResult.reasonCode === 'not-found'
          ? 'Run `nex search <name>` to check spelling.'
          : `Run \`nex search <name>\` and check coverage/ignore settings; this is ${noResult.reasonCode}, not a confirmed absence.`,
      evidence: noResult,
    });
  }
  const selected = selectSymbolMatch(matches);
  if (selected === null) {
    throw nexusError('E04', 'symbol name is ambiguous', {
      reason: `${matches.length} symbols match ${identifier}`,
      suggestion: 'Pass a symbolId or a fully qualified nameChain.',
      evidence: {
        candidates: matches.slice(0, 20).map((symbol) => ({
          symbolId: symbol.symbolId,
          nameChain: symbol.nameChain,
          path: symbol.path,
          line: symbol.declarationLocator.startLine,
        })),
      },
    });
  }
  return selected;
}

function reasonFor(reference: ReferenceRecord, target: SymbolRecord): string {
  if (reference.role.startsWith('template:')) {
    if (reference.role === 'template:component-use') return 'component-use';
    if (reference.role === 'template:interpolation') return 'interpolation';
    if (reference.role === 'template:dynamic-argument') return 'template-binding';
    return 'template-binding';
  }
  if (reference.relationClass === 'heuristic') return 'heuristic-match';
  if (reference.kind === 'import') return target.isPublic ? 'public-api' : 'same-module';
  if (reference.sourceFile === target.path) return 'same-module';
  return target.isPublic ? 'public-api' : 'same-module';
}

function envelope<T>(input: {
  command: string;
  roots: readonly RootStatus[];
  items: T[];
  coverage: Coverage;
  staleness: StalenessState;
  buildFingerprint: string | null;
  warnings: WarningItem[];
  budget: PreparedContext['budget'];
  notes: string[];
  mode: 'normal' | 'syntax-only' | 'scoped';
  scope?: ScopeSelection;
  byRoot?: RootGroup<T>[];
  globalAmbiguous?: boolean;
}): QueryEnvelope<T> {
  const total = input.items.length;
  const counts: Counts = {
    total,
    returned: total,
    certain: 0,
    heuristic: 0,
    dynamicUnresolved: 0,
    partial: input.staleness === 'fresh' ? 0 : total,
  };
  const result: QueryEnvelope<T> = {
    command: input.command,
    rootId: input.roots.length === 1 ? (input.roots[0]?.rootId ?? null) : null,
    counts,
    coverage: input.coverage,
    truncated: false,
    nextCursor: null,
    staleness: input.staleness,
    buildFingerprint: input.buildFingerprint,
    identityAmbiguous: false,
    degraded: [...new Set(input.roots.flatMap((root) => root.degraded))].sort(),
    items: input.items,
    warnings: input.warnings,
    budget: input.budget,
    mode: input.mode,
    notes: input.notes,
  };
  if (input.scope !== undefined) {
    result.scope = input.scope.scope;
    result.staleRoots = input.scope.staleRoots;
    result.failedRoots = input.scope.failedRoots;
    result.completeness =
      input.scope.staleRoots.length === 0 && input.scope.failedRoots.length === 0
        ? 'complete'
        : 'partial';
  }
  if (input.byRoot !== undefined) result.byRoot = input.byRoot;
  if (input.globalAmbiguous === true) result.globalAmbiguous = true;
  return result;
}

function modeFor(roots: readonly RootStatus[]): 'normal' | 'syntax-only' {
  return roots.some((root) => root.degraded.includes('syntax-only')) ? 'syntax-only' : 'normal';
}

function coverageForRoot(root: RootStatus): Coverage {
  return {
    ...root.coverage,
    filteredInternal: root.coverage.filteredInternal ?? 0,
  };
}

function rootGroup<T>(
  root: RootStatus,
  items: T[],
  counts: Counts,
  notes: string[] = [],
): RootGroup<T> {
  return {
    rootId: root.rootId,
    rootPath: root.rootPath,
    staleness: root.staleness,
    buildFingerprint: root.buildFingerprint,
    counts: { ...counts, total: items.length, returned: items.length },
    coverage: coverageForRoot(root),
    items,
    truncated: false,
    nextCursor: null,
    notes,
  };
}

function groupedEnvelope<T>(input: {
  command: string;
  selection: ScopeSelection;
  groups: Array<RootGroup<T>>;
  warnings: WarningItem[];
  budget: PreparedContext['budget'];
  notes: string[];
  mode: 'normal' | 'syntax-only' | 'scoped';
  globalAmbiguous?: boolean;
}): QueryEnvelope<T> {
  const roots = input.selection.roots;
  const items = input.groups.flatMap((group) => group.items);
  const notes = [
    ...input.notes,
    ...(input.selection.nestedRootIds.length > 0
      ? [
          `cwd is inside nested roots ${[
            input.selection.activeRoot ?? '',
            ...input.selection.nestedRootIds,
          ]
            .filter((entry) => entry !== '')
            .join(', ')}; the longest root path wins`,
        ]
      : []),
  ];
  const result = envelope({
    command: input.command,
    roots,
    items,
    coverage: aggregateCoverage(roots),
    staleness: worstStaleness(roots),
    buildFingerprint: roots.length === 1 ? (roots[0]?.buildFingerprint ?? null) : null,
    warnings: input.warnings,
    budget: input.budget,
    notes,
    mode: input.mode,
    scope: input.selection,
    byRoot: roots.length > 1 ? input.groups : undefined,
    globalAmbiguous: input.globalAmbiguous,
  });
  for (const group of input.groups) {
    result.counts.certain += group.counts.certain;
    result.counts.heuristic += group.counts.heuristic;
    result.counts.dynamicUnresolved += group.counts.dynamicUnresolved;
    result.counts.partial += group.counts.partial;
  }
  return result;
}

export interface SymbolQueryResult {
  envelope: QueryEnvelope<SymbolItem>;
  symbol: SymbolRecord;
}

export async function querySymbol(
  options: QueryOptions,
  identifier: string,
  withHistory: boolean,
): Promise<SymbolQueryResult> {
  const context = await prepareContext(options);
  const selection = selectScope(context, options);
  const roots = selection.roots;
  const groups: Array<RootGroup<SymbolItem>> = [];
  const notes: string[] = [];
  let firstSymbol: SymbolRecord | null = null;
  for (const root of roots) {
    const dbPath = databasePath(options.projectRoot, root.rootId);
    const store = openReadStore(dbPath);
    if (store === null) {
      if (roots.length === 1) {
        const code = diagnoseReadStore(dbPath) ?? 'E19';
        throw nexusError(code, 'index is not readable for the selected root', {
          reason: `index.db cannot serve a committed build for root ${root.rootId}`,
          suggestion: 'Run `nex build` (or `nex doctor --repair`) and retry.',
          evidence: { rootId: root.rootId, code },
        });
      }
      notes.push(`root ${root.rootId}: no committed index`);
      continue;
    }
    try {
      let symbol: SymbolRecord;
      try {
        symbol = resolveSymbol(store, identifier, roots);
      } catch (error) {
        if (roots.length === 1) throw error;
        notes.push(
          `root ${root.rootId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const item = toSymbolItem(
        store,
        root.rootId,
        symbol,
        withHistory,
        loadSurfaceLookup(options.projectRoot, root.rootId, context),
      );
      firstSymbol ??= symbol;
      groups.push(
        rootGroup(root, [item], {
          total: 1,
          returned: 1,
          certain: 1,
          heuristic: 0,
          dynamicUnresolved: 0,
          partial: root.staleness === 'fresh' ? 0 : 1,
        }),
      );
    } finally {
      store.db.close();
    }
  }
  if (firstSymbol === null) {
    throw nexusError('E05', 'symbol does not exist', {
      reason: `no symbol named ${identifier} in the selected roots: ${noResultEvidence(roots).reason}`,
      suggestion: 'Run `nex search <name>` or pass another --root.',
      evidence: noResultEvidence(roots),
    });
  }
  const result = groupedEnvelope({
    command: 'symbol',
    selection,
    groups,
    warnings: context.warnings,
    budget: context.budget,
    notes,
    mode: modeFor(selection.roots),
    globalAmbiguous: groups.length > 1,
  });
  result.identityAmbiguous = groups.some((group) =>
    group.items.some((item) => isIdentityAmbiguous(item)),
  );
  return { envelope: result, symbol: firstSymbol };
}

export interface ReferencesQueryResult {
  envelope: QueryEnvelope<ReferenceItem>;
  symbol: SymbolRecord;
}

export async function queryReferences(
  options: QueryOptions,
  identifier: string,
  includeHeuristic: boolean,
  includeTemplate = true,
): Promise<ReferencesQueryResult> {
  const context = await prepareContext(options);
  const selection = selectScope(context, options);
  const roots = selection.roots;
  const groups: Array<RootGroup<ReferenceItem>> = [];
  const notes: string[] = [];
  const identities = new Map<string, { roots: Set<string> }>();
  let firstSymbol: SymbolRecord | null = null;
  for (const root of roots) {
    const dbPath = databasePath(options.projectRoot, root.rootId);
    const store = openReadStore(dbPath);
    if (store === null) {
      if (roots.length === 1) {
        const code = diagnoseReadStore(dbPath) ?? 'E19';
        throw nexusError(code, 'index is not readable for the selected root', {
          reason: `index.db cannot serve a committed build for root ${root.rootId}`,
          suggestion: 'Run `nex build` (or `nex doctor --repair`) and retry.',
          evidence: { rootId: root.rootId, code },
        });
      }
      notes.push(`root ${root.rootId}: no committed index`);
      continue;
    }
    try {
      let symbol: SymbolRecord;
      try {
        symbol = resolveSymbol(store, identifier, roots);
      } catch (error) {
        if (roots.length === 1) throw error;
        notes.push(
          `root ${root.rootId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      firstSymbol ??= symbol;
      const identity = identities.get(symbol.symbolId) ?? { roots: new Set<string>() };
      identity.roots.add(root.rootId);
      identities.set(symbol.symbolId, identity);
      const rows = readReferencesTo(store, symbol.symbolId).filter(
        (row) =>
          (includeHeuristic || row.relationClass !== 'heuristic') &&
          (includeTemplate || !row.role.startsWith('template:')),
      );
      const items: ReferenceItem[] = rows.map((row) => ({
        rootId: root.rootId,
        path: row.sourceFile,
        line: row.line,
        col: row.col,
        kind: row.kind,
        symbolId: symbol.symbolId,
        symbolName: symbol.nameChain,
        sourceSymbolId: row.sourceSymbolId,
        sourceName: row.sourceName,
        reason: reasonFor(row, symbol),
        relationClass: row.relationClass,
        confidence: row.confidence,
        role: row.role,
        analysisEngine: row.analysisEngine,
      }));
      groups.push(
        rootGroup(root, items, {
          total: items.length,
          returned: items.length,
          certain: rows.filter((row) => row.relationClass === 'certain').length,
          heuristic: rows.filter((row) => row.relationClass === 'heuristic').length,
          dynamicUnresolved: rows.filter((row) => row.relationClass === 'dynamic-unresolved')
            .length,
          partial: root.staleness === 'fresh' ? 0 : items.length,
        }),
      );
    } finally {
      store.db.close();
    }
  }
  if (firstSymbol === null) {
    throw nexusError('E05', 'symbol does not exist', {
      reason: `no symbol named ${identifier} in the selected roots: ${noResultEvidence(roots).reason}`,
      suggestion: 'Run `nex search <name>` or pass another --root.',
      evidence: noResultEvidence(roots),
    });
  }
  if (identities.size > 1) {
    const listed = [...identities.entries()]
      .map(([symbolId, identity]) => `${symbolId}@${[...identity.roots].join('+')}`)
      .join(', ');
    notes.push(
      `matched ${identities.size} distinct Symbol identities named "${identifier}" (${listed}); counts.total sums their references and is not a single-symbol reference count — pass a symbolId or --root to scope the query`,
    );
  }
  const result = groupedEnvelope({
    command: 'references',
    selection,
    groups,
    warnings: context.warnings,
    budget: context.budget,
    notes: includeTemplate ? notes : [...notes, 'template edges are not included (--no-template)'],
    mode: modeFor(selection.roots),
    globalAmbiguous: groups.length > 1,
  });
  result.identityAmbiguous = isIdentityAmbiguous(firstSymbol);
  return { envelope: result, symbol: firstSymbol };
}

export interface SearchQueryResult {
  envelope: QueryEnvelope<SearchItem>;
  notes: string[];
  files: FileMatch[];
  query: SearchQueryInfo;
  /** Present only when the search found nothing (ANX-D12, docs/07 §3). */
  reason?: NoResultReason;
}

function symbolMatchesFilter(
  symbol: SymbolRecord,
  filter: { kind?: string; publicOnly?: boolean },
): boolean {
  if (filter.kind !== undefined && filter.kind !== '' && symbol.kind !== filter.kind) return false;
  if (filter.publicOnly !== undefined && symbol.isPublic !== filter.publicOnly) return false;
  return true;
}

export async function querySearch(
  options: QueryOptions,
  term: string,
  filters: { kind?: string; pathPrefix?: string; publicOnly?: boolean },
): Promise<SearchQueryResult> {
  const context = await prepareContext(options);
  const selection = selectScope(context, options);
  const groups: Array<RootGroup<SearchItem>> = [];
  const notes: string[] = [];
  const namesByRoot = new Map<string, Set<string>>();
  const query = classifySearch(term, filters.pathPrefix ?? null);
  const fileMatches: FileMatch[] = [];
  const symbolLimit = 200;
  const fileLimit = 100;
  let symbolHitsTotal = 0;
  let symbolHitsReturned = 0;
  let fileHitsTotal = 0;

  for (const root of selection.roots) {
    const dbPath = databasePath(options.projectRoot, root.rootId);
    const store = openReadStore(dbPath);
    if (store === null) {
      if (selection.roots.length === 1) {
        const code = diagnoseReadStore(dbPath) ?? 'E19';
        throw nexusError(code, 'index is not readable for the selected root', {
          reason: `index.db cannot serve a committed build for root ${root.rootId}`,
          suggestion: 'Run `nex build` (or `nex doctor --repair`) and retry.',
          evidence: { rootId: root.rootId, code },
        });
      }
      notes.push(`root ${root.rootId}: no committed index`);
      continue;
    }
    try {
      const scored = new Map<string, ScoredSymbol>();
      const addSymbol = (symbol: SymbolRecord): void => {
        if (!symbolMatchesFilter(symbol, filters)) return;
        if (!matchPathFilter(symbol.path, query.pathFilter)) return;
        const score = scoreSymbol(symbol, query.term);
        if (score === null) return;
        // Duplicate import bindings of one external target are one result, not
        // one `#hash` row per importing file (docs/05-data-model.md 5.9).
        const aliasKey = importAliasKeyOf(symbol);
        const key = aliasKey === null ? symbol.symbolId : `import:${aliasKey}`;
        const existing = scored.get(key);
        if (
          existing === undefined ||
          existing.score < score.score ||
          (existing.score === score.score && compareSymbolPosition(symbol, existing.symbol) < 0)
        ) {
          scored.set(key, { symbol, score: score.score, match: score.match });
        }
      };

      // Substring candidates come from SQLite; path/glob queries and sparse
      // results fall back to the full (bounded) symbol listing for ranking.
      const needsPathScan =
        query.mode === 'glob' ||
        query.mode === 'path' ||
        query.mode === 'file' ||
        (query.term === '' && query.pathFilter !== null);
      if (needsPathScan) {
        for (const symbol of readAllSymbols(store, 20000)) addSymbol(symbol);
      } else {
        const candidates = searchSymbols(store, {
          name: query.term,
          kind: filters.kind,
          pathPrefix: undefined,
          publicOnly: filters.publicOnly,
          limit: 1000,
        });
        for (const symbol of candidates) addSymbol(symbol);
        if (scored.size < 5 && query.term.length >= 3) {
          for (const symbol of readAllSymbols(store, 20000)) addSymbol(symbol);
        }
      }

      const rankedAll = sortSymbolMatches([...scored.values()]);
      // When a real declaration and its import binding share a name inside one
      // root, only the declaration is a useful search hit.
      const declaredNames = new Set(
        rankedAll
          .filter((entry) => importAliasKeyOf(entry.symbol) === null)
          .map((entry) => entry.symbol.name),
      );
      const rankedFiltered = rankedAll.filter(
        (entry) => importAliasKeyOf(entry.symbol) === null || !declaredNames.has(entry.symbol.name),
      );
      // Truncation must stay observable: counts carry the full hit totals and
      // the envelope sets `truncated` below (docs/07 §2, docs/15.2, ANX-D02/F01).
      symbolHitsTotal += rankedFiltered.length;
      const ranked = rankedFiltered.slice(0, symbolLimit);
      symbolHitsReturned += ranked.length;
      const lookup = loadSurfaceLookup(options.projectRoot, root.rootId, context);
      const items = ranked.map((entry) => {
        const item = toSymbolItem(store, root.rootId, entry.symbol, false, lookup);
        item.match = entry.match;
        item.score = entry.score;
        return item;
      });
      namesByRoot.set(root.rootId, new Set(items.map((item) => `${item.name}\u0000${item.kind}`)));
      const group = rootGroup(root, items, {
        total: rankedFiltered.length,
        returned: ranked.length,
        certain: items.length,
        heuristic: 0,
        dynamicUnresolved: 0,
        partial: root.staleness === 'fresh' ? 0 : items.length,
      });
      group.counts.total = rankedFiltered.length;
      group.counts.returned = ranked.length;
      group.truncated = rankedFiltered.length > ranked.length;
      groups.push(group);

      let rootFileMatches = 0;
      if (query.term !== '' || query.pathFilter !== null) {
        const files = readFileRecords(store, 20000);
        const matchedFiles: FileMatch[] = [];
        for (const file of files) {
          if (!matchPathFilter(file.path, query.pathFilter)) continue;
          const score = scoreFile(file, query.term);
          if (score === null) continue;
          const name = file.path.slice(file.path.lastIndexOf('/') + 1);
          const extension = name.includes('.') ? name.slice(name.lastIndexOf('.')) : '';
          matchedFiles.push({
            rootId: root.rootId,
            path: file.path,
            name,
            extension,
            language: file.language,
            sizeBytes: file.sizeBytes,
            isGenerated: file.isGenerated,
            score: score.score,
            match: score.match,
          });
        }
        rootFileMatches = Math.min(matchedFiles.length, fileLimit);
        fileHitsTotal += matchedFiles.length;
        fileMatches.push(...sortFileMatches(matchedFiles).slice(0, fileLimit));
      }

      if (items.length === 0 && rootFileMatches === 0) {
        notes.push(`root ${root.rootId}: no matches within the covered files`);
      }
    } finally {
      store.db.close();
    }
  }
  if (selection.roots.length > 1) {
    notes.push('multiple roots: buildFingerprint is omitted; see status.roots[]');
  }
  const seen = new Set<string>();
  let globalAmbiguous = false;
  for (const names of namesByRoot.values()) {
    for (const name of names) {
      if (seen.has(name)) globalAmbiguous = true;
      seen.add(name);
    }
  }
  sortFileMatches(fileMatches);
  const emptyResult = groups.every((group) => group.items.length === 0) && fileMatches.length === 0;
  let reason: NoResultReason | undefined;
  if (emptyResult) {
    reason = classifyNoResult(selection.roots);
    notes.push(
      `no results: reason=${reason.code} (${reason.detail}); ${reason.code === 'not-found' ? 'absence is confirmed for the covered, successfully analyzed files' : 'this is not a confirmed absence — check ignore/coverage settings or rebuild'}`,
    );
  }
  const result = groupedEnvelope({
    command: 'search',
    selection,
    groups,
    warnings: context.warnings,
    budget: context.budget,
    notes,
    mode: modeFor(selection.roots),
    globalAmbiguous,
  });
  result.counts.files = fileHitsTotal;
  result.counts.symbols = symbolHitsTotal;
  result.counts.total = symbolHitsTotal;
  result.counts.returned = symbolHitsReturned;
  if (symbolHitsTotal > symbolHitsReturned || fileHitsTotal > fileMatches.length) {
    result.truncated = true;
    notes.push(
      `search results are capped at ${symbolLimit} symbols / ${fileLimit} files; ` +
        `matched ${symbolHitsTotal} symbols and ${fileHitsTotal} files. ` +
        'Narrow the query with --path / --type (cursor pagination for search is not implemented).',
    );
  }
  return {
    envelope: result,
    notes,
    files: fileMatches,
    query,
    ...(reason === undefined ? {} : { reason }),
  };
}

export function manifestFor(projectRoot: string, rootId: string): ReturnType<typeof readManifest> {
  return readManifest(manifestPath(projectRoot, rootId));
}

export function absoluteRootPath(projectRoot: string, rootPath: string): string {
  return path.resolve(projectRoot, rootPath);
}

export type DependencyQueryType = 'file' | 'module' | 'style' | 'call';

export interface DependencyItem {
  kind: 'dependency' | 'call' | 'module-edge' | 'violation';
  rootId: string;
  sourceFile: string;
  targetFile: string | null;
  sourceModule: string | null;
  targetModule: string | null;
  depType: string;
  specifier: string | null;
  line: number;
  col: number;
  relationClass: string;
  confidence: string;
  analysisEngine: string;
  unresolvedReason: string | null;
  isCrossRoot?: boolean;
  evidence: unknown;
  callerSymbolId?: string | null;
  calleeSymbolId?: string | null;
  callerName?: string | null;
  calleeName?: string | null;
  edgeCount?: number;
  edgeCounts?: { certain: number; heuristic: number; dynamicUnresolved: number };
  ruleId?: string;
}

export interface DependencyQueryResult {
  envelope: QueryEnvelope<DependencyItem>;
  type: DependencyQueryType;
  target: string;
  reverse: boolean;
  data: {
    modules: Array<{
      name: string;
      allow: string[] | null;
      fileCount: number;
      symbolCount: number;
      rootId?: string;
    }>;
    violations: unknown[];
    blindSpots: unknown[];
    crossRootEdges: unknown[];
  };
}

function dependencyItem(rootId: string, dependency: DependencyRecord): DependencyItem {
  return {
    kind: 'dependency',
    rootId,
    sourceFile: dependency.sourceFile,
    targetFile: dependency.targetFile,
    sourceModule: dependency.sourceModule ?? null,
    targetModule: dependency.targetModule ?? null,
    depType: dependency.depType,
    specifier: dependency.specifier,
    line: dependency.line,
    col: dependency.col,
    relationClass: dependency.relationClass,
    confidence: dependency.confidence,
    analysisEngine: dependency.analysisEngine,
    unresolvedReason: dependency.unresolvedReason,
    isCrossRoot: dependency.isCrossRoot,
    evidence: dependency.evidence,
  };
}

interface DependencyRootAnalysis {
  items: DependencyItem[];
  modules: DependencyQueryResult['data']['modules'];
  violations: unknown[];
  blindSpots: unknown[];
  crossRootEdges: unknown[];
  notes: string[];
  certain: number;
  heuristic: number;
  dynamicUnresolved: number;
  /**
   * True when the dependency edge set hit the storage read cap and part of the
   * graph was not scanned; callers must declare `truncated` instead of failing
   * silently (ANX-D13).
   */
  truncated: boolean;
}

function analyzeDepsForRoot(
  projectRoot: string,
  cwd: string,
  root: RootStatus,
  target: string,
  type: DependencyQueryType,
  reverse: boolean,
  strictTarget: boolean,
): DependencyRootAnalysis {
  const store = openReadStore(databasePath(projectRoot, root.rootId));
  if (store === null) {
    throw nexusError('E01', 'index does not exist', {
      reason: 'no committed build in index.db',
      suggestion: 'Run `nex build`.',
      evidence: { rootId: root.rootId },
    });
  }
  try {
    const notes: string[] = [];
    const modules = readArchitectureModules(store).map((module) => ({
      name: module.name,
      allow: module.allow,
      fileCount: module.fileCount,
      symbolCount: module.symbolCount,
    }));
    const violations = readArchitectureViolations(store);
    const manifest = manifestFor(projectRoot, root.rootId).manifest;
    const blindSpots = Array.isArray(manifest?.blindSpots) ? manifest.blindSpots : [];
    const items: DependencyItem[] = [];
    let truncated = false;
    const DEPENDENCY_READ_LIMIT = 20000;

    if (type === 'call') {
      let symbol: SymbolRecord;
      try {
        symbol = resolveSymbol(store, target, [root]);
      } catch (error) {
        if (strictTarget) throw error;
        notes.push(`root ${root.rootId}: target symbol is not present`);
        return {
          items,
          modules,
          violations,
          blindSpots,
          crossRootEdges: [],
          notes,
          certain: 0,
          heuristic: 0,
          dynamicUnresolved: 0,
          truncated: false,
        };
      }
      const calls = readCalls(
        store,
        reverse ? { calleeSymbolId: symbol.symbolId } : { callerSymbolId: symbol.symbolId },
      );
      for (const call of calls) {
        const callerName =
          call.callerSymbolId === null
            ? null
            : (readSymbolById(store, call.callerSymbolId)?.nameChain ?? null);
        const calleeName =
          call.calleeSymbolId === null
            ? null
            : (readSymbolById(store, call.calleeSymbolId)?.nameChain ?? null);
        items.push({
          kind: 'call',
          rootId: root.rootId,
          sourceFile: call.callerFile,
          targetFile: call.calleeFile,
          sourceModule: null,
          targetModule: null,
          depType: 'call',
          specifier: null,
          line: call.line,
          col: call.col,
          relationClass: call.relationClass,
          confidence: call.confidence,
          analysisEngine: call.analysisEngine,
          unresolvedReason: call.unresolvedReason,
          evidence: call.evidence,
          callerSymbolId: call.callerSymbolId,
          calleeSymbolId: call.calleeSymbolId,
          callerName,
          calleeName,
        });
      }
      notes.push(
        'call edges cover static TS/TSX and Vue <script>/<script setup> calls; Vue template calls are not analyzed (see blindSpots)',
      );
    } else if (type === 'module') {
      if (modules.length === 0) {
        if (strictTarget) {
          throw nexusError('E00', 'architecture modules are not configured', {
            reason: 'deps --type module needs explicit architecture.modules[].include patterns',
            suggestion: 'Add architecture.modules to .nexus/nexus.config.json and rebuild.',
          });
        }
        notes.push(`root ${root.rootId}: architecture modules are not configured`);
        return {
          items,
          modules,
          violations,
          blindSpots,
          crossRootEdges: [],
          notes,
          certain: 0,
          heuristic: 0,
          dynamicUnresolved: 0,
          truncated: false,
        };
      }
      if (!modules.some((module) => module.name === target)) {
        if (strictTarget) {
          throw nexusError('E05', 'architecture module does not exist', {
            reason: `no module named ${target}`,
            suggestion: 'Use one of the configured module names.',
            evidence: { modules: modules.map((module) => module.name) },
          });
        }
        notes.push(`root ${root.rootId}: module ${target} does not exist`);
        return {
          items,
          modules,
          violations,
          blindSpots,
          crossRootEdges: [],
          notes,
          certain: 0,
          heuristic: 0,
          dynamicUnresolved: 0,
          truncated: false,
        };
      }
      const all = readDependencies(store, { limit: DEPENDENCY_READ_LIMIT });
      if (all.length >= DEPENDENCY_READ_LIMIT) {
        truncated = true;
        notes.push(
          `dependency scan hit the ${DEPENDENCY_READ_LIMIT}-edge storage cap; module edges may be incomplete (truncated=true)`,
        );
      }
      const byEdge = new Map<string, DependencyItem>();
      for (const dependency of all) {
        if (dependency.sourceModule == null || dependency.targetModule == null) continue;
        if (reverse ? dependency.targetModule !== target : dependency.sourceModule !== target)
          continue;
        const key = `${dependency.sourceModule}\u0000${dependency.targetModule}\u0000${dependency.depType}`;
        const existing = byEdge.get(key);
        if (existing === undefined) {
          byEdge.set(key, {
            ...dependencyItem(root.rootId, dependency),
            kind: 'module-edge',
            sourceFile: dependency.sourceModule,
            targetFile: dependency.targetModule,
            edgeCount: 1,
            edgeCounts: {
              certain: dependency.relationClass === 'certain' ? 1 : 0,
              heuristic: dependency.relationClass === 'heuristic' ? 1 : 0,
              dynamicUnresolved: dependency.relationClass === 'dynamic-unresolved' ? 1 : 0,
            },
          });
        } else {
          existing.edgeCount = (existing.edgeCount ?? 0) + 1;
          const counts = existing.edgeCounts as DependencyItem['edgeCounts'];
          if (counts !== undefined) {
            if (dependency.relationClass === 'certain') counts.certain += 1;
            else if (dependency.relationClass === 'heuristic') counts.heuristic += 1;
            else counts.dynamicUnresolved += 1;
          }
        }
      }
      items.push(...byEdge.values());
      for (const violation of violations) {
        if (reverse ? violation.toModule !== target : violation.fromModule !== target) continue;
        items.push({
          kind: 'violation',
          rootId: root.rootId,
          sourceFile: violation.sourceFile,
          targetFile: violation.targetFile,
          sourceModule: violation.fromModule,
          targetModule: violation.toModule,
          depType: violation.depType,
          specifier: null,
          line: violation.line,
          col: violation.col,
          relationClass: violation.relationClass,
          confidence: violation.confidence,
          analysisEngine: violation.analysisEngine,
          unresolvedReason: null,
          evidence: violation.evidence,
          ruleId: violation.ruleId,
        });
      }
      notes.push('module edges aggregate file-level dependencies; counts are edge counts');
    } else {
      const styleOnly = type === 'style';
      const candidates = targetPathCandidates(projectRoot, target, cwd);
      const collect = (normalized: string): DependencyItem[] => {
        const matched: DependencyItem[] = [];
        // SQL-side prefix filter instead of scanning the whole dependency table
        // and filtering in memory (ANX-D13). The cap is still explicit.
        const rows = readDependencies(
          store,
          reverse
            ? { targetPrefix: normalized, limit: DEPENDENCY_READ_LIMIT }
            : { sourcePrefix: normalized, limit: DEPENDENCY_READ_LIMIT },
        );
        if (rows.length >= DEPENDENCY_READ_LIMIT) {
          truncated = true;
          notes.push(
            `dependency scan for ${normalized} hit the ${DEPENDENCY_READ_LIMIT}-edge storage cap; results may be incomplete (truncated=true)`,
          );
        }
        for (const dependency of rows) {
          if (styleOnly && !dependency.depType.startsWith('style-')) continue;
          const sourceMatches =
            dependency.sourceFile === normalized ||
            dependency.sourceFile.startsWith(`${normalized}/`);
          const targetMatches =
            dependency.targetFile === normalized ||
            (dependency.targetFile ?? '').startsWith(`${normalized}/`);
          if (reverse ? !targetMatches : !sourceMatches) continue;
          matched.push(dependencyItem(root.rootId, dependency));
        }
        return matched;
      };
      let normalized = candidates[0]?.path ?? target;
      for (const candidate of candidates) {
        const matched = collect(candidate.path);
        if (matched.length === 0) continue;
        normalized = candidate.path;
        items.push(...matched);
        if (candidate.basis === 'cwd') {
          notes.push(
            `path-basis: resolved "${target}" relative to the current directory (${cwd.replaceAll('\\', '/')}); project-root form "${candidates[0]?.path ?? ''}" matched nothing`,
          );
        }
        break;
      }
      if (items.some((item) => item.isCrossRoot === true)) {
        notes.push(
          'crossRootEdges are listed with the source root; the target root is not expanded',
        );
      }
      if (items.length === 0) {
        if (candidates.length > 1) {
          notes.push(
            `path-basis: tried ${candidates
              .map((candidate) => `"${candidate.path}" (${candidate.basis})`)
              .join(' and ')}`,
          );
        }
        if (styleOnly) {
          notes.push(
            `no style dependency matched ${normalized}; check alias-unresolved, ignored and not-covered`,
          );
        } else if (!fileCovered(store, normalized)) {
          notes.push(`not-covered: ${normalized} is not in this index`);
        } else {
          notes.push(`not-found: no dependency edge matched ${normalized}`);
        }
      }
    }

    items.sort((left, right) => {
      if (left.sourceFile !== right.sourceFile) return left.sourceFile < right.sourceFile ? -1 : 1;
      if (left.line !== right.line) return left.line - right.line;
      if (left.col !== right.col) return left.col - right.col;
      return left.depType < right.depType ? -1 : 1;
    });
    let certain = 0;
    let heuristic = 0;
    let dynamicUnresolved = 0;
    for (const item of items) {
      certain += item.edgeCounts?.certain ?? (item.relationClass === 'certain' ? 1 : 0);
      heuristic += item.edgeCounts?.heuristic ?? (item.relationClass === 'heuristic' ? 1 : 0);
      dynamicUnresolved +=
        item.edgeCounts?.dynamicUnresolved ?? (item.relationClass === 'dynamic-unresolved' ? 1 : 0);
    }
    return {
      items,
      modules,
      violations,
      blindSpots,
      crossRootEdges: items.filter(
        (item) => item.kind === 'dependency' && item.isCrossRoot === true,
      ),
      notes,
      certain,
      heuristic,
      dynamicUnresolved,
      truncated,
    };
  } finally {
    store.db.close();
  }
}

export async function queryDependencies(
  options: QueryOptions,
  target: string,
  type: DependencyQueryType,
  reverse: boolean,
): Promise<DependencyQueryResult> {
  if (!['file', 'module', 'style', 'call'].includes(type)) {
    throw nexusError('E00', 'invalid deps type', {
      reason: `expected file, module, style or call, received ${JSON.stringify(type)}`,
      suggestion: 'Use --type file|module|style|call.',
    });
  }
  if (target.trim() === '') {
    throw nexusError('E00', 'deps requires a target', {
      reason: 'no file, module, style file or symbol was provided',
      suggestion: 'Run `nex deps <file>` or `nex deps --type module <name>`.',
    });
  }
  const context = await prepareContext(options);
  const selection = selectScope(context, options);
  const groups: Array<RootGroup<DependencyItem>> = [];
  const notes: string[] = [];
  const modules: DependencyQueryResult['data']['modules'] = [];
  const violations: unknown[] = [];
  const blindSpots: unknown[] = [];
  const crossRootEdges: unknown[] = [];
  const strictTarget = selection.roots.length === 1;
  for (const root of selection.roots) {
    const analysis = analyzeDepsForRoot(
      options.projectRoot,
      options.cwd,
      root,
      target,
      type,
      reverse,
      strictTarget,
    );
    notes.push(...analysis.notes);
    for (const module of analysis.modules) modules.push({ ...module, rootId: root.rootId });
    for (const violation of analysis.violations) {
      violations.push({ ...(violation as Record<string, unknown>), rootId: root.rootId });
    }
    blindSpots.push(...analysis.blindSpots);
    crossRootEdges.push(...analysis.crossRootEdges);
    groups.push(
      rootGroup(root, analysis.items, {
        total: analysis.items.length,
        returned: analysis.items.length,
        certain: analysis.certain,
        heuristic: analysis.heuristic,
        dynamicUnresolved: analysis.dynamicUnresolved,
        partial: root.staleness === 'fresh' ? 0 : analysis.items.length,
      }),
    );
    if (analysis.truncated) {
      const group = groups[groups.length - 1];
      if (group !== undefined) group.truncated = true;
      notes.push(
        `root ${root.rootId}: dependency scan was truncated at the storage cap; do not treat this result as a complete edge set`,
      );
    }
  }
  const result = groupedEnvelope({
    command: 'deps',
    selection,
    groups,
    warnings: context.warnings,
    budget: context.budget,
    notes: [...new Set(notes)],
    mode: modeFor(selection.roots),
  });
  if (groups.some((group) => group.truncated)) result.truncated = true;
  return {
    envelope: result,
    type,
    target,
    reverse,
    data: {
      modules,
      violations,
      blindSpots,
      crossRootEdges,
    },
  };
}
