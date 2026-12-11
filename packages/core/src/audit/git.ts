import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { nexusError } from '../errors.js';

/**
 * Read-only Git access for postflight (docs/13-audit-and-ci.md 13.2/13.4).
 * Fixed argument lists, no shell, no destructive commands. A user-supplied
 * `--base` is validated as a git ref before it reaches git.
 */
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

/** HEAD commit for the manifest; auxiliary only, never a fingerprint input. */
export function headCommit(projectRoot: string): string | null {
  try {
    const value = execFileSync('git', ['-C', projectRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    }).trim();
    return value === '' ? null : value;
  } catch {
    return null;
  }
}

export type GitChangeStatus = 'A' | 'M' | 'D' | 'R';

export interface GitChange {
  status: GitChangeStatus;
  file: string;
  oldPath: string | null;
}

/** A git invocation that never started (missing binary, sandbox/EPERM). */
function gitSpawnFailure(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as { code?: unknown; syscall?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code : '';
  const syscall = typeof record.syscall === 'string' ? record.syscall : '';
  if (code !== '' && (syscall === '' || syscall.startsWith('spawn'))) return code;
  if (typeof record.message === 'string' && /spawn .*(EPERM|EACCES|ENOENT)/.test(record.message)) {
    return 'EPERM';
  }
  return null;
}

export function assertGitWorkTree(projectRoot: string): void {
  try {
    const value = execFileSync('git', ['-C', projectRoot, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    }).trim();
    if (value !== 'true') throw new Error('not a work tree');
  } catch (error) {
    const spawnFailure = gitSpawnFailure(error);
    if (spawnFailure !== null) {
      // An environment limit is not "this is not a git repository".
      throw nexusError('E22', 'postflight could not start git', {
        reason: `spawn git failed with ${spawnFailure}`,
        suggestion:
          'The environment blocked process creation (sandbox/ACL). Grant process-spawn permission or run postflight outside the sandbox; this is not a missing Git work tree.',
        evidence: { spawnError: spawnFailure },
      });
    }
    throw nexusError('E00', 'postflight requires a Git work tree', {
      reason: 'git rev-parse --is-inside-work-tree failed',
      suggestion:
        'Run postflight inside a Git repository, or pass a project that is tracked by Git.',
    });
  }
}

function isGitRef(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._/@{}~^-]*$/.test(value) && !value.includes('..');
}

export function resolveBase(projectRoot: string, base: string | null | undefined): string {
  const candidate = base === undefined || base === null || base === '' ? 'HEAD' : base;
  if (!isGitRef(candidate)) {
    throw nexusError('E00', 'invalid postflight base ref', {
      reason: `--base ${JSON.stringify(candidate)} is not a plain git ref`,
      suggestion: 'Use a commit, branch or tag, e.g. HEAD, HEAD~1, origin/main.',
    });
  }
  try {
    execFileSync('git', ['-C', projectRoot, 'rev-parse', '--verify', `${candidate}^{commit}`], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
  } catch {
    throw nexusError('E00', 'postflight base ref does not exist', {
      reason: `git rev-parse --verify ${candidate}^{commit} failed`,
      suggestion: 'Check the ref name or fetch the branch before running postflight.',
      evidence: { base: candidate },
    });
  }
  return candidate;
}

export function diffNameStatus(projectRoot: string, base: string): GitChange[] {
  let raw: string;
  try {
    raw = execFileSync(
      'git',
      [
        '-C',
        projectRoot,
        'diff',
        '--name-status',
        // `-z` keeps paths literal: without it git quotes non-ASCII paths
        // (e.g. "\346\214\211\351\222\256.ts"), so a real changed file would be
        // silently dropped from the audit (ANX-D05).
        '-z',
        '-M',
        '--no-ext-diff',
        '--no-textconv',
        base,
        '--',
      ],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
    );
  } catch (error) {
    throw nexusError('E00', 'postflight could not read the Git diff', {
      reason: error instanceof Error ? error.message : String(error),
      suggestion: 'Check that the base ref is valid and the repository is readable.',
    });
  }
  const changes: GitChange[] = [];
  // `-z` output: "<status>\0<path>\0" or, for renames/copies,
  // "<status>\0<oldPath>\0<newPath>\0". Paths are literal (never quoted).
  const fields = raw.split('\0');
  let index = 0;
  while (index < fields.length) {
    const status = fields[index] ?? '';
    index += 1;
    if (status === '') continue;
    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = fields[index];
      const file = fields[index + 1];
      index += 2;
      if (oldPath !== undefined && file !== undefined) {
        changes.push({ status: 'R', file, oldPath });
      }
      continue;
    }
    const file = fields[index];
    index += 1;
    const code = status.charAt(0);
    if (code !== 'A' && code !== 'M' && code !== 'D') continue;
    if (file === undefined) continue;
    changes.push({ status: code, file, oldPath: code === 'D' ? file : null });
  }
  return changes.sort(
    (left, right) =>
      left.file.localeCompare(right.file) ||
      (left.oldPath ?? '').localeCompare(right.oldPath ?? '') ||
      left.status.localeCompare(right.status),
  );
}

export interface LineRange {
  start: number;
  end: number;
}

/** New-side changed line ranges from `git diff -U0` (docs/13-audit-and-ci.md 13.2 #3). */
export function diffLineRanges(projectRoot: string, base: string, file: string): LineRange[] {
  let raw: string;
  try {
    raw = execFileSync(
      'git',
      [
        '-C',
        projectRoot,
        'diff',
        '--unified=0',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        base,
        '--',
        file,
      ],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
    );
  } catch {
    return [];
  }
  const ranges: LineRange[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (match === null) continue;
    const start = Number.parseInt(match[1] ?? '0', 10);
    const count = match[2] === undefined ? 1 : Number.parseInt(match[2], 10);
    if (count > 0) ranges.push({ start, end: start + count - 1 });
  }
  return ranges;
}

/**
 * Working-tree files that Git does not track yet. `git diff <base>` never
 * reports them, so a brand-new module would be invisible to postflight
 * (ANX-D11). `--exclude-standard` keeps `.gitignore` semantics intact.
 */
export function listUntrackedFiles(projectRoot: string): string[] {
  let raw: string;
  try {
    raw = execFileSync(
      'git',
      ['-C', projectRoot, 'ls-files', '--others', '--exclude-standard', '-z'],
      { encoding: 'utf8', timeout: 30_000, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
    );
  } catch (error) {
    throw nexusError('E00', 'postflight could not list untracked files', {
      reason: error instanceof Error ? error.message : String(error),
      suggestion:
        'Check that the repository is readable. Untracked files are part of the audit scope and must not be skipped silently.',
    });
  }
  return raw
    .split('\0')
    .filter((file) => file !== '')
    .sort((left, right) => left.localeCompare(right));
}

export function showFileAtRef(projectRoot: string, base: string, file: string): string | null {
  try {
    return execFileSync('git', ['-C', projectRoot, 'show', `${base}:${file}`], {
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
  } catch {
    return null;
  }
}

export function readWorkingFile(projectRoot: string, file: string): string | null {
  const absolute = path.resolve(projectRoot, file);
  const relative = path.relative(projectRoot, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return null;
  try {
    return fs.readFileSync(absolute, 'utf8');
  } catch {
    return null;
  }
}
