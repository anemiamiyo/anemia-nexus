/**
 * Round 2 regression tests for Agent B fixes: ANX-B01 (external npm imports must
 * not become project/cross-package dependency edges) and ANX-B02 (template
 * fallback name-matching must never be labelled `certain`).
 *
 * Temp projects are created under os.tmpdir(); the F14 positive control uses the
 * shared fixture helper. All directories are removed in afterEach/finally.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  queryDependencies,
  queryReferences,
  runInit,
} from 'anemia-core';

import { cleanup, initProject, makeProject } from './helpers.js';

const directories: string[] = [];

afterEach(() => {
  while (directories.length > 0) {
    fs.rmSync(directories.pop() as string, { recursive: true, force: true });
  }
});

function makeTemp(label: string): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `anx-fix-b-${label}-`));
  directories.push(directory);
  return directory;
}

function write(directory: string, relative: string, content: string): void {
  const absolute = path.join(directory, relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
}

function externalPackage(directory: string, relative = 'node_modules'): void {
  write(
    directory,
    `${relative}/left-pad/package.json`,
    JSON.stringify({ name: 'left-pad', version: '1.3.0', main: 'index.js', types: 'index.d.ts' }),
  );
  write(
    directory,
    `${relative}/left-pad/index.js`,
    'exports.leftPad = (s, n) => String(s).padStart(n);\n',
  );
  write(
    directory,
    `${relative}/left-pad/index.d.ts`,
    'export declare function leftPad(value: string, length: number): string;\n',
  );
}

function tsconfig(include: string[]): string {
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

function blindSpots(result: { data: { blindSpots: unknown[] } }): Array<{
  category: string;
  missReason: string;
  affectedFiles: number;
  sample: string[];
}> {
  return result.data.blindSpots as Array<{
    category: string;
    missReason: string;
    affectedFiles: number;
    sample: string[];
  }>;
}

describe('ANX-B01 external npm imports produce no dependency edge', () => {
  it('single-root: a resolved node_modules import is not a dependency row and not a blind spot', async () => {
    const directory = makeTemp('b01-single');
    write(
      directory,
      'package.json',
      JSON.stringify({
        name: 'fix-b-single',
        private: true,
        version: '1.0.0',
        type: 'module',
        dependencies: { 'left-pad': '1.3.0' },
      }),
    );
    write(directory, 'tsconfig.json', tsconfig(['src/**/*.ts']));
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

    expect(deps.envelope.items.filter((item) => item.specifier === 'left-pad')).toEqual([]);
    expect(deps.data.crossRootEdges).toEqual([]);
    const unresolved = blindSpots(deps).filter(
      (spot) => spot.missReason === 'unresolved-dependency',
    );
    expect(unresolved.every((spot) => spot.affectedFiles === 0)).toBe(true);
    const multiRoot = blindSpots(deps).filter((spot) => spot.category === 'multi-root');
    expect(multiRoot.every((spot) => spot.affectedFiles === 0)).toBe(true);
  }, 180_000);

  it('monorepo hoisted: an external import is not a cross-package edge and not a multi-root blind spot', async () => {
    const directory = makeTemp('b01-hoisted');
    write(
      directory,
      'package.json',
      JSON.stringify({
        name: 'fix-b-workspace',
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
        name: '@fix/app',
        private: true,
        version: '1.0.0',
        type: 'module',
        dependencies: { 'left-pad': '1.3.0' },
      }),
    );
    write(directory, 'packages/app/tsconfig.json', tsconfig(['src/**/*.ts']));
    write(
      directory,
      'packages/app/src/main.ts',
      "import { leftPad } from 'left-pad';\nexport const result = leftPad('x', 2);\n",
    );
    externalPackage(directory);

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    expect(rootId).toBe('fix-app');
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'packages/app/src/main.ts',
      'file',
      false,
    );

    const specifierRows = deps.envelope.items.filter((item) => item.specifier === 'left-pad');
    expect(specifierRows, `rows: ${JSON.stringify(specifierRows)}`).toEqual([]);
    expect(deps.envelope.items.some((item) => item.depType === 'cross-package')).toBe(false);
    expect(deps.data.crossRootEdges).toEqual([]);
    const reasons = blindSpots(deps)
      .filter((spot) => spot.category === 'multi-root')
      .map((spot) => spot.missReason);
    expect(reasons.some((reason) => reason.includes('root-not-indexed'))).toBe(false);
  }, 180_000);

  it('positive control: declared workspace cross-root edges and package-boundary failures are unchanged', async () => {
    const directory = makeProject('F14-multi-root', 'fix-b-f14');
    try {
      await initProject(directory);
      const loaded = await loadConfig({ projectRoot: directory });
      const build = await buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
      expect(build.failedRoots).toEqual([]);
      const deps = await queryDependencies(
        { projectRoot: directory, cwd: directory, rootId: 'f14-app' },
        'packages/app/src/main.ts',
        'file',
        false,
      );
      const certain = deps.envelope.items.filter((item) => item.relationClass === 'certain');
      expect(certain).toHaveLength(1);
      expect(certain[0]?.depType).toBe('cross-package');
      expect(certain[0]?.targetFile).toBe('packages/ui/src/index.ts');
      const reasons = deps.envelope.items
        .map((item) => item.unresolvedReason)
        .filter((reason): reason is string => reason !== null);
      expect(reasons).toContain('package-boundary:exports-mismatch');
      expect(reasons).toContain('package-boundary:root-not-indexed');
      expect(reasons).toContain('package-boundary:undeclared-dependency');
      expect(reasons).toContain('outside-root');
      expect(deps.envelope.counts.dynamicUnresolved).toBe(4);
    } finally {
      cleanup(directory);
    }
  }, 240_000);
});

describe('ANX-B02 template fallback never labels name matching certain', () => {
  it('v-for alias shadowing a required prop yields no certain template edge', async () => {
    const directory = makeTemp('b02-shadow');
    write(
      directory,
      'package.json',
      JSON.stringify({ name: 'fix-b-vue', private: true, version: '1.0.0' }),
    );
    write(directory, 'tsconfig.json', tsconfig(['src/**/*.ts', 'src/**/*.vue']));
    write(directory, 'src/env.ts', 'export const env = true;\n');
    write(
      directory,
      'src/App.vue',
      `<script setup lang="ts">
defineProps<{ title: string }>();
const titles = ['a', 'b'];
void titles;
</script>
<template>
  <ul><li v-for="title in titles" :key="title">{{ title }}</li></ul>
</template>
`,
    );

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const references = await queryReferences(
      { projectRoot: directory, cwd: directory, rootId },
      'title',
      true,
      true,
    );
    const templateEdges = references.envelope.items.filter((item) =>
      item.role.startsWith('template:'),
    );
    const templateSummary = templateEdges.map((edge) => ({
      path: edge.path,
      line: edge.line,
      col: edge.col,
      relationClass: edge.relationClass,
      symbol: edge.symbolName,
    }));
    expect(
      templateEdges.length,
      `template edges: ${JSON.stringify(templateSummary)}`,
    ).toBeGreaterThan(0);
    expect(
      templateSummary.filter((edge) => edge.relationClass === 'certain'),
      `certain template edges: ${JSON.stringify(templateSummary)}`,
    ).toEqual([]);
  }, 240_000);
});

describe('ANX-B05 Vue <script> style imports', () => {
  it('a CSS import inside <script setup> yields a style-import edge and a reverse consumer', async () => {
    const directory = makeTemp('b05-vue-style');
    write(
      directory,
      'package.json',
      JSON.stringify({ name: 'fix-b-vue-style', private: true, version: '1.0.0' }),
    );
    write(directory, 'tsconfig.json', tsconfig(['src/**/*.ts', 'src/**/*.vue']));
    write(directory, 'src/env.ts', 'export const env = true;\n');
    write(directory, 'src/global.css', '.root { color: red; }\n');
    write(
      directory,
      'src/App.vue',
      `<script setup lang="ts">
import './global.css';
const value = 1;
void value;
</script>
<template><div class="root">hello</div></template>
`,
    );

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    const forward = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'src/App.vue',
      'style',
      false,
    );
    const styleImport = forward.envelope.items.find(
      (item) => item.depType === 'style-import' && item.specifier === './global.css',
    );
    expect(styleImport, `items: ${JSON.stringify(forward.envelope.items)}`).toBeDefined();
    expect(styleImport?.targetFile).toBe('src/global.css');
    expect(styleImport?.relationClass).toBe('certain');
    expect(styleImport?.analysisEngine).toBe('script-side');

    const reverse = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'src/global.css',
      'style',
      true,
    );
    expect(reverse.envelope.items.map((item) => item.sourceFile)).toContain('src/App.vue');
  }, 240_000);
});

describe('ANX-B06 .vue resolution via baseUrl / paths without baseUrl', () => {
  it('resolves a baseUrl-only .vue import and records an unresolved .vue import', async () => {
    const directory = makeTemp('b06-baseurl');
    write(
      directory,
      'package.json',
      JSON.stringify({ name: 'fix-b-baseurl', private: true, version: '1.0.0' }),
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
            skipLibCheck: true,
            noEmit: true,
            types: [],
            baseUrl: '.',
          },
          include: ['src/**/*.ts', 'src/**/*.vue'],
        },
        null,
        2,
      ),
    );
    write(directory, 'src/env.ts', 'export const env = true;\n');
    write(
      directory,
      'src/Child.vue',
      '<script setup lang="ts">\nconst label = "child";\nvoid label;\n</script>\n<template><span>child</span></template>\n',
    );
    write(
      directory,
      'src/App.vue',
      `<script setup lang="ts">
import Child from 'src/Child.vue';
import Missing from 'src/Missing.vue';
void Child;
void Missing;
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
    const child = deps.envelope.items.find((item) => item.specifier === 'src/Child.vue');
    expect(child, `items: ${JSON.stringify(deps.envelope.items)}`).toBeDefined();
    expect(child?.targetFile).toBe('src/Child.vue');
    expect(child?.relationClass).toBe('certain');

    const missing = deps.envelope.items.find((item) => item.specifier === 'src/Missing.vue');
    expect(missing, `items: ${JSON.stringify(deps.envelope.items)}`).toBeDefined();
    expect(missing?.relationClass).toBe('dynamic-unresolved');
    expect(missing?.unresolvedReason).toBe('not-found');
  }, 240_000);

  it('resolves paths without baseUrl relative to the nested root tsconfig directory', async () => {
    const directory = makeTemp('b06-paths-nested');
    write(
      directory,
      'package.json',
      JSON.stringify({
        name: 'fix-b-paths-workspace',
        private: true,
        version: '1.0.0',
        type: 'module',
        workspaces: ['packages/*'],
      }),
    );
    write(
      directory,
      'packages/ui/package.json',
      JSON.stringify({ name: '@fix/ui', private: true, version: '1.0.0' }),
    );
    write(
      directory,
      'packages/ui/tsconfig.json',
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
            paths: { '@/*': ['./src/*'] },
          },
          include: ['src/**/*.ts', 'src/**/*.vue'],
        },
        null,
        2,
      ),
    );
    write(directory, 'packages/ui/src/env.ts', 'export const env = true;\n');
    write(
      directory,
      'packages/ui/src/Child.vue',
      '<script setup lang="ts">\nconst label = "child";\nvoid label;\n</script>\n<template><span>child</span></template>\n',
    );
    write(
      directory,
      'packages/ui/src/App.vue',
      `<script setup lang="ts">
import Child from '@/Child.vue';
void Child;
</script>
<template><Child /></template>
`,
    );

    const { loaded, build } = await initAndBuild(directory);
    expect(build.failedRoots).toEqual([]);
    const rootId = loaded.config?.workspaces.roots[0] ?? '';
    expect(rootId).toBe('fix-ui');
    const deps = await queryDependencies(
      { projectRoot: directory, cwd: directory, rootId },
      'packages/ui/src/App.vue',
      'file',
      false,
    );
    const child = deps.envelope.items.find((item) => item.specifier === '@/Child.vue');
    expect(child, `items: ${JSON.stringify(deps.envelope.items)}`).toBeDefined();
    expect(child?.targetFile).toBe('packages/ui/src/Child.vue');
    expect(child?.relationClass).toBe('certain');
  }, 240_000);
});
