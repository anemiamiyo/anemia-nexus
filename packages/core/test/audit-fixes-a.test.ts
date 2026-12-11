/**
 * Round-2 regression tests for Agent A fixes:
 * ANX-A01 (package.json/lockfile invalidation), ANX-A02 (fast path ambient
 * declarations + guard), ANX-A06 (`**\/` glob semantics), ANX-A07 (unreadable
 * committed file table must not be "fresh"), ANX-A11 (configHash covers
 * experimental/workspaces), ANX-A12 (ignoreHash in the build fingerprint).
 *
 * All tests assert the FIXED behaviour; the pre-fix evidence was archived
 * during the 1.0.0 audit and is kept in git history.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  classifyRootChanges,
  computeBuildFingerprint,
  DEFAULT_CONFIG,
  globToRegExp,
  loadConfig,
  matchFileGlob,
  runInit,
  verifyIncrementalEquivalence,
  type BuildProgressEvent,
} from 'anemia-core';
import { computeIgnoreFingerprintHash } from '../src/index/fingerprint.js';
import { resolveRootConfig } from '../src/config/merge.js';
import { IgnoreMatcher } from '../src/discovery/ignore.js';
import { scanFiles } from '../src/discovery/scan.js';
import { manifestPath, readManifest } from '../src/store/manifest.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-a-fixes-'));
const created: string[] = [];

afterAll(() => {
  delete process.env.NEXUS_FILE_FASTPATH;
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  try {
    fs.rmSync(SAND, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

function tempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  created.push(dir);
  return dir;
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function copyFixture(fixture: string, label: string): string {
  const dir = tempDir(label);
  fs.cpSync(path.join(REPO_ROOT, 'fixtures', fixture), dir, { recursive: true });
  fs.rmSync(path.join(dir, '.nexus'), { recursive: true, force: true });
  return dir;
}

async function initProject(directory: string): Promise<void> {
  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
}

async function build(
  directory: string,
  mode: 'build' | 'update',
): Promise<{ result: Awaited<ReturnType<typeof buildWorkspace>>; events: BuildProgressEvent[] }> {
  const loaded = await loadConfig({ projectRoot: directory });
  const events: BuildProgressEvent[] = [];
  const result = await buildWorkspace({
    projectRoot: directory,
    loadedConfig: loaded,
    mode,
    onProgress: (event) => events.push(event),
  });
  return { result, events };
}

async function indexedFixture(fixture: string, label: string) {
  const directory = copyFixture(fixture, label);
  await initProject(directory);
  const built = await build(directory, 'build');
  const rootId = built.result.roots[0]?.rootId ?? '';
  return { directory, rootId, built };
}

function fingerprintOf(directory: string, rootId: string): string | undefined {
  return readManifest(manifestPath(directory, rootId)).manifest?.buildFingerprint;
}

function fingerprintFields() {
  return {
    filesHash: 'f',
    configHash: 'c',
    tsconfigHash: 't',
    packageHash: 'p',
    ignoreHash: 'i',
    schemaVersion: 4,
    analyzerVersion: {
      scip: '0.4.0',
      typescript: '5.9.3',
      vueLanguageCore: '3.3.14',
      vueTsc: '3.3.14',
      tsMorph: null,
    },
    rootSetHash: 'r',
    nodeVersion: '22.16.0',
    sqliteVersion: '3.50.0',
    platform: 'win32-x64',
    degraded: [] as string[],
  };
}

describe('ANX-A01 package.json / lockfile invalidation + fingerprint', () => {
  it('rebuilds and changes the fingerprint when only dependencies change', async () => {
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fix-a01-deps');
    const before = readManifest(manifestPath(directory, rootId)).manifest;
    expect(before?.packageHash).toBeTruthy();

    const packageJson = path.join(directory, 'package.json');
    const parsed = JSON.parse(fs.readFileSync(packageJson, 'utf8')) as Record<string, unknown>;
    parsed.dependencies = { 'left-pad': '1.3.0' };
    fs.writeFileSync(packageJson, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');

    const { result } = await build(directory, 'update');
    const root = result.roots[0];
    expect(result.failedRoots).toEqual([]);
    expect(root?.skipped).not.toBe(true);
    expect(root?.mode).toBe('full');
    expect(root?.changed?.reasons).toContain('package-json');
    const after = readManifest(manifestPath(directory, rootId)).manifest;
    expect(after?.buildFingerprint).not.toBe(before?.buildFingerprint);
    expect(after?.packageHash).not.toBe(before?.packageHash);
  });

  it('rebuilds when a workspace lockfile changes', async () => {
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fix-a01-lock');
    const before = fingerprintOf(directory, rootId);
    write(path.join(directory, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}\n');
    const first = await build(directory, 'update');
    expect(first.result.failedRoots).toEqual([]);
    expect(first.result.roots[0]?.skipped).not.toBe(true);
    const afterLock = fingerprintOf(directory, rootId);
    expect(afterLock).not.toBe(before);

    write(
      path.join(directory, 'package-lock.json'),
      '{"lockfileVersion":3,"packages":{"node_modules/left-pad":{"version":"1.3.0"}}}\n',
    );
    const second = await build(directory, 'update');
    expect(second.result.roots[0]?.changed?.reasons).toContain('package-json');
    expect(fingerprintOf(directory, rootId)).not.toBe(afterLock);
  });

  it('feeds packageHash into computeBuildFingerprint', () => {
    const base = computeBuildFingerprint(fingerprintFields());
    expect(computeBuildFingerprint({ ...fingerprintFields(), packageHash: 'other' })).not.toBe(
      base,
    );
  });
});

describe('ANX-A02 fast path keeps single-file program resolution equal', () => {
  function writeGlobalProject(directory: string): void {
    write(
      path.join(directory, 'package.json'),
      JSON.stringify({ name: 'audit-fastpath-globals', version: '0.0.0', private: true }, null, 2),
    );
    write(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
    );
    write(path.join(directory, 'src', 'globals.d.ts'), 'declare const MAGIC: number;\n');
    write(
      path.join(directory, 'src', 'main.ts'),
      'export function calc(a: number, b: number): number {\n  return a + b;\n}\n',
    );
    write(path.join(directory, 'src', 'other.ts'), 'export const label = "audit";\n');
  }

  it('body-only reference to an ambient global stays equivalent to a full build', async () => {
    const directory = tempDir('fix-a02-globals');
    writeGlobalProject(directory);
    process.env.NEXUS_FILE_FASTPATH = '1';
    await initProject(directory);
    await build(directory, 'build');

    write(
      path.join(directory, 'src', 'main.ts'),
      'export function calc(a: number, b: number): number {\n  return a + b + MAGIC;\n}\n',
    );
    const updated = await build(directory, 'update');
    expect(updated.result.failedRoots).toEqual([]);
    const fastPathEvents = updated.events.filter((event) => event.message.startsWith('fastpath-'));
    // The fix keeps the single-file program complete enough to apply the fast
    // path (a rejection would also be safe, but the point is that the ambient
    // declaration no longer changes the outcome silently).
    expect(fastPathEvents.some((event) => event.message.startsWith('fastpath-applied'))).toBe(true);

    // Independent differential: from-scratch full build over the same sources.
    const reference = tempDir('fix-a02-ref');
    for (const entry of fs.readdirSync(directory)) {
      if (entry === '.nexus') continue;
      fs.cpSync(path.join(directory, entry), path.join(reference, entry), { recursive: true });
    }
    delete process.env.NEXUS_FILE_FASTPATH;
    await initProject(reference);
    await build(reference, 'build');

    const equivalence = verifyIncrementalEquivalence({
      incrementalProject: directory,
      fullProject: reference,
    });
    const broken = equivalence.fields.filter((field) => !field.equal).map((field) => field.field);
    expect(broken).toEqual([]);
    expect(equivalence.pass).toBe(true);
  });

  it('H scenario: global augmentation in an ordinary .ts module stays equivalent', async () => {
    const directory = tempDir('fix-a02-global-module');
    write(
      path.join(directory, 'package.json'),
      JSON.stringify(
        { name: 'audit-fastpath-global-module', version: '0.0.0', private: true },
        null,
        2,
      ),
    );
    write(
      path.join(directory, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
    );
    write(
      path.join(directory, 'src', 'env.ts'),
      'declare global {\n  var NEXUS_MAGIC: number;\n}\n\nexport {};\n',
    );
    write(
      path.join(directory, 'src', 'calc.ts'),
      'export function calc(value: number): number {\n  return value;\n}\n',
    );
    write(
      path.join(directory, 'src', 'consumer.ts'),
      "import { calc } from './calc';\n\nexport function use(): number {\n  return calc(1);\n}\n",
    );
    process.env.NEXUS_FILE_FASTPATH = '1';
    await initProject(directory);
    await build(directory, 'build');

    const { collectAmbientContextFiles } = await import('../src/index/fastpath-runtime.js');
    const ambient = collectAmbientContextFiles([
      { path: 'src/env.ts', absolutePath: path.join(directory, 'src', 'env.ts'), language: 'ts' },
      { path: 'src/calc.ts', absolutePath: path.join(directory, 'src', 'calc.ts'), language: 'ts' },
    ]);
    expect(ambient).toEqual([path.resolve(directory, 'src', 'env.ts')]);

    write(
      path.join(directory, 'src', 'calc.ts'),
      'export function calc(value: number): number {\n  return value + NEXUS_MAGIC;\n}\n',
    );
    const updated = await build(directory, 'update');
    expect(updated.result.failedRoots).toEqual([]);
    const fastPathMessages = updated.events
      .map((event) => event.message)
      .filter((message) => message.startsWith('fastpath-'));
    // The ambient `.ts` module is part of the single-file program, so the fast
    // path can stay applied; a guard fallback would also be safe.
    expect(fastPathMessages.some((message) => message.startsWith('fastpath-applied'))).toBe(true);

    const reference = tempDir('fix-a02-global-module-ref');
    for (const entry of fs.readdirSync(directory)) {
      if (entry === '.nexus') continue;
      fs.cpSync(path.join(directory, entry), path.join(reference, entry), { recursive: true });
    }
    delete process.env.NEXUS_FILE_FASTPATH;
    await initProject(reference);
    await build(reference, 'build');
    const equivalence = verifyIncrementalEquivalence({
      incrementalProject: directory,
      fullProject: reference,
    });
    const broken = equivalence.fields.filter((field) => !field.equal).map((field) => field.field);
    expect(broken).toEqual([]);
    expect(equivalence.pass).toBe(true);
  });

  it('guard rejects a fresh document with unresolved (empty-symbol) occurrences', async () => {
    const { scipDocumentMatches } = await import('../src/index/fastpath-runtime.js');
    const document = (symbols: string[]) => ({
      path: 'src/a.ts',
      language: 'typescript',
      symbolCount: symbols.length,
      occurrences: symbols.map((symbol) => ({
        range: [0, 0, 1, 1],
        symbol,
        symbolRoles: 0,
        syntaxKind: 0,
        enclosingRange: [0, 0, 1, 1],
      })),
    });
    const oldDocument = document(['scip-typescript npm app 0.0.0 `a.ts`/`calc`().']);
    const freshDocument = document(['scip-typescript npm app 0.0.0 `a.ts`/`calc`().', '']);
    expect(scipDocumentMatches(oldDocument, freshDocument)).toBe(false);
    expect(
      scipDocumentMatches(
        oldDocument,
        document(['scip-typescript npm app 0.0.0 `a.ts`/`calc`().']),
      ),
    ).toBe(true);
    // Dangling local reference (no definition occurrence) is an unresolved
    // identifier for the full program, not a body-local symbol.
    const danglingLocal = {
      path: 'src/a.ts',
      language: 'typescript',
      symbolCount: 1,
      occurrences: [
        {
          range: [1, 0, 1, 5],
          symbol: 'local 0',
          symbolRoles: 0,
          syntaxKind: 0,
          enclosingRange: [1, 0, 1, 5],
        },
      ],
    };
    expect(scipDocumentMatches(oldDocument, danglingLocal)).toBe(false);
    const definedLocal = {
      ...danglingLocal,
      occurrences: [
        {
          range: [1, 0, 1, 5],
          symbol: 'local 0',
          symbolRoles: 0,
          syntaxKind: 0,
          enclosingRange: [1, 0, 1, 5],
        },
        {
          range: [1, 6, 1, 9],
          symbol: 'local 0',
          symbolRoles: 1,
          syntaxKind: 0,
          enclosingRange: [1, 0, 1, 5],
        },
      ],
    };
    expect(scipDocumentMatches(oldDocument, definedLocal)).toBe(true);
  });
});

describe('ANX-A06 `**/` glob semantics', () => {
  it('`**/generated/**` matches root-level and nested generated files', () => {
    const ignore = new IgnoreMatcher({
      dirs: [],
      files: [],
      globs: ['**/generated/**'],
      include: [],
      modes: ['build', 'update', 'watch'],
      pruneWatcher: true,
    });
    expect(ignore.isFileIgnored('generated/noise.ts')).toBe(true);
    expect(ignore.isFileIgnored('src/generated/noise.ts')).toBe(true);
    expect(ignore.isFileIgnored('src/other.ts')).toBe(false);
    expect(matchFileGlob('generated/noise.ts', '**/generated/**')).toBe(true);
    expect(matchFileGlob('src/generated/deep/noise.ts', '**/generated/**')).toBe(true);
  });

  it('`**/*.d.ts` matches declaration files at every depth', () => {
    const ignore = new IgnoreMatcher({
      dirs: [],
      files: [],
      globs: ['**/*.d.ts'],
      include: [],
      modes: ['build', 'update', 'watch'],
      pruneWatcher: true,
    });
    expect(ignore.isFileIgnored('global.d.ts')).toBe(true);
    expect(ignore.isFileIgnored('src/global.d.ts')).toBe(true);
    expect(ignore.isFileIgnored('src/a.ts')).toBe(false);
    expect(globToRegExp('src/**/x.ts').test('src/x.ts')).toBe(true);
    expect(globToRegExp('src/**/x.ts').test('src/a/b/x.ts')).toBe(true);
  });

  it('scan excludes root-level generated files', () => {
    const directory = tempDir('fix-a06-scan');
    write(path.join(directory, 'generated', 'noise.ts'), 'export const x = 1;\n');
    write(path.join(directory, 'src', 'a.ts'), 'export const a = 1;\n');
    const ignore = new IgnoreMatcher({
      dirs: [],
      files: [],
      globs: ['**/generated/**'],
      include: [],
      modes: ['build', 'update', 'watch'],
      pruneWatcher: true,
    });
    const scan = scanFiles({
      projectRoot: directory,
      rootPath: directory,
      absoluteRoot: directory,
      ignore,
      tsconfigFileNames: undefined,
      scanVue: false,
      scanStyles: false,
    });
    expect(scan.files.map((file) => file.path)).toEqual(['src/a.ts']);
  });
});

describe('ANX-A07 unreadable committed file table is not "fresh"', () => {
  it('recreates the index when index.db is deleted while the manifest remains', async () => {
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fix-a07-db');
    const before = readManifest(manifestPath(directory, rootId)).manifest;
    expect(before?.buildId).toBeTruthy();
    fs.rmSync(path.join(directory, '.nexus', 'roots', rootId, 'index.db'), { force: true });

    const { result } = await build(directory, 'update');
    expect(result.failedRoots).toEqual([]);
    const root = result.roots[0];
    expect(root?.skipped).not.toBe(true);
    expect(root?.mode).toBe('full');
    const after = readManifest(manifestPath(directory, rootId)).manifest;
    expect(after?.buildId).not.toBe(before?.buildId);
    expect(fs.existsSync(path.join(directory, '.nexus', 'roots', rootId, 'index.db'))).toBe(true);
  });
});

describe('ANX-A11 configHash covers experimental and workspaces', () => {
  it('changes when experimental.fileFastPath or workspaces.followTsReferences changes', () => {
    const base = structuredClone(DEFAULT_CONFIG);
    const before = resolveRootConfig(base, 'audit-root');
    const experimental = structuredClone(DEFAULT_CONFIG);
    experimental.experimental = { ...experimental.experimental, fileFastPath: true };
    expect(resolveRootConfig(experimental, 'audit-root').configHash).not.toBe(before.configHash);
    const workspaces = structuredClone(DEFAULT_CONFIG);
    workspaces.workspaces = { ...workspaces.workspaces, followTsReferences: true };
    expect(resolveRootConfig(workspaces, 'audit-root').configHash).not.toBe(before.configHash);
    const roots = structuredClone(DEFAULT_CONFIG);
    roots.workspaces = { ...roots.workspaces, roots: ['a', 'b'] };
    expect(resolveRootConfig(roots, 'audit-root').configHash).not.toBe(before.configHash);
  });
});

describe('ANX-A12 ignoreHash is a fingerprint input', () => {
  it('changes the build fingerprint and includes the built-in baseline summary', () => {
    const base = computeBuildFingerprint(fingerprintFields());
    expect(computeBuildFingerprint({ ...fingerprintFields(), ignoreHash: 'other' })).not.toBe(base);
    expect(computeIgnoreFingerprintHash('same')).toBe(computeIgnoreFingerprintHash('same'));
    expect(computeIgnoreFingerprintHash('a')).not.toBe(computeIgnoreFingerprintHash('b'));
  });

  it('classifies a changed fingerprint ignore hash as a full rebuild', () => {
    const previousManifest = {
      schemaVersion: 4,
      analyzerVersion: {
        scip: '0.4.0',
        typescript: '5.9.3',
        vueLanguageCore: '3.3.14',
        vueTsc: '3.3.14',
        tsMorph: null,
      },
      configHash: 'c',
      tsconfigHash: 't',
      ignoreHash: 'i',
      fingerprintIgnoreHash: 'old',
      rootSetHash: 'r',
      statHash: 's',
      staleness: 'fresh',
      recovered: false,
      warnings: [],
      buildId: 'b1',
    };
    const plan = classifyRootChanges(
      {
        rootId: 'root',
        previousManifest: previousManifest as never,
        currentFiles: [],
        currentConfigHash: 'c',
        currentTsconfigHash: 't',
        currentIgnoreHash: 'i',
        currentIgnoreFingerprintHash: 'new',
        currentRootSetHash: 'r',
      },
      new Map(),
    );
    expect(plan.mode).toBe('full');
    expect(plan.reasons).toContain('ignore-fingerprint');
  });
});
