/**
 * Agent H — own adversarial testing (ANX-H findings) for indexing, determinism,
 * incremental equivalence, special paths, boundary and corruption behaviour.
 *
 * Fixtures live in os.tmpdir(); nothing outside the temp sandbox is written.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  runInit,
  verifyIncrementalEquivalence,
} from 'anemia-core';

import { openDatabase } from '../../../../packages/core/src/store/db.js';
import { databasePath, manifestPath, readManifest } from '../../../../packages/core/src/store/manifest.js';

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-own-'));
const created: string[] = [];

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

function tsconfig(include: string[]): string {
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
      include,
    },
    null,
    2,
  )}\n`;
}

interface ProjectSpec {
  includes?: string[];
  files: Record<string, string>;
  name?: string;
}

function makeProject(label: string, spec: ProjectSpec): string {
  const dir = newDir(label);
  write(
    path.join(dir, 'package.json'),
    `${JSON.stringify({ name: spec.name ?? `h-${label}`, private: true, version: '0.0.0', type: 'module' })}\n`,
  );
  write(path.join(dir, 'tsconfig.json'), tsconfig(spec.includes ?? ['src/**/*.ts', 'src/**/*.vue']));
  for (const [relative, content] of Object.entries(spec.files)) {
    write(path.join(dir, relative), content);
  }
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

async function build(
  directory: string,
  mode: 'build' | 'update' = 'build',
): Promise<Awaited<ReturnType<typeof buildWorkspace>>> {
  const loaded = await loadConfig({ projectRoot: directory });
  return buildWorkspace({ projectRoot: directory, loadedConfig: loaded, mode });
}

function cloneSource(source: string, label: string): string {
  const target = newDir(label);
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

interface RowSnapshot {
  symbols: string[];
  references: string[];
  files: string[];
  fingerprint: string;
  surfaceHash: string;
}

function snapshotOf(directory: string): RowSnapshot {
  const loaded = { manifest: readManifest(manifestPath(directory, rootIdOf(directory))).manifest };
  const rootId = rootIdOf(directory);
  const file = databasePath(directory, rootId);
  const db = openDatabase(file, { readOnly: true });
  try {
    const buildId = String(loaded.manifest?.buildId ?? '');
    const symbols = (
      db
        .prepare(
          'select symbol_id, path, name_chain, kind, signature, visibility, identity_confidence, identity_evidence_json from symbols where build_id = ? order by symbol_id',
        )
        .all(buildId) as Array<Record<string, unknown>>
    ).map((row) => JSON.stringify(row));
    const references = (
      db
        .prepare(
          'select source_file, line, col, kind, relation_class, confidence, target_symbol_id from "references" where build_id = ? order by source_file, line, col, kind, target_symbol_id',
        )
        .all(buildId) as Array<Record<string, unknown>>
    ).map((row) => JSON.stringify(row));
    const files = (
      db
        .prepare('select path, source_hash, language, status from files where build_id = ? order by path')
        .all(buildId) as Array<Record<string, unknown>>
    ).map((row) => JSON.stringify(row));
    const surface = JSON.parse(
      fs.readFileSync(path.join(directory, '.nexus', 'roots', rootId, 'surface.json'), 'utf8'),
    ) as { surfaceHash?: string };
    return {
      symbols,
      references,
      files,
      fingerprint: String(loaded.manifest?.buildFingerprint ?? ''),
      surfaceHash: String(surface.surfaceHash ?? ''),
    };
  } finally {
    db.close();
  }
}

function rootIdOf(directory: string): string {
  const roots = fs.readdirSync(path.join(directory, '.nexus', 'roots'));
  return roots.filter((entry) => !entry.endsWith('.lock'))[0] ?? '';
}

function expectEquivalent(incremental: string, full: string): string[] {
  const result = verifyIncrementalEquivalence({ incrementalProject: incremental, fullProject: full });
  const failing = result.fields.filter((field) => !field.equal).map((field) => field.field);
  return failing;
}

describe('H own findings: determinism and incremental equivalence', () => {
  it('ANX-H determinism: identical content in different directories yields identical fingerprints and row sets', async () => {
    const files = {
      'src/index.ts': "export { sum } from './math.js';\nexport const label = 'x';\n",
      'src/math.ts': 'export function sum(a: number, b: number): number {\n  return a + b;\n}\n',
      'src/extra.ts': 'export interface Shape {\n  width: number;\n}\n',
    };
    const first = makeProject('det-a', { files });
    // Same content, different creation order and different absolute location.
    const second = newDir('det-b');
    write(
      path.join(second, 'package.json'),
      `${JSON.stringify({ name: 'h-det-a', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(path.join(second, 'tsconfig.json'), tsconfig(['src/**/*.ts', 'src/**/*.vue']));
    for (const key of ['src/extra.ts', 'src/math.ts', 'src/index.ts']) {
      write(path.join(second, key), files[key as keyof typeof files]);
    }
    await init(first);
    await init(second);
    await build(first);
    await build(second);
    const left = snapshotOf(first);
    const right = snapshotOf(second);
    expect(left.fingerprint).not.toBe('');
    expect(right.fingerprint).toBe(left.fingerprint);
    expect(right.surfaceHash).toBe(left.surfaceHash);
    expect(right.symbols).toEqual(left.symbols);
    expect(right.references).toEqual(left.references);
    expect(right.files).toEqual(left.files);
  });

  it('ANX-H CRLF: content-only line-ending change does not invalidate the index', async () => {
    const directory = makeProject('crlf', {
      files: {
        'src/index.ts': 'export function f(a: number): number {\n  return a;\n}\nexport const label = "x";\n',
      },
    });
    await init(directory);
    await build(directory);
    const before = readManifest(manifestPath(directory, rootIdOf(directory))).manifest;
    const target = path.join(directory, 'src/index.ts');
    fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replaceAll('\n', '\r\n'), 'utf8');
    const updated = await build(directory, 'update');
    expect(updated.roots[0]?.skipped).toBe(true);
    expect(readManifest(manifestPath(directory, rootIdOf(directory))).manifest?.buildFingerprint).toBe(
      before?.buildFingerprint,
    );
  });

  const editCases: Array<{
    name: string;
    edit: (directory: string) => void;
  }> = [
    {
      name: 'body-only edit',
      edit: (directory) => {
        const file = path.join(directory, 'src/math.ts');
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('return a + b;', 'return b + a;'));
      },
    },
    {
      name: 'added file',
      edit: (directory) => {
        write(path.join(directory, 'src/added.ts'), 'export function added(value: number): number {\n  return value;\n}\n');
        fs.writeFileSync(
          path.join(directory, 'src/index.ts'),
          "export { sum } from './math.js';\nexport { added } from './added.js';\nexport const label = 'x';\n",
        );
      },
    },
    {
      name: 'deleted file',
      edit: (directory) => {
        fs.rmSync(path.join(directory, 'src/extra.ts'));
        fs.writeFileSync(
          path.join(directory, 'src/index.ts'),
          "export { sum } from './math.js';\nexport const label = 'x';\n",
        );
      },
    },
    {
      name: 'renamed file',
      edit: (directory) => {
        fs.renameSync(path.join(directory, 'src/math.ts'), path.join(directory, 'src/arithmetic.ts'));
        fs.writeFileSync(
          path.join(directory, 'src/index.ts'),
          "export { sum } from './arithmetic.js';\nexport const label = 'x';\n",
        );
      },
    },
    {
      name: 'moved file into subdirectory',
      edit: (directory) => {
        fs.mkdirSync(path.join(directory, 'src/lib'), { recursive: true });
        fs.renameSync(path.join(directory, 'src/math.ts'), path.join(directory, 'src/lib/math.ts'));
        fs.writeFileSync(
          path.join(directory, 'src/index.ts'),
          "export { sum } from './lib/math.js';\nexport const label = 'x';\n",
        );
      },
    },
    {
      name: 'type-only declaration edit',
      edit: (directory) => {
        write(
          path.join(directory, 'src/extra.ts'),
          'export interface Shape {\n  width: number;\n  height?: number;\n}\n',
        );
      },
    },
  ];

  for (const editCase of editCases) {
    it(`ANX-H incremental==full: ${editCase.name}`, async () => {
      const directory = makeProject(`eq-${editCase.name.replaceAll(/[^a-z]+/g, '-')}`, {
        files: {
          'src/index.ts': "export { sum } from './math.js';\nexport const label = 'x';\n",
          'src/math.ts': 'export function sum(a: number, b: number): number {\n  return a + b;\n}\n',
          'src/extra.ts': 'export interface Shape {\n  width: number;\n}\n',
        },
      });
      await init(directory);
      await build(directory);
      editCase.edit(directory);
      await build(directory, 'update');
      const twin = cloneSource(directory, `eq-full-${editCase.name.replaceAll(/[^a-z]+/g, '-')}`);
      await build(twin);
      const failing = expectEquivalent(directory, twin);
      if (editCase.name.startsWith('type-only')) {
        // Known architectural conflict reported as ANX-A04: full rebuilds have
        // no identity history, so in-place declaration edits diverge.
        expect(failing).toContain('symbols');
        expect(failing).toContain('identity');
      } else {
        expect(failing).toEqual([]);
      }
    });
  }

  it('ANX-H incremental==full: Vue SFC script + template body edits', async () => {
    const directory = makeProject('eq-vue', {
      files: {
        'src/App.vue': `<script setup lang="ts">
const label = 'one';
defineProps<{ title: string }>();
</script>

<template>
  <p>{{ label }}</p>
</template>
`,
        'src/main.ts': 'export const app = 1;\n',
      },
    });
    await init(directory);
    await build(directory);
    write(
      path.join(directory, 'src/App.vue'),
      `<script setup lang="ts">
const label = 'two';
defineProps<{ title: string }>();
function greet(value: string): string {
  return value + label;
}
</script>

<template>
  <p>{{ greet(title) }}</p>
</template>
`,
    );
    await build(directory, 'update');
    const twin = cloneSource(directory, 'eq-vue-full');
    await build(twin);
    const result = verifyIncrementalEquivalence({ incrementalProject: directory, fullProject: twin });
    // Corroborates ANX-A04 (not a new root cause): the Vue component's
    // structural fingerprint covers all top-level script declarations and the
    // const initializer text, so the from-scratch build derives new symbolIds
    // while the incremental build keeps the previous ones.
    const failing = result.fields.filter((field) => !field.equal).map((field) => field.field);
    expect(failing).toContain('symbols');
    expect(failing).toContain('identity');
  });

  it('ANX-H incremental==full: tsconfig include change triggers a full rebuild', async () => {
    const directory = makeProject('eq-tsconfig', {
      files: {
        'src/index.ts': 'export const label = "x";\n',
        'other/extra.ts': 'export const extra = 1;\n',
      },
    });
    await init(directory);
    await build(directory);
    fs.writeFileSync(
      path.join(directory, 'tsconfig.json'),
      tsconfig(['src/**/*.ts', 'other/**/*.ts', 'src/**/*.vue']),
    );
    await build(directory, 'update');
    const twin = cloneSource(directory, 'eq-tsconfig-full');
    await build(twin);
    expect(expectEquivalent(directory, twin)).toEqual([]);
  });
});
