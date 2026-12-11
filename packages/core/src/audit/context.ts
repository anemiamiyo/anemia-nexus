import type { BlindSpot, Counts, Coverage } from '../model.js';

/**
 * Layered task context used by preflight (docs/13-audit-and-ci.md 13.1 #8).
 * `nex context`/MCP exposure is Phase 07; this is the single implementation
 * those surfaces will call later, so preflight does not grow a second one.
 */
export interface ContextItem {
  kind: 'target' | 'dependent' | 'similar' | 'test' | 'doc' | 'blind-spot';
  path: string;
  line: number;
  symbolId: string | null;
  name: string | null;
  reason: string;
  relationClass: string;
  confidence: string;
  /** Source layer only: the requested excerpt, never persisted. */
  excerpt?: string;
}

export interface TaskContextPacket {
  command: 'context';
  task: string | null;
  target: unknown;
  layers: {
    summary: ContextItem[];
    relations: ContextItem[];
    source: ContextItem[];
  };
  counts: Counts;
  coverage: Coverage | null;
  truncated: boolean;
  nextCursor: string | null;
  staleness: string;
  buildFingerprint: string | null;
  budget: { layer: 'summary'; maxTokens: number | null; maxFiles: number | null };
  blindSpots: BlindSpot[];
  notes: string[];
  degraded: string[];
}

export interface ContextInput {
  task: string | null;
  target: unknown;
  direct: Array<{
    path: string;
    line: number;
    symbolId: string | null;
    name: string | null;
    reason: string;
    relationClass: string;
    confidence: string;
  }>;
  indirect: Array<{
    path: string;
    line: number;
    symbolId: string | null;
    name: string | null;
    reason: string;
    relationClass: string;
    confidence: string;
  }>;
  similar: Array<{ name: string; path: string; line: number; symbolId: string; score: number }>;
  tests: Array<{ testFile: string; line: number; targetName: string | null }>;
  docs: Array<{ path: string; line: number; match: string }>;
  blindSpots: BlindSpot[];
  counts: Counts;
  coverage: Coverage | null;
  staleness: string;
  buildFingerprint: string | null;
  budget: { maxTokens: number | null; maxFiles: number | null };
  degraded?: string[];
}

/**
 * Assemble the layered packet. This function is deliberately *not* a truncation
 * point: every direct relation, indirect relation, similar candidate, related
 * test and related doc is carried through. `runContext` (context-service) owns
 * the single page cap and emits the consumable `nextCursor`/`truncated`
 * contract, so preflight can never hand out a cursor that the CLI rejects
 * (ANX-D06). `counts.total` therefore always reflects the pre-truncation total.
 */
export function buildTaskContext(input: ContextInput): TaskContextPacket {
  const summary: ContextItem[] = [];
  const relations: ContextItem[] = [];
  relations.push(
    ...input.direct.map((item) => ({
      kind: 'dependent' as const,
      path: item.path,
      line: item.line,
      symbolId: item.symbolId,
      name: item.name,
      reason: item.reason,
      relationClass: item.relationClass,
      confidence: item.confidence,
    })),
  );
  relations.push(
    ...input.indirect.map((item) => ({
      kind: 'dependent' as const,
      path: item.path,
      line: item.line,
      symbolId: item.symbolId,
      name: item.name,
      reason: item.reason,
      relationClass: item.relationClass,
      confidence: item.confidence,
    })),
  );
  summary.push(
    ...input.similar.map((item) => ({
      kind: 'similar' as const,
      path: item.path,
      line: item.line,
      symbolId: item.symbolId,
      name: item.name,
      reason: `similar ${item.score.toFixed(2)}`,
      relationClass: 'heuristic',
      confidence: 'heuristic',
    })),
  );
  summary.push(
    ...input.tests.map((item) => ({
      kind: 'test' as const,
      path: item.testFile,
      line: item.line,
      symbolId: null,
      name: item.targetName,
      reason: 'related-test',
      relationClass: 'certain',
      confidence: 'typed',
    })),
  );
  summary.push(
    ...input.docs.map((item) => ({
      kind: 'doc' as const,
      path: item.path,
      line: item.line,
      symbolId: null,
      name: null,
      reason: 'related-doc',
      relationClass: 'heuristic',
      confidence: 'heuristic',
    })),
  );
  const total = summary.length + relations.length;
  return {
    command: 'context',
    task: input.task,
    target: input.target,
    layers: { summary, relations, source: [] },
    counts: {
      total,
      returned: total,
      certain: input.counts.certain,
      heuristic: input.counts.heuristic,
      dynamicUnresolved: input.counts.dynamicUnresolved,
      partial: input.counts.partial,
    },
    coverage: input.coverage,
    truncated: false,
    nextCursor: null,
    staleness: input.staleness,
    buildFingerprint: input.buildFingerprint,
    budget: {
      layer: 'summary',
      maxTokens: input.budget.maxTokens,
      maxFiles: input.budget.maxFiles,
    },
    blindSpots: input.blindSpots,
    notes: [
      'context source layer is disabled unless --context-lines is provided',
      'preflight, nex context and MCP context share this packet implementation',
      'the packet carries every layer item; paging and the truncated/nextCursor contract are applied by `nex context`',
    ],
    degraded: [...new Set(input.degraded ?? [])].sort(),
  };
}
