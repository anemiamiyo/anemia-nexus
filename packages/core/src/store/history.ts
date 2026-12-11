import { DatabaseSync } from 'node:sqlite';

/**
 * Read-only access to `symbol_id_history` (docs/05-data-model.md 5.2.6).
 *
 * ANX-C16: the old `applyHistory`/`readActiveHistory` pair here was dead code —
 * the writer in `store/commit.ts` is the single place that maintains history
 * (it works inside the build transaction and keeps the SQL localized). Keeping
 * a second implementation around invited drift, so only the read side remains.
 */
export interface HistoryRow {
  symbolId: string;
  validFromBuild: string;
  validToBuild: string | null;
  locator: unknown;
  confidence: string;
  evidence: unknown;
  status: string;
  successorId: string | null;
}

export function readHistory(db: DatabaseSync, symbolId: string): HistoryRow[] {
  const rows = db
    .prepare(
      'select symbol_id as symbolId, valid_from_build as validFromBuild, valid_to_build as validToBuild, locator_json as locatorJson, confidence, evidence_json as evidenceJson, status, successor_id as successorId from symbol_id_history where symbol_id = ? order by valid_from_build desc',
    )
    .all(symbolId) as Array<Record<string, unknown>>;
  return rows.map((row) => ({
    symbolId: typeof row.symbolId === 'string' ? row.symbolId : '',
    validFromBuild: typeof row.validFromBuild === 'string' ? row.validFromBuild : '',
    validToBuild: typeof row.validToBuild === 'string' ? row.validToBuild : null,
    locator: parseJson(row.locatorJson),
    confidence: typeof row.confidence === 'string' ? row.confidence : '',
    evidence: parseJson(row.evidenceJson),
    status: typeof row.status === 'string' ? row.status : '',
    successorId: typeof row.successorId === 'string' ? row.successorId : null,
  }));
}

function parseJson(value: unknown): unknown {
  if (typeof value !== 'string') return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}
