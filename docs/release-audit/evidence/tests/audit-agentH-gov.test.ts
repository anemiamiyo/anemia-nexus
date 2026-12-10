/**
 * Agent H — independent cross-validation of ANX-D01…D05 (audit / query /
 * surface governance).
 *
 * Fixtures are built from scratch in os.tmpdir(); the git repositories used by
 * D05 are throwaway repos inside those temp fixtures, never the audited repo.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  createSurfaceSnapshot,
  diffCurrentSurface,
  diffSnapshots,
  loadConfig,
  querySearch,
  readBaseline,
  runInit,
  runPostflight,
  writeBaselineSnapshot,
  type SurfaceBaseline,
  type SurfaceEntry,
  type SurfaceSnapshot,
} from 'anemia-core';

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-gov-'));
const created: string[] = [];
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');

afterAll(() => {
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

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function newDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(SAND, `${label}-`));
  created.push(dir);
  return dir;
}

function rootTsconfig(): string {
  return `${JSON.stringify(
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
  )}\n`;
}

function multiRootProject(label: string, uiFiles: Record<string, string>): string {
  const dir = newDir(label);
  write(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: `${label}-ws`, private: true, version: '1.0.0', workspaces: ['packages/*'] })}\n`,
  );
  write(
    path.join(dir, 'packages/lib/package.json'),
    `${JSON.stringify({
      name: '@h/lib',
      private: true,
      version: '1.0.0',
      type: 'module',
      exports: { '.': { import: './src/index.ts' } },
    })}\n`,
  );
  write(path.join(dir, 'packages/lib/tsconfig.json'), rootTsconfig());
  write(
    path.join(dir, 'packages/lib/src/index.ts'),
    'export const libValue = "lib";\nexport function libFn(a: number): number {\n  return a;\n}\n',
  );
  write(
    path.join(dir, 'packages/ui/package.json'),
    `${JSON.stringify({
      name: '@h/ui',
      private: true,
      version: '1.0.0',
      type: 'module',
      exports: { '.': { import: './src/index.ts' } },
    })}\n`,
  );
  write(path.join(dir, 'packages/ui/tsconfig.json'), rootTsconfig());
  for (const [relative, content] of Object.entries(uiFiles)) {
    write(path.join(dir, 'packages/ui', relative), content);
  }
  return dir;
}

function simpleProject(label: string, files: Record<string, string>): string {
  const dir = newDir(label);
  write(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: `h-${label}`, private: true, version: '0.0.0', type: 'module' })}\n`,
  );
  write(path.join(dir, 'tsconfig.json'), rootTsconfig());
  for (const [relative, content] of Object.entries(files)) write(path.join(dir, relative), content);
  return dir;
}

async function init(directory: string): Promise<void> {
  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
}

async function build(directory: string): Promise<Awaited<ReturnType<typeof buildWorkspace>>> {
  const loaded = await loadConfig({ projectRoot: directory });
  return buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
}

function git(directory: string, args: readonly string[]): string {
  return execFileSync(
    'git',
    ['-C', directory, '-c', 'user.email=audit@example.invalid', '-c', 'user.name=audit', ...args],
    { encoding: 'utf8', timeout: 60_000 },
  );
}

function gitRepo(directory: string): void {
  git(directory, ['init', '-q', '-b', 'main']);
  git(directory, ['add', '-A']);
  git(directory, ['commit', '-q', '-m', 'baseline']);
}

function entry(overrides: Partial<SurfaceEntry>): SurfaceEntry {
  return {
    name: 'symbol',
    normalizedSignature: 'function symbol(): void',
    kind: 'value',
    exportKind: 'value',
    isTypeOnly: false,
    runtimePresent: true,
    entryPath: '.',
    condition: 'import',
    evidenceSources: ['package-exports'],
    primaryEvidenceSource: 'package-exports',
    derived: false,
    stability: 'stable',
    since: '1.0.0',
    ownerModule: null,
    docLink: null,
    symbolId: 's_test',
    identityConfidence: 'high',
    ...overrides,
  };
}

function snapshotOf(roots: Record<string, SurfaceEntry[]>): SurfaceSnapshot {
  const built: SurfaceSnapshot['roots'] = {};
  for (const [rootId, entries] of Object.entries(roots)) {
    built[rootId] = {
      surfaceVersion: 1,
      rootId,
      rootPath: `packages/${rootId}`,
      packageName: `@h/${rootId}`,
      buildId: 'build-1',
      buildFingerprint: 'bf_1',
      packageVersion: '1.0.0',
      surfaceHash: `hash-${rootId}`,
      entries,
      internal: [],
      opaque: [],
      deprecated: [],
      warnings: [],
    };
  }
  return { surfaceVersion: 1, surfaceHash: 'hash-current', roots: built, warnings: [] };
}

function baselineOf(roots: Record<string, SurfaceEntry[]>): SurfaceBaseline {
  const current = snapshotOf(roots);
  const built: SurfaceBaseline['roots'] = {};
  for (const [rootId, root] of Object.entries(current.roots)) {
    built[rootId] = {
      rootPath: root.rootPath,
      packageName: root.packageName,
      buildFingerprint: root.buildFingerprint,
      surfaceHash: root.surfaceHash,
      entries: root.entries,
      internal: root.internal,
      opaque: root.opaque,
      deprecated: root.deprecated,
    };
  }
  return { baselineVersion: 1, surfaceHash: current.surfaceHash, roots: built };
}

describe('H cross-validation: ANX-D (audit / query / surface)', () => {
  it('XVAL-D01: a root-scoped surface diff reports every unchanged sibling root as root-removed', async () => {
    const directory = multiRootProject('d01', {
      'src/index.ts': 'export function uiFn(a: number): number {\n  return a;\n}\n',
    });
    await init(directory);
    const built = await build(directory);
    expect(built.roots.length).toBe(2);
    const loaded = await loadConfig({ projectRoot: directory });
    const baseline = writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    expect(Object.keys(baseline.baseline.roots).sort()).toEqual(['h-lib', 'h-ui']);

    // Simulate a UI-only change and rebuild (both roots stay indexed).
    write(
      path.join(directory, 'packages/ui/src/index.ts'),
      'export function uiFn(a: number, b: string): number {\n  return a;\n}\n',
    );
    await build(directory);

    // What postflight does per changed root (audit/postflight.ts:520-527).
    const diff = diffCurrentSurface({
      projectRoot: directory,
      loadedConfig: loaded,
      rootId: 'h-ui',
      base: 'nexus.baseline.json',
    });
    const rootRemoved = diff.diff.items.filter(
      (item) => item.severity === 'breaking' && item.code === 'root-removed',
    );
    // Observed (defect): the untouched `lib` root is reported breaking.
    expect(rootRemoved.length).toBeGreaterThan(0);
    expect(rootRemoved.every((item) => item.rootId === 'h-lib')).toBe(true);
    expect(diff.diff.counts.breaking).toBeGreaterThan(0);
    expect(diff.diff.items.some((item) => item.rootId === 'h-lib' && item.severity === 'additive')).toBe(
      false,
    );
  });

  it('XVAL-D01b: postflight on a real multi-root git repo exits blocking for an unchanged sibling root', async () => {
    const directory = multiRootProject('d01b', {
      'src/index.ts': 'export function uiFn(a: number): number {\n  return a;\n}\n',
    });
    await init(directory);
    await build(directory);
    const loaded = await loadConfig({ projectRoot: directory });
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    gitRepo(directory);

    write(
      path.join(directory, 'packages/ui/src/index.ts'),
      'export function uiFn(a: number, b: string): number {\n  return a;\n}\n',
    );
    await build(directory);

    const postflight = await runPostflight({
      projectRoot: directory,
      cwd: directory,
      base: 'HEAD',
      failOn: 'breaking',
    });
    const breaking = postflight.surfaceDiff.breaking;
    // Observed (defect): sibling root `lib`'s exports are breaking/root-removed
    // even though no lib file changed, and the run is blocking (exit 1).
    expect(breaking.some((item) => item.rootId === 'h-lib' && item.code === 'root-removed')).toBe(
      true,
    );
    expect(postflight.exit.blocking).toBe(true);
    expect(postflight.exit.code).toBe(1);
  });

  it('XVAL-D02: search truncates symbols at 200 / files at 100 while truncated stays false', async () => {
    const files: Record<string, string> = {};
    const symbolLines: string[] = [];
    for (let index = 0; index < 230; index += 1) {
      symbolLines.push(`export const sym${String(index).padStart(3, '0')} = ${index};`);
    }
    files['src/symbols.ts'] = `${symbolLines.join('\n')}\n`;
    for (let index = 0; index < 130; index += 1) {
      const name = `f${String(index).padStart(3, '0')}.ts`;
      files[`src/gen/${name}`] = `export const f${index} = ${index};\n`;
    }
    const directory = simpleProject('d02', files);
    await init(directory);
    await build(directory);

    const symbols = await querySearch({ projectRoot: directory, cwd: directory }, '', {});
    // Observed (defect): 230 matches are silently reduced to 200.
    expect(symbols.envelope.items.length).toBe(200);
    expect(symbols.envelope.truncated).toBe(false);
    expect(symbols.envelope.counts.total).toBe(200);
    expect(symbols.envelope.nextCursor).toBeNull();

    const fileHits = await querySearch(
      { projectRoot: directory, cwd: directory },
      'f',
      { pathPrefix: 'src/gen' },
    );
    expect(fileHits.files.length).toBe(100);
    expect(fileHits.envelope.truncated).toBe(false);
    expect(fileHits.envelope.counts.files).toBe(100);
  });

  it('XVAL-D03: api-diff classifies a parameter-order change and a narrowed return type as ambiguous', () => {
    const baseline = baselineOf({
      ui: [
        entry({
          name: 'ordered',
          normalizedSignature: 'function ordered(a: number, b: string): void',
          symbolId: 's_ordered',
        }),
        entry({
          name: 'narrowed',
          normalizedSignature: 'function narrowed(): string',
          symbolId: 's_narrowed',
        }),
      ],
    });
    const current = snapshotOf({
      ui: [
        entry({
          name: 'ordered',
          normalizedSignature: 'function ordered(b: string, a: number): void',
          symbolId: 's_ordered',
        }),
        entry({
          name: 'narrowed',
          normalizedSignature: 'function narrowed(): "value"',
          symbolId: 's_narrowed',
        }),
      ],
    });
    const diff = diffSnapshots(current, baseline);
    // Observed (defect): both documented breaking changes (docs/06 6.4) are
    // reported ambiguous, so the default `--fail-on breaking` gate lets them
    // through (breaking: 0).
    const ordered = diff.items.find((item) => item.name === 'ordered');
    const narrowed = diff.items.find((item) => item.name === 'narrowed');
    expect(ordered?.severity).toBe('ambiguous');
    expect(ordered?.code).toBe('signature-changed');
    expect(narrowed?.severity).toBe('ambiguous');
    expect(diff.counts.breaking).toBe(0);
    expect(diff.items.every((item) => item.severity !== 'breaking')).toBe(true);
  });

  it('XVAL-D03b: CLI api-diff --fail-on breaking exits 0 for a parameter-order change', async () => {
    const directory = simpleProject('d03b', {
      'src/index.ts': [
        'export function ordered(a: number, b: string): string {',
        '  return `${a}${b}`;',
        '}',
        '',
      ].join('\n'),
    });
    await init(directory);
    await build(directory);
    const loaded = await loadConfig({ projectRoot: directory });
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    write(
      path.join(directory, 'src/index.ts'),
      [
        'export function ordered(b: string, a: number): string {',
        '  return `${a}${b}`;',
        '}',
        '',
      ].join('\n'),
    );
    await build(directory);
    let status = 0;
    let stdout = '';
    try {
      stdout = execFileSync(
        process.execPath,
        [path.join(REPO_ROOT, 'packages/cli/dist/main.js'), 'api-diff', '--fail-on', 'breaking', '--format', 'json'],
        { cwd: directory, encoding: 'utf8', timeout: 120_000 },
      );
    } catch (error) {
      const failure = error as { status?: number; stdout?: string };
      status = failure.status ?? 1;
      stdout = String(failure.stdout ?? '');
    }
    // Observed (defect): a documented breaking change does not block CI.
    expect(status).toBe(0);
    expect(stdout).toContain('ambiguous');
    expect(REPO_ROOT.length).toBeGreaterThan(0);
  });

  it('XVAL-D04: api-snapshot --root overwrites the whole baseline and drops other roots', async () => {
    const directory = multiRootProject('d04', {
      'src/index.ts': 'export function uiFn(a: number): number {\n  return a;\n}\n',
    });
    await init(directory);
    await build(directory);
    const loaded = await loadConfig({ projectRoot: directory });
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    const file = path.join(directory, 'nexus.baseline.json');
    expect(Object.keys(readBaseline(file).baseline!.roots).sort()).toEqual(['h-lib', 'h-ui']);

    // `nex api-snapshot --root ui --yes` (cli.ts:1069-1077).
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, rootId: 'h-ui', yes: true });
    const after = readBaseline(file).baseline!;
    // Observed (defect): the versioned baseline now only contains `ui`.
    expect(Object.keys(after.roots)).toEqual(['h-ui']);
    expect(fs.readFileSync(file, 'utf8').includes('"@h/lib"')).toBe(false);
  });

  it('XVAL-D05: a non-ASCII path is dropped by postflight and a breaking change exits 0', async () => {
    const directory = multiRootProject('d05', {
      'src/index.ts': "export { button } from './按钮.js';\n",
      'src/按钮.ts': 'export function button(label: string): string {\n  return label;\n}\n',
    });
    await init(directory);
    await build(directory);
    const loaded = await loadConfig({ projectRoot: directory });
    writeBaselineSnapshot({ projectRoot: directory, loadedConfig: loaded, yes: true });
    gitRepo(directory);

    // Breaking change at a non-ASCII nested-root path.
    write(
      path.join(directory, 'packages/ui/src/按钮.ts'),
      'export function button(label: string, size: number): string {\n  return label;\n}\n',
    );
    await build(directory);

    const rawDiff = git(directory, ['diff', '--name-status', 'HEAD']);
    // Git quotes non-ASCII paths by default; the implementation never decodes.
    expect(rawDiff).toContain('"packages/ui/src/');
    expect(rawDiff).toContain('\\346');

    const postflight = await runPostflight({
      projectRoot: directory,
      cwd: directory,
      base: 'HEAD',
      failOn: 'breaking',
    });
    // Observed (defect): the changed file is not analysed at all.
    expect(postflight.changed.files).toEqual([]);
    expect(postflight.changed.symbols).toEqual([]);
    expect(postflight.surfaceDiff.breaking).toEqual([]);
    expect(postflight.exit.blocking).toBe(false);
    expect(postflight.exit.code).toBe(0);
    expect(postflight.notes.some((note) => note.includes('outside every selected root'))).toBe(true);
    expect(REPO_ROOT.length).toBeGreaterThan(0);
  });
});
