import fs from 'node:fs';
import path from 'node:path';

import { nexusError } from 'anemia-core';

export type OutputFormat = 'pretty' | 'lines' | 'json' | 'markdown';

export interface RawGlobalOptions {
  format?: string;
  color?: string | boolean;
  width?: string | number;
  pager?: string;
  compact?: boolean;
  verbose?: boolean;
  quiet?: boolean;
  explain?: boolean;
  noTruncate?: boolean;
  /** Commander stores `--no-truncate` as `truncate: false`. */
  truncate?: boolean;
  budgetHint?: string | number;
  cursor?: string;
  outputFile?: string;
  root?: string;
  roots?: string;
  yes?: boolean;
  nonInteractive?: boolean;
  trustConfig?: boolean;
}

export interface CliContext {
  projectRoot: string;
  cwd: string;
  isTTY: boolean;
  format: OutputFormat;
  color: boolean;
  width: number;
  /** True when `--width` was given explicitly (enables pretty folding). */
  widthExplicit: boolean;
  pager: 'auto' | 'off';
  compact: boolean;
  verbose: boolean;
  quiet: boolean;
  explain: boolean;
  noTruncate: boolean;
  budgetHint: number | null;
  cursor: string | null;
  outputFile: string | null;
  root: string | null;
  roots: string | null;
  yes: boolean;
  nonInteractive: boolean;
  trustConfig: boolean;
}

const FORMATS: readonly OutputFormat[] = ['pretty', 'lines', 'json', 'markdown'];

/**
 * Resolve the color decision in one place. `--color always` deliberately wins
 * over `NO_COLOR`, because it is the explicit escape hatch for terminals or
 * wrappers that export `NO_COLOR` globally (a common reason a human terminal
 * looks entirely white). `FORCE_COLOR` is still honored for piped output.
 *
 * ANX-E25 (Info): `TERM=dumb` is intentionally not consulted; docs/15 15.7
 * defines color purely as "TTY and NO_COLOR unset". A future enhancement would
 * add TERM=dumb here and to the spec, not just the code.
 */
export function resolveColor(option: string | boolean | undefined, isTTY: boolean): boolean {
  if (option === false || option === 'never') return false;
  if (option === 'always') return true;
  const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '0';
  const forceColor = process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== '0';
  if (forceColor) return true;
  return isTTY && !noColor;
}

export function autoColor(): boolean {
  return resolveColor(undefined, process.stdout.isTTY === true);
}

function parseFormat(value: string, source: string): OutputFormat {
  if ((FORMATS as readonly string[]).includes(value)) return value as OutputFormat;
  throw nexusError('E00', `invalid ${source}`, {
    reason: `expected one of ${FORMATS.join(', ')}, received ${JSON.stringify(value)}`,
    suggestion: 'Use --format pretty|lines|json|markdown.',
    evidence: { validValues: [...FORMATS] },
  });
}

export interface IntegerRange {
  /** Inclusive lower bound; defaults to 1 (0 when `allowZero` is set). */
  min?: number;
  /** Inclusive upper bound; defaults to Number.MAX_SAFE_INTEGER. */
  max?: number;
  allowZero?: boolean;
}

function integerError(
  name: string,
  value: unknown,
  min: number,
  max: number,
): ReturnType<typeof nexusError> {
  const bounds =
    min === 0 && max === Number.MAX_SAFE_INTEGER
      ? 'a non-negative integer'
      : max === Number.MAX_SAFE_INTEGER
        ? `an integer >= ${min}`
        : `an integer between ${min} and ${max}`;
  return nexusError('E00', `${name} must be ${bounds}`, {
    reason: `received ${JSON.stringify(value)}`,
    suggestion:
      max === Number.MAX_SAFE_INTEGER ? `Use ${name} <${min}..>.` : `Use ${name} ${min}..${max}.`,
  });
}

/**
 * Strict integer parsing (ANX-E24). `Number.parseInt` accepted `12abc` and
 * `2.9` as 12 and 2; every CLI numeric option must reject trailing garbage and
 * non-integers with E00 instead of silently truncating.
 */
export function parseStrictInteger(
  value: unknown,
  name: string,
  options: IntegerRange = {},
): number | null {
  if (value === undefined || value === '') return null;
  const min = options.min ?? (options.allowZero === true ? 0 : 1);
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    if (!/^[+-]?\d+$/.test(value.trim())) throw integerError(name, value, min, max);
    parsed = Number(value.trim());
  } else {
    throw integerError(name, value, min, max);
  }
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw integerError(name, value, min, max);
  }
  return parsed;
}

/** Strict finite-number parsing for fractional options such as `--threshold`. */
export function parseStrictNumber(
  value: unknown,
  name: string,
  options: { min?: number; max?: number } = {},
): number | null {
  if (value === undefined || value === '') return null;
  const min = options.min ?? -Number.MAX_VALUE;
  const max = options.max ?? Number.MAX_VALUE;
  let parsed: number;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string') {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(value.trim())) {
      throw nexusError('E00', `${name} must be a number between ${min} and ${max}`, {
        reason: `received ${JSON.stringify(value)}`,
        suggestion: `Use ${name} ${min}..${max}.`,
      });
    }
    parsed = Number(value.trim());
  } else {
    throw nexusError('E00', `${name} must be a number between ${min} and ${max}`, {
      reason: `received ${JSON.stringify(value)}`,
      suggestion: `Use ${name} ${min}..${max}.`,
    });
  }
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    throw nexusError('E00', `${name} must be a number between ${min} and ${max}`, {
      reason: `received ${JSON.stringify(value)}`,
      suggestion: `Use ${name} ${min}..${max}.`,
    });
  }
  return parsed;
}

function decodeCursor(token: string | undefined): number {
  if (token === undefined || token === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
    const offset = (parsed as Record<string, unknown>).o;
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
      throw new Error('invalid offset');
    }
    return offset;
  } catch {
    throw nexusError('E00', 'invalid --cursor token', {
      reason: 'cursor is not a valid base64url offset token',
      suggestion: 'Use the nextCursor value returned by a previous command.',
    });
  }
}

function envFormat(): OutputFormat | null {
  const value = process.env.NEXUS_FORMAT;
  if (value === undefined || value === '') return null;
  return parseFormat(value, 'NEXUS_FORMAT');
}

interface OutputDefaults {
  format: OutputFormat | null;
  color: 'always' | 'never' | null;
  width: number | null;
}

const EMPTY_OUTPUT_DEFAULTS: OutputDefaults = { format: null, color: null, width: null };

/**
 * Read the documented `defaults.output` block (docs/11-cli.md 11.4). The
 * previous implementation read a top-level `output` key that the strict schema
 * rejects, so configured defaults never took effect (ANX-E06). Only the JSON
 * data file is read here; `.ts` configuration is never executed.
 */
function loadOutputDefaults(projectRoot: string): OutputDefaults {
  const configPath = path.join(projectRoot, '.nexus', 'nexus.config.json');
  if (!fs.existsSync(configPath)) return EMPTY_OUTPUT_DEFAULTS;
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null) return EMPTY_OUTPUT_DEFAULTS;
    const defaults = (raw as Record<string, unknown>).defaults;
    if (typeof defaults !== 'object' || defaults === null) return EMPTY_OUTPUT_DEFAULTS;
    const output = (defaults as Record<string, unknown>).output;
    if (typeof output !== 'object' || output === null) return EMPTY_OUTPUT_DEFAULTS;
    const record = output as Record<string, unknown>;
    const formatValue = record.format;
    const colorValue = record.color;
    const widthValue = record.width;
    return {
      format:
        typeof formatValue === 'string' && (FORMATS as readonly string[]).includes(formatValue)
          ? (formatValue as OutputFormat)
          : null,
      color: colorValue === 'always' || colorValue === 'never' ? colorValue : null,
      width:
        typeof widthValue === 'number' && Number.isInteger(widthValue) && widthValue > 0
          ? widthValue
          : null,
    };
  } catch {
    return EMPTY_OUTPUT_DEFAULTS;
  }
}

/**
 * Walk up from `cwd` until a Nexus project (`.nexus/nexus.config.json` or a
 * committed `.nexus/workspace.json`) is found. Without this, running a command
 * from `packages/ui` in a monorepo reported "uninitialized" and `activeRoot`
 * stayed unknown (docs/05-data-model.md 5.9 root routing depends on cwd).
 */
export function findProjectRoot(cwd: string): string {
  const start = path.resolve(cwd);
  let current = start;
  for (;;) {
    if (
      fs.existsSync(path.join(current, '.nexus', 'nexus.config.json')) ||
      fs.existsSync(path.join(current, '.nexus', 'workspace.json'))
    ) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

export function createContext(options: RawGlobalOptions, commandName?: string): CliContext {
  const cwd = process.cwd();
  // `init` always targets the directory the user is standing in; every other
  // command discovers the enclosing project so sub-directory invocations work.
  const projectRoot = commandName === 'init' ? path.resolve(cwd) : findProjectRoot(cwd);
  const isTTY = process.stdout.isTTY === true;
  if (options.root !== undefined && options.roots !== undefined) {
    throw nexusError('E00', '--root and --roots are mutually exclusive', {
      reason: 'both scope selectors were provided',
      suggestion: 'Pass either --root <rootId> or --roots <all|id,id>.',
    });
  }
  const outputDefaults = loadOutputDefaults(projectRoot);
  const explicitFormat =
    options.format === undefined ? null : parseFormat(options.format, '--format');
  const format =
    explicitFormat ?? envFormat() ?? outputDefaults.format ?? (isTTY ? 'pretty' : 'lines');

  if (options.color !== undefined && typeof options.color === 'string') {
    if (!['auto', 'always', 'never'].includes(options.color)) {
      throw nexusError('E00', 'invalid --color', {
        reason: `expected auto, always or never, received ${JSON.stringify(options.color)}`,
        suggestion: 'Use --color auto|always|never.',
        evidence: { validValues: ['auto', 'always', 'never'] },
      });
    }
  }
  const configuredColor =
    options.color === undefined && outputDefaults.color !== null ? outputDefaults.color : undefined;
  const color = resolveColor(options.color ?? configuredColor, isTTY);

  const widthOption = parseStrictInteger(options.width, '--width', { min: 1, max: 1000 });
  let width = widthOption ?? outputDefaults.width ?? 120;
  if (widthOption === null && outputDefaults.width === null) {
    const columns = process.stdout.columns;
    if (typeof columns === 'number' && columns > 0) width = Math.min(columns, 120);
  }

  if (options.pager !== undefined && !['auto', 'off'].includes(options.pager)) {
    throw nexusError('E00', 'invalid --pager', {
      reason: `expected auto or off, received ${JSON.stringify(options.pager)}`,
      suggestion: 'Use --pager auto|off.',
      evidence: { validValues: ['auto', 'off'] },
    });
  }
  // ANX-E12: no pager integration ships in 1.0. `off` (the non-TTY default)
  // is an honest no-op; `auto` is rejected instead of being silently inert.
  if (options.pager === 'auto') {
    throw nexusError('E00', '--pager auto is not implemented in this release', {
      reason: '1.0 writes output directly and ships no pager integration',
      suggestion: 'Use --pager off or omit the flag.',
    });
  }
  if (options.budgetHint !== undefined) {
    throw nexusError('E00', '--budget-hint is not implemented in this release', {
      reason: '1.0 has no per-command token-budget override channel',
      suggestion: 'Set defaults.budgets.maxTokens in .nexus/nexus.config.json instead.',
    });
  }
  const budgetHint = null;

  return {
    projectRoot,
    cwd,
    isTTY,
    format,
    color,
    width,
    widthExplicit: widthOption !== null || outputDefaults.width !== null,
    pager: 'off',
    compact: options.compact === true,
    verbose: options.verbose === true,
    quiet: options.quiet === true,
    explain: options.explain === true,
    noTruncate: options.noTruncate === true || options.truncate === false,
    budgetHint,
    cursor: options.cursor ?? null,
    outputFile: options.outputFile ?? null,
    root: options.root ?? null,
    roots: options.roots ?? null,
    yes: options.yes === true,
    nonInteractive: options.nonInteractive === true,
    trustConfig: options.trustConfig === true,
  };
}

/** Commands that consume the global `--cursor` through the core pagination API. */
export const CURSOR_COMMANDS: ReadonlySet<string> = new Set(['context']);

/** Commands whose core query accepts `--no-truncate`. */
export const NO_TRUNCATE_COMMANDS: ReadonlySet<string> = new Set(['context']);

/** Exported for the cursor validation unit tests. */
export function cursorOffsetOf(token: string | null): number {
  return decodeCursor(token ?? undefined);
}

export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  '--compact',
  '--verbose',
  '--quiet',
  '--explain',
  '--no-truncate',
  '--yes',
  '--non-interactive',
  '--trust-config',
  '--no-color',
  '--write-config',
  '--no-write-config',
  '--force',
  '--history',
  '--expand',
  '--include-heuristic',
  '--no-template',
  '--rebuild',
  '--serial',
  '--rebuild-affected',
  '--public',
  '--internal',
  '--schema',
  '--mcp',
  '--repair',
  '--json-schema',
  '--reverse',
  '--dry-run',
  '--watch',
  '--read-only',
  '--auto-bootstrap',
]);
