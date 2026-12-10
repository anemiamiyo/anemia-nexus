/**
 * Agent H — independent cross-validation of reported P1 findings.
 *
 * Every case below builds its own minimal fixture in os.tmpdir(); no other
 * agent's evidence file is imported. Assertions record the *observed* behaviour
 * of the audited baseline commit so the divergence is executable.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  queryDependencies,
  queryReferences,
  querySymbol,
  runInit,
  verifyIncrementalEquivalence,
  type BuildProgressEvent,
} from 'anemia-core';

import { assignIdentities } from '../../../../packages/core/src/index/mapping.js';
import { collectTemplateFallbackEdges } from '../../../../packages/core/src/vue/template-fallback.js';
import { projectVueFile } from '../../../../packages/core/src/vue/project.js';
import { databasePath, manifestPath, readManifest } from '../../../../packages/core/src/store/manifest.js';
import { openReadStore, readAllSymbols, readSymbolsForPathPrefix } from '../../../../packages/core/src/store/read.js';
import type { DeclarationRecord } from '../../../../packages/core/src/model.js';

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-ab-'));
const created: string[] = [];
const ENV_KEY = 'NEXUS_FILE_FASTPATH';

afterAll(() => {
  delete process.env[ENV_KEY];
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

function newProject(label: string, files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(SAND, `${label}-`));
  created.push(dir);
  for (const [relative, content] of Object.entries(files)) write(path.join(dir, relative), content);
  return dir;
}

const TS_CONFIG = `${JSON.stringify(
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

function simpleProject(label: string, files: Record<string, string>): string {
  return newProject(label, {
    'package.json': `${JSON.stringify({ name: `h-${label}`, private: true, version: '0.0.0' })}\n`,
    'tsconfig.json': TS_CONFIG,
    ...files,
  });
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

async function build(
  directory: string,
  mode: 'build' | 'update' = 'build',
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

function cloneWithoutNexus(source: string, label: string): string {
  const target = fs.mkdtempSync(path.join(SAND, `${label}-`));
  created.push(target);
  for (const entry of fs.readdirSync(source)) {
    if (entry === '.nexus') continue;
    fs.cpSync(path.join(source, entry), path.join(target, entry), { recursive: true });
  }
  const config = path.join(source, '.nexus', 'nexus.config.json');
  if (fs.existsSync(config)) {
    fs.mkdirSync(path.join(target, '.nexus'), { recursive: true });
    fs.copyFileSync(config, path.join(target, '.nexus', 'nexus.config.json'));
  }
  return target;
}

describe('H cross-validation: ANX-A (index / identity)', () => {
  it('XVAL-A01: package.json-only edit leaves update fresh and buildFingerprint unchanged', async () => {
    const directory = simpleProject('a01', {
      'src/math.ts': 'export function sum(a: number, b: number): number {\n  return a + b;\n}\n',
      'src/index.ts': "export { sum } from './math.js';\n",
    });
    await init(directory);
    const first = await build(directory);
    const rootId = first.result.roots[0]?.rootId ?? '';
    expect(rootId).not.toBe('');
    const before = readManifest(manifestPath(directory, rootId)).manifest;
    expect(before).not.toBeNull();

    // Only the manifest file changes: dependency set differs, source identical.
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    manifest.dependencies = { 'left-pad': '1.3.0', typescript: '^5.9.0' };
    fs.writeFileSync(
      path.join(directory, 'package.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    );

    const second = await build(directory, 'update');
    const after = readManifest(manifestPath(directory, rootId)).manifest;
    // Observed (defect): the root is skipped as fresh; neither dependency
    // resolution nor the fingerprint is invalidated (docs/12 12.1).
    expect(second.result.roots[0]?.skipped).toBe(true);
    expect(after?.buildId).toBe(before?.buildId);
    expect(after?.buildFingerprint).toBe(before?.buildFingerprint);

    // Static corroboration: `BuildFingerprintFields` and `RootChangeInput` are
    // the only inputs that could carry a manifest/lockfile hash; the exported
    // fingerprint helper rejects a package.json digest entirely.
    const fingerprintInputs = fs.readFileSync(
      path.resolve(import.meta.dirname, '../src/index/fingerprint.ts'),
      'utf8',
    );
    expect(fingerprintInputs.includes('packageJson')).toBe(false);
    expect(fingerprintInputs.includes('lockfile')).toBe(false);
  });

  it('XVAL-A02: fastpath body edit that references a global declared in another file diverges from a full build', async () => {
    const directory = simpleProject('a02', {
      'src/env.ts': 'declare global {\n  var NEXUS_MAGIC: number;\n}\nexport {};\n',
      'src/calc.ts':
        'export function calc(value: number): number {\n  return value + 1;\n}\n',
      'src/consumer.ts': "import { calc } from './calc.js';\nexport const result = calc(2);\n",
    });
    await init(directory);

    process.env[ENV_KEY] = '1';
    try {
      // Full build with the experimental flag on seeds the disposable cache.
      await build(directory);
      const calcFile = path.join(directory, 'src', 'calc.ts');
      const prior = fs.readFileSync(calcFile, 'utf8');
      fs.writeFileSync(calcFile, prior.replace('return value + 1;', 'return value + NEXUS_MAGIC;'));

      const update = await build(directory, 'update');
      const messages = update.events
        .map((event) => ('message' in event ? String(event.message) : ''))
        .filter((message) => message.startsWith('fastpath-'));
      expect(messages.some((message) => message.startsWith('fastpath-applied'))).toBe(true);

      // From-scratch full build of the identical final source, flag off.
      const twin = cloneWithoutNexus(directory, 'a02-twin');
      delete process.env[ENV_KEY];
      await build(twin);
      const equivalence = verifyIncrementalEquivalence({
        incrementalProject: directory,
        fullProject: twin,
      });
      const failing = equivalence.fields.filter((field) => !field.equal).map((f) => f.field);
      // Observed (defect): incremental fastpath output is not equivalent to a
      // full build once the body gains a reference to another file's global.
      expect(equivalence.pass).toBe(false);
      expect(failing).toContain('references');
    } finally {
      delete process.env[ENV_KEY];
    }
  });

  it('XVAL-A03: identity migration has no E1-E6 evidence and never emits low confidence', async () => {
    const directory = simpleProject('a03', {
      'src/alpha.ts':
        'export interface Shape {\n  width: number;\n}\nexport function area(shape: Shape): number {\n  return shape.width * 2;\n}\nexport const label = "alpha";\n',
      'src/beta.ts': 'export const beta = 1;\n',
    });
    await init(directory);
    const built = await build(directory);
    const rootId = built.result.roots[0]?.rootId ?? '';
    const dbFile = databasePath(directory, rootId);

    const readAll = (): Array<{ id: string; name: string; confidence: string; evidence: string[] }> => {
      const store = openReadStore(dbFile);
      expect(store).not.toBeNull();
      try {
        return readAllSymbols(store!).map((symbol) => ({
          id: symbol.symbolId,
          name: symbol.name,
          confidence: symbol.identityConfidence,
          evidence: symbol.identityEvidence,
        }));
      } finally {
        store!.db.close();
      }
    };

    const initial = readAll();
    expect(initial.length).toBeGreaterThan(0);
    // Observed (defect): only same-build / position-anchored evidence; no E1-E6.
    expect(initial.every((symbol) => symbol.confidence === 'high' || symbol.confidence === 'medium')).toBe(
      true,
    );
    expect(
      initial.every((symbol) => symbol.evidence.every((code) => !/^E[1-6]$/.test(code))),
    ).toBe(true);
    expect(initial.some((symbol) => symbol.evidence.includes('same-build'))).toBe(true);

    // Rename + rewrite the file, then update: the new identity still claims
    // `same-build` (no rename evidence was collected).
    const renamed = path.join(directory, 'src', 'gamma.ts');
    fs.renameSync(path.join(directory, 'src', 'alpha.ts'), renamed);
    fs.writeFileSync(
      renamed,
      'export interface Shape {\n  width: number;\n  height: number;\n}\nexport function area(shape: Shape): number {\n  return shape.width * shape.height;\n}\nexport const name = "gamma";\n',
    );
    await build(directory, 'update');
    const afterRename = readAll();
    const fresh = afterRename.filter((symbol) => symbol.name === 'name' || symbol.name === 'Shape');
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.every((symbol) => symbol.evidence.every((code) => !/^E[1-6]$/.test(code)))).toBe(
      true,
    );
    expect(afterRename.some((symbol) => symbol.confidence === 'low')).toBe(false);

    // Direct unit check: a brand-new declaration is `high` + same-build.
    const identity = assignIdentities(
      [
        {
          rootId: 'root',
          path: 'src/moved.ts',
          name: 'movedFn',
          nameChain: 'movedFn',
          kind: 'fn',
          startLine: 1,
          startCol: 6,
          startOffset: 6,
          endLine: 3,
          endCol: 1,
          endOffset: 60,
          nameLine: 1,
          nameCol: 7,
          signature: 'function movedFn(a: number): number',
          structuralFingerprint: 'fp-moved',
          containerLocatorKey: '',
          overloadOrdinal: 0,
          isExported: true,
          isDefault: false,
          exportKind: 'named',
          visibility: 'exported',
          isTypeOnly: false,
          isAnonymous: false,
          syntaxContextHash: 'ctx',
          sourceHash: 'hash',
        } satisfies DeclarationRecord,
      ],
      'root',
      new Map(),
    );
    expect(identity.assignments[0]?.identityConfidence).toBe('high');
    expect(identity.assignments[0]?.identityEvidence).toEqual(['same-build']);
  });
});

describe('H cross-validation: ANX-B (graph / vue)', () => {
  it('XVAL-B01a: single-root external npm import is recorded as an unresolved project dependency', async () => {
    const directory = newProject('b01a', {
      'package.json': `${JSON.stringify({
        name: 'h-b01a',
        private: true,
        version: '0.0.0',
        dependencies: { 'left-pad': '1.3.0' },
      })}\n`,
      'tsconfig.json': TS_CONFIG,
      'node_modules/left-pad/package.json': `${JSON.stringify({
        name: 'left-pad',
        version: '1.3.0',
        main: 'index.js',
        types: 'index.d.ts',
      })}\n`,
      'node_modules/left-pad/index.js': 'module.exports = function leftPad(s){ return s; };\n',
      'node_modules/left-pad/index.d.ts':
        'declare function leftPad(input: string, size: number): string;\nexport default leftPad;\n',
      'src/main.ts':
        "import leftPad from 'left-pad';\nexport function pad(value: string): string {\n  return leftPad(value, 4);\n}\n",
    });
    await init(directory);
    const built = await build(directory);
    expect(built.result.roots.length).toBe(1);
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory },
      'src/main.ts',
      'file',
      false,
    );
    const items = deps.envelope.items;
    // Observed (defect): the external package produces a dependency edge with
    // missReason 'ignored' — it is not a project file at all.
    const external = items.filter((item) => item.specifier === 'left-pad');
    expect(external.length).toBeGreaterThan(0);
    expect(external[0]?.depType).toBe('import');
    expect(external[0]?.relationClass).toBe('dynamic-unresolved');
    expect(external[0]?.unresolvedReason).toBe('target-not-covered');
  });

  it('XVAL-B01b: monorepo-hoisted external import becomes a cross-package edge and a multi-root blind spot', async () => {
    const directory = newProject('b01b', {
      'package.json': `${JSON.stringify({
        name: 'h-monorepo',
        private: true,
        version: '0.0.0',
        workspaces: ['packages/*'],
      })}\n`,
      'node_modules/left-pad/package.json': `${JSON.stringify({
        name: 'left-pad',
        version: '1.3.0',
        main: 'index.js',
        types: 'index.d.ts',
      })}\n`,
      'node_modules/left-pad/index.js': 'module.exports = function leftPad(s){ return s; };\n',
      'node_modules/left-pad/index.d.ts':
        'declare function leftPad(input: string, size: number): string;\nexport default leftPad;\n',
      'packages/app/package.json': `${JSON.stringify({
        name: 'h-app',
        version: '0.0.0',
        dependencies: { 'left-pad': '1.3.0' },
      })}\n`,
      'packages/app/tsconfig.json': TS_CONFIG,
      'packages/app/src/main.ts':
        "import leftPad from 'left-pad';\nexport function pad(value: string): string {\n  return leftPad(value, 4);\n}\n",
    });
    await init(directory);
    const built = await build(directory);
    const rootId = built.result.roots[0]?.rootId ?? '';
    expect(rootId).not.toBe('');
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'packages/app/src/main.ts',
      'file',
      false,
    );
    const external = deps.envelope.items.filter((item) => item.specifier === 'left-pad');
    // Observed (defect): a hoisted external package becomes a cross-package
    // dependency edge with a `package-boundary` reason.
    expect(external.length).toBeGreaterThan(0);
    expect(external[0]?.depType).toBe('cross-package');
    expect(external[0]?.isCrossRoot).toBe(true);
    expect(String(external[0]?.unresolvedReason ?? '')).toContain('package-boundary');
    const crossRoot = deps.data.crossRootEdges as Array<{ specifier?: string }>;
    expect(crossRoot.some((edge) => edge.specifier === 'left-pad')).toBe(true);
  });

  it('XVAL-B02: template fallback marks a name match certain and ignores v-for alias shadowing', async () => {
    const directory = newProject('b02', {
      'package.json': `${JSON.stringify({ name: 'h-b02', private: true, version: '0.0.0' })}\n`,
      'tsconfig.json': `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            skipLibCheck: true,
            jsx: 'preserve',
            moduleDetection: 'force',
            noEmit: true,
            types: [],
          },
          include: ['src/**/*.ts', 'src/**/*.vue'],
        },
        null,
        2,
      )}\n`,
      'src/main.ts': 'export const app = 1;\n',
      'src/Shadow.vue': `<script setup lang="ts">
const titles = ['alpha', 'beta'];
defineProps<{ title: string }>();
</script>

<template>
  <ul>
    <li v-for="title in titles" :key="title">{{ title }}</li>
  </ul>
</template>
`,
    });
    await init(directory);
    const built = await build(directory);
    const rootId = built.result.roots[0]?.rootId ?? '';

    // Find the required prop declaration's symbol id.
    const dbFile = databasePath(directory, rootId);
    const store = openReadStore(dbFile);
    expect(store).not.toBeNull();
    type Row = { id: string; name: string; evidence: string[]; path: string };
    const rows: Row[] = [];
    try {
      const prefix = readSymbolsForPathPrefix(store!, 'src/Shadow.vue');
      for (const symbol of prefix) {
        rows.push({
          id: symbol.symbolId,
          name: symbol.name,
          evidence: symbol.identityEvidence,
          path: symbol.path,
        });
      }
    } finally {
      store!.db.close();
    }
    const titleDecl = rows.find((row) => row.name === 'title');
    expect(titleDecl).toBeDefined();

    const refs = await queryReferences(
      { projectRoot: directory, cwd: directory, rootId },
      'title',
      {},
    );
    const items = refs.envelope.items.filter((item) => item.symbolId === titleDecl!.id);
    // Observed (defect): the template's v-for alias `title` is bound to the
    // prop declaration and comes back as a certain template reference.
    expect(items.length).toBeGreaterThan(0);
    const certain = items.filter((item) => item.relationClass === 'certain');
    expect(certain.length).toBeGreaterThan(0);
    // The v-for alias declaration `title in titles` sits on line 8, col 15.
    const aliasEdge = certain.find((item) => item.path === 'src/Shadow.vue' && item.line === 8);
    expect(aliasEdge).toBeDefined();
    expect(aliasEdge!.col).toBe(15);
    expect(aliasEdge!.role).toBe('template:template-binding');
  });

  it('XVAL-B02-unit: collectTemplateFallbackEdges emits certain for a v-for alias that shadows a required prop', () => {
    const directory = simpleProject('b02u', {
      'src/Shadow.vue': `<script setup lang="ts">
const titles = ['alpha', 'beta'];
defineProps<{ title: string }>();
</script>

<template>
  <ul>
    <li v-for="title in titles" :key="title">{{ title }}</li>
  </ul>
</template>
`,
    });
    const file = path.join(directory, 'src', 'Shadow.vue');
    const projection = projectVueFile({
      projectRoot: directory,
      rootAbsolutePath: path.join(directory, 'src'),
      filePath: file,
      compilerOptions: { target: 99, module: 99, moduleResolution: 100, strict: true },
    });
    expect(projection.ok).toBe(true);
    if (!projection.ok) return;
    const edges = collectTemplateFallbackEdges({
      projection: projection.projection,
      declarations: [],
      declarationSymbolId: new Map(),
      propMembers: new Map([['title', 'sym-prop-title']]),
      propRequired: new Map([['title', true]]),
      propTypes: new Map(),
      memberTargets: new Map(),
      coveredPositions: new Set(),
    });
    // Observed (defect): a bare identifier produced only by name matching is
    // reported as `certain`, even though it is the v-for alias (line 8).
    const alias = edges.filter((edge) => edge.targetSymbolId === 'sym-prop-title');
    expect(alias.length).toBeGreaterThan(0);
    expect(alias[0]?.relationClass).toBe('certain');
    const position = edges.map((edge) => edge.sourceOffset);
    expect(position.length).toBeGreaterThan(0);
  });
});
