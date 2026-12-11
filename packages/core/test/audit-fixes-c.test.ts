/**
 * Round-2 regression tests for Agent C storage/recovery P1 fixes.
 *
 *   ANX-C02 FIXED — `openReadStore` pins a committed snapshot with `BEGIN`, so a
 *     concurrent build/prune can neither empty the reader nor block writers.
 *   ANX-C01 FIXED — discarding a pending build reconciles `symbol_id_history`
 *     with the surviving committed build in both discard paths
 *     (`recoverPending` in store/commit.ts, `recoverRoot` in store/recovery.ts).
 *   ANX-C03 FIXED — `ensureSchema` checks `schema_version` before any DDL, so a
 *     mismatched DB is rejected with E06 without partial migration.
 *
 * All fixtures live under `os.tmpdir()` and are removed afterwards.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildWorkspace, loadConfig, runInit } from 'anemia-core';

import { recoverPending } from '../src/store/commit.js';
import {
  ensureSchema,
  latestCommittedBuild,
  openDatabase,
  pendingBuilds,
} from '../src/store/db.js';
import { databasePath, manifestPath, readManifest } from '../src/store/manifest.js';
import { countSymbols, openReadStore, readSymbolsForFile } from '../src/store/read.js';
import { recoverWorkspace } from '../src/store/recovery.js';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const CRASH_CHILD = path.join(REPO_ROOT, 'packages', 'core', 'test', 'crash-child.ts');
const TSX_LOADER = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const MAIN_FILE = 'src/index.ts';
const UTIL_FILE = 'src/util.ts';
const BASELINE_UTIL = `export function label(id: string): string {
  return \`label:\${id}\`;
}
`;

let auditRoot = '';
let baseline = '';
let rootId = '';

function writeSyntheticProject(directory: string): void {
  fs.mkdirSync(path.join(directory, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    `${JSON.stringify(
      { name: 'anx-fixc-project', version: '0.0.0', private: true, type: 'module' },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(directory, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: false,
          skipLibCheck: true,
          types: [],
        },
        include: ['src'],
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(directory, MAIN_FILE),
    `export function alpha(value: number): number {
  return value + 1;
}

export function beta(value: number): number {
  return alpha(value) * 2;
}
`,
    'utf8',
  );
  fs.writeFileSync(path.join(directory, UTIL_FILE), BASELINE_UTIL, 'utf8');
}

function copyBaseline(label: string): string {
  const destination = path.join(auditRoot, label);
  fs.cpSync(baseline, destination, { recursive: true });
  const rootsDir = path.join(destination, '.nexus', 'roots');
  if (fs.existsSync(rootsDir)) {
    for (const entry of fs.readdirSync(rootsDir)) {
      if (entry.endsWith('.lock')) {
        fs.rmSync(path.join(rootsDir, entry), { recursive: true, force: true });
      }
    }
  }
  return destination;
}

async function buildProject(project: string): Promise<void> {
  const loaded = await loadConfig({ projectRoot: project });
  const result = await buildWorkspace({ projectRoot: project, loadedConfig: loaded });
  expect(result.failedRoots).toEqual([]);
}

function crashBuild(project: string, point: string) {
  return new Promise<{ status: number | null; error?: Error }>((resolve) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, CRASH_CHILD], {
      cwd: project,
      env: { ...process.env, NEXUS_CRASH_AT: point },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    child.once('error', (error) => resolve({ status: null, error }));
    child.once('exit', (code) => resolve({ status: code }));
  });
}

function spawnBuild(project: string): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--import', TSX_LOADER, CRASH_CHILD], {
      cwd: project,
      env: { ...process.env, NEXUS_CRASH_AT: '' },
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
    });
    child.once('error', () => resolve(null));
    child.once('exit', (code) => resolve(code));
  });
}

function readSymbolIds(db: DatabaseSync, buildId: string): string[] {
  const rows = db
    .prepare('select symbol_id as id from symbols where build_id = ? order by symbol_id')
    .all(buildId) as Array<{ id?: unknown }>;
  return rows.map((row) => String(row.id ?? ''));
}

function readActiveHistoryIds(db: DatabaseSync): string[] {
  const rows = db
    .prepare(
      "select symbol_id as id from symbol_id_history where status = 'active' order by symbol_id",
    )
    .all() as Array<{ id?: unknown }>;
  return rows.map((row) => String(row.id ?? ''));
}

interface InvariantSnapshot {
  committedBuildId: string;
  committedIds: string[];
  activeIds: string[];
  labelId: string;
}

function assertHistoryMatchesCommitted(project: string): InvariantSnapshot {
  const db = openDatabase(databasePath(project, rootId), { readOnly: true });
  try {
    const committed = latestCommittedBuild(db);
    expect(committed).not.toBeNull();
    const committedBuildId = committed?.buildId ?? '';
    expect(committedBuildId).not.toBe('');
    const committedIds = readSymbolIds(db, committedBuildId);
    const activeIds = readActiveHistoryIds(db);
    // The core ANX-C01 invariant: active history == committed symbols.
    expect([...activeIds].sort()).toEqual([...committedIds].sort());
    const labelRow = db
      .prepare("select symbol_id as id from symbols where build_id = ? and name = 'label'")
      .get(committedBuildId) as { id?: unknown } | undefined;
    const addedRow = db
      .prepare(
        "select symbol_id as id from symbol_id_history where status = 'active' and symbol_id not in (select symbol_id from symbols where build_id = ?)",
      )
      .get(committedBuildId) as { id?: unknown } | undefined;
    expect(
      addedRow,
      'an active history row not backed by the committed build survived',
    ).toBeUndefined();
    return {
      committedBuildId,
      committedIds,
      activeIds,
      labelId: typeof labelRow?.id === 'string' ? labelRow.id : '',
    };
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  auditRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'anx-fixc-'));
  baseline = path.join(auditRoot, 'baseline');
  writeSyntheticProject(baseline);
  await runInit({
    projectRoot: baseline,
    roots: 'all',
    writeConfig: true,
    yes: true,
    nonInteractive: true,
    skipTypecheck: true,
  });
  const loaded = await loadConfig({ projectRoot: baseline });
  const build = await buildWorkspace({ projectRoot: baseline, loadedConfig: loaded });
  expect(build.failedRoots).toEqual([]);
  rootId = loaded.config?.workspaces.roots[0] ?? '';
  expect(rootId).not.toBe('');
}, 300_000);

afterAll(() => {
  if (auditRoot === '') return;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      fs.rmSync(auditRoot, { recursive: true, force: true });
      return;
    } catch (error) {
      const code =
        typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  fs.rmSync(auditRoot, { recursive: true, force: true });
});

describe('ANX-C02 openReadStore snapshot pinning', () => {
  it('keeps the reader snapshot complete while a child process prunes older builds', async () => {
    const project = copyBaseline('c02-snapshot');
    const dbPath = databasePath(project, rootId);
    const baselineManifest = readManifest(manifestPath(project, rootId)).manifest;
    expect(baselineManifest).not.toBeNull();
    const baselineBuildId = baselineManifest?.buildId ?? '';

    const store = openReadStore(dbPath);
    expect(store).not.toBeNull();
    if (store === null) return;
    try {
      expect(store.build.buildId).toBe(baselineBuildId);
      const symbolsBefore = readSymbolsForFile(store, MAIN_FILE).map((symbol) => symbol.symbolId);
      const countBefore = countSymbols(store);
      expect(symbolsBefore.length).toBeGreaterThan(0);
      expect(countBefore).toBeGreaterThan(0);

      // B2 in this process, then B3 in a *separate* process while the read
      // transaction is open. B3 triggers pruneBuilds(keep=2) which deletes B1.
      await buildProject(project);
      const childCode = await spawnBuild(project);
      expect(childCode).toBe(0);

      // The reader is still on B1 and its rows are all visible.
      expect(store.build.buildId).toBe(baselineBuildId);
      expect(readSymbolsForFile(store, MAIN_FILE).map((symbol) => symbol.symbolId)).toEqual(
        symbolsBefore,
      );
      expect(countSymbols(store)).toBe(countBefore);
      const stillStored = store.db
        .prepare('select count(*) as count from build_record where build_id = ?')
        .get(baselineBuildId) as { count?: unknown };
      expect(stillStored.count).toBe(1);

      // The writer did move on: a newly opened reader sees a newer committed build.
      const fresh = openReadStore(dbPath);
      expect(fresh).not.toBeNull();
      if (fresh !== null) {
        try {
          expect(fresh.build.buildId).not.toBe(baselineBuildId);
        } finally {
          fresh.db.close();
        }
      }
    } finally {
      // Closing must release the snapshot without error (callers use this form).
      store.db.close();
    }

    // After the reader closes, the DB is still fully usable/writable.
    expect(readManifest(manifestPath(project, rootId)).manifest).not.toBeNull();
  }, 300_000);

  it('returns null and leaves no transaction for a missing or schema-mismatched DB', () => {
    expect(openReadStore(path.join(auditRoot, 'does-not-exist', 'index.db'))).toBeNull();

    const directory = path.join(auditRoot, 'c02-mismatch');
    fs.mkdirSync(directory, { recursive: true });
    const dbPath = path.join(directory, 'index.db');
    const created = ensureSchema(dbPath);
    created.db.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("update meta set value = '3' where key = 'schema_version'").run();
    raw.close();
    expect(openReadStore(dbPath)).toBeNull();
    // A subsequent writable open still works (no dangling read transaction/lock).
    const db = openDatabase(dbPath);
    try {
      expect(latestCommittedBuild(db)).toBeNull();
    } finally {
      db.close();
    }
  });
});

describe('ANX-C01 pending-discard history reconciliation', () => {
  it('recoverRoot (store/recovery.ts) restores history to the committed symbol set', async () => {
    const project = copyBaseline('c01-recovery-path');
    const before = readManifest(manifestPath(project, rootId)).manifest;
    // Remove `label` (must be re-activated) and add a new export (must vanish).
    fs.writeFileSync(path.join(project, UTIL_FILE), 'export const auditAdded = 1;\n', 'utf8');

    const crash = await crashBuild(project, 'after-commit-before-flip');
    expect(crash.error).toBeUndefined();
    expect(crash.status ?? 1).not.toBe(0);

    const recovery = recoverWorkspace(project);
    const root = recovery.roots.find((entry) => entry.rootId === rootId);
    expect(root?.outcome).toBe('pending-discarded');
    expect(root?.readable).toBe(true);

    const snapshot = assertHistoryMatchesCommitted(project);
    expect(snapshot.committedBuildId).toBe(before?.buildId);
    expect(snapshot.labelId).not.toBe('');
    expect(snapshot.activeIds).toContain(snapshot.labelId);
  }, 300_000);

  it('recoverPending (store/commit.ts) reconciles history and is idempotent', async () => {
    const project = copyBaseline('c01-commit-path');
    const before = readManifest(manifestPath(project, rootId)).manifest;
    fs.writeFileSync(path.join(project, UTIL_FILE), 'export const auditAdded = 1;\n', 'utf8');
    const crash = await crashBuild(project, 'after-commit-before-flip');
    expect(crash.status ?? 1).not.toBe(0);

    const dbPath = databasePath(project, rootId);
    expect(recoverPending(dbPath)).toBe(1);
    const snapshot = assertHistoryMatchesCommitted(project);
    expect(snapshot.committedBuildId).toBe(before?.buildId);
    expect(snapshot.activeIds).toContain(snapshot.labelId);

    // Second recovery is a no-op and must not disturb the reconciled state.
    expect(recoverPending(dbPath)).toBe(0);
    const second = assertHistoryMatchesCommitted(project);
    expect(second.activeIds).toEqual(snapshot.activeIds);

    const db = openDatabase(dbPath, { readOnly: true });
    try {
      expect(pendingBuilds(db)).toEqual([]);
      expect(latestCommittedBuild(db)?.buildId).toBe(before?.buildId);
    } finally {
      db.close();
    }
  }, 300_000);

  it('does not delete history for a symbol that is active in committed and pending builds', async () => {
    // Only add a symbol: the committed symbols stay active, so the discard must
    // not retire or remove any of them (guards the `in committed set` condition).
    const project = copyBaseline('c01-add-only');
    fs.appendFileSync(path.join(project, UTIL_FILE), '\nexport const auditAdded = 1;\n', 'utf8');
    const crash = await crashBuild(project, 'after-commit-before-flip');
    expect(crash.status ?? 1).not.toBe(0);
    const recovery = recoverWorkspace(project);
    expect(recovery.roots[0]?.outcome).toBe('pending-discarded');
    assertHistoryMatchesCommitted(project);
  }, 300_000);
});

describe('ANX-C03 schema-version gate before DDL', () => {
  it('rejects a v3 DB with E06 without applying the current DDL', () => {
    const directory = path.join(auditRoot, 'c03-schema');
    fs.mkdirSync(directory, { recursive: true });
    const dbPath = path.join(directory, 'index.db');

    // Fresh/empty DB: the DDL still runs inside a transaction.
    const created = ensureSchema(dbPath);
    created.db.close();
    const present = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(
        present
          .prepare("select name from sqlite_master where type = 'table' and name = 'tests'")
          .get(),
      ).toBeDefined();
    } finally {
      present.close();
    }

    // Older version with the (newer-only) `tests` table missing.
    const raw = new DatabaseSync(dbPath);
    raw.exec('drop table tests');
    raw.prepare("update meta set value = '3' where key = 'schema_version'").run();
    raw.close();

    let code: unknown = null;
    try {
      const reopened = ensureSchema(dbPath);
      reopened.db.close();
    } catch (error) {
      code = (error as { code?: unknown }).code ?? null;
    }
    expect(code).toBe('E06');

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = verify
        .prepare("select name from sqlite_master where type = 'table' and name = 'tests'")
        .get();
      // docs/24 §24.2.3: no partial migration for a rejected DB.
      expect(row).toBeUndefined();
      const version = verify
        .prepare("select value from meta where key = 'schema_version'")
        .get() as { value?: unknown };
      expect(version.value).toBe('3');
    } finally {
      verify.close();
    }
  }, 60_000);
});
