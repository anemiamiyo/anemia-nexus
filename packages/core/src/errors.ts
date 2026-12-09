/**
 * Error codes E00–E24 are a stable contract (docs/16-nfr-and-errors.md 16.3).
 * Only the code decides failure type; natural-language text is never parsed.
 */
export type ErrorCode =
  | 'E00'
  | 'E01'
  | 'E02'
  | 'E03'
  | 'E04'
  | 'E05'
  | 'E06'
  | 'E07'
  | 'E08'
  | 'E09'
  | 'E10'
  | 'E11'
  | 'E12'
  | 'E13'
  | 'E14'
  | 'E15'
  | 'E16'
  | 'E17'
  | 'E18'
  | 'E19'
  | 'E20'
  | 'E21'
  | 'E22'
  | 'E23'
  | 'E24';

export type ErrorCategory =
  | 'param'
  | 'index'
  | 'config'
  | 'db'
  | 'resource'
  | 'permission'
  | 'analyzer'
  | 'env'
  | 'identity'
  | 'internal'
  | 'unsupported';

export type Severity = 'error' | 'warning';

export const ERROR_META: Readonly<Record<ErrorCode, { category: ErrorCategory }>> = {
  E00: { category: 'param' },
  E01: { category: 'index' },
  E02: { category: 'index' },
  E03: { category: 'config' },
  E04: { category: 'index' },
  E05: { category: 'index' },
  E06: { category: 'db' },
  E07: { category: 'db' },
  E08: { category: 'resource' },
  E09: { category: 'permission' },
  E10: { category: 'resource' },
  E11: { category: 'analyzer' },
  E12: { category: 'permission' },
  E13: { category: 'index' },
  E14: { category: 'env' },
  E15: { category: 'config' },
  E16: { category: 'config' },
  E17: { category: 'config' },
  E18: { category: 'permission' },
  E19: { category: 'db' },
  E20: { category: 'resource' },
  E21: { category: 'identity' },
  E22: { category: 'permission' },
  E23: { category: 'internal' },
  E24: { category: 'unsupported' },
};

export interface NexusErrorOptions {
  reason?: string;
  file?: string | null;
  suggestion?: string;
  evidence?: Record<string, unknown>;
  severity?: Severity;
  cause?: unknown;
}

export class NexusError extends Error {
  readonly code: ErrorCode;
  readonly category: ErrorCategory;
  readonly reason: string;
  readonly file: string | null;
  readonly suggestion: string;
  readonly evidence: Record<string, unknown>;
  readonly severity: Severity;

  constructor(code: ErrorCode, message: string, options: NexusErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'NexusError';
    this.code = code;
    this.category = ERROR_META[code].category;
    this.reason = options.reason ?? message;
    this.file = options.file ?? null;
    this.suggestion = options.suggestion ?? '';
    this.evidence = options.evidence ?? {};
    this.severity = options.severity ?? 'error';
  }
}

export function nexusError(
  code: ErrorCode,
  message: string,
  options: NexusErrorOptions = {},
): NexusError {
  return new NexusError(code, message, options);
}

export function isNexusError(value: unknown): value is NexusError {
  return value instanceof NexusError;
}

const SPAWN_CODES = new Set(['EPERM', 'EACCES', 'ENOENT', 'ENOEXEC', 'UNKNOWN']);

function spawnFailureOf(error: unknown): { code: string; command: string | null } | null {
  if (typeof error !== 'object' || error === null) return null;
  const record = error as { code?: unknown; syscall?: unknown; path?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code : '';
  const syscall = typeof record.syscall === 'string' ? record.syscall : '';
  if (syscall.startsWith('spawn') || (code !== '' && SPAWN_CODES.has(code) && syscall === '')) {
    const command = typeof record.path === 'string' ? record.path : null;
    return { code: code === '' ? 'unknown' : code, command };
  }
  if (typeof record.message === 'string' && /spawn .*(EPERM|EACCES|ENOENT)/.test(record.message)) {
    return { code: 'EPERM', command: null };
  }
  return null;
}

export function mapUnknownError(error: unknown): NexusError {
  if (isNexusError(error)) return error;
  const spawn = spawnFailureOf(error);
  if (spawn !== null) {
    return new NexusError('E22', 'required child process could not be started', {
      reason:
        spawn.command === null
          ? `child process creation was blocked (${spawn.code})`
          : `spawn ${spawn.command} failed with ${spawn.code}`,
      suggestion:
        'nexus starts `scip-typescript`, `git` and `tsc` as child processes for build/postflight. The environment blocked process creation (sandbox/ACL/EPERM); grant process-spawn permission or run the command outside the sandbox. This is an environment limit, not an index defect.',
      evidence: { spawnError: spawn.code, command: spawn.command },
      cause: error,
    });
  }
  if (error instanceof Error) {
    return new NexusError('E23', 'internal error', {
      reason: error.message,
      suggestion: 'Include the build fingerprint and reproduction steps in the report.',
      cause: error,
    });
  }
  return new NexusError('E23', 'internal error', {
    reason: String(error),
    suggestion: 'Include the build fingerprint and reproduction steps in the report.',
  });
}
