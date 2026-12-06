import { describe, expect, it } from 'vitest';

import {
  classifySearch,
  globToRegExp,
  matchGlob,
  matchPathFilter,
  scoreFile,
  scoreSymbol,
} from '../src/query/fuzzy.js';
import type { SymbolRecord } from '../src/model.js';

function symbol(overrides: Partial<SymbolRecord>): SymbolRecord {
  return {
    symbolId: 's_test',
    rootId: 'root',
    path: 'src/components/Button.tsx',
    kind: 'component',
    name: 'Button',
    nameChain: 'Button',
    signature: '',
    visibility: 'exported',
    isPublic: true,
    exportKind: 'named',
    analysisEngine: 'ts',
    isTypeOnly: false,
    identityConfidence: 'high',
    identityEvidence: [],
    volatile: false,
    anonymous: false,
    nameLine: 1,
    nameCol: 0,
    declarationLocator: {
      rootId: 'root',
      path: 'src/components/Button.tsx',
      kind: 'component',
      nameChain: 'Button',
      startLine: 1,
      startCol: 0,
      endLine: 1,
      endCol: 10,
      overloadOrdinal: 0,
      containerLocatorKey: '',
      syntaxContextHash: '',
      sourceHash: '',
    },
    mappingQuality: 'exact',
    ...overrides,
  };
}

function file(path: string) {
  return {
    path,
    language: path.endsWith('.vue') ? 'vue' : 'ts',
    sizeBytes: 10,
    status: 'ok',
    isGenerated: false,
    ownerModule: null,
  };
}

describe('fuzzy search patterns', () => {
  it('supports path globs, filename wildcards and the ** zero-directory case', () => {
    expect(matchGlob('src/a.ts', 'src/**/*.ts')).toBe(true);
    expect(matchGlob('src/deep/a.ts', 'src/**/*.ts')).toBe(true);
    expect(matchGlob('src/components/Button.tsx', '*.tsx')).toBe(true);
    expect(matchGlob('src/components/Button.vue', '*.vue')).toBe(true);
    expect(matchGlob('src/components/Button.vue', 'src/**/Button.{vue,tsx}')).toBe(true);
    expect(globToRegExp('src/**/*.ts').test('src/x/a.ts')).toBe(true);
  });

  it('treats --path as a prefix, segment or glob', () => {
    expect(matchPathFilter('src/components/Button.tsx', 'src/components')).toBe(true);
    expect(matchPathFilter('packages/ui/src/Button.tsx', 'src')).toBe(true);
    expect(matchPathFilter('src/components/Button.tsx', 'src/**/*.tsx')).toBe(true);
    expect(matchPathFilter('test/Button.tsx', 'src')).toBe(false);
  });

  it('classifies symbol, path, file and glob queries', () => {
    expect(classifySearch('useOver').mode).toBe('symbol');
    expect(classifySearch('src/core').mode).toBe('path');
    expect(classifySearch('Button.vue').mode).toBe('file');
    expect(classifySearch('*.vue').mode).toBe('glob');
  });
});

describe('fuzzy symbol and file scoring', () => {
  it('ranks exact over prefix over substring over subsequence', () => {
    const exact = scoreSymbol(
      symbol({ name: 'useOverlay', nameChain: 'useOverlay' }),
      'useOverlay',
    );
    const prefix = scoreSymbol(
      symbol({ name: 'useOverlayRoot', nameChain: 'useOverlayRoot' }),
      'useOverlay',
    );
    const substring = scoreSymbol(
      symbol({ name: 'createUseOverlay', nameChain: 'createUseOverlay' }),
      'useOverlay',
    );
    const fuzzy = scoreSymbol(symbol({ name: 'useOverlay', nameChain: 'useOverlay' }), 'usovl');
    expect(exact?.score).toBeGreaterThan(prefix?.score ?? 0);
    expect(prefix?.score).toBeGreaterThan(substring?.score ?? 0);
    expect(substring?.score).toBeGreaterThan(fuzzy?.score ?? 0);
    expect(fuzzy?.match).toBe('fuzzy');
  });

  it('finds incomplete symbols and filenames', () => {
    expect(scoreSymbol(symbol({ name: 'useCounter' }), 'useCou')?.match).toBe('prefix');
    expect(scoreFile(file('src/composables/useCounter.ts'), 'useCou')?.match).toBe(
      'filename-prefix',
    );
    expect(scoreFile(file('src/components/Button.vue'), 'Button.vue')?.match).toBe(
      'filename-exact',
    );
    expect(scoreFile(file('src/components/Button.vue'), '*.vue')?.match).toBe('path-glob');
    expect(scoreFile(file('src/components/Button.vue'), 'src/components')?.match).toBe(
      'path-prefix',
    );
  });

  it('does not flood symbol results for path-like globs', () => {
    expect(scoreSymbol(symbol({}), '*.tsx')).toBeNull();
    expect(scoreSymbol(symbol({ name: 'useOverlay' }), 'use*')?.match).toBe('glob');
  });
});
