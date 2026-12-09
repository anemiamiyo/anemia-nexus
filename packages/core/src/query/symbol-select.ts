import type { SymbolRecord } from '../model.js';

export const IMPORT_ALIAS_PREFIX = 'import-alias:';

/** `module:imported` when the symbol is an import binding, else null. */
export function importAliasKeyOf(symbol: SymbolRecord): string | null {
  for (const entry of symbol.identityEvidence) {
    if (entry.startsWith(IMPORT_ALIAS_PREFIX)) return entry.slice(IMPORT_ALIAS_PREFIX.length);
  }
  return null;
}

export function compareSymbolPosition(left: SymbolRecord, right: SymbolRecord): number {
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.nameLine !== right.nameLine) return left.nameLine - right.nameLine;
  if (left.nameCol !== right.nameCol) return left.nameCol - right.nameCol;
  return left.symbolId < right.symbolId ? -1 : left.symbolId > right.symbolId ? 1 : 0;
}

/**
 * Name resolution prefers real declarations over import bindings, and collapses
 * duplicate bindings of the same external `module + imported name` (the same
 * component imported by six SFCs is one logical target, not six ambiguities).
 * Only genuinely distinct declarations still raise E04.
 */
export function selectSymbolMatch(matches: readonly SymbolRecord[]): SymbolRecord | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0] as SymbolRecord;
  const declarations = matches.filter((symbol) => importAliasKeyOf(symbol) === null);
  if (declarations.length === 1) return declarations[0] as SymbolRecord;
  if (declarations.length === 0) {
    const keys = new Set(matches.map((symbol) => importAliasKeyOf(symbol)));
    if (keys.size === 1) {
      return [...matches].sort(compareSymbolPosition)[0] as SymbolRecord;
    }
  }
  return null;
}
