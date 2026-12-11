import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  readCommittedFiles,
  verifyIncrementalEquivalence,
  type BuildProgressEvent,
  type BuildResult,
} from 'anemia-core';
import { fileFastPathEnabled, FILE_FASTPATH_ENV } from '../src/index/fastpath.js';
import { fastPathCachePath } from '../src/index/fastpath-runtime.js';
import { manifestPath, readManifest } from '../src/store/manifest.js';
import { cleanup, indexFixture, initProject, makeEmptyProject, makeProject } from './helpers.js';

/**
 * Integration tests for the experimental narrow file fast path
 * (`NEXUS_FILE_FASTPATH=1`, docs/24-implementation-status.md §24.4).
 *
 * The fast path is never trusted on its own: every scenario that applies it is
 * compared against a real full rebuild of the same sources with
 * `verifyIncrementalEquivalence` (docs/12-indexing.md 12.2).
 */

const directories: string[] = [];

afterEach(() => {
  delete process.env[FILE_FASTPATH_ENV];
  while (directories.length > 0) cleanup(directories.pop() as string);
});

function enableFastPath(): void {
  process.env[FILE_FASTPATH_ENV] = '1';
}

interface TracedBuild {
  result: BuildResult;
  events: BuildProgressEvent[];
}

async function build(
  projectRoot: string,
  mode: 'build' | 'update' = 'build',
  options: { signal?: AbortSignal; trace?: boolean } = {},
): Promise<TracedBuild> {
  const loaded = await loadConfig({ projectRoot });
  const events: BuildProgressEvent[] = [];
  const result = await buildWorkspace({
    projectRoot,
    loadedConfig: loaded,
    mode,
    signal: options.signal,
    onProgress: options.trace === false ? undefined : (event) => events.push(event),
  });
  return { result, events };
}

function fastPathMessages(events: BuildProgressEvent[]): string[] {
  return events
    .map((event) => event.message)
    .filter((message) => message.startsWith('fastpath-'))
    .map((message) => {
      const status = message.split(' ')[0] as string;
      const reason = /(?:^| )reason=([^ ]+)/.exec(message)?.[1];
      return reason === undefined ? status : `${status} reason=${reason}`;
    });
}

async function indexedFixture(
  fixtureName: string,
  label: string,
): Promise<{ directory: string; rootId: string }> {
  const fixture = await indexFixture(fixtureName, label);
  directories.push(fixture.directory);
  return { directory: fixture.directory, rootId: fixture.rootId };
}

async function manifestOf(projectRoot: string, rootId: string) {
  return readManifest(manifestPath(projectRoot, rootId)).manifest;
}

/** Builds a fresh reference project from the current sources with the flag off. */
async function fullReference(sourceDirectory: string, label: string): Promise<string> {
  const target = makeEmptyProject(label);
  directories.push(target);
  for (const entry of fs.readdirSync(sourceDirectory)) {
    if (entry === '.nexus') continue;
    fs.cpSync(path.join(sourceDirectory, entry), path.join(target, entry), { recursive: true });
  }
  fs.mkdirSync(path.join(target, '.nexus'), { recursive: true });
  fs.copyFileSync(
    path.join(sourceDirectory, '.nexus', 'nexus.config.json'),
    path.join(target, '.nexus', 'nexus.config.json'),
  );
  const previous = process.env[FILE_FASTPATH_ENV];
  delete process.env[FILE_FASTPATH_ENV];
  try {
    await build(target, 'build', { trace: false });
  } finally {
    if (previous !== undefined) process.env[FILE_FASTPATH_ENV] = previous;
  }
  return target;
}

function expectEquivalent(
  incrementalProject: string,
  fullProject: string,
  compareIdentityMetadata = true,
): void {
  const equivalence = verifyIncrementalEquivalence({
    incrementalProject,
    fullProject,
    compareIdentityMetadata,
  });
  expect(equivalence.fields.filter((field) => !field.equal)).toEqual([]);
  expect(equivalence.pass).toBe(true);
}

function rewrite(file: string, before: string, after: string): void {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(before)) throw new Error(`pattern not found in ${file}: ${before}`);
  fs.writeFileSync(file, text.replace(before, after), 'utf8');
}

/**
 * Copies a project *including* `.nexus` so the twin has the same identity
 * history, then runs the same edit through a flag-off `update`. Used where a
 * from-scratch full build legitimately differs from any incremental update
 * (an in-place signature change keeps the previous symbolId on every
 * incremental path; see the residual risks in docs/24 §24.4).
 */
function twinWithHistory(sourceDirectory: string, label: string): string {
  const target = makeEmptyProject(label);
  directories.push(target);
  for (const entry of fs.readdirSync(sourceDirectory)) {
    fs.cpSync(path.join(sourceDirectory, entry), path.join(target, entry), { recursive: true });
  }
  return target;
}

async function flagOffUpdate(projectRoot: string): Promise<void> {
  const previous = process.env[FILE_FASTPATH_ENV];
  delete process.env[FILE_FASTPATH_ENV];
  try {
    await build(projectRoot, 'update', { trace: false });
  } finally {
    if (previous !== undefined) process.env[FILE_FASTPATH_ENV] = previous;
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/* ------------------------------------------------------------------------- */

describe('narrow file fast path: flag and default behavior', () => {
  it('is off by default: no cache is written and no fastpath log appears', async () => {
    const { directory } = await indexedFixture('F21-file-fastpath', 'fp-default');
    expect(fileFastPathEnabled()).toBe(false);
    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toEqual([]);
    expect(fs.existsSync(path.join(directory, '.nexus', 'cache', 'fastpath'))).toBe(false);
    const reference = await fullReference(directory, 'fp-default-full');
    expectEquivalent(directory, reference);
  });

  it('can be enabled from the JSON config without the environment variable', async () => {
    const directory = makeProject('F21-file-fastpath', 'fp-config');
    directories.push(directory);
    await initProject(directory);
    const configPath = path.join(directory, '.nexus', 'nexus.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    config.experimental = { fileFastPath: true };
    writeJson(configPath, config);
    expect(fileFastPathEnabled()).toBe(false);
    await build(directory, 'build', { trace: false });

    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain('fastpath-applied');
    const reference = await fullReference(directory, 'fp-config-full');
    expectEquivalent(directory, reference);
  });

  it('logs fastpath-disabled when the flag is on but the run is a full build', async () => {
    enableFastPath();
    const directory = makeProject('F21-file-fastpath', 'fp-build-mode');
    directories.push(directory);
    await initProject(directory);
    const traced = await build(directory, 'build');
    expect(fastPathMessages(traced.events)).toEqual([
      'fastpath-disabled reason=not-an-incremental-update',
    ]);
  });
});

describe('narrow file fast path: applied', () => {
  it('applies to a body-only change and stays equivalent to a full build (12.2)', async () => {
    enableFastPath();
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fp-apply');
    expect(fs.existsSync(fastPathCachePath(directory, rootId))).toBe(true);
    const before = await manifestOf(directory, rootId);
    expect(before).not.toBeNull();

    rewrite(
      path.join(directory, 'src', 'core.ts'),
      'return a + b;',
      'const merged = a + b;\n  return merged + 0;',
    );
    const traced = await build(directory, 'update');
    expect(traced.result.failedRoots).toEqual([]);
    expect(fastPathMessages(traced.events)).toContain('fastpath-applied');

    const after = await manifestOf(directory, rootId);
    expect(after?.buildId).not.toBe(before?.buildId);
    expect(after?.counts.symbols).toBe(before?.counts.symbols);
    expect(after?.counts.references).toBeGreaterThan(0);
    expect(after?.coverage.hashCollisions).toBe(0);

    // A second body-only change must keep hitting the fast path: the snapshot
    // written by the fast-path build is complete.
    rewrite(path.join(directory, 'src', 'core.ts'), 'return merged + 0;', 'return merged * 1;');
    const second = await build(directory, 'update');
    expect(fastPathMessages(second.events)).toContain('fastpath-applied');

    const reference = await fullReference(directory, 'fp-apply-full');
    expectEquivalent(directory, reference);
  });

  it('applies to a method body change and keeps surface/capabilities stable', async () => {
    enableFastPath();
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fp-method');
    const before = await manifestOf(directory, rootId);
    rewrite(
      path.join(directory, 'src', 'core.ts'),
      'this.total += value;\n    return this.total;',
      'this.total = this.total + value;\n    return this.total;',
    );
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain('fastpath-applied');
    const after = await manifestOf(directory, rootId);
    expect(after?.surfaceHash).toBe(before?.surfaceHash);
    expect(after?.surfaceEntries).toBe(before?.surfaceEntries);
    expect(after?.blindSpots).toEqual(before?.blindSpots);
    expect(after?.vue).toEqual(before?.vue);
    const reference = await fullReference(directory, 'fp-method-full');
    expectEquivalent(directory, reference);
  });
});

describe('narrow file fast path: fallback', () => {
  it('falls back when an export is added and stays equivalent to a full build', async () => {
    enableFastPath();
    const { directory } = await indexedFixture('F21-file-fastpath', 'fp-added-export');
    rewrite(
      path.join(directory, 'src', 'core.ts'),
      "export const LABEL = 'fastpath';",
      "export const LABEL = 'fastpath';\nexport const EXTRA = 1;",
    );
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain(
      'fastpath-fallback reason=top-level-structure-changed',
    );
    const reference = await fullReference(directory, 'fp-added-export-full');
    expectEquivalent(directory, reference);
  });

  it('falls back on a changed exported signature', async () => {
    enableFastPath();
    const { directory } = await indexedFixture('F21-file-fastpath', 'fp-signature');
    rewrite(
      path.join(directory, 'src', 'core.ts'),
      'export function sum(a: number, b: number): number',
      'export function sum(a: number, b: string): number',
    );
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain('fastpath-fallback reason=signature-changed');
    // ANX-A04: identity is derived from the declaration structure on every
    // path, so a from-scratch full build mints the same new symbolId and the
    // 12.2 gate can compare directly (no twin identity history may hide it).
    const reference = await fullReference(directory, 'fp-signature-full');
    // The clean-room twin has no migration history, so the history-dependent
    // identityConfidence is excluded; the deterministic symbolId set is still
    // compared (ANX-A04, docs/12 12.2 note D-2).
    expectEquivalent(directory, reference, false);
  });

  it('falls back when the previous source snapshot is missing and then warms the cache', async () => {
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fp-no-cache');
    await build(directory, 'build', { trace: false });
    enableFastPath();
    expect(fs.existsSync(fastPathCachePath(directory, rootId))).toBe(false);
    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain(
      'fastpath-fallback reason=old-content-unavailable',
    );
    expect(fs.existsSync(fastPathCachePath(directory, rootId))).toBe(true);
    const reference = await fullReference(directory, 'fp-no-cache-full');
    expectEquivalent(directory, reference);
  });

  it('falls back when the cached SCIP document cannot be reused', async () => {
    enableFastPath();
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fp-tamper');
    const snapshotFile = fastPathCachePath(directory, rootId);
    const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as {
      documents: Array<{ path: string }>;
    };
    snapshot.documents = snapshot.documents.filter((doc) => doc.path !== 'src/core.ts');
    fs.writeFileSync(snapshotFile, JSON.stringify(snapshot), 'utf8');

    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain(
      'fastpath-fallback reason=scip-document-mismatch',
    );
    const reference = await fullReference(directory, 'fp-tamper-full');
    expectEquivalent(directory, reference);
  });

  it('falls back when the cached source does not hash to the previous build hash', async () => {
    enableFastPath();
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fp-source-tamper');
    const snapshotFile = fastPathCachePath(directory, rootId);
    const snapshot = JSON.parse(fs.readFileSync(snapshotFile, 'utf8')) as {
      sources: Record<string, string>;
    };
    snapshot.sources['src/core.ts'] = `${snapshot.sources['src/core.ts'] as string}\n// tampered\n`;
    fs.writeFileSync(snapshotFile, JSON.stringify(snapshot), 'utf8');

    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain(
      'fastpath-fallback reason=source-cache-mismatch',
    );
    const reference = await fullReference(directory, 'fp-source-tamper-full');
    expectEquivalent(directory, reference);
  });

  it('falls back on a multi-file change', async () => {
    enableFastPath();
    const { directory } = await indexedFixture('F21-file-fastpath', 'fp-multi');
    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');
    rewrite(
      path.join(directory, 'src', 'panel.ts'),
      'return compute(1, 2);',
      'return compute(2, 1);',
    );
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain('fastpath-fallback reason=not-a-single-file');
    const reference = await fullReference(directory, 'fp-multi-full');
    expectEquivalent(directory, reference);
  });
});

describe('narrow file fast path: cancellation and isolation', () => {
  it('cancels without writing a new build and keeps the previous committed index', async () => {
    enableFastPath();
    const { directory, rootId } = await indexedFixture('F21-file-fastpath', 'fp-cancel');
    const before = await manifestOf(directory, rootId);
    rewrite(path.join(directory, 'src', 'core.ts'), 'return a + b;', 'return b + a;');

    const controller = new AbortController();
    controller.abort();
    const cancelled = await build(directory, 'update', { signal: controller.signal });
    expect(cancelled.result.roots.every((root) => root.errorCode === 'E20')).toBe(true);
    const after = await manifestOf(directory, rootId);
    expect(after?.buildId).toBe(before?.buildId);
    expect(readCommittedFiles(directory, rootId)?.buildId).toBe(before?.buildId);
    const tmpDir = path.join(directory, '.nexus', 'tmp');
    const leftovers = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir) : [];
    expect(leftovers).toEqual([]);
  });

  it('only fast-paths the changed root in a multi-root workspace', async () => {
    enableFastPath();
    const directory = makeEmptyProject('fp-multiroot');
    directories.push(directory);
    writeJson(path.join(directory, 'package.json'), {
      name: 'fp-multi-root',
      private: true,
      version: '0.0.0',
      type: 'module',
      workspaces: ['packages/*'],
    });
    const root = (name: string, source: string) => {
      writeJson(path.join(directory, 'packages', name, 'package.json'), {
        name: `@fp/${name}`,
        private: true,
        version: '1.0.0',
        type: 'module',
        exports: { '.': { import: './src/index.ts' } },
      });
      writeJson(path.join(directory, 'packages', name, 'tsconfig.json'), {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        include: ['src/**/*.ts'],
      });
      fs.mkdirSync(path.join(directory, 'packages', name, 'src'), { recursive: true });
      fs.writeFileSync(path.join(directory, 'packages', name, 'src', 'index.ts'), source, 'utf8');
    };
    root('alpha', 'export function alphaValue(value: number): number {\n  return value + 1;\n}\n');
    root('beta', 'export function betaValue(value: number): number {\n  return value + 2;\n}\n');

    await initProject(directory);
    const initial = await build(directory, 'build');
    expect(initial.result.failedRoots).toEqual([]);
    const rootIds = initial.result.roots.map((entry) => entry.rootId);
    expect(rootIds).toHaveLength(2);
    for (const rootId of rootIds) {
      expect(fs.existsSync(fastPathCachePath(directory, rootId))).toBe(true);
    }

    rewrite(
      path.join(directory, 'packages', 'alpha', 'src', 'index.ts'),
      'return value + 1;',
      'const bumped = value + 1;\n  return bumped;',
    );
    const traced = await build(directory, 'update');
    const messages = fastPathMessages(traced.events);
    // Exactly one root reports a decision: the changed one. The other root is
    // `fresh` and must not even attempt the fast path.
    expect(messages).toEqual(['fastpath-applied']);
    const alphaRoot = traced.result.roots.find((entry) => entry.rootId.includes('alpha'));
    expect(alphaRoot?.mode).toBe('incremental');
    const betaRoot = traced.result.roots.find((entry) => entry.rootId.includes('beta'));
    expect(betaRoot?.mode).toBe('fresh');
    expect(betaRoot?.skipped).toBe(true);

    const reference = await fullReference(directory, 'fp-multiroot-full');
    expectEquivalent(directory, reference);
  });
});

describe('narrow file fast path: Vue roots and .vue files', () => {
  it('refuses a root that contains .vue files and stays equivalent', async () => {
    enableFastPath();
    const { directory, rootId } = await indexedFixture('F22-vue-script-fastpath', 'fp-vue-root');
    expect(fs.existsSync(fastPathCachePath(directory, rootId))).toBe(false);
    rewrite(
      path.join(directory, 'src', 'helper.ts'),
      'return `hello ${name}`;',
      'const greeting = `hello ${name}`;\n  return greeting;',
    );
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain(
      'fastpath-fallback reason=vue-root-requires-shadow-program',
    );
    const reference = await fullReference(directory, 'fp-vue-root-full');
    expectEquivalent(directory, reference);
  });

  it('refuses a .vue script body change with vue-scip-full-required', async () => {
    enableFastPath();
    const { directory } = await indexedFixture('F22-vue-script-fastpath', 'fp-vue-script');
    const twin = twinWithHistory(directory, 'fp-vue-script-twin');
    for (const project of [directory, twin]) {
      rewrite(
        path.join(project, 'src', 'App.vue'),
        'return `${greet(name)}:${double(name.length)}:${childHelper(name)}`;',
        'const parts = [greet(name), String(double(name.length)), childHelper(name)];\n  return parts.join(":");',
      );
    }
    const traced = await build(directory, 'update');
    expect(fastPathMessages(traced.events)).toContain(
      'fastpath-fallback reason=vue-scip-full-required',
    );
    await flagOffUpdate(twin);
    // A `.vue` script body edit changes the component declaration's structural
    // text, so any incremental update keeps the previous symbolId; the twin
    // proves the refusal produced the ordinary incremental result.
    expectEquivalent(directory, twin);
  });
});
