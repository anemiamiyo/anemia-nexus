import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  configSchema,
  isNexusError,
  loadConfig,
  queryDependencies,
  type NexusConfig,
} from 'anemia-core';

import { IgnoreMatcher } from '../src/discovery/ignore.js';
import { scanFiles } from '../src/discovery/scan.js';
import { readTsconfig } from '../src/discovery/tsconfig.js';
import { resolveRootConfig } from '../src/config/merge.js';
import { computeBuildFingerprint, type BuildFingerprintFields } from '../src/index/fingerprint.js';
import { computeTsconfigHash, classifyRootChanges } from '../src/index/invalidation.js';
import {
  ANALYZER_VERSION,
  VUE_COMPILER_SFC_VERSION,
  VUE_PROJECTOR_VERSION,
} from '../src/index/analyzer.js';
import { MISS_REASONS, normalizeMissReason } from '../src/graph/reasons.js';
import { extractStyleDependencies } from '../src/graph/style.js';
import { canonicalImportAliasKey } from '../src/vue/declarations.js';
import { normalizeShadowEngineRef } from '../src/vue/shadow.js';
import { databasePath } from '../src/store/manifest.js';
import { openReadStore, readComponent } from '../src/store/read.js';
import { cleanup, initProject, makeEmptyProject } from './helpers.js';
import type { ScannedFile } from '../src/discovery/scan.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) cleanup(directories.pop() as string);
});

function write(directory: string, relative: string, content: string): void {
  const absolute = path.join(directory, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
}

function toPosix(value: string): string {
  return value.replaceAll('\\', '/');
}

const TSCONFIG = `${JSON.stringify(
  {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'Bundler',
      strict: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts'],
  },
  null,
  2,
)}\n`;

function fingerprintFields(
  overrides: Partial<BuildFingerprintFields> = {},
): BuildFingerprintFields {
  return {
    filesHash: 'f',
    configHash: 'c',
    tsconfigHash: 't',
    packageHash: 'p',
    ignoreHash: 'i',
    schemaVersion: 4,
    analyzerVersion: ANALYZER_VERSION,
    nodeVersion: '22.16.0',
    sqliteVersion: '3.50.0',
    platform: 'win32-x64',
    degraded: [],
    ...overrides,
  };
}

function manifestLike(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 4,
    analyzerVersion: ANALYZER_VERSION,
    configHash: 'c',
    tsconfigHash: 't',
    ignoreHash: 'i',
    fingerprintIgnoreHash: 'i',
    rootSetHash: 'r',
    statHash: 's',
    staleness: 'fresh',
    recovered: false,
    warnings: [],
    buildId: 'b1',
    ...overrides,
  };
}

async function buildProject(
  label: string,
  files: Record<string, string>,
  extraConfig?: (config: NexusConfig) => void,
): Promise<{
  directory: string;
  loaded: Awaited<ReturnType<typeof loadConfig>>;
  build: Awaited<ReturnType<typeof buildWorkspace>>;
  rootId: string;
}> {
  const directory = makeEmptyProject(label);
  directories.push(directory);
  write(
    directory,
    'package.json',
    `${JSON.stringify(
      { name: `fix-${label}`, private: true, version: '1.0.0', type: 'module' },
      null,
      2,
    )}\n`,
  );
  write(directory, 'tsconfig.json', TSCONFIG);
  for (const [relative, content] of Object.entries(files)) write(directory, relative, content);
  await initProject(directory);
  if (extraConfig !== undefined) {
    const file = path.join(directory, '.nexus', 'nexus.config.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as NexusConfig;
    extraConfig(config);
    fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  }
  const loaded = await loadConfig({ projectRoot: directory });
  const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
  expect(build.failedRoots).toEqual([]);
  const rootId =
    build.roots.find((root) => root.ok)?.rootId ?? loaded.config?.workspaces.roots[0] ?? '';
  return { directory, loaded, build, rootId };
}

describe('A05 nested-root ignore/include base is root-relative', () => {
  it('includes the same dist/types file through the tsconfig branch and the walk branch', () => {
    const directory = makeEmptyProject('ab2-a05');
    directories.push(directory);
    write(
      directory,
      'packages/ui/tsconfig.json',
      `${JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
          },
          include: ['src/**/*.ts', 'dist/types/**/*.d.ts'],
        },
        null,
        2,
      )}\n`,
    );
    write(directory, 'packages/ui/src/a.ts', 'export const a = 1;\n');
    write(directory, 'packages/ui/dist/types/x.d.ts', 'export declare const x: number;\n');
    write(
      directory,
      'packages/ui/dist/types/widget.vue',
      '<script setup lang="ts">\nconst value = 1;\n</script>\n<template><div>{{ value }}</div></template>\n',
    );

    const rootAbs = path.join(directory, 'packages/ui');
    const config = configSchema.parse({
      configVersion: 1,
      roots: { ui: { include: ['dist/types/**'] } },
    });
    const effective = resolveRootConfig(config, 'ui', config.roots.ui);
    const tsconfig = readTsconfig(rootAbs, 'tsconfig.json');
    expect(tsconfig.ok).toBe(true);

    const scan = scanFiles({
      projectRoot: directory,
      rootPath: rootAbs,
      absoluteRoot: rootAbs,
      ignore: new IgnoreMatcher(effective.ignore),
      tsconfigFileNames: tsconfig.fileNames,
    });
    const paths = new Set(scan.files.map((file) => file.path));
    // tsconfig branch (project-relative pre-fix => never matched).
    expect(paths.has('packages/ui/dist/types/x.d.ts')).toBe(true);
    // walk branch (Vue/style) uses the same root-relative base.
    expect(paths.has('packages/ui/dist/types/widget.vue')).toBe(true);
    expect(paths.has('packages/ui/src/a.ts')).toBe(true);
  });
});

describe('A15 readTsconfig / computeTsconfigHash honor relativePath', () => {
  it('reads a non-standard tsconfig name and hashes the requested file', () => {
    const directory = makeEmptyProject('ab2-a15');
    directories.push(directory);
    write(directory, 'tsconfig.json', TSCONFIG);
    write(
      directory,
      'tsconfig.alt.json',
      `${JSON.stringify(
        {
          compilerOptions: { target: 'ES2020', module: 'ESNext', moduleResolution: 'Bundler' },
          include: ['alt/**/*.ts'],
        },
        null,
        2,
      )}\n`,
    );
    write(directory, 'alt/a.ts', 'export const a = 1;\n');
    const alt = readTsconfig(directory, 'tsconfig.alt.json');
    expect(alt.ok).toBe(true);
    expect(alt.tsconfigPath.endsWith('tsconfig.alt.json')).toBe(true);
    expect(alt.fileNames.some((file) => toPosix(file).endsWith('alt/a.ts'))).toBe(true);
    expect(computeTsconfigHash(directory, 'tsconfig.alt.json')).not.toBe(
      computeTsconfigHash(directory, 'tsconfig.json'),
    );

    // Legacy callers pass a project-relative path with the absolute nested root.
    write(
      directory,
      'packages/ui/tsconfig.json',
      `${JSON.stringify({ compilerOptions: { strict: true }, include: ['src/**/*.ts'] })}\n`,
    );
    write(directory, 'packages/ui/src/a.ts', 'export const a = 1;\n');
    expect(readTsconfig(path.join(directory, 'packages/ui'), 'packages/ui/tsconfig.json').ok).toBe(
      true,
    );
  });
});

describe('A10 Vue projector / compiler-sfc versions are fingerprint inputs', () => {
  it('changes the build fingerprint and is part of the compared analyzer tuple', () => {
    const base = computeBuildFingerprint(fingerprintFields());
    expect(ANALYZER_VERSION.vueProjector).toBe(VUE_PROJECTOR_VERSION);
    expect(ANALYZER_VERSION.vueCompilerSfc).toBe(VUE_COMPILER_SFC_VERSION);
    expect(
      computeBuildFingerprint(fingerprintFields({ projectorVersion: 'vue-projector@2' })),
    ).not.toBe(base);
    expect(computeBuildFingerprint(fingerprintFields({ compilerSfcVersion: '3.6.0' }))).not.toBe(
      base,
    );
    const plan = classifyRootChanges(
      {
        rootId: 'root',
        previousManifest: manifestLike({
          analyzerVersion: {
            scip: ANALYZER_VERSION.scip,
            typescript: ANALYZER_VERSION.typescript,
            vueLanguageCore: ANALYZER_VERSION.vueLanguageCore,
            vueTsc: ANALYZER_VERSION.vueTsc,
            tsMorph: null,
          },
        }) as never,
        currentFiles: [],
        currentConfigHash: 'c',
        currentTsconfigHash: 't',
        currentIgnoreHash: 'i',
      },
      new Map(),
    );
    expect(plan.mode).toBe('full');
    expect(plan.reasons).toContain('analyzer-changed');
  });
});

describe('A13 rootSetHash is not a per-root fingerprint input', () => {
  it('keeps the fingerprint stable and does not add a root-set rebuild reason', () => {
    const left = computeBuildFingerprint(fingerprintFields({ rootSetHash: 'set-a' }));
    const right = computeBuildFingerprint(fingerprintFields({ rootSetHash: 'set-b' }));
    expect(left).toBe(right);
    const plan = classifyRootChanges(
      {
        rootId: 'root',
        previousManifest: manifestLike({ rootSetHash: 'old-set' }) as never,
        currentFiles: [],
        currentConfigHash: 'c',
        currentTsconfigHash: 't',
        currentIgnoreHash: 'i',
        currentRootSetHash: 'new-set',
      },
      new Map(),
    );
    expect(plan.mode).toBe('fresh');
    expect(plan.reasons).not.toContain('root-set');
  });
});

describe('A16/B03 blind-spot reason registry and framework emissions', () => {
  it('uses only documented missReason codes and normalizes legacy producers', () => {
    expect([...MISS_REASONS].sort()).toEqual(
      [
        'analysis-failed',
        'di-container',
        'dynamic-import',
        'dynamic-path',
        'event-bus',
        'framework-convention',
        'ignored',
        'mapping',
        'out-of-scope',
        'package-boundary',
        'reflection',
        'runtime-registration',
        'string-key',
        'unknown',
      ].sort(),
    );
    expect(normalizeMissReason('unmapped-project-symbol')).toBe('mapping');
    expect(normalizeMissReason('package-boundary:root-not-indexed')).toBe('unknown');
    expect(normalizeMissReason('dynamic-path')).toBe('dynamic-path');
  });

  it(
    'emits DI, event-bus and runtime-registration blind spots for external framework calls',
    { timeout: 180_000 },
    async () => {
      const { directory, rootId } = await buildProject('ab2-b03', {
        'src/bus.ts':
          "import { EventEmitter } from 'node:events';\nexport const bus = new EventEmitter();\n",
        'src/main.ts': [
          "import { createApp, inject, provide } from 'vue';",
          "import { bus } from './bus';",
          "provide('token', 1);",
          "export const value = inject('token');",
          "bus.on('topic', () => undefined);",
          "bus.emit('topic');",
          'const app = createApp({});',
          "app.component('GlobalWidget', {});",
          'app.use({});',
          'export const appReady = app;',
          '',
        ].join('\n'),
      });
      const deps = await queryDependencies(
        { projectRoot: directory, cwd: directory, rootId },
        'src/main.ts',
        'file',
        false,
      );
      const spots = deps.data.blindSpots as Array<{ category: string; missReason: string }>;
      const reasons = new Set(spots.map((spot) => spot.missReason));
      expect(reasons.has('di-container')).toBe(true);
      expect(reasons.has('event-bus')).toBe(true);
      expect(reasons.has('runtime-registration')).toBe(true);
      for (const spot of spots) {
        expect(MISS_REASONS).toContain(spot.missReason);
      }
      // Mandatory code-side inventory is always present, even at zero.
      for (const reason of [
        'dynamic-import',
        'dynamic-path',
        'reflection',
        'string-key',
        'framework-convention',
        'out-of-scope',
      ]) {
        expect(reasons.has(reason)).toBe(true);
      }
    },
  );
});

describe('B04 runtime object syntax and Options API declarations are explicit', () => {
  it(
    'records runtime props/emits/slots and Options API props instead of 0/0 certainty',
    { timeout: 180_000 },
    async () => {
      const { directory, rootId } = await buildProject('ab2-b04', {
        'src/main.ts': 'export const main = 1;\n',
        'src/Runtime.vue': [
          '<script setup lang="ts">',
          'const props = defineProps({',
          '  msg: { type: String, required: true },',
          '  count: Number,',
          '});',
          "const emit = defineEmits(['done', 'change']);",
          'const slots = defineSlots({ default: () => null });',
          'void props; void emit; void slots;',
          '</script>',
          '<template><div>{{ props.msg }}</div></template>',
          '',
        ].join('\n'),
        'src/Options.vue': [
          '<script lang="ts">',
          "import { defineComponent } from 'vue';",
          'export default defineComponent({',
          '  props: { msg: { type: String, required: true }, count: Number },',
          "  emits: ['done', 'change'],",
          '});',
          '</script>',
          '<template><div>{{ msg }}</div></template>',
          '',
        ].join('\n'),
      });
      const store = openReadStore(databasePath(directory, rootId));
      if (store === null) throw new Error('no store');
      try {
        const symbolId = (file: string): string => {
          const row = store.db
            .prepare(
              "select symbol_id from symbols where build_id = ? and path = ? and kind = 'component'",
            )
            .get(store.build.buildId, file) as { symbol_id?: string } | undefined;
          expect(row?.symbol_id).toBeTruthy();
          return String(row?.symbol_id);
        };
        const runtime = readComponent(store, symbolId('src/Runtime.vue'));
        expect(runtime).not.toBeNull();
        expect(runtime?.props.map((prop) => prop.name).sort()).toEqual(['count', 'msg']);
        expect(runtime?.propsCoverage.total).toBe(2);
        expect(runtime?.propsCoverage.unresolved.map((entry) => entry.reason)).toEqual([
          'runtime-props-syntax',
          'runtime-props-syntax',
        ]);
        expect(runtime?.emits.map((emit) => emit.name).sort()).toEqual(['change', 'done']);
        expect(runtime?.slots).toHaveLength(1);
        expect(runtime?.slots[0]?.resolved).toBe(false);
        expect(runtime?.slots[0]?.reason).toBe('runtime-slots-syntax');

        const options = readComponent(store, symbolId('src/Options.vue'));
        expect(options?.props.map((prop) => prop.name).sort()).toEqual(['count', 'msg']);
        expect(options?.propsCoverage.total).toBe(2);
        expect(options?.propsCoverage.unresolved.map((entry) => entry.reason)).toEqual([
          'options-api',
          'options-api',
        ]);
        expect(options?.emits.map((emit) => emit.name).sort()).toEqual(['change', 'done']);
      } finally {
        store.db.close();
      }
    },
  );
});

describe('B08 generated-only filtering keeps user __VLS_ declarations', () => {
  it(
    'indexes a user-declared const whose name starts with __VLS_',
    { timeout: 180_000 },
    async () => {
      const { directory, rootId } = await buildProject('ab2-b08', {
        'src/main.ts': 'export const main = 1;\n',
        'src/UserVls.vue': [
          '<script setup lang="ts">',
          'const __VLS_User = 1;',
          'export const value = __VLS_User;',
          '</script>',
          '<template><div>{{ __VLS_User }}</div></template>',
          '',
        ].join('\n'),
      });
      const store = openReadStore(databasePath(directory, rootId));
      if (store === null) throw new Error('no store');
      try {
        const rows = store.db
          .prepare('select name, path from symbols where build_id = ? and name = ?')
          .all(store.build.buildId, '__VLS_User') as Array<{ name: string; path: string }>;
        expect(rows.map((row) => row.path)).toContain('src/UserVls.vue');
      } finally {
        store.db.close();
      }
    },
  );
});

describe('B09 .vue script out-of-root relative imports match the ts-ast reason', () => {
  it(
    'records outside-root and surfaces it in the multi-root blind spots',
    { timeout: 240_000 },
    async () => {
      const directory = makeEmptyProject('ab2-b09');
      directories.push(directory);
      write(
        directory,
        'package.json',
        `${JSON.stringify(
          {
            name: 'fix-ab2-b09',
            private: true,
            version: '1.0.0',
            type: 'module',
            workspaces: ['packages/*'],
          },
          null,
          2,
        )}\n`,
      );
      write(
        directory,
        'packages/app/package.json',
        `${JSON.stringify(
          { name: '@fix/app', private: true, version: '1.0.0', type: 'module' },
          null,
          2,
        )}\n`,
      );
      write(directory, 'packages/app/tsconfig.json', TSCONFIG);
      write(directory, 'packages/app/src/main.ts', 'export const main = 1;\n');
      write(
        directory,
        'packages/app/src/App.vue',
        [
          '<script setup lang="ts">',
          "import { x } from '../../lib/src/x';",
          'export const value = x;',
          '</script>',
          '<template><div>{{ value }}</div></template>',
          '',
        ].join('\n'),
      );
      write(
        directory,
        'packages/lib/package.json',
        `${JSON.stringify(
          { name: '@fix/lib', private: true, version: '1.0.0', type: 'module' },
          null,
          2,
        )}\n`,
      );
      write(directory, 'packages/lib/tsconfig.json', TSCONFIG);
      write(directory, 'packages/lib/src/x.ts', 'export const x = 1;\n');
      await initProject(directory);
      const loaded = await loadConfig({ projectRoot: directory });
      const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(build.failedRoots).toEqual([]);
      const rootId = loaded.config?.workspaces.roots.find((id) => id === 'fix-app') ?? '';
      expect(rootId).toBe('fix-app');
      const deps = await queryDependencies(
        { projectRoot: directory, cwd: directory, rootId },
        'packages/app/src/App.vue',
        'file',
        false,
      );
      const edge = deps.envelope.items.find((item) => item.specifier === '../../lib/src/x');
      expect(edge).toBeTruthy();
      expect(edge?.unresolvedReason).toBe('outside-root');
      const multiRoot = (
        deps.data.blindSpots as Array<{
          category: string;
          affectedFiles: number;
        }>
      ).find((spot) => spot.category === 'multi-root');
      expect(multiRoot?.affectedFiles).toBeGreaterThan(0);
    },
  );
});

describe('B11 style same-basename candidates resolve a scanned extension first', () => {
  it('returns the scanned theme.scss even though theme.css exists unscanned', () => {
    const directory = makeEmptyProject('ab2-b11');
    directories.push(directory);
    write(directory, 'styles/theme.css', '.a { color: red; }\n');
    write(directory, 'styles/theme.scss', '@import "./theme";\n');
    const scanned: ScannedFile = {
      path: 'styles/theme.scss',
      absolutePath: path.join(directory, 'styles/theme.scss'),
      sourceHash: 'h',
      size: 16,
      language: 'scss',
    };
    const program = ts.createProgram({ rootNames: [], options: {} });
    const result = extractStyleDependencies({
      projectRoot: directory,
      rootAbs: directory,
      rootPath: '.',
      rootId: 'root',
      styleFiles: [scanned],
      vueFiles: [],
      program,
      aliases: {},
      extensions: ['.css', '.scss', '.less'],
    });
    const dependency = result.dependencies.find((entry) => entry.depType === 'style-import');
    expect(dependency?.targetFile).toBe('styles/theme.scss');
    expect(dependency?.relationClass).toBe('certain');
  });
});

describe('B10 unimplemented style.html / vue.typeResolver are rejected', () => {
  it('fails configuration loading with E17', async () => {
    const check = async (label: string, fragment: Record<string, unknown>): Promise<void> => {
      const directory = makeEmptyProject(label);
      directories.push(directory);
      write(
        directory,
        '.nexus/nexus.config.json',
        `${JSON.stringify({ configVersion: 1, ...fragment }, null, 2)}\n`,
      );
      try {
        await loadConfig({ projectRoot: directory });
        throw new Error('expected E17');
      } catch (error) {
        expect(isNexusError(error) && error.code === 'E17').toBe(true);
      }
    };
    await check('ab2-b10-html', { style: { html: true } });
    await check('ab2-b10-resolver', { vue: { typeResolver: 'vue-tsc --noEmit' } });
  });
});

describe('A14/B12 Vue boundary symbols are stable across builds', () => {
  it(
    'normalizes the shadow token out of engine_ref and keeps symbol ids stable',
    { timeout: 240_000 },
    async () => {
      expect(
        normalizeShadowEngineRef(
          'scip-typescript npm app 1 .nexus/tmp/vue/f05-abc/src/App.vue.ts/App#',
        ),
      ).toBe('scip-typescript npm app 1 .nexus/tmp/vue/_shadow/src/App.vue.ts/App#');
      expect(canonicalImportAliasKey('vue', 'ref')).toBe('vue\u0000ref');
      expect(canonicalImportAliasKey('vue', 'ref')).not.toContain('/');

      const directory = makeEmptyProject('ab2-b12');
      directories.push(directory);
      write(
        directory,
        'package.json',
        `${JSON.stringify({ name: 'fix-ab2-b12', private: true, version: '1.0.0', type: 'module' })}\n`,
      );
      write(directory, 'tsconfig.json', TSCONFIG);
      write(
        directory,
        'src/App.vue',
        [
          '<script setup lang="ts">',
          "import { ref } from 'vue';",
          'const count = ref(0);',
          'export const current = count;',
          '</script>',
          '<template><div>{{ count }}</div></template>',
          '',
        ].join('\n'),
      );
      write(directory, 'src/main.ts', "export { App } from './App.vue';\n");
      await initProject(directory);
      const loaded = await loadConfig({ projectRoot: directory });
      const first = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(first.failedRoots).toEqual([]);
      const rootId = first.roots[0]?.rootId ?? '';
      const readEngineRefs = async (): Promise<Map<string, string>> => {
        const store = openReadStore(databasePath(directory, rootId));
        if (store === null) throw new Error('no store');
        try {
          const rows = store.db
            .prepare(
              "select symbol_id, engine_ref from symbol_map where build_id = ? and engine = 'scip' order by symbol_id",
            )
            .all(store.build.buildId) as Array<{ symbol_id: string; engine_ref: string }>;
          return new Map(rows.map((row) => [row.symbol_id, row.engine_ref]));
        } finally {
          store.db.close();
        }
      };
      const readImportTargets = async (): Promise<string[]> => {
        const store = openReadStore(databasePath(directory, rootId));
        if (store === null) throw new Error('no store');
        try {
          const rows = store.db
            .prepare(
              'select distinct target_symbol_id as id from "references" where build_id = ? and target_symbol_id is not null order by id',
            )
            .all(store.build.buildId) as Array<{ id: string | null }>;
          return rows.map((row) => String(row.id));
        } finally {
          store.db.close();
        }
      };
      const firstRefs = await readEngineRefs();
      const firstImportTargets = await readImportTargets();
      const second = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(second.failedRoots).toEqual([]);
      const secondRefs = await readEngineRefs();
      expect([...firstRefs.keys()].sort()).toEqual([...secondRefs.keys()].sort());
      for (const [symbolId, engineRef] of firstRefs) {
        expect(secondRefs.get(symbolId)).toBe(engineRef);
        expect(engineRef).not.toMatch(/\.nexus[/\\]tmp[/\\]vue[/\\](?!_shadow)/);
      }
      expect(
        [...firstRefs.values()].some((value) => value.includes('.nexus/tmp/vue/_shadow')),
      ).toBe(true);
      // A14: reference targets (including import-binding driven edges) are
      // deterministic across builds even while mapping.ts still anchors import
      // bindings by position (canonical migration pending in index/mapping.ts,
      // outside this round's write scope).
      expect(firstImportTargets.length).toBeGreaterThan(0);
      expect(await readImportTargets()).toEqual(firstImportTargets);
    },
  );
});
