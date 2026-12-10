/**
 * Agent H — independent cross-validation of ANX-C01 / ANX-C02 (store, crash
 * recovery, reader snapshots).
 *
 * C01 uses a real child process killed at the documented crash injection point
 * (`packages/core/test/crash-child.ts` + NEXUS_CRASH_AT, the mechanism the
 * product itself ships for docs/17 F16). C02 keeps a live `ReadStore` open
 * while two further builds prune the build it points at.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { afterAll, describe, expect, it } from 'vitest';

import { buildWorkspace, loadConfig, runInit } from 'anemia-core';

import { recoverWorkspace } from '../../../../packages/core/src/store/recovery.js';
import { openDatabase } from '../../../../packages/core/src/store/db.js';
import { databasePath, manifestPath, readManifest } from '../../../../packages/core/src/store/manifest.js';
import {
  countSymbols,
  openReadStore,
  readAllSymbols,
  readSymbolsForFile,
} from '../../../../packages/core/src/store/read.js';

const SAND = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-audit-h-store-'));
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

function project(label: string, files: Record<string, string>): string {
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
  return project(label, {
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

async function build(directory: string): Promise<Awaited<ReturnType<typeof buildWorkspace>>> {
  const loaded = await loadConfig({ projectRoot: directory });
  return buildWorkspace({ projectRoot: directory, loadedConfig: loaded });
}

interface HistoryRow {
  symbolId: string;
  status: string;
  validFrom: string;
  validTo: string | null;
  successor: string | null;
  confidence: string;
}

function readHistory(dbFile: string): HistoryRow[] {
  const db = openDatabase(dbFile, { readOnly: true });
  try {
    const rows = db
      .prepare(
        'select symbol_id as symbolId, status, valid_from_build as validFrom, valid_to_build as validTo, successor_id as successor, confidence from symbol_id_history order by symbol_id',
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      symbolId: String(row.symbolId),
      status: String(row.status),
      validFrom: String(row.validFrom),
      validTo: row.validTo === null ? null : String(row.validTo),
      successor: row.successor === null ? null : String(row.successor),
      confidence: String(row.confidence),
    }));
  } finally {
    db.close();
  }
}

function symbolsOfBuild(dbFile: string, buildId: string): Array<{ id: string; name: string }> {
  const db = openDatabase(dbFile, { readOnly: true });
  try {
    const rows = db
      .prepare('select symbol_id as id, name from symbols where build_id = ? order by symbol_id')
      .all(buildId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({ id: String(row.id), name: String(row.name) }));
  } finally {
    db.close();
  }
}

describe('H cross-validation: ANX-C (store / recovery)', () => {
  it('XVAL-C01: SIGKILL at after-commit-before-flip leaves discarded-build history rows behind', async () => {
    const directory = simpleProject('c01', {
      'src/api.ts':
        'export function alpha(): number {\n  return 1;\n}\nexport function beta(): number {\n  return 2;\n}\n',
      'src/consumer.ts': "import { alpha } from './api.js';\nexport const value = alpha();\n",
    });
    await init(directory);
    const baseline = await build(directory);
    const rootId = baseline.roots[0]?.rootId ?? '';
    const dbFile = databasePath(directory, rootId);
    const manifestBefore = readManifest(manifestPath(directory, rootId)).manifest;
    expect(manifestBefore).not.toBeNull();
    const committed = symbolsOfBuild(dbFile, manifestBefore!.buildId);
    const baselineNames = committed.map((entry) => entry.name).sort();
    expect(baselineNames).toContain('beta');

    // Pending build: remove `beta`, add `gamma`.
    fs.writeFileSync(
      path.join(directory, 'src', 'api.ts'),
      'export function alpha(): number {\n  return 1;\n}\nexport function gamma(): number {\n  return 3;\n}\n',
      'utf8',
    );

    const child = spawnSync(
      process.execPath,
      [
        '--import',
        `file:///${path
          .join(REPO_ROOT, 'node_modules/tsx/dist/loader.mjs')
          .replaceAll(String.fromCharCode(92), '/')}`,
        path.join(REPO_ROOT, 'packages/core/test/crash-child.ts'),
      ],
      {
        cwd: directory,
        env: { ...process.env, NEXUS_CRASH_AT: 'after-commit-before-flip' },
        encoding: 'utf8',
        timeout: 120_000,
      },
    );
    // Windows emulates SIGKILL as an unconditional termination with exit code 1
    // and no signal marker; the crash point itself is proven by the pending
    // build record that the killed process left behind after COMMIT.
    expect(child.status).not.toBe(0);
    const crashDb = openDatabase(dbFile, { readOnly: true });
    try {
      const pending = crashDb
        .prepare("select count(*) as count from build_record where status = 'pending'")
        .get() as { count?: unknown };
      expect(pending.count).toBe(1);
    } finally {
      crashDb.close();
    }

    // Startup recovery must discard the pending build (docs/12 12.3.3).
    const recovery = recoverWorkspace(directory);
    expect(recovery.roots.length).toBeGreaterThan(0);
    const afterRecovery = readManifest(manifestPath(directory, rootId)).manifest;
    expect(afterRecovery?.buildId).toBe(manifestBefore!.buildId);
    const remaining = symbolsOfBuild(dbFile, afterRecovery!.buildId);
    const remainingNames = remaining.map((entry) => entry.name).sort();
    // The authoritative committed build is untouched.
    expect(remainingNames).toEqual(baselineNames);

    const history = readHistory(dbFile);
    const committedIds = new Set(remaining.map((entry) => entry.id));
    const activeIds = history.filter((row) => row.status === 'active').map((row) => row.symbolId);
    const beta = committed.find((entry) => entry.name === 'beta');
    expect(beta).toBeDefined();
    // Observed (defect): `beta` is still in the authoritative committed index,
    // yet the discarded pending build retired its history row.
    expect(history.find((row) => row.symbolId === beta!.id)?.status).toBe('retired');
    // Observed (defect): symbols that only ever existed in the discarded build
    // remain `active` in symbol_id_history.
    expect(activeIds.some((id) => !committedIds.has(id))).toBe(true);
    expect(new Set(activeIds)).not.toEqual(committedIds);
  });

  it('XVAL-C02: a live ReadStore silently loses rows when two later builds prune its build', async () => {
    const directory = simpleProject('c02', {
      'src/api.ts': 'export function alpha(): number {\n  return 1;\n}\nexport const label = "a";\n',
    });
    await init(directory);
    const first = await build(directory);
    const rootId = first.roots[0]?.rootId ?? '';
    const dbFile = databasePath(directory, rootId);

    const store = openReadStore(dbFile);
    expect(store).not.toBeNull();
    const buildAtOpen = store!.build.buildId;
    expect(countSymbols(store!)).toBeGreaterThan(0);
    expect(readSymbolsForFile(store!, 'src/api.ts').length).toBeGreaterThan(0);

    // Two more commits: `pruneBuilds(keep = 2)` deletes the build above.
    for (const suffix of ['b', 'c'] as const) {
      fs.writeFileSync(
        path.join(directory, 'src', 'api.ts'),
        `export function alpha(): number {\n  return 1;\n}\nexport const label = "${suffix}";\n`,
      );
      await build(directory);
    }

    // Observed (defect): the reader still advertises the pruned build but the
    // rows are gone, so a multi-statement query silently returns 0/partial.
    expect(store!.build.buildId).toBe(buildAtOpen);
    expect(readSymbolsForFile(store!, 'src/api.ts')).toEqual([]);
    expect(countSymbols(store!)).toBe(0);
    expect(readAllSymbols(store!)).toEqual([]);

    const db = openDatabase(dbFile, { readOnly: true });
    try {
      const row = db
        .prepare('select count(*) as count from build_record where build_id = ?')
        .get(buildAtOpen) as { count?: unknown };
      expect(row.count).toBe(0);
    } finally {
      db.close();
    }
    store!.db.close();
  });
});
