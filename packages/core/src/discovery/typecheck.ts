import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import ts from 'typescript';

import { BUILTIN_IGNORE_DIRS } from '../config/builtin.js';

const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_SCAN_DIRECTORIES = 50_000;
const VUE_EXTENSION = '.vue';

/**
 * `@vue/language-core` needs `.vue` in the parsed file list, but TypeScript's
 * own root-file whitelist does not know the extension. `Deferred` keeps the
 * ScriptKind decision to language-core instead of guessing here.
 */
const VUE_FILE_EXTENSION_INFO: ts.FileExtensionInfo = {
  extension: VUE_EXTENSION,
  isMixedContent: false,
  scriptKind: ts.ScriptKind.Deferred,
};

export interface TypecheckResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  outputSummary: string;
  durationMs: number;
}

/**
 * Reports whether the root owns at least one Vue SFC. Only then is the
 * Volar-based path used; plain TS/TSX roots keep the historical `tsc -p`
 * behaviour byte for byte.
 */
export function hasVueSources(rootPath: string): boolean {
  const ignored = new Set(BUILTIN_IGNORE_DIRS);
  const stack = [rootPath];
  let visited = 0;
  while (stack.length > 0) {
    const current = stack.pop() as string;
    visited += 1;
    if (visited > MAX_SCAN_DIRECTORIES) return false;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile()) {
        if (entry.name.endsWith(VUE_EXTENSION)) return true;
        continue;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (ignored.has(entry.name)) continue;
      stack.push(path.join(current, entry.name));
    }
  }
  return false;
}

/**
 * Typechecks one root. Vue roots are checked with the same Vue language
 * plumbing the analyzer already ships (`@vue/language-core` + `@volar/typescript`,
 * the declared third-party analyzers); other roots run the TypeScript compiler
 * that this tool ships (C4: no project script execution).
 */
export async function checkTypecheck(
  rootPath: string,
  tsconfigPath: string,
  timeoutMs = 120_000,
): Promise<TypecheckResult> {
  const root = path.resolve(rootPath);
  const config = path.isAbsolute(tsconfigPath) ? tsconfigPath : path.resolve(root, tsconfigPath);
  if (hasVueSources(root)) return await checkVueTypecheck(root, config);
  return await checkTypeScriptTypecheck(root, config, timeoutMs);
}

async function checkTypeScriptTypecheck(
  rootPath: string,
  tsconfigPath: string,
  timeoutMs: number,
): Promise<TypecheckResult> {
  const require = createRequire(import.meta.url);
  let tscPath: string;
  try {
    tscPath = require.resolve('typescript/lib/tsc.js');
  } catch {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      outputSummary: 'cannot resolve typescript/lib/tsc.js',
      durationMs: 0,
    };
  }

  const startedAt = Date.now();
  return await new Promise<TypecheckResult>((resolve) => {
    const child = spawn(
      process.execPath,
      [tscPath, '-p', tsconfigPath, '--noEmit', '--pretty', 'false'],
      {
        cwd: rootPath,
        env: {
          PATH: process.env.PATH ?? '',
          SystemRoot: process.env.SystemRoot ?? '',
          TEMP: process.env.TEMP ?? '',
          TMP: process.env.TMP ?? '',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    let output = '';
    const collect = (chunk: Buffer): void => {
      if (output.length >= MAX_OUTPUT_BYTES) return;
      output += chunk.toString('utf8');
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    let settled = false;
    const finish = (result: TypecheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        exitCode: null,
        timedOut: true,
        outputSummary: `typecheck exceeded ${timeoutMs} ms`,
        durationMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    child.on('error', (error) => {
      finish({
        ok: false,
        exitCode: null,
        timedOut: false,
        outputSummary: error.message,
        durationMs: Date.now() - startedAt,
      });
    });
    child.on('close', (code) => {
      const lines = output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      finish({
        ok: code === 0,
        exitCode: code,
        timedOut: false,
        outputSummary: lines.slice(0, 20).join('\n'),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

function formatDiagnostic(diagnostic: ts.Diagnostic, rootPath: string): string {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
  const category = ts.DiagnosticCategory[diagnostic.category].toLowerCase();
  if (diagnostic.file !== undefined && diagnostic.start !== undefined) {
    const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start);
    const relative = path.relative(rootPath, diagnostic.file.fileName).replaceAll('\\', '/');
    return `${relative}(${position.line + 1},${position.character + 1}): ${category} TS${diagnostic.code}: ${message}`;
  }
  return `${category} TS${diagnostic.code}: ${message}`;
}

/**
 * Vue roots are typechecked in-process with Volar's program proxy, because
 * `tsc` alone cannot resolve `./Component.vue` (TS2307) even when the project's
 * own `vue-tsc --noEmit` passes. `vueCompilerOptions.plugins` are deliberately
 * not loaded: executing project-configured modules is outside the tool's
 * security boundary (18-security.md 18.1), so language-core defaults are used
 * just like the analyzer's SFC projection.
 *
 * The check is synchronous and therefore not interruptible; the timeout still
 * protects the `tsc` fallback used by non-Vue roots.
 */
async function checkVueTypecheck(rootPath: string, tsconfigPath: string): Promise<TypecheckResult> {
  const startedAt = Date.now();
  try {
    const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (read.error !== undefined) {
      return {
        ok: false,
        exitCode: null,
        timedOut: false,
        outputSummary: formatDiagnostic(read.error, rootPath),
        durationMs: Date.now() - startedAt,
      };
    }
    const parsed = ts.parseJsonConfigFileContent(
      read.config,
      ts.sys,
      path.dirname(tsconfigPath),
      { noEmit: true },
      tsconfigPath,
      undefined,
      [VUE_FILE_EXTENSION_INFO],
    );
    // `.vue` roots are admitted by TypeScript only with this internal flag; the
    // Volar proxy replaces their content with the generated TS service script.
    (
      parsed.options as ts.CompilerOptions & { allowNonTsExtensions?: boolean }
    ).allowNonTsExtensions = true;

    const host = ts.createCompilerHost(parsed.options);
    host.getCurrentDirectory = () => rootPath;

    const languageCore = await import('@vue/language-core');
    const volar = await import('@volar/typescript/lib/node/proxyCreateProgram.js');
    const vueOptions = languageCore.getDefaultCompilerOptions();
    const createProgram = volar.proxyCreateProgram(ts, ts.createProgram, (tsInstance, options) => ({
      languagePlugins: [
        languageCore.createVueLanguagePlugin(tsInstance, options.options, vueOptions, (id) => id),
      ],
    })) as unknown as (options: ts.CreateProgramOptions) => ts.Program;

    const program = createProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      host,
      configFileParsingDiagnostics: parsed.errors,
    });
    const diagnostics = ts.getPreEmitDiagnostics(program);
    const lines = diagnostics
      .map((diagnostic) => formatDiagnostic(diagnostic, rootPath))
      .slice(0, 20);
    return {
      ok: diagnostics.length === 0,
      exitCode: diagnostics.length === 0 ? 0 : 1,
      timedOut: false,
      outputSummary: lines.join('\n'),
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      timedOut: false,
      outputSummary: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt,
    };
  }
}

export function typecheckFailureMessage(rootPath: string, result: TypecheckResult): string {
  const label = path.basename(rootPath);
  if (result.timedOut) return `${label}: typecheck timed out`;
  return `${label}: typecheck exited ${result.exitCode ?? 'null'}`;
}
