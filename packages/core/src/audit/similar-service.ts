import type { Coverage, Counts, StalenessState, SymbolRecord } from '../model.js';
import { nexusError } from '../errors.js';
import { decodeOffsetCursor, encodeOffsetCursor } from '../query/cursor.js';
import {
  noResultEvidence,
  prepareContext,
  selectScope,
  type QueryOptions,
} from '../query/service.js';
import { databasePath } from '../store/manifest.js';
import {
  defaultCandidateLister,
  extractSymbolNames,
  rankSimilarCandidates,
  splitIdentifier,
  SIMILARITY_RULES_VERSION,
  type SimilarCandidateRecord,
  type SimilarityCandidate,
} from './similar.js';
import {
  findSymbolsByName,
  openReadStore,
  readOwnerModule,
  readSymbolById,
  searchSymbols,
  type ReadStore,
} from '../store/read.js';
import { readSurface } from '../surface/store.js';
import { buildSurfaceLookup, surfaceOwnershipOf, type SurfaceLookup } from '../surface/service.js';
import type { RootStatus, WarningItem } from '../status.js';

export interface SimilarOptions extends QueryOptions {
  top?: number;
  scope?: 'public' | 'all';
  explain?: boolean;
  /** Opaque offset token from a previous `nextCursor` (ANX-D07). */
  cursor?: string | null;
}

export interface SimilarTarget {
  rootId: string;
  symbolId: string;
  name: string;
  nameChain: string;
  kind: string;
  path: string;
  line: number;
  col: number;
  module: string | null;
}

export interface SimilarData {
  command: 'similar';
  query: string;
  target: SimilarTarget | null;
  scope: 'public' | 'all';
  roots: string[];
  candidates: SimilarityCandidate[];
  rulesVersion: string;
  isHeuristic: true;
  noSimilarFound: boolean;
  counts: Counts;
  coverage: Coverage;
  truncated: boolean;
  nextCursor: string | null;
  staleness: StalenessState;
  buildFingerprint: string | null;
  degraded: string[];
  warnings: WarningItem[];
  notes: string[];
  extraction?: {
    attempted: boolean;
    failed: boolean;
    terms: string[];
    message: string;
  };
  evidence?: {
    targetSignature: string;
    candidateSignatures: Record<string, string>;
  };
}

const MAX_TARGET_CANDIDATES = 20;

function emptyCoverage(): Coverage {
  return {
    filesCovered: 0,
    filesSkipped: 0,
    filesIgnored: 0,
    filesFailed: 0,
    resolved: 0,
    unresolved: 0,
    unmapped: 0,
    filteredInternal: 0,
  };
}

function aggregateCoverage(roots: readonly RootStatus[]): Coverage {
  const coverage = emptyCoverage();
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

function worstStaleness(roots: readonly RootStatus[]): StalenessState {
  if (roots.some((root) => root.staleness === 'failed')) return 'failed';
  if (roots.some((root) => root.staleness === 'stale')) return 'stale';
  if (roots.some((root) => root.staleness === 'dirty')) return 'dirty';
  if (roots.some((root) => root.staleness === 'indexing')) return 'indexing';
  return 'fresh';
}

function targetOf(symbol: SymbolRecord, module: string | null): SimilarTarget {
  return {
    rootId: symbol.rootId,
    symbolId: symbol.symbolId,
    name: symbol.name,
    nameChain: symbol.nameChain,
    kind: symbol.kind,
    path: symbol.path,
    line: symbol.declarationLocator.startLine,
    col: symbol.declarationLocator.startCol,
    module,
  };
}

function resolveTarget(
  projectRoot: string,
  roots: readonly RootStatus[],
  query: string,
  notes: string[],
): { symbol: SymbolRecord; rootId: string; store: ReadStore; module: string | null } | null {
  const stores = new Map<string, ReadStore>();
  const matches: Array<{ symbol: SymbolRecord; rootId: string; store: ReadStore }> = [];
  const closeStore = (store: ReadStore): void => {
    try {
      store.db.close();
    } catch {
      // best effort
    }
  };
  const closeAll = (keep?: ReadStore): void => {
    for (const store of stores.values()) {
      if (store !== keep) closeStore(store);
    }
  };
  try {
    for (const root of roots) {
      const store = openReadStore(databasePath(projectRoot, root.rootId));
      if (store === null) {
        notes.push(`root ${root.rootId}: no committed index`);
        continue;
      }
      stores.set(root.rootId, store);
      if (query.startsWith('s_')) {
        const symbol = readSymbolById(store, query);
        if (symbol !== null) matches.push({ symbol, rootId: root.rootId, store });
        continue;
      }
      for (const symbol of findSymbolsByName(store, query, MAX_TARGET_CANDIDATES)) {
        matches.push({ symbol, rootId: root.rootId, store });
      }
    }

    if (matches.length === 0) {
      closeAll();
      if (query.startsWith('s_')) {
        const evidence = noResultEvidence(roots);
        throw nexusError('E05', 'symbol does not exist', {
          reason: `symbolId ${query} is not present in the selected roots: ${evidence.reason}`,
          suggestion: 'Run `nex search <name>` or rebuild the index.',
          evidence,
        });
      }
      return null;
    }
    if (matches.length > 1) {
      closeAll();
      throw nexusError('E04', 'symbol name is ambiguous', {
        reason: `${matches.length} symbols match ${query}`,
        suggestion: 'Pass a symbolId or a fully qualified nameChain.',
        evidence: {
          candidates: matches.slice(0, 20).map((match) => ({
            symbolId: match.symbol.symbolId,
            nameChain: match.symbol.nameChain,
            rootId: match.rootId,
            path: match.symbol.path,
            line: match.symbol.declarationLocator.startLine,
          })),
        },
      });
    }
    const match = matches[0] as { symbol: SymbolRecord; rootId: string; store: ReadStore };
    closeAll(match.store);
    return {
      symbol: match.symbol,
      rootId: match.rootId,
      store: match.store,
      module: readOwnerModule(match.store, match.symbol.path),
    };
  } catch (error) {
    closeAll();
    throw error;
  }
}

/**
 * 9.1 deterministic similar-API search. No embedding, no network, no model:
 * every candidate carries the seven weighted components and a rules version.
 */
export async function runSimilar(options: SimilarOptions, query: string): Promise<SimilarData> {
  const top = Math.min(Math.max(options.top ?? 10, 1), 50);
  const scope = options.scope ?? 'all';
  if (query.trim() === '') {
    throw nexusError('E00', 'similar requires a symbol name or a task description', {
      reason: 'the query is empty',
      suggestion: 'Run `nex similar useOverlay` or `nex similar "load user profile"`.',
    });
  }
  const context = await prepareContext(options);
  const selection = selectScope(context, options);
  const roots = selection.roots;
  const notes: string[] = [];
  if (roots.length === 0) {
    throw nexusError('E16', 'no root selected for the query', {
      reason: 'the selected scope contains no indexed root',
      suggestion: 'Run `nex status` and pass --root or --roots.',
    });
  }

  let targetInfo = resolveTarget(options.projectRoot, roots, query, notes);
  let extraction: SimilarData['extraction'] | undefined;
  const openStores: ReadStore[] = [];
  try {
    if (targetInfo !== null) openStores.push(targetInfo.store);
    if (targetInfo === null) {
      // 9.2: natural-language extraction is explainable keyword extraction.
      const lookup = (term: string): SymbolRecord[] => {
        const found: SymbolRecord[] = [];
        for (const root of roots) {
          const store = openReadStore(databasePath(options.projectRoot, root.rootId));
          if (store === null) continue;
          try {
            found.push(...searchSymbols(store, { name: term, limit: 20 }));
          } finally {
            store.db.close();
          }
        }
        return found;
      };
      const extracted = extractSymbolNames(query, lookup);
      extraction = extracted.names;
      if (extracted.symbols.length === 0) {
        const evidence = noResultEvidence(roots);
        throw nexusError('E05', 'symbol does not exist', {
          reason: `no symbol named ${query} in the selected roots: ${evidence.reason}; natural-language extraction failed: ${extracted.names.message}`,
          suggestion: 'Pass a symbol name, a symbolId, or a more specific task description.',
          evidence: {
            ...evidence,
            terms: extracted.names.terms,
          },
        });
      }
      if (extracted.symbols.length > 1) {
        throw nexusError('E04', 'task description matches multiple symbols', {
          reason: `${extracted.symbols.length} symbols matched the extracted terms`,
          suggestion: 'Pass one symbolId from the candidates, or use a more specific query.',
          evidence: {
            candidates: extracted.symbols.slice(0, 20).map((symbol) => ({
              symbolId: symbol.symbolId,
              nameChain: symbol.nameChain,
              path: symbol.path,
              line: symbol.declarationLocator.startLine,
            })),
          },
        });
      }
      const symbol = extracted.symbols[0] as SymbolRecord;
      const store = openReadStore(databasePath(options.projectRoot, symbol.rootId));
      if (store === null) {
        throw nexusError('E01', 'the target symbol is not in a readable index', {
          reason: `root ${symbol.rootId} has no committed index`,
          suggestion: 'Run `nex build`.',
        });
      }
      targetInfo = {
        symbol,
        rootId: symbol.rootId,
        store,
        module: readOwnerModule(store, symbol.path),
      };
      openStores.push(store);
    }

    const target = targetInfo.symbol;
    const targetModule = targetInfo.module;
    const terms = splitIdentifier(target.name);
    const surfaceLookups = new Map<string, SurfaceLookup>();
    const lookupFor = (rootId: string): SurfaceLookup => {
      const cached = surfaceLookups.get(rootId);
      if (cached !== undefined) return cached;
      const read = readSurface(options.projectRoot, rootId);
      let lookup: SurfaceLookup;
      if (read.surface === null || !read.matchesManifest) {
        // ANX-D17: Surface ownership, not symbol.isPublic. If the Surface is
        // unavailable, declare the fallback instead of implying Surface data.
        context.warnings.push({
          code: 'E11',
          message: `root ${rootId}: API Surface is unavailable (${read.error ?? 'surface.json does not match manifest'}); similarity scope falls back to module exports`,
          severity: 'warning',
        });
        lookup = buildSurfaceLookup(null);
      } else {
        lookup = buildSurfaceLookup(read.surface);
      }
      surfaceLookups.set(rootId, lookup);
      return lookup;
    };
    const ownershipOf = (symbol: SymbolRecord) => {
      const lookup = surfaceLookups.get(symbol.rootId);
      if (lookup === undefined) return symbol.isPublic ? 'public' : 'internal';
      return surfaceOwnershipOf(lookup, symbol.symbolId);
    };
    const records: SimilarCandidateRecord[] = [];
    const candidateSignatures: Record<string, string> = {};
    for (const root of roots) {
      const store =
        root.rootId === targetInfo.rootId
          ? targetInfo.store
          : openReadStore(databasePath(options.projectRoot, root.rootId));
      if (store === null) continue;
      if (root.rootId !== targetInfo.rootId) openStores.push(store);
      lookupFor(root.rootId);
      const lister = defaultCandidateLister(store);
      const listed = lister(terms.length === 0 ? [target.name] : terms);
      for (const candidate of listed) {
        if (candidate.symbolId === target.symbolId) continue;
        records.push({ symbol: candidate, module: readOwnerModule(store, candidate.path) });
        candidateSignatures[candidate.symbolId] = candidate.signature;
      }
    }

    const ranked = rankSimilarCandidates(target, records, {
      scope,
      terms,
      minScore: 0,
      ownershipOf,
      targetModule,
      targetOwnership: ownershipOf(target),
    });
    const offset = decodeOffsetCursor(options.cursor ?? null, { command: 'similar' });
    if (offset > ranked.length) {
      throw nexusError('E00', 'cursor offset is out of range', {
        reason: `offset ${offset} exceeds the ${ranked.length} scored similar candidates`,
        suggestion: 'Restart `nex similar` without --cursor.',
      });
    }
    const page = ranked.slice(offset, offset + top);
    const truncated = offset + page.length < ranked.length;
    const nextCursor = truncated ? encodeOffsetCursor(offset + page.length) : null;
    const staleness = worstStaleness(roots);
    const buildFingerprint = roots.length === 1 ? (roots[0]?.buildFingerprint ?? null) : null;
    if (roots.length > 1) {
      notes.push('multiple roots: buildFingerprint is omitted; see status.roots[]');
    }
    if (truncated) {
      notes.push(
        `--top ${top} applied: ${ranked.length} candidates were scored, ${ranked.length - offset - page.length} omitted; continue with --cursor ${nextCursor ?? ''} or raise --top`,
      );
    }
    if (page.length === 0) {
      notes.push(
        `no-similar-found within scope ${scope} (${roots.map((root) => root.rootId).join(', ')}), rules ${SIMILARITY_RULES_VERSION}`,
      );
    } else {
      notes.push(
        'similarity is heuristic (docs/09-reuse-detection.md 9.1.1); use the breakdown to decide reuse/extend/new, never as equivalence',
      );
    }
    const data: SimilarData = {
      command: 'similar',
      query,
      target: targetOf(target, targetModule),
      scope,
      roots: roots.map((root) => root.rootId),
      candidates: page,
      rulesVersion: SIMILARITY_RULES_VERSION,
      isHeuristic: true,
      noSimilarFound: page.length === 0,
      counts: {
        total: ranked.length,
        returned: page.length,
        certain: 0,
        heuristic: page.length,
        dynamicUnresolved: 0,
        partial: staleness === 'fresh' ? 0 : page.length,
      },
      coverage: aggregateCoverage(roots),
      truncated,
      nextCursor,
      staleness,
      buildFingerprint,
      degraded: [...new Set(roots.flatMap((root) => root.degraded))].sort(),
      warnings: context.warnings,
      notes,
    };
    if (extraction !== undefined) data.extraction = extraction;
    if (options.explain === true) {
      data.evidence = {
        targetSignature: target.signature,
        candidateSignatures,
      };
    }
    return data;
  } finally {
    for (const store of new Set(openStores)) {
      try {
        store.db.close();
      } catch {
        // best effort
      }
    }
  }
}
