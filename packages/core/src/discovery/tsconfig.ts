import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

import { nexusError } from '../errors.js';
import { toPosix } from '../util/paths.js';

export interface TsconfigResult {
  ok: boolean;
  tsconfigPath: string;
  relativePath: string;
  fileNames: string[];
  errors: string[];
  options: ts.CompilerOptions | null;
}

function diagnosticText(diagnostic: ts.Diagnostic): string {
  return ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
}

function exists(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the tsconfig a caller asked for (ANX-A15).
 *
 * The documented contract is `relativePath` **relative to the root**: the
 * primary interpretation is `path.resolve(rootPath, relativePath)`, so
 * `readTsconfig(root, 'tsconfig.alt.json')` actually reads that file.
 *
 * Backward compatibility: build/status code passes
 * `RootCandidate.tsconfigRelativePath`, which is *project*-relative (for a
 * nested root it looks like `packages/ui/tsconfig.json`) while `rootPath` is the
 * absolute root. If the root-relative interpretation does not exist and the
 * requested basename is the conventional `tsconfig.json`, the root's own
 * `tsconfig.json` is the intended file; that legacy fallback is the only
 * accepted ambiguity. A non-conventional name never falls back, so a missing
 * `tsconfig.alt.json` is reported instead of silently reading `tsconfig.json`.
 */
export function resolveTsconfigPath(rootPath: string, relativePath: string): string {
  const rootAbs = path.resolve(rootPath);
  const requested = relativePath.trim() === '' ? 'tsconfig.json' : relativePath;
  const direct = path.isAbsolute(requested)
    ? path.normalize(requested)
    : path.resolve(rootAbs, requested);
  if (exists(direct)) return direct;
  if (path.basename(requested) === 'tsconfig.json') {
    const legacy = path.resolve(rootAbs, 'tsconfig.json');
    if (exists(legacy)) return legacy;
  }
  return direct;
}

/**
 * Parses (never executes) a tsconfig. Returning `ok: false` lets the caller
 * enter the documented `syntax-only` degradation (E03) instead of pretending
 * semantic results exist.
 */
export function readTsconfig(rootPath: string, relativePath: string): TsconfigResult {
  const rootAbs = path.resolve(rootPath);
  const tsconfigPath = resolveTsconfigPath(rootAbs, relativePath);
  const relative = toPosix(
    path.isAbsolute(relativePath) ? path.relative(rootAbs, relativePath) : relativePath,
  );
  if (!exists(tsconfigPath)) {
    return {
      ok: false,
      tsconfigPath,
      relativePath: relative,
      fileNames: [],
      errors: [`tsconfig not found: ${relative || 'tsconfig.json'}`],
      options: null,
    };
  }
  let read: ReturnType<typeof ts.readConfigFile>;
  try {
    read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  } catch (error) {
    return {
      ok: false,
      tsconfigPath,
      relativePath: relative,
      fileNames: [],
      errors: [error instanceof Error ? error.message : String(error)],
      options: null,
    };
  }
  if (read.error) {
    return {
      ok: false,
      tsconfigPath,
      relativePath: relative,
      fileNames: [],
      errors: [diagnosticText(read.error)],
      options: null,
    };
  }
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    path.dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );
  const errors = parsed.errors.map(diagnosticText);
  const fileNames = parsed.fileNames.map((file) => path.resolve(file));
  const usable = errors.length === 0;
  return {
    ok: usable,
    tsconfigPath,
    relativePath: relative,
    fileNames,
    errors,
    options: usable ? parsed.options : null,
  };
}

export function assertValidTsconfig(result: TsconfigResult, projectRoot: string): void {
  if (result.ok) return;
  throw nexusError('E03', 'tsconfig could not be parsed', {
    reason: result.errors.join('; ') || 'unknown tsconfig error',
    file: path.relative(projectRoot, result.tsconfigPath).replaceAll('\\', '/'),
    suggestion: 'Fix tsconfig.json, or continue in syntax-only mode with reduced guarantees.',
    evidence: { errors: result.errors },
  });
}
