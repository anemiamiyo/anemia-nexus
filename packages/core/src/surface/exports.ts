import fs from 'node:fs';
import path from 'node:path';

import { isInside } from '../util/paths.js';

export interface PackageExportTarget {
  /** Package subpath, e.g. "." or "./utils". */
  subpath: string;
  /** Root-relative POSIX target file that exists in the scan. */
  file: string;
  /** Condition path, e.g. null, "import", "types", "import.types". */
  condition: string | null;
}

export interface PackageExportsParse {
  targets: PackageExportTarget[];
  warnings: string[];
  packageName: string | null;
  packageVersion: string | null;
  hasExports: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeTarget(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '');
}

function hasWildcard(value: string): boolean {
  return value.includes('*');
}

/**
 * Conventional build output root and its source counterpart. Component
 * libraries publish `dist/**` built from `src/**`; the index only contains
 * `src/**`, so an `exports` target under `dist/` must be mirrored back before it
 * can be matched (docs/06-api-surface.md 6.1.2).
 */
const BUILD_OUTPUT_PREFIX = 'dist/';
const SOURCE_PREFIX = 'src/';
/** Build output File names we can map to a TypeScript source counterpart. */
const BUILD_OUTPUT_FILE = /\.(?:js|mjs|cjs|d\.ts)$/;

function mirrorBuildOutput(target: string): string | null {
  const normalized = normalizeTarget(target);
  if (!normalized.startsWith(BUILD_OUTPUT_PREFIX)) return null;
  // Extensionless targets address a directory (e.g. `dist/components/*`), whose
  // source counterpart is not a single file; leave those to explicit entries.
  if (!BUILD_OUTPUT_FILE.test(normalized)) return null;
  return `${SOURCE_PREFIX}${normalized.slice(BUILD_OUTPUT_PREFIX.length)}`;
}

/**
 * Candidate indexed paths for one `exports` target. Besides the runtime
 * `.js` -> `.ts`/`.tsx` convention this tries the `dist/` -> `src/` mirror,
 * including declaration output (`dist/index.d.ts` -> `src/index.ts`).
 */
function targetCandidates(target: string): Array<{ path: string; mirrored: boolean }> {
  const output: Array<{ path: string; mirrored: boolean }> = [];
  const addExtensions = (value: string, mirrored: boolean): void => {
    output.push({ path: value, mirrored });
    if (value.endsWith('.d.ts')) {
      const base = value.slice(0, -'.d.ts'.length);
      output.push({ path: `${base}.ts`, mirrored }, { path: `${base}.tsx`, mirrored });
      return;
    }
    if (value.endsWith('.js')) {
      const base = value.slice(0, -3);
      output.push({ path: `${base}.ts`, mirrored }, { path: `${base}.tsx`, mirrored });
      return;
    }
    if (value.endsWith('.mjs') || value.endsWith('.cjs')) {
      const base = value.slice(0, value.lastIndexOf('.'));
      output.push({ path: `${base}.ts`, mirrored }, { path: `${base}.tsx`, mirrored });
    }
  };
  addExtensions(target, false);
  const mirror = mirrorBuildOutput(target);
  if (mirror !== null) addExtensions(mirror, true);
  return output;
}

interface ResolvedTarget {
  file: string;
  mirrored: boolean;
}

/**
 * Resolve one `exports` target against the scanned file set. Runtime targets
 * often point at build output (*.js / *.d.ts), and the indexed copy is the
 * `src/**` TypeScript source; only a target that resolves to an indexed file is
 * accepted. Anything else is reported as a warning instead of being guessed.
 */
function resolveTargetFile(
  rootAbs: string,
  target: string,
  files: ReadonlySet<string>,
): ResolvedTarget | null {
  for (const candidate of targetCandidates(target)) {
    const absolute = path.resolve(rootAbs, candidate.path);
    if (!isInside(rootAbs, absolute)) continue;
    const relative = path.relative(rootAbs, absolute).replaceAll('\\', '/');
    if (files.has(relative)) return { file: relative, mirrored: candidate.mirrored };
  }
  return null;
}

interface RawTarget {
  condition: string | null;
  target: string;
}

function flattenTarget(value: unknown, conditionPath: string, output: RawTarget[]): void {
  if (typeof value === 'string') {
    output.push({ condition: conditionPath === '' ? null : conditionPath, target: value });
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      const next = conditionPath === '' ? `[${index}]` : `${conditionPath}[${index}]`;
      flattenTarget(entry, next, output);
    });
    return;
  }
  const record = asRecord(value);
  if (record === null) return;
  for (const key of Object.keys(record).sort()) {
    const next = conditionPath === '' ? key : `${conditionPath}.${key}`;
    flattenTarget(record[key], next, output);
  }
}

export function parsePackageExports(
  rootAbs: string,
  rootRelativeFiles: readonly string[],
): PackageExportsParse {
  const warnings: string[] = [];
  const files = new Set(rootRelativeFiles);
  const packageFile = path.join(rootAbs, 'package.json');
  if (!fs.existsSync(packageFile)) {
    return {
      targets: [],
      warnings: [],
      packageName: null,
      packageVersion: null,
      hasExports: false,
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as unknown;
  } catch (error) {
    return {
      targets: [],
      warnings: [
        `package.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
      packageName: null,
      packageVersion: null,
      hasExports: false,
    };
  }
  const record = asRecord(raw);
  if (record === null) {
    return {
      targets: [],
      warnings: ['package.json is not an object'],
      packageName: null,
      packageVersion: null,
      hasExports: false,
    };
  }
  const packageName = typeof record.name === 'string' ? record.name : null;
  const packageVersion = typeof record.version === 'string' ? record.version : null;
  const exportsValue = record.exports;
  if (exportsValue === undefined || exportsValue === null) {
    return { targets: [], warnings, packageName, packageVersion, hasExports: false };
  }

  const subpaths: Array<{ subpath: string; value: unknown }> = [];
  const exportsRecord = asRecord(exportsValue);
  if (exportsRecord === null || Array.isArray(exportsValue)) {
    subpaths.push({ subpath: '.', value: exportsValue });
  } else {
    const keys = Object.keys(exportsRecord);
    const isSubpathMap = keys.some((key) => key.startsWith('.'));
    if (isSubpathMap) {
      for (const key of keys.sort()) {
        if (!key.startsWith('.')) {
          warnings.push(`exports mixes subpath and condition keys: ${key}`);
          continue;
        }
        subpaths.push({ subpath: key, value: exportsRecord[key] });
      }
    } else {
      subpaths.push({ subpath: '.', value: exportsRecord });
    }
  }

  const targets: PackageExportTarget[] = [];
  const seen = new Set<string>();
  for (const { subpath, value } of subpaths) {
    const rawTargets: RawTarget[] = [];
    flattenTarget(value, '', rawTargets);
    for (const rawTarget of rawTargets) {
      const normalized = normalizeTarget(rawTarget.target);
      if (hasWildcard(normalized) || hasWildcard(subpath)) {
        // Match the declared build-output pattern, then its indexed `src/**`
        // mirror. Only an indexed source file may back a Surface entry.
        const patterns = targetCandidates(normalized).map((candidate) => ({
          pattern: candidate.path,
          mirrored: candidate.mirrored,
        }));
        const before = targets.length;
        for (const { pattern, mirrored } of patterns) {
          const starIndex = pattern.indexOf('*');
          // A concrete target cannot enumerate wildcard subpaths; matching by
          // prefix would invent stars, so only wildcard patterns are expanded.
          if (starIndex === -1) continue;
          const prefix = pattern.slice(0, starIndex);
          const suffix = pattern.slice(starIndex + 1);
          const matchedBefore = targets.length;
          for (const file of files) {
            if (!file.startsWith(prefix) || !file.endsWith(suffix)) continue;
            const end = suffix === '' ? file.length : file.length - suffix.length;
            const star = file.slice(prefix.length, end);
            if (star === '') continue;
            const concreteSubpath = subpath.replace('*', star);
            const key = `${concreteSubpath}\u0000${rawTarget.condition ?? ''}\u0000${file}`;
            if (seen.has(key)) continue;
            seen.add(key);
            targets.push({
              subpath: concreteSubpath,
              file,
              condition: rawTarget.condition,
            });
          }
          if (mirrored && targets.length > matchedBefore) {
            warnings.push(
              `exports target is build output, resolved from indexed source: ${subpath} -> ${rawTarget.target} (source mirror ${pattern})`,
            );
          }
        }
        if (targets.length === before) {
          warnings.push(
            `exports wildcard matched no indexed file: ${subpath} -> ${rawTarget.target}`,
          );
        }
        continue;
      }
      const resolved = resolveTargetFile(rootAbs, normalized, files);
      if (resolved === null) {
        warnings.push(`exports target is not indexed: ${subpath} -> ${rawTarget.target}`);
        continue;
      }
      if (resolved.mirrored) {
        warnings.push(
          `exports target is build output, resolved from indexed source: ${subpath} -> ${rawTarget.target} (source mirror ${resolved.file})`,
        );
      }
      const key = `${subpath}\u0000${rawTarget.condition ?? ''}\u0000${resolved.file}`;
      if (seen.has(key)) continue;
      seen.add(key);
      targets.push({ subpath, file: resolved.file, condition: rawTarget.condition });
    }
  }
  return { targets, warnings, packageName, packageVersion, hasExports: true };
}
