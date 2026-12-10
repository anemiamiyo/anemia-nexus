import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import ts from 'typescript';

import {
  fastPathCachePath,
  fastPathCompilerOptions,
  projectDefinitionSymbols,
  readFastPathSnapshot,
  removeFastPathSnapshot,
  scipDocumentMatches,
  writeFastPathSnapshot,
} from '../src/index/fastpath-runtime.js';
import type { ScipDocument } from '../src/index/scip.js';
import { contentHash } from '../src/util/hash.js';
import { cleanup, makeEmptyProject } from './helpers.js';

/**
 * Unit tests for the disposable fast-path snapshot cache and the SCIP document
 * guard. These are the pieces that decide whether a cached artifact may be
 * trusted; a wrong answer here would silently corrupt the index.
 */

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) cleanup(directories.pop() as string);
});

function project(): string {
  const directory = makeEmptyProject('fp-cache');
  directories.push(directory);
  return directory;
}

function manifestFixture(filesHash: string) {
  return {
    schemaVersion: 4,
    indexVersion: 2,
    rootId: 'root-a',
    rootPath: '.',
    packageName: 'a',
    tsconfig: 'tsconfig.json',
    buildId: 'b_abcdefgh_1_zzz',
    buildFingerprint: 'bf_abcdefghijklmnopqrst',
    filesHash,
    configHash: 'cfg',
    tsconfigHash: 'ts',
    rootSetHash: 'rs',
    ignoreHash: 'ig',
    analyzerVersion: {},
    nodeVersion: 'v',
    sqliteVersion: 's',
    platform: 'p',
    state: 'ready',
    staleness: 'fresh',
    counts: { files: 1, symbols: 1, references: 0, unresolvedReferences: 0 },
    coverage: {},
    timings: {},
    memory: {},
    degraded: [],
    warnings: [],
    configLoads: [],
    builtAt: '',
    lastSuccessAt: '',
    lastFailureAt: null,
    lastFailureCode: null,
  } as unknown as Parameters<typeof writeFastPathSnapshot>[0]['manifest'];
}

function document(path: string, symbols: string[]): ScipDocument {
  return {
    path,
    language: 'typescript',
    symbolCount: symbols.length,
    occurrences: symbols.map((symbol, index) => ({
      range: [index, 0, index, 1],
      symbol,
      symbolRoles: 1,
      syntaxKind: 0,
      enclosingRange: [],
    })),
  };
}

const metadata = {
  version: 0,
  toolName: 'scip-typescript',
  toolVersion: '0.4.0',
  projectRoot: 'file:///tmp/project',
  textDocumentEncoding: 1,
};

describe('fast-path snapshot cache', () => {
  it('round-trips documents, hashes and sources', () => {
    const directory = project();
    fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
    fs.writeFileSync(path.join(directory, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    const result = writeFastPathSnapshot({
      projectRoot: directory,
      rootId: 'root-a',
      manifest: manifestFixture('fh1'),
      metadata,
      documents: [document('src/a.ts', ['scip-typescript npm a 1 src/a.ts/a.'])],
      files: [
        {
          path: 'src/a.ts',
          sourceHash: '',
          absolutePath: path.join(directory, 'src', 'a.ts'),
        },
      ],
    });
    // The caller passes the real scan hash; the fixture hash above is empty so
    // the write must refuse instead of storing an unverifiable source.
    expect(result.written).toBe(false);
    expect(result.reason).toBe('source-hash-mismatch');

    const written = writeFastPathSnapshot({
      projectRoot: directory,
      rootId: 'root-a',
      manifest: manifestFixture('fh1'),
      metadata,
      documents: [document('src/a.ts', ['scip-typescript npm a 1 src/a.ts/a.'])],
      files: [
        {
          path: 'src/a.ts',
          sourceHash: contentHash('export const a = 1;\n'),
          absolutePath: path.join(directory, 'src', 'a.ts'),
        },
      ],
    });
    expect(written.written).toBe(true);
    const snapshot = readFastPathSnapshot({ projectRoot: directory, rootId: 'root-a' });
    expect(snapshot).not.toBeNull();
    expect(snapshot?.buildId).toBe('b_abcdefgh_1_zzz');
    expect(snapshot?.filesHash).toBe('fh1');
    expect(snapshot?.documents).toHaveLength(1);
    expect(snapshot?.sources['src/a.ts']).toBe('export const a = 1;\n');
    expect(snapshot?.fileHashes['src/a.ts']).toBe(contentHash('export const a = 1;\n'));

    removeFastPathSnapshot(directory, 'root-a');
    expect(fs.existsSync(fastPathCachePath(directory, 'root-a'))).toBe(false);
    expect(readFastPathSnapshot({ projectRoot: directory, rootId: 'root-a' })).toBeNull();
  });

  it('rejects a tampered or unreadable snapshot instead of trusting it', () => {
    const directory = project();
    const file = fastPathCachePath(directory, 'root-a');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"kind":"other"}', 'utf8');
    expect(readFastPathSnapshot({ projectRoot: directory, rootId: 'root-a' })).toBeNull();
    fs.writeFileSync(file, 'not json', 'utf8');
    expect(readFastPathSnapshot({ projectRoot: directory, rootId: 'root-a' })).toBeNull();
  });

  it('never writes sources outside .ts/.tsx and skips unreadable files', () => {
    const directory = project();
    fs.writeFileSync(path.join(directory, 'a.vue'), '<template><div /></template>\n', 'utf8');
    fs.writeFileSync(path.join(directory, 'a.ts'), 'export const a = 1;\n', 'utf8');
    const result = writeFastPathSnapshot({
      projectRoot: directory,
      rootId: 'root-a',
      manifest: manifestFixture('fh1'),
      metadata,
      documents: [],
      files: [
        {
          path: 'a.vue',
          sourceHash: contentHash('<template><div /></template>\n'),
          absolutePath: path.join(directory, 'a.vue'),
        },
        {
          path: 'a.ts',
          sourceHash: contentHash('export const a = 1;\n'),
          absolutePath: path.join(directory, 'a.ts'),
        },
        { path: 'missing.ts', sourceHash: 'x', absolutePath: path.join(directory, 'missing.ts') },
      ],
    });
    expect(result.written).toBe(false);
    expect(result.reason).toBe('source-unreadable');
    expect(fs.existsSync(fastPathCachePath(directory, 'root-a'))).toBe(false);
  });
});

describe('SCIP document guard', () => {
  const projectSymbol = 'scip-typescript npm a 1 src/a.ts/sum().';
  const otherSymbol = 'scip-typescript npm a 1 src/b.ts/other().';

  it('accepts a document whose project definitions are unchanged', () => {
    const before = document('src/a.ts', [projectSymbol, 'local 0', 'local 1']);
    const after = document('src/a.ts', [projectSymbol, 'local 2', 'local 3']);
    expect(scipDocumentMatches(before, after)).toBe(true);
  });

  it('rejects a changed project definition set', () => {
    const before = document('src/a.ts', [projectSymbol]);
    const after = document('src/a.ts', [otherSymbol]);
    expect(scipDocumentMatches(before, after)).toBe(false);
  });

  it('ignores document-local symbol numbering', () => {
    expect(
      projectDefinitionSymbols(document('src/a.ts', ['local 2', 'local 10', projectSymbol])),
    ).toEqual([projectSymbol]);
    const beforeOnlyLocals = document('src/a.ts', ['local 0']);
    const afterOnlyLocals = document('src/a.ts', ['local 7']);
    expect(scipDocumentMatches(beforeOnlyLocals, afterOnlyLocals)).toBe(true);
  });
});

describe('single-file tsconfig options', () => {
  it('makes path-bearing options absolute and keeps resolution options', () => {
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      baseUrl: '.',
      paths: { '@x/*': ['src/*'] },
      rootDirs: ['src'],
      typeRoots: ['node_modules/@types'],
      declaration: true,
      composite: true,
      incremental: true,
      tsBuildInfoFile: 'x.tsbuildinfo',
    };
    const output = fastPathCompilerOptions(options, 'C:/repo/packages/a');
    expect(output.target).toBe('ES2022');
    expect(output.module).toBe('ESNext');
    expect(output.moduleResolution).toBe('Bundler');
    expect(output.baseUrl).toBe(path.resolve('C:/repo/packages/a', '.'));
    expect(output.paths).toEqual({ '@x/*': ['src/*'] });
    expect(output.noEmit).toBe(true);
    expect(output.skipLibCheck).toBe(true);
    expect(output.declaration).toBeUndefined();
    expect(output.composite).toBeUndefined();
    expect(output.incremental).toBeUndefined();
    expect(output.tsBuildInfoFile).toBeUndefined();
  });

  it('backfills baseUrl when only paths are configured', () => {
    const output = fastPathCompilerOptions({ paths: { '~/*': ['src/*'] } }, 'C:/repo/packages/b');
    expect(output.baseUrl).toBe('C:/repo/packages/b');
  });
});
