import path from 'node:path';

import type { SymbolRecord } from '../model.js';
import type { FileRecord } from '../store/read.js';

/**
 * Fuzzy search primitives shared by `nex search` and the MCP `search` tool.
 *
 * The query language is intentionally small and predictable:
 * - `src/**\/*.ts`, `*.vue`, `Button*` use glob semantics;
 * - `src/components` is a path query (prefix / segment match);
 * - `Button.vue` is a filename query (exact / prefix / substring);
 * - anything else is a symbol query (exact → prefix → substring → subsequence).
 * File and symbol matches are ranked separately, then merged by score.
 */
export type SearchMode = 'symbol' | 'path' | 'file' | 'glob';

export interface SearchQueryInfo {
  term: string;
  mode: SearchMode;
  pathFilter: string | null;
  fuzzy: boolean;
}

export interface ScoredSymbol {
  symbol: SymbolRecord;
  score: number;
  match: string;
}

export interface FileMatch {
  rootId: string;
  path: string;
  name: string;
  extension: string;
  language: string;
  sizeBytes: number;
  isGenerated: boolean;
  score: number;
  match: string;
}

export interface SymbolScore {
  score: number;
  match: string;
}

const REGEX_SPECIAL = /[\\^$.+|()]/;

export function normalizeTerm(value: string): string {
  return value.trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

export function hasGlob(value: string): boolean {
  return /[*?[\]]/.test(value);
}

export function fileNameOf(value: string): string {
  return value.slice(value.lastIndexOf('/') + 1);
}

export function extensionOf(value: string): string {
  return path.extname(value).toLowerCase();
}

export function classifySearch(term: string, pathFilter: string | null = null): SearchQueryInfo {
  const normalized = normalizeTerm(term);
  const mode: SearchMode = hasGlob(normalized)
    ? 'glob'
    : normalized.includes('/')
      ? 'path'
      : /^\.[A-Za-z0-9]{1,12}$/.test(normalized) || /\.[A-Za-z0-9]{1,12}$/.test(normalized)
        ? 'file'
        : 'symbol';
  return { term: normalized, mode, pathFilter, fuzzy: normalized.length >= 3 };
}

function escapeRegex(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
}

/**
 * Glob → RegExp. `**\/` may match zero directories, so `src/**\/*.ts` matches
 * both `src/a.ts` and `src/x/a.ts`. Bare patterns are also tested against the
 * basename by `matchGlob`.
 */
export function globToRegExp(pattern: string): RegExp {
  const value = normalizeTerm(pattern);
  let source = '^';
  let index = 0;
  while (index < value.length) {
    const char = value[index] as string;
    if (char === '*') {
      if (value[index + 1] === '*') {
        if (value[index + 2] === '/') {
          source += '(?:.*/)?';
          index += 3;
        } else {
          source += '.*';
          index += 2;
        }
      } else {
        source += '[^/]*';
        index += 1;
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      index += 1;
      continue;
    }
    if (char === '[') {
      const end = value.indexOf(']', index + 1);
      if (end !== -1) {
        const body = value.slice(index + 1, end);
        source += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
        index = end + 1;
        continue;
      }
      source += '\\[';
      index += 1;
      continue;
    }
    if (char === '{') {
      const end = value.indexOf('}', index + 1);
      if (end !== -1) {
        const body = value.slice(index + 1, end);
        const alternatives = body.split(',').map((entry) => escapeRegex(entry));
        source += `(?:${alternatives.join('|')})`;
        index = end + 1;
        continue;
      }
      source += '\\{';
      index += 1;
      continue;
    }
    source += REGEX_SPECIAL.test(char) ? `\\${char}` : char;
    index += 1;
  }
  source += '$';
  return new RegExp(source, 'i');
}

export function matchGlob(candidate: string, pattern: string): boolean {
  const value = normalizeTerm(pattern);
  if (value === '') return false;
  const normalized = normalizeTerm(candidate);
  const regex = globToRegExp(value);
  if (regex.test(normalized)) return true;
  if (!value.includes('/')) return regex.test(fileNameOf(normalized));
  return false;
}

/** `--path` accepts both prefixes (`src/components`) and globs. */
export function matchPathFilter(candidate: string, filter: string | null): boolean {
  if (filter === null || filter.trim() === '') return true;
  const value = normalizeTerm(filter).replace(/\/+$/, '');
  if (value === '') return true;
  const normalized = normalizeTerm(candidate);
  if (hasGlob(value)) return matchGlob(normalized, value);
  return (
    normalized === value ||
    normalized.startsWith(`${value}/`) ||
    normalized.includes(`/${value}/`) ||
    normalized.endsWith(`/${value}`)
  );
}

function subsequenceScore(candidate: string, query: string): number | null {
  const haystack = candidate.toLowerCase();
  const needle = query.toLowerCase();
  if (needle.length === 0) return 0;
  let cursor = 0;
  let gaps = 0;
  let matched = 0;
  for (const character of needle) {
    const found = haystack.indexOf(character, cursor);
    if (found === -1) return null;
    gaps += found - cursor;
    cursor = found + 1;
    matched += 1;
  }
  if (matched !== needle.length) return null;
  const lengthPenalty = Math.max(0, haystack.length - needle.length);
  return Math.max(1, 220 - gaps * 4 - lengthPenalty);
}

export function scoreSymbol(symbol: SymbolRecord, term: string): SymbolScore | null {
  const query = normalizeTerm(term).toLowerCase();
  if (query === '') return { score: 0, match: 'all' };
  const name = symbol.name.toLowerCase();
  const chain = symbol.nameChain.toLowerCase();
  const filePath = symbol.path.toLowerCase();
  const base = fileNameOf(filePath);

  if (hasGlob(query)) {
    // A path-like glob (`src/**/*.ts`, `*.vue`) targets files, not every
    // symbol living in a matching file. Name globs (`use*`) still match.
    const filePattern = query.includes('/') || /\.[A-Za-z0-9]{1,12}$/.test(query);
    if (matchGlob(name, query) || matchGlob(chain, query)) {
      return { score: 960, match: 'glob' };
    }
    if (!filePattern && (matchGlob(base, query) || matchGlob(filePath, query))) {
      return { score: 900, match: 'path-glob' };
    }
    return null;
  }

  if (query.includes('/')) {
    if (filePath === query) return { score: 1000, match: 'path-exact' };
    if (filePath.startsWith(query)) return { score: 980, match: 'path-prefix' };
    if (filePath.includes(query)) return { score: 930, match: 'path' };
    if (chain.includes(query)) return { score: 820, match: 'name-chain' };
    return null;
  }

  if (name === query || chain === query) return { score: 1000, match: 'exact' };
  if (name.startsWith(query)) return { score: 940, match: 'prefix' };
  if (chain.startsWith(query)) return { score: 920, match: 'chain-prefix' };
  if (name.includes(query)) return { score: 900, match: 'substring' };
  if (chain.includes(query)) return { score: 880, match: 'chain-substring' };
  if (filePath.includes(query)) return { score: 720, match: 'path' };
  if (query.length >= 3) {
    const fuzzyName = subsequenceScore(name, query);
    if (fuzzyName !== null) return { score: 500 + fuzzyName, match: 'fuzzy' };
    const fuzzyChain = subsequenceScore(chain, query);
    if (fuzzyChain !== null) return { score: 450 + fuzzyChain, match: 'fuzzy-chain' };
  }
  return null;
}

export function scoreFile(file: FileRecord, term: string): { score: number; match: string } | null {
  const query = normalizeTerm(term).toLowerCase();
  const filePath = normalizeTerm(file.path).toLowerCase();
  const base = fileNameOf(filePath);
  const extension = extensionOf(filePath);

  if (query === '') return { score: 1, match: 'path-filter' };

  if (hasGlob(query)) {
    if (matchGlob(filePath, query)) return { score: 1000, match: 'path-glob' };
    if (!query.includes('/') && matchGlob(base, query)) {
      return { score: 980, match: 'filename-glob' };
    }
    return null;
  }

  if (query.includes('/')) {
    if (filePath === query) return { score: 1000, match: 'path-exact' };
    if (filePath.startsWith(query)) return { score: 980, match: 'path-prefix' };
    if (filePath.includes(query)) return { score: 930, match: 'path' };
    if (base.includes(query)) return { score: 860, match: 'filename' };
    return null;
  }

  if (base === query) return { score: 1000, match: 'filename-exact' };
  if (base.startsWith(query)) return { score: 960, match: 'filename-prefix' };
  if (base.includes(query)) return { score: 920, match: 'filename' };
  if (query.startsWith('.') && extension === query) return { score: 900, match: 'extension' };
  if (extension === `-${query}` || extension.endsWith(`.${query}`)) {
    return { score: 880, match: 'extension' };
  }
  if (filePath.includes(query)) return { score: 840, match: 'path' };
  if (query.length >= 3) {
    const fuzzyBase = subsequenceScore(base, query);
    if (fuzzyBase !== null) return { score: 420 + fuzzyBase, match: 'fuzzy-filename' };
    const fuzzyPath = subsequenceScore(filePath, query);
    if (fuzzyPath !== null) return { score: 320 + fuzzyPath, match: 'fuzzy-path' };
  }
  return null;
}

export function sortSymbolMatches(matches: ScoredSymbol[]): ScoredSymbol[] {
  return matches.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    if (left.symbol.name !== right.symbol.name) {
      return left.symbol.name < right.symbol.name ? -1 : 1;
    }
    if (left.symbol.path !== right.symbol.path)
      return left.symbol.path < right.symbol.path ? -1 : 1;
    return left.symbol.declarationLocator.startLine - right.symbol.declarationLocator.startLine;
  });
}

export function sortFileMatches(matches: FileMatch[]): FileMatch[] {
  return matches.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
  });
}
