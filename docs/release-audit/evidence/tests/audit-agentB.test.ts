/**
 * Audit Agent B — pre-fix evidence tests (audit artifact, not product tests).
 *
 * These tests pin the DEFECT observed during the audit (Round 1). They are kept
 * as historical evidence and are NOT part of the product test suite (they live
 * outside the vitest `include` glob). After the Round 2 fixes for ANX-B01/B02/
 * B05/B06 the corresponding expectations intentionally no longer hold; the
 * post-fix regression contract lives in packages/core/test/audit-fixes-b.test.ts.
 *
 * Temp projects live under os.tmpdir() and are removed in afterEach.
 *
 * Run explicitly: npx vitest run docs/release-audit/evidence/tests/audit-agentB.test.ts
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  openReadStore,
  queryDependencies,
  runInit,
} from 'anemia-core';
import { CrossRootResolver } from '../../../../packages/core/src/graph/cross-root.js';
import { readComponent, readSymbolsForFile } from '../../../../packages/core/src/store/read.js';
import { collectTemplateFallbackEdges } from '../../../../packages/core/src/vue/template-fallback.js';
import {
  computeLineStarts,
  projectVueFile,
  type VueProjection,
} from '../../../../packages/core/src/vue/project.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop() as string;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `anx-audit-b-${label}-`));
  directories.push(directory);
  return directory;
}

function write(directory: string, relative: string, content: string): void {
  const absolute = path.join(directory, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
}

function externalPackage(directory: string): void {
  write(
    directory,
    'node_modules/left-pad/package.json',
    JSON.stringify({ name: 'left-pad', version: '1.3.0', main: 'index.js', types: 'index.d.ts' }),
  );
  write(
    directory,
    'node_modules/left-pad/index.js',
    'exports.leftPad = (s, n) => String(s).padStart(n);\n',
  );
  write(
    directory,
    'node_modules/left-pad/index.d.ts',
    'export declare function leftPad(value: string, length: number): string;\n',
  );
}

function baseTsconfig(include: string[]): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: [],
      },
      include,
    },
    null,
    2,
  );
}

async function initAndBuild(directory: string) {
  await runInit({
    projectRoot: directory,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: directory });
  const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
  return { loaded, build };
}

describe('Agent B audit evidence', () => {
  it('ANX-B01a: single-root external import becomes a target-not-covered dependency row', async () => {
    const directory = makeTemp('external-dep');
    write(
      directory,
      'package.json',
      JSON.stringify({
        name: 'audit-b-external',
        private: true,
        version: '1.0.0',
        type: 'module',
        dependencies: { 'left-pad': '1.3.0' },
      }),
    );
    write(directory, 'tsconfig.json', baseTsconfig(['src/**/*.ts']));
    write(
      directory,
      'src/main.ts',
      "import { leftPad } from 'left-pad';\nexport const result = leftPad('x', 2);\n",
    );
    externalPackage(directory);

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'src/main.ts',
      'file',
      false,
    );
    const externalRows = deps.envelope.items.filter((item) => item.specifier === 'left-pad');
    // Defect: an external npm library (node_modules inside the root) is reported
    // as a project dependency whose target is "not covered" with missReason
    // "ignored" instead of being excluded from the project graph.
    expect(
      externalRows.map((item) => ({
        depType: item.depType,
        relationClass: item.relationClass,
        unresolvedReason: item.unresolvedReason,
        missReason: (item.evidence as { missReason?: string } | null)?.missReason ?? null,
        isCrossRoot: item.isCrossRoot,
      })),
    ).toEqual([
      {
        depType: 'import',
        relationClass: 'dynamic-unresolved',
        unresolvedReason: 'target-not-covered',
        missReason: 'ignored',
        isCrossRoot: false,
      },
    ]);
  }, 180_000);

  it('ANX-B01b: monorepo hoisted external import becomes a fake cross-package edge', async () => {
    const directory = makeTemp('hoisted-dep');
    write(
      directory,
      'package.json',
      JSON.stringify({
        name: 'audit-b-workspace',
        private: true,
        version: '1.0.0',
        type: 'module',
        workspaces: ['packages/*'],
      }),
    );
    write(
      directory,
      'packages/app/package.json',
      JSON.stringify({
        name: '@audit/app',
        private: true,
        version: '1.0.0',
        type: 'module',
        dependencies: { 'left-pad': '1.3.0' },
      }),
    );
    write(directory, 'packages/app/tsconfig.json', baseTsconfig(['src/**/*.ts']));
    write(
      directory,
      'packages/app/src/main.ts',
      "import { leftPad } from 'left-pad';\nexport const result = leftPad('x', 2);\n",
    );
    externalPackage(directory);

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    expect(rootId).toBe('audit-app');
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'packages/app/src/main.ts',
      'file',
      false,
    );
    const externalRows = deps.envelope.items.filter((item) => item.specifier === 'left-pad');
    // Defect: an external npm library (hoisted node_modules outside the root) is
    // reported as a cross-package edge to an "unindexed root", appears in
    // crossRootEdges, and claims constraints declared-dependency + exports-resolved.
    expect(
      externalRows.map((item) => ({
        depType: item.depType,
        relationClass: item.relationClass,
        unresolvedReason: item.unresolvedReason,
        isCrossRoot: item.isCrossRoot,
        evidence: item.evidence,
      })),
    ).toEqual([
      {
        depType: 'cross-package',
        relationClass: 'dynamic-unresolved',
        unresolvedReason: 'package-boundary:root-not-indexed',
        isCrossRoot: true,
        evidence: {
          sourceOfTruth: 'package-boundary',
          analysisVersion: 'package-boundary@1',
          constraints: ['declared-dependency', 'exports-resolved'],
          missReason: 'package-boundary:root-not-indexed',
        },
      },
    ]);
    expect((deps.data.crossRootEdges as unknown[]).length).toBe(1);
  }, 180_000);

  it('ANX-B04: runtime defineProps/defineEmits produce empty metadata with 0/0 coverage', async () => {
    const directory = makeTemp('vue-runtime-props');
    write(
      directory,
      'package.json',
      JSON.stringify({ name: 'audit-b-runtime-props', private: true, version: '1.0.0' }),
    );
    write(directory, 'tsconfig.json', baseTsconfig(['src/**/*.ts', 'src/**/*.vue']));
    write(directory, 'src/env.ts', 'export const env = true;\n');
    write(
      directory,
      'src/App.vue',
      `<script setup lang="ts">
const props = defineProps({ msg: { type: String, required: true } });
const emit = defineEmits(['done']);
void props;
void emit;
</script>
<template><div>{{ msg }}</div></template>
`,
    );

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const store = openReadStore(path.join(directory, '.nexus', 'roots', rootId, 'index.db'));
    expect(store).not.toBeNull();
    if (store === null) return;
    try {
      const componentSymbol = readSymbolsForFile(store, 'src/App.vue').find(
        (symbol) => symbol.kind === 'component',
      );
      const component = readComponent(store, componentSymbol?.symbolId ?? '');
      // Defect: the documented `source: 'syntax'` form yields no props/emits and
      // a 0/0 propsCoverage that reads as "fully covered", with no degradation
      // entry (docs/04 4.1.3 requires unresolved props to be listed).
      expect({
        props: component?.props.map((prop) => prop.name),
        emits: component?.emits.map((entry) => entry.name),
        slots: component?.slots.map((entry) => entry.name),
        source: component?.source,
        propsCoverage: component?.propsCoverage,
      }).toEqual({
        props: [],
        emits: [],
        slots: [],
        source: 'syntax',
        propsCoverage: { resolved: 0, total: 0, unresolved: [] },
      });
    } finally {
      store.db.close();
    }
  }, 180_000);

  it('ANX-B02: template fallback labels a name-matched v-for alias edge as certain', () => {
    const source = `<script setup lang="ts">
const titles = ['a', 'b'];
</script>
<template>
  <ul><li v-for="title in titles">{{ title }}</li></ul>
</template>
`;
    const templateStart = source.indexOf('<template>');
    const valueStart = source.indexOf('{{ title }}') + '{{ '.length;
    const projection = {
      path: 'src/App.vue',
      source,
      sourceLineStarts: computeLineStarts(source),
      templateRange: { start: templateStart, end: source.length },
      templateRanges: [
        {
          kind: 'interpolation',
          start: valueStart,
          end: valueStart + 'title'.length,
          directive: null,
        },
      ],
    } as unknown as VueProjection;

    const edges = collectTemplateFallbackEdges({
      projection,
      declarations: [],
      declarationSymbolId: new Map(),
      propMembers: new Map([['title', 'sym-prop-title']]),
      propRequired: new Map([['title', true]]),
      propTypes: new Map([['title', 'string']]),
      memberTargets: new Map(),
      coveredPositions: new Set(),
    });

    // Defect: the template `title` resolves to the v-for alias (the prop is
    // shadowed in that scope), yet the fallback emits a certain reference to the
    // prop. docs/08 8.1.1 classifies same-name matching as heuristic.
    expect(
      edges.map((edge) => ({ target: edge.targetSymbolId, relationClass: edge.relationClass })),
    ).toEqual([{ target: 'sym-prop-title', relationClass: 'certain' }]);
  });

  it('ANX-B05: a CSS import inside a Vue <script> produces no style edge', async () => {
    const directory = makeTemp('vue-script-css');
    write(
      directory,
      'package.json',
      JSON.stringify({ name: 'audit-b-vue-script-css', private: true, version: '1.0.0' }),
    );
    write(directory, 'tsconfig.json', baseTsconfig(['src/**/*.ts', 'src/**/*.vue']));
    write(directory, 'src/env.ts', 'export const env = true;\n');
    write(directory, 'src/global.css', '.app { color: red; }\n');
    write(
      directory,
      'src/App.vue',
      `<script setup lang="ts">
import './global.css';
</script>
<template><div class="app">hello</div></template>
`,
    );

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'src/App.vue',
      'style',
      false,
    );
    // Defect: no style-import edge (dependencies.ts skips style specifiers in the
    // Vue script pass, style.ts only scans the TS program).
    expect(
      deps.envelope.items.map((item) => ({ depType: item.depType, target: item.targetFile })),
    ).toEqual([]);

    const reverse = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'src/global.css',
      'style',
      true,
    );
    expect(reverse.envelope.items).toEqual([]);
  }, 180_000);

  it('ANX-B06: a .vue import resolved only through baseUrl is silently dropped', async () => {
    const directory = makeTemp('vue-baseurl');
    write(
      directory,
      'package.json',
      JSON.stringify({ name: 'audit-b-vue-baseurl', private: true, version: '1.0.0' }),
    );
    write(
      directory,
      'tsconfig.json',
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2022',
            module: 'ESNext',
            moduleResolution: 'Bundler',
            strict: true,
            noEmit: true,
            skipLibCheck: true,
            types: [],
            baseUrl: '.',
          },
          include: ['src/**/*.ts', 'src/**/*.vue'],
        },
        null,
        2,
      ),
    );
    write(
      directory,
      'src/Child.vue',
      '<script setup lang="ts">\nconst value = 1;\nvoid value;\n</script>\n<template><span>child</span></template>\n',
    );
    write(directory, 'src/env.ts', 'export const env = true;\n');
    write(
      directory,
      'src/App.vue',
      `<script setup lang="ts">
import Child from 'src/Child.vue';
void Child;
</script>
<template><Child /></template>
`,
    );

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'src/App.vue',
      'file',
      false,
    );
    // Defect: docs/08 8.4 requires a failed .vue resolution to be recorded as
    // dynamic-unresolved(not-found); here the bare specifier is dropped entirely.
    expect(deps.envelope.items.filter((item) => item.specifier === 'src/Child.vue')).toEqual([]);
  }, 180_000);

  it('positive control: template-only SFC still projects', () => {
    const directory = makeTemp('vue-template-only');
    write(directory, 'src/Empty.vue', '<template><div>hello</div></template>\n');
    const result = projectVueFile({
      projectRoot: directory,
      rootAbsolutePath: directory,
      filePath: path.join(directory, 'src/Empty.vue'),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.projection.templateRanges.length).toBeGreaterThan(0);
    }
  });

  it('ANX-B01 derivation: CrossRootResolver cannot distinguish an external package from an unindexed root', () => {
    const resolver = new CrossRootResolver({
      projectRoot: path.resolve(os.tmpdir()),
      caller: {
        rootId: 'caller',
        rootPath: '.',
        packageName: 'caller',
        dependencies: new Set(['left-pad']),
      },
      roots: [],
    });
    const resolution = resolver.resolve('left-pad');
    expect(resolution === null ? null : resolution.unresolvedReason).toBe(
      'package-boundary:root-not-indexed',
    );
  });
});
