/**
 * Agent H — own finding ANX-H02 plus boundary / negative evidence:
 * project-root corner cases, special path names, symlink and out-of-root
 * refusals, abnormal git states.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWorkspace,
  loadConfig,
  querySearch,
  querySymbol,
  runInit,
  runPostflight,
} from 'anemia-core';

import { readTsconfig } from '../../../../packages/core/src/discovery/tsconfig.js';

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-edge-'));
const created: string[] = [];
const KEEP: string[] = [];

afterAll(() => {
  for (const dir of created) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  void KEEP;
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

function dir(label: string): string {
  const value = fs.mkdtempSync(path.join(SAND, `${label}-`));
  created.push(value);
  return value;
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

async function init(projectRoot: string): Promise<void> {
  await runInit({
    projectRoot,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
}

async function build(projectRoot: string): Promise<Awaited<ReturnType<typeof buildWorkspace>>> {
  const loaded = await loadConfig({ projectRoot });
  return buildWorkspace({ projectRoot, loadedConfig: loaded });
}

function git(projectRoot: string, args: readonly string[]): string {
  return execFileSync(
    'git',
    ['-C', projectRoot, '-c', 'user.email=audit@example.invalid', '-c', 'user.name=audit', ...args],
    { encoding: 'utf8', timeout: 60_000 },
  );
}

describe('H own finding ANX-H02: a Vue-only package is rejected as having no valid tsconfig', () => {
  it('ANX-H02: tsconfig that only includes .vue files yields E15 and a misleading reason', async () => {
    const projectRoot = dir('vue-only');
    write(
      path.join(projectRoot, 'package.json'),
      `${JSON.stringify({ name: 'h-vue-only', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(path.join(projectRoot, 'tsconfig.json'), tsconfig(['src/**/*.vue']));
    write(
      path.join(projectRoot, 'src/Widget.vue'),
      `<script setup lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <p>{{ title }}</p>
</template>
`,
    );

    // The tsconfig is syntactically valid and has no compiler-option error; TS
    // only reports TS18003 ("no inputs") because `.vue` is not a TS extension.
    const parsed = readTsconfig(projectRoot, 'tsconfig.json');
    expect(parsed.ok).toBe(false);
    expect(parsed.fileNames).toEqual([]);
    expect(parsed.errors.join(' ')).toContain('No inputs were found');

    const failure = await init(projectRoot).catch((error: unknown) => error as { code?: string; reason?: string; message?: string });
    expect((failure as { code?: string }).code).toBe('E15');
    expect(`${(failure as { reason?: string }).reason ?? ''} ${(failure as { message?: string }).message ?? ''}`).toContain(
      'valid tsconfig.json',
    );

    // Control: adding a .ts entry point (and matching it in `include`) makes
    // the same package indexable; the `.vue` file is indexed as an aux file.
    write(path.join(projectRoot, 'tsconfig.json'), tsconfig(['src/**/*.ts', 'src/**/*.vue']));
    write(path.join(projectRoot, 'src/main.ts'), 'export const app = 1;\n');
    await init(projectRoot);
    const built = await build(projectRoot);
    expect(built.roots.length).toBe(1);
    expect(built.roots[0]?.files).toBeGreaterThanOrEqual(2);
  });
});

describe('H own negative evidence: boundaries and special paths', () => {
  it('ANX-H NEG-1: a nested root cannot index a sibling root file; counters expose it', async () => {
    const projectRoot = dir('nested-outside');
    write(
      path.join(projectRoot, 'package.json'),
      `${JSON.stringify({ name: 'h-ws', private: true, version: '0.0.0', workspaces: ['packages/*'] })}\n`,
    );
    write(
      path.join(projectRoot, 'packages/ui/package.json'),
      `${JSON.stringify({ name: 'h-ui', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(
      path.join(projectRoot, 'packages/ui/tsconfig.json'),
      tsconfig(['src/**/*.ts', '../shared/**/*.ts']),
    );
    write(path.join(projectRoot, 'packages/ui/src/a.ts'), 'export const a = 1;\n');
    write(path.join(projectRoot, 'packages/shared/b.ts'), 'export const sharedB = 1;\n');
    await init(projectRoot);
    const built = await build(projectRoot);
    const root = built.roots[0];
    expect(root?.files).toBe(1);
    expect(root?.coverage.filesOutsideRoot).toBe(1);
    expect(root?.coverage.filesSkipped).toBe(1);
    const rootId = root?.rootId ?? '';
    await expect(
      querySymbol({ projectRoot, cwd: projectRoot, rootId }, 'sharedB', false),
    ).rejects.toMatchObject({ code: 'E05' });
  });

  it('ANX-H NEG-2: a junction to a directory outside the project is not indexed', async () => {
    const projectRoot = dir('junction');
    const outside = dir('junction-outside');
    write(path.join(outside, 'secret.ts'), 'export const OUTSIDE_SYMBOL = 1;\n');
    write(
      path.join(projectRoot, 'package.json'),
      `${JSON.stringify({ name: 'h-junction', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(path.join(projectRoot, 'tsconfig.json'), tsconfig(['src/**/*.ts']));
    write(path.join(projectRoot, 'src/a.ts'), 'export const a = 1;\n');
    let linked = true;
    try {
      fs.symlinkSync(outside, path.join(projectRoot, 'src', 'vendor'), 'junction');
    } catch {
      linked = false;
    }
    await init(projectRoot);
    const built = await build(projectRoot);
    expect(built.roots[0]?.files).toBe(1);
    const rootId = built.roots[0]?.rootId ?? '';
    await expect(
      querySymbol({ projectRoot, cwd: projectRoot, rootId }, 'OUTSIDE_SYMBOL', false),
    ).rejects.toMatchObject({ code: 'E05' });
    if (linked) {
      // The junction itself is skipped (not treated as a source directory).
      expect(fs.existsSync(path.join(projectRoot, 'src', 'vendor', 'secret.ts'))).toBe(true);
    }
  });

  it('ANX-H NEG-3: spaces, "#", "%", non-ASCII paths and identifiers are indexed and queryable', async () => {
    const projectRoot = dir('names');
    write(
      path.join(projectRoot, 'package.json'),
      `${JSON.stringify({ name: 'h-names', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(path.join(projectRoot, 'tsconfig.json'), tsconfig(['src/**/*.ts']));
    write(path.join(projectRoot, 'src/has space.ts'), 'export const spaceName = 1;\n');
    write(path.join(projectRoot, 'src/hash#tag.ts'), 'export const hashName = 2;\n');
    write(path.join(projectRoot, 'src/100%.ts'), 'export const percentName = 3;\n');
    write(path.join(projectRoot, 'src/中文.ts'), 'export const 中文符号 = 4;\n');
    write(path.join(projectRoot, 'src/dir with space/inner.ts'), 'export const innerName = 5;\n');
    await init(projectRoot);
    const built = await build(projectRoot);
    expect(built.roots[0]?.files).toBe(5);
    const rootId = built.roots[0]?.rootId ?? '';
    const expectations: Array<[string, string]> = [
      ['spaceName', 'src/has space.ts'],
      ['hashName', 'src/hash#tag.ts'],
      ['percentName', 'src/100%.ts'],
      ['中文符号', 'src/中文.ts'],
      ['innerName', 'src/dir with space/inner.ts'],
    ];
    for (const [name, expectedPath] of expectations) {
      const result = await querySymbol({ projectRoot, cwd: projectRoot, rootId }, name, false);
      expect(result.envelope.items[0]?.path).toBe(expectedPath);
    }
    const search = await querySearch({ projectRoot, cwd: projectRoot, rootId }, 'has space', {});
    expect(search.envelope.items.length).toBe(1);
  });

  it('ANX-H NEG-4: postflight refuses a repository with no commits (E00) and parses a staged rename', async () => {
    const projectRoot = dir('git-states');
    write(
      path.join(projectRoot, 'package.json'),
      `${JSON.stringify({ name: 'h-git', private: true, version: '0.0.0', type: 'module' })}\n`,
    );
    write(path.join(projectRoot, 'tsconfig.json'), tsconfig(['src/**/*.ts']));
    write(
      path.join(projectRoot, 'src/a.ts'),
      'export function alpha(value: number): number {\n  return value;\n}\n',
    );
    git(projectRoot, ['init', '-q', '-b', 'main']);
    await init(projectRoot);
    await build(projectRoot);
    await expect(
      runPostflight({ projectRoot, cwd: projectRoot, base: 'HEAD', failOn: 'breaking' }),
    ).rejects.toMatchObject({ code: 'E00' });

    git(projectRoot, ['add', '-A']);
    git(projectRoot, ['commit', '-q', '-m', 'baseline']);
    git(projectRoot, ['mv', 'src/a.ts', 'src/b.ts']);
    await build(projectRoot);
    const postflight = await runPostflight({
      projectRoot,
      cwd: projectRoot,
      base: 'HEAD',
      failOn: 'breaking',
    });
    const renamed = postflight.changed.files.filter((file) => file.path === 'src/b.ts');
    expect(renamed.length).toBe(1);
    expect(renamed[0]?.oldPath).toBe('src/a.ts');
    expect(renamed[0]?.status).toBe('R');
  });
});
