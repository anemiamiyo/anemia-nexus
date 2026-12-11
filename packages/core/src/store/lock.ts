import fs from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';

import { nexusError } from '../errors.js';

const STALE_MS = 10 * 60 * 1000;
const LOCK_WAIT_MS = 30 * 1000;
/**
 * ANX-C06: owner metadata is written immediately after the lock directory is
 * created. An ownerless lock younger than this window may still be a live
 * holder; an older one is a crash leftover (the previous code could not
 * reclaim it for up to `STALE_MS`). This keeps crash recovery from blocking
 * for ten minutes while never stealing a lock inside the write window.
 */
const OWNER_WRITE_GRACE_MS = 5 * 1000;

interface LockOwner {
  pid: number;
  startedAt: string;
}

function lockDirectory(directory: string): string {
  return `${directory}.lock`;
}

function ownerPath(directory: string): string {
  return path.join(lockDirectory(directory), 'owner.json');
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
    return code === 'EPERM';
  }
}

/**
 * A SIGKILL'd build leaves the proper-lockfile directory behind. Its mtime
 * would keep it "fresh" for 10 minutes, which would make crash recovery fail
 * with E08. The owner pid file (written by us after acquiring the lock) lets
 * recovery distinguish a dead owner from a live one without reinventing the
 * lock: the directory is still created atomically by proper-lockfile, and a
 * live process is never touched.
 */
function readOwner(directory: string): LockOwner | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(ownerPath(directory), 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (typeof record.pid !== 'number' || !Number.isInteger(record.pid)) return null;
    return {
      pid: record.pid,
      startedAt: typeof record.startedAt === 'string' ? record.startedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * ANX-C06: write the owner file with a rename so a crash never leaves a
 * half-written owner next to a held lock. Failure to record the owner is
 * propagated (E22) instead of being swallowed: an anonymous held lock would
 * otherwise block other writers for up to `STALE_MS`.
 */
function writeOwnerAtomic(directory: string): void {
  const target = ownerPath(directory);
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(
    temporary,
    JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
    'utf8',
  );
  try {
    fs.renameSync(temporary, target);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // best effort
    }
    throw error;
  }
}

function removeOwner(directory: string): void {
  try {
    fs.rmSync(ownerPath(directory), { force: true });
  } catch {
    // best effort
  }
}

function clearDeadLock(directory: string): boolean {
  const lockPath = lockDirectory(directory);
  if (!fs.existsSync(lockPath)) return false;
  const owner = readOwner(directory);
  if (owner !== null) {
    if (processAlive(owner.pid)) return false;
  } else {
    // ANX-C06: no owner metadata. A live holder writes it within milliseconds of
    // acquiring the lock, so a lock older than the grace window is a crash
    // leftover even when the owner file is missing.
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(lockPath).mtimeMs;
    } catch {
      return false;
    }
    if (Number.isFinite(mtimeMs) && Date.now() - mtimeMs < OWNER_WRITE_GRACE_MS) {
      return false;
    }
  }
  try {
    fs.rmSync(lockPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

function errorCodeOf(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function lockHeldError(directory: string, cause: unknown): ReturnType<typeof nexusError> {
  return nexusError('E08', 'index lock is held by another process', {
    reason: cause instanceof Error ? cause.message : String(cause),
    file: directory,
    suggestion:
      'Wait for the other build to finish; a lock left by a dead process is cleared automatically.',
    evidence: { staleMs: STALE_MS },
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(ms, 0)));
}

/** Non-blocking signal that the lock belonged to another writer. */
class LockContention extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockContention';
  }
}

async function acquireLock(directory: string): Promise<() => Promise<void>> {
  let release: () => Promise<void>;
  try {
    release = await lockfile.lock(directory, {
      stale: STALE_MS,
      update: STALE_MS / 2,
      retries: 0,
      realpath: false,
    });
  } catch (error) {
    if (errorCodeOf(error) === 'ELOCKED') throw new LockContention(String(error));
    // Any other acquisition failure is reported as E08, matching the previous
    // behaviour for unusable lock directories.
    throw lockHeldError(directory, error);
  }
  try {
    writeOwnerAtomic(directory);
  } catch (error) {
    try {
      await release();
    } catch {
      // best effort
    }
    throw nexusError('E22', 'cannot record index lock owner metadata', {
      reason: error instanceof Error ? error.message : String(error),
      file: directory,
      suggestion: 'Check filesystem permissions or free space for the .nexus directory.',
    });
  }
  return release;
}

async function acquireWithRetry(directory: string, waitMs: number): Promise<() => Promise<void>> {
  const deadline = Date.now() + Math.max(waitMs, 0);
  for (;;) {
    // ANX-C06: retry under our own control so an ownerless crash leftover is
    // re-evaluated on every attempt instead of being hidden behind
    // proper-lockfile's fixed 10-minute stale window.
    clearDeadLock(directory);
    try {
      return await acquireLock(directory);
    } catch (error) {
      if (!(error instanceof LockContention)) throw error;
      if (Date.now() >= deadline) throw lockHeldError(directory, error);
      await delay(Math.min(1000, deadline - Date.now()));
    }
  }
}

/**
 * Per-root writer lock via proper-lockfile (docs/12-indexing.md 12.3.5).
 * Never a custom lock implementation. The lock directory itself must exist.
 */
export async function withRootLock<T>(
  directory: string,
  action: () => Promise<T>,
  waitMs = LOCK_WAIT_MS,
): Promise<T> {
  fs.mkdirSync(directory, { recursive: true });
  const release = await acquireWithRetry(directory, waitMs);
  try {
    return await action();
  } finally {
    // proper-lockfile removes the lock with rmdir(); remove our owner file
    // first so the directory can be removed.
    removeOwner(directory);
    try {
      await release();
    } catch {
      // Releasing a lock that was already removed must not mask the build result.
    }
  }
}

export interface RootLockLease {
  acquiredAt: string;
  release(): void;
}

/**
 * Synchronous, non-blocking lease used by startup recovery (ANX-C11). Recovery
 * writes the database and the derived manifest, so it is a writer and must not
 * run concurrently with a build on the same root. Recovery fails fast here:
 * the caller skips the root and retries on the next command instead of waiting
 * for the full build lock timeout.
 */
export function tryAcquireRootLockSync(directory: string): RootLockLease | null {
  fs.mkdirSync(directory, { recursive: true });
  clearDeadLock(directory);
  let releaseSync: () => void;
  try {
    releaseSync = lockfile.lockSync(directory, {
      stale: STALE_MS,
      realpath: false,
      retries: 0,
    });
  } catch (error) {
    if (errorCodeOf(error) === 'ELOCKED') return null;
    throw lockHeldError(directory, error);
  }
  try {
    writeOwnerAtomic(directory);
  } catch (error) {
    try {
      releaseSync();
    } catch {
      // best effort
    }
    throw nexusError('E22', 'cannot record index lock owner metadata', {
      reason: error instanceof Error ? error.message : String(error),
      file: directory,
      suggestion: 'Check filesystem permissions or free space for the .nexus directory.',
    });
  }
  return {
    acquiredAt: new Date().toISOString(),
    release: () => {
      removeOwner(directory);
      try {
        releaseSync();
      } catch {
        // best effort: the lock may already have been removed
      }
    },
  };
}

export const ROOT_LOCK_STALE_MS = STALE_MS;

/** Recovery helper: remove the lock only when its recorded owner is dead. */
export function clearDeadRootLock(directory: string): boolean {
  return clearDeadLock(directory);
}

/**
 * 14.1.1: refresh must report E08 instead of waiting when another live process
 * holds a root lock. This is a read-only pre-check; the authoritative
 * proper-lockfile acquisition still happens in withRootLock.
 */
export function findLiveRootLock(projectRoot: string): string | null {
  const rootsDir = path.join(projectRoot, '.nexus', 'roots');
  if (!fs.existsSync(rootsDir)) return null;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.endsWith('.lock')) continue;
    const rootId = entry.name.slice(0, -5);
    const owner = readOwner(path.join(rootsDir, rootId));
    if (owner !== null && processAlive(owner.pid)) return rootId;
  }
  return null;
}
