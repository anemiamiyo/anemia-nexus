import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import ts from 'typescript';

import { toPosix } from '../util/paths.js';
import type { VueProjection } from './project.js';

export interface ShadowProject {
  /** Absolute shadow root (`.nexus/tmp/vue/<token>`). */
  shadowRoot: string;
  /** Shadow prefix as a document path relative to the root being indexed. */
  documentPrefix: string;
  tsconfigPath: string;
  /** Project-relative `.vue` path -> absolute shadow `.vue.ts`. */
  shadowAbsoluteByProjectPath: Map<string, string>;
  /** Project-relative `.vue` path -> SCIP document path (relative to root cwd). */
  shadowDocPathByProjectPath: Map<string, string>;
  shadowFiles: string[];
  cleanup: () => void;
}

export interface WriteShadowOptions {
  projectRoot: string;
  rootAbsolutePath: string;
  tmpToken: string;
  projections: readonly VueProjection[];
  tsconfigFileNames: readonly string[];
  compilerOptions: ts.CompilerOptions;
}

/**
 * ANX-B12: SCIP symbol strings minted from the shadow tree embed the per-build
 * temporary directory (`.nexus/tmp/vue/<rootId>-<date>-<random>/...`), which
 * makes `symbol_map.engine_ref` (and the persisted evidence descriptor) differ
 * between two identical builds. The shadow SCIP document itself must stay
 * per-build (docs/24-implementation-status.md §24.4), but what we persist in the authoritative DB
 * must be token-free. Replace the token segment with a stable placeholder;
 * every other component of the symbol is already deterministic.
 */
export function normalizeShadowEngineRef(value: string): string {
  // SCIP escapes a segment containing `.` with backticks (`` `.nexus`/tmp/... ``),
  // so the separator pattern accepts optional backticks around `.nexus` too.
  return value.replace(
    /(^|[\s\\/])`?\.nexus`?[\\/]tmp[\\/]vue[\\/][^\\/\s`]+(?=[\\/])/g,
    '$1.nexus/tmp/vue/_shadow',
  );
}

const INHERITED_OPTIONS = [
  'target',
  'module',
  'moduleResolution',
  'jsx',
  'lib',
  'strict',
  'noImplicitAny',
  'strictNullChecks',
  'strictFunctionTypes',
  'strictBindCallApply',
  'strictPropertyInitialization',
  'noImplicitThis',
  'alwaysStrict',
  'baseUrl',
  'paths',
  'types',
  'typeRoots',
  'esModuleInterop',
  'allowSyntheticDefaultImports',
  'resolveJsonModule',
  'isolatedModules',
  'verbatimModuleSyntax',
  'moduleDetection',
  'skipLibCheck',
  'useDefineForClassFields',
  'experimentalDecorators',
  'emitDecoratorMetadata',
  'downlevelIteration',
  'importHelpers',
  'allowJs',
  'checkJs',
  'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes',
  'noImplicitOverride',
  'preserveConstEnums',
  'allowImportingTsExtensions',
  'customConditions',
] as const;

/**
 * `parseJsonConfigFileContent` resolves `lib` to lib file names
 * (`lib.es2022.d.ts`), but a tsconfig file must contain option names
 * (`es2022`). Writing the resolved paths makes SCIP's config parser reject the
 * whole tsconfig with TS6046.
 */
function libEntryToOptionName(entry: unknown): unknown {
  if (typeof entry !== 'string') return entry;
  const base = path.basename(entry);
  if (!base.startsWith('lib.') || !base.endsWith('.d.ts')) return entry;
  return base.slice('lib.'.length, -'.d.ts'.length);
}

/** Serializes the semantically relevant part of the real tsconfig for SCIP. */
export function shadowCompilerOptions(
  options: ts.CompilerOptions,
  rootAbsolutePath: string,
  shadowRoot: string,
): Record<string, unknown> {
  const source = options as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  for (const key of INHERITED_OPTIONS) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    output[key] = value;
  }
  if (Array.isArray(output.lib)) output.lib = output.lib.map(libEntryToOptionName);
  // ts.parseJsonConfigFileContent returns numeric enum values; a tsconfig file
  // requires names (e.g. "ES2022" instead of 9).
  for (const [key, enumObject] of [
    ['target', ts.ScriptTarget],
    ['module', ts.ModuleKind],
    ['moduleResolution', ts.ModuleResolutionKind],
    ['jsx', ts.JsxEmit],
    ['moduleDetection', ts.ModuleDetectionKind],
  ] as const) {
    const value = output[key];
    if (typeof value === 'number') {
      const name = (enumObject as Record<number, string>)[value];
      if (name !== undefined) output[key] = name;
    }
  }
  if (output.baseUrl === undefined && output.paths !== undefined) {
    output.baseUrl = rootAbsolutePath;
  }
  output.allowArbitraryExtensions = true;
  output.noEmit = true;
  output.skipLibCheck = true;
  const rootDirs = [
    shadowRoot,
    rootAbsolutePath,
    ...(Array.isArray(options.rootDirs) ? options.rootDirs : []),
  ];
  output.rootDirs = [...new Set(rootDirs.map((entry) => path.resolve(entry)))];
  delete output.declaration;
  delete output.declarationMap;
  delete output.composite;
  delete output.incremental;
  delete output.tsBuildInfoFile;
  return output;
}

/**
 * Volar emits `/// <reference types="…/@vue/language-core/types/*.d.ts" />`
 * relative to the *original* `.vue` location. From a shadow tree at
 * `.nexus/tmp/vue/<token>/<project-relative path>` that relative path escapes
 * the real `node_modules` and TypeScript only finds the helpers on some
 * platforms (the lookup is filesystem-dependent). When it misses, every
 * `__VLS_*` helper is unresolved, `__VLS_ctx` degrades to `any`, and template
 * member references silently disappear from the SCIP stream — i.e. real typed
 * references would degrade to name-based `heuristic` edges depending on the
 * host OS. Including the helper declarations explicitly keeps the shadow
 * project deterministic on every platform.
 */
function templateHelperFiles(): string[] {
  try {
    const require = createRequire(import.meta.url);
    const packageDir = path.dirname(require.resolve('@vue/language-core/package.json'));
    return ['types/template-helpers.d.ts', 'types/props-fallback.d.ts']
      .map((relative) => path.join(packageDir, relative))
      .filter((file) => fs.existsSync(file));
  } catch {
    return [];
  }
}

/**
 * Materializes the shadow tree for one root (docs/04-architecture.md 4.1.1).
 * The directory lives under `.nexus/tmp/vue/<token>` and is deleted by the
 * caller on every path.
 */
export function writeShadowProject(options: WriteShadowOptions): ShadowProject {
  const shadowRoot = path.join(options.projectRoot, '.nexus', 'tmp', 'vue', options.tmpToken);
  fs.rmSync(shadowRoot, { recursive: true, force: true });
  fs.mkdirSync(shadowRoot, { recursive: true });
  const shadowAbsoluteByProjectPath = new Map<string, string>();
  const shadowDocPathByProjectPath = new Map<string, string>();
  const shadowFiles: string[] = [];

  for (const projection of options.projections) {
    const implementation = path.join(shadowRoot, `${projection.rootRelativePath}.ts`);
    const shim = path.join(shadowRoot, projection.rootRelativePath.replace(/\.vue$/, '.d.vue.ts'));
    fs.mkdirSync(path.dirname(implementation), { recursive: true });
    fs.writeFileSync(implementation, projection.generated, 'utf8');
    const implementationName = path.basename(implementation);
    fs.writeFileSync(
      shim,
      `export * from './${implementationName}';\nexport { default } from './${implementationName}';\n`,
      'utf8',
    );
    shadowFiles.push(implementation, shim);
    shadowAbsoluteByProjectPath.set(projection.path, implementation);
    shadowDocPathByProjectPath.set(
      projection.path,
      toPosix(path.relative(options.rootAbsolutePath, implementation)),
    );
  }

  const files = [
    ...templateHelperFiles(),
    ...options.tsconfigFileNames
      .filter((fileName) => !fileName.toLowerCase().endsWith('.vue'))
      .map((fileName) => path.resolve(fileName)),
    ...shadowFiles,
  ];
  const tsconfigPath = path.join(shadowRoot, 'tsconfig.json');
  const compilerOptions = shadowCompilerOptions(
    options.compilerOptions,
    options.rootAbsolutePath,
    shadowRoot,
  );
  fs.writeFileSync(
    tsconfigPath,
    `${JSON.stringify(
      {
        compilerOptions,
        files: [...new Set(files)].map((fileName) => toPosix(fileName)),
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  return {
    shadowRoot,
    documentPrefix: toPosix(path.relative(options.rootAbsolutePath, shadowRoot)),
    tsconfigPath,
    shadowAbsoluteByProjectPath,
    shadowDocPathByProjectPath,
    shadowFiles,
    cleanup: () => {
      try {
        fs.rmSync(shadowRoot, { recursive: true, force: true });
      } catch {
        // tmp is disposable; doctor reports leftovers
      }
      // Remove the now-empty `.nexus/tmp/vue` parent so a completed build leaves
      // no shadow directory behind (docs/04 §4.1.1 / B07 acceptance: `.nexus/tmp`
      // must be empty after a successful build). `rmdirSync` only succeeds when
      // empty, so a concurrent build's token directory is never touched.
      try {
        fs.rmdirSync(path.dirname(shadowRoot));
      } catch {
        // non-empty or already gone: leave it for the stale-token prune
      }
      const tmpRoot = path.dirname(path.dirname(shadowRoot));
      if (path.basename(tmpRoot) === 'tmp') {
        try {
          fs.rmdirSync(tmpRoot);
        } catch {
          // other roots/builds still own entries: never delete them
        }
      }
    },
  };
}
