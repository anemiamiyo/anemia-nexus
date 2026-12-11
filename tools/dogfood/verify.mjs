#!/usr/bin/env node
/**
 * Dogfood gate (docs/24 §24.5): index `fixtures/local/anemia-ui` and assert the
 * release-blocking behaviours that unit fixtures cannot reproduce:
 *
 *   1. `exports` -> dist/ resolves to the indexed `src/` source automatically
 *      (>= 200 Surface entries, `package-exports` evidence), and an explicit
 *      `surface.entries` still gives the same public surface.
 *   2. Vue `<script>` dependencies under a nested root resolve (no not-found).
 *   3. A component library root reports sibling-root consumers as a blind spot and
 *      raises the impact risk above Low (docs/10 §10.1).
 *   4. Same-name symbols across roots are labelled as distinct identities.
 *
 * Usage: node tools/dogfood/verify.mjs [--keep]
 * Exit codes: 0 pass, 1 failed assertion, 2 setup error.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  analyzeImpact,
  buildWorkspace,
  loadConfig,
  queryReferences,
} from '../../packages/core/dist/index.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SOURCE = path.join(REPO_ROOT, 'fixtures', 'local', 'anemia-ui');
const TARGET = path.join(REPO_ROOT, '.nexus', 'test-tmp', 'dogfood-verify');
const keep = process.argv.includes('--keep');

const checks = [];
function check(name, condition, detail) {
  checks.push({ name, ok: Boolean(condition), detail });
  const mark = condition ? 'PASS' : 'FAIL';
  process.stdout.write(`${mark} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function surface(file) {
  return readJson(file);
}

/**
 * ANX-G11: `fixtures/local/anemia-ui` is a gitignored real project, so the
 * dogfood gate failed on a clean clone. When it is absent we generate a small
 * synthetic workspace with the same invariants (a nested component-library
 * root with 200+ public entries, a Vue `<script>` dependency and a sibling
 * consumer root), so the gate stays reproducible without committing 17 MB.
 */
function writeSyntheticFixture(target) {
  const write = (relative, content) => {
    const file = path.join(target, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content, 'utf8');
  };
  const json = (value) => `${JSON.stringify(value, null, 2)}\n`;
  write(
    'package.json',
    json({
      name: 'anemia-ui-workspace',
      version: '1.0.0',
      private: true,
      type: 'module',
      workspaces: ['packages/*', 'apps/*'],
    }),
  );
  write(
    'tsconfig.json',
    json({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
      },
      include: [],
    }),
  );
  write(
    '.nexus/nexus.config.json',
    json({
      configVersion: 1,
      defaults: {
        ignore: {
          dirs: [],
          files: [],
          globs: [],
          include: [],
          modes: ['build', 'update', 'watch'],
          pruneWatcher: true,
        },
        budgets: { maxTokens: 8000, maxFiles: 200 },
        resources: { concurrency: 'auto' },
        output: { format: 'auto', color: 'auto', width: 120, pager: 'auto' },
      },
      workspaces: {
        mode: 'prompt',
        roots: ['anemia-ui', 'anemia-ui-docs'],
        exclude: [],
        followTsReferences: false,
      },
      roots: {},
      style: { aliases: {}, extensions: ['.css'], html: false },
      architecture: { modules: [] },
      surface: { entries: [], manual: [], baselinePath: 'nexus.baseline.json' },
      vue: { typeResolver: null },
      experimental: { fileFastPath: false },
      commands: { allow: [] },
    }),
  );
  write(
    'packages/ui/package.json',
    json({
      name: 'anemia-ui',
      version: '1.0.0',
      private: true,
      type: 'module',
      exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    }),
  );
  write(
    'packages/ui/tsconfig.json',
    json({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
      },
      include: ['src'],
    }),
  );
  const generated = [];
  for (let index = 0; index < 210; index += 1) {
    generated.push(`export const component${String(index).padStart(3, '0')} = ${index};`);
  }
  write('packages/ui/src/generated.ts', `${generated.join('\n')}\n`);
  write(
    'packages/ui/src/helper.ts',
    'export function helper(value: string): string {\n  return `[${value}]`;\n}\n',
  );
  write(
    'packages/ui/src/mbutton.ts',
    "export const MButton = { name: 'MButton', kind: 'button' } as const;\n",
  );
  write(
    'packages/ui/src/index.ts',
    "export * from './generated';\nexport { MButton } from './mbutton';\nexport { helper } from './helper';\n",
  );
  write(
    'packages/ui/src/components/button/Button.vue',
    '<script setup lang="ts">\nimport { helper } from \'../../helper\';\nconst label = helper(\'button\');\n</script>\n\n<template>\n  <button class="button">{{ label }}</button>\n</template>\n',
  );
  write(
    'apps/docs/package.json',
    json({ name: 'anemia-ui-docs', version: '1.0.0', private: true, type: 'module' }),
  );
  write(
    'apps/docs/tsconfig.json',
    json({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
        strict: true,
        skipLibCheck: true,
      },
      include: ['src'],
    }),
  );
  write('apps/docs/src/mbutton.ts', "export function MButton(): string {\n  return 'docs';\n}\n");
  write(
    'apps/docs/src/index.ts',
    "import { MButton as MButtonView } from 'anemia-ui';\nexport { MButton } from './mbutton';\nexport const demo = MButtonView;\n",
  );
}

async function main() {
  const forceSynthetic = process.argv.includes('--synthetic');
  const localFixture =
    !forceSynthetic && fs.existsSync(path.join(SOURCE, '.nexus', 'nexus.config.json'));
  fs.rmSync(TARGET, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(TARGET), { recursive: true });
  if (localFixture) {
    fs.cpSync(SOURCE, TARGET, {
      recursive: true,
      dereference: true,
      filter: (source) => {
        const segments = path.relative(SOURCE, source).split(path.sep);
        if (segments.includes('node_modules')) return false;
        if (segments[0] === '.nexus' && (segments[1] === 'roots' || segments[1] === 'cache')) {
          return false;
        }
        return true;
      },
    });
  } else {
    process.stdout.write(
      'NOTE local dogfood fixture absent; generating the synthetic equivalent (ANX-G11)' + '\n',
    );
    writeSyntheticFixture(TARGET);
  }

  const configPath = path.join(TARGET, '.nexus', 'nexus.config.json');
  const config = readJson(configPath);

  // Build once with the shipped configuration: `package.json` exports point at
  // `dist/`, so recovery must come from the `dist/` -> `src/` mirror, not from
  // an explicit `surface.entries` override.
  const auto = await loadConfig({ projectRoot: TARGET });
  const autoBuild = await buildWorkspace({ projectRoot: TARGET, loadedConfig: auto });
  check(
    'build succeeds with build-output exports',
    autoBuild.failedRoots.length === 0,
    `failed=${autoBuild.failedRoots.join(',')}`,
  );
  const autoSurface = surface(path.join(TARGET, '.nexus', 'roots', 'anemia-ui', 'surface.json'));
  check(
    'build-output exports resolve to indexed source without configuration',
    autoSurface.entries.length >= 200,
    `entries=${autoSurface.entries.length}`,
  );
  check(
    'build-output mirror is recorded in surface warnings',
    autoSurface.warnings.some((warning) => warning.includes('resolved from indexed source')),
    `sample=${autoSurface.warnings[0] ?? '-'}`,
  );

  config.roots = { 'anemia-ui': { surface: { entries: ['src/index.ts'] } } };
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const first = await loadConfig({ projectRoot: TARGET });
  const build = await buildWorkspace({ projectRoot: TARGET, loadedConfig: first });
  check('build succeeds', build.failedRoots.length === 0, `failed=${build.failedRoots.join(',')}`);

  const libSurface = surface(path.join(TARGET, '.nexus', 'roots', 'anemia-ui', 'surface.json'));
  check(
    'Surface recovers with surface.entries',
    libSurface.entries.length >= 200,
    `entries=${libSurface.entries.length}`,
  );
  check(
    'every public entry carries an evidence source',
    libSurface.entries.every((entry) => entry.primaryEvidenceSource !== 'none'),
    `sample=${libSurface.entries[0]?.primaryEvidenceSource ?? '-'}`,
  );
  check(
    'empty-Surface guidance is gone after configuration',
    !libSurface.warnings.some((warning) => warning.startsWith('API Surface is empty')),
  );

  const db = new DatabaseSync(path.join(TARGET, '.nexus', 'roots', 'anemia-ui', 'index.db'), {
    readOnly: true,
  });
  const vueScript = db
    .prepare(
      "select confidence, count(*) as count from dependencies where analysis_engine = 'vue-script' group by confidence",
    )
    .all()
    .reduce((total, row) => ({ ...total, [row.confidence]: Number(row.count) }), {});
  db.close();
  check(
    'Vue <script> dependencies resolve under a nested root',
    (vueScript.typed ?? 0) > 0 && (vueScript.unresolved ?? 0) === 0,
    `typed=${vueScript.typed ?? 0} unresolved=${vueScript.unresolved ?? 0}`,
  );

  const impact = await analyzeImpact({
    projectRoot: TARGET,
    cwd: TARGET,
    rootId: 'anemia-ui',
    target: 'packages/ui/src/components/button/Button.vue',
  });
  const report = impact.reports[0];
  check(
    'impact risk is raised above Low for a consumed library component',
    report !== undefined && report.risk.level !== 'Low',
    `level=${report?.risk.level ?? '-'}`,
  );
  const consumerBlindSpot = report?.blindSpots.find(
    (spot) => spot.missReason === 'package-boundary-consumer',
  );
  check(
    'sibling-root consumers are reported as a blind spot',
    consumerBlindSpot !== undefined && consumerBlindSpot.affectedFiles > 0,
    `files=${consumerBlindSpot?.affectedFiles ?? 0}`,
  );

  const refs = await queryReferences(
    { projectRoot: TARGET, cwd: TARGET, roots: 'all' },
    'MButton',
    true,
  );
  check(
    'same-name symbols across roots are labelled as distinct identities',
    refs.envelope.notes.some((note) => note.includes('distinct Symbol identities')),
  );

  const failed = checks.filter((entry) => !entry.ok);
  if (!keep) fs.rmSync(TARGET, { recursive: true, force: true });
  if (failed.length > 0) {
    process.stderr.write(`\n${failed.length} dogfood check(s) failed\n`);
    process.exit(1);
  }
  process.stdout.write(`\nall ${checks.length} dogfood checks passed\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(2);
});
