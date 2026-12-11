import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

import type { DependencyRecord, DependencyType, RelationEvidence } from '../model.js';
import type { ScannedFile } from '../discovery/scan.js';
import { ANALYZER_VERSION } from '../index/analyzer.js';
import { isInside, relativePosix, toPosix } from '../util/paths.js';
import type { CrossRootResolver } from './cross-root.js';
import { splitSpecifier } from './cross-root.js';

export const PACKAGE_BOUNDARY_ANALYZER_VERSION = 'package-boundary@1';

export interface DependencyExtractionInput {
  program: ts.Program;
  projectRoot: string;
  rootAbs: string;
  rootId: string;
  compilerOptions: ts.CompilerOptions;
  scannedPaths: ReadonlySet<string>;
  styleExtensions: ReadonlySet<string>;
  crossRoot: CrossRootResolver | null;
}

export interface DependencyExtractionResult {
  dependencies: DependencyRecord[];
  dynamicImports: number;
  unresolved: number;
  crossRootEdges: number;
}

interface RawSpecifier {
  specifier: string;
  depType: DependencyType;
  line: number;
  col: number;
  dynamic: boolean;
  typeOnly: boolean;
}

function positionOf(sourceFile: ts.SourceFile, node: ts.Node): { line: number; col: number } {
  const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return { line: position.line + 1, col: position.character };
}

function isStyleSpecifier(specifier: string, extensions: ReadonlySet<string>): boolean {
  const extension = path.extname(specifier.split('?')[0] ?? '').toLowerCase();
  return extensions.has(extension);
}

function rawSpecifiers(sourceFile: ts.SourceFile): RawSpecifier[] {
  const output: RawSpecifier[] = [];
  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const position = positionOf(sourceFile, statement.moduleSpecifier);
      output.push({
        specifier: statement.moduleSpecifier.text,
        depType: statement.importClause?.isTypeOnly === true ? 'import-type' : 'import',
        line: position.line,
        col: position.col,
        dynamic: false,
        typeOnly: statement.importClause?.isTypeOnly === true,
      });
      continue;
    }
    if (ts.isExportDeclaration(statement) && statement.moduleSpecifier !== undefined) {
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const position = positionOf(sourceFile, statement.moduleSpecifier);
      output.push({
        specifier: statement.moduleSpecifier.text,
        depType: 'export',
        line: position.line,
        col: position.col,
        dynamic: false,
        typeOnly: statement.isTypeOnly,
      });
      continue;
    }
    if (
      ts.isImportEqualsDeclaration(statement) &&
      ts.isExternalModuleReference(statement.moduleReference) &&
      statement.moduleReference.expression !== undefined &&
      ts.isStringLiteral(statement.moduleReference.expression)
    ) {
      const position = positionOf(sourceFile, statement.moduleReference.expression);
      output.push({
        specifier: statement.moduleReference.expression.text,
        depType: 'require',
        line: position.line,
        col: position.col,
        dynamic: false,
        typeOnly: statement.isTypeOnly,
      });
    }
  }

  const stack: ts.Node[] = [sourceFile];
  while (stack.length > 0) {
    const node = stack.pop() as ts.Node;
    if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const argument = node.arguments[0] as ts.Node;
      if (ts.isStringLiteral(argument)) {
        const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
        const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
        if (isDynamicImport || isRequire) {
          const position = positionOf(sourceFile, argument);
          output.push({
            specifier: argument.text,
            depType: isDynamicImport ? 'dynamic-import' : 'require',
            line: position.line,
            col: position.col,
            dynamic: isDynamicImport,
            typeOnly: false,
          });
        }
      }
    }
    const children = node.getChildren(sourceFile);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push(children[index] as ts.Node);
    }
  }
  return output;
}

/**
 * `.vue` specifiers are invisible to `ts.resolveModuleName` (TypeScript has no
 * `.vue` extension). Resolve them against the scan set directly — relative
 * specifiers, `baseUrl` and configured `paths` aliases — so an SFC import is a
 * real certain edge instead of `not-found`. `paths` without `baseUrl` are
 * resolved relative to the owning tsconfig directory (`rootDirectory`,
 * TypeScript 5.x semantics); callers that cannot supply it fall back to the
 * project root.
 */
export function resolveVueSpecifier(input: {
  specifier: string;
  sourceFileName: string;
  projectRoot: string;
  /** Absolute directory that contains the owning tsconfig (paths base fallback). */
  rootDirectory?: string;
  compilerOptions: ts.CompilerOptions;
  scannedPaths: ReadonlySet<string>;
}): string | null {
  const specifier = (input.specifier.split('?')[0] ?? '').trim();
  if (!specifier.toLowerCase().endsWith('.vue')) return null;
  const candidates: string[] = [];
  if (specifier.startsWith('.')) {
    candidates.push(path.resolve(path.dirname(path.resolve(input.sourceFileName)), specifier));
  } else if (specifier.startsWith('/')) {
    candidates.push(path.resolve(specifier));
  } else {
    const baseUrl = input.compilerOptions.baseUrl;
    const pathsBase = baseUrl ?? input.rootDirectory ?? input.projectRoot;
    for (const [pattern, targets] of Object.entries(input.compilerOptions.paths ?? {})) {
      const star = pattern.indexOf('*');
      if (star === -1) {
        if (pattern !== specifier) continue;
        for (const target of targets) candidates.push(path.resolve(pathsBase, target));
        continue;
      }
      const prefix = pattern.slice(0, star);
      const suffix = pattern.slice(star + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      if (specifier.length < prefix.length + suffix.length) continue;
      const middle = specifier.slice(prefix.length, specifier.length - suffix.length);
      for (const target of targets) {
        candidates.push(path.resolve(pathsBase, target.replace('*', middle)));
      }
    }
    if (baseUrl !== undefined) {
      // TypeScript tries `paths` before `baseUrl` for non-relative specifiers;
      // append the direct `baseUrl` candidate last to keep the same precedence.
      candidates.push(path.resolve(baseUrl, specifier));
    }
  }
  for (const candidate of candidates) {
    const relative = relativePosix(input.projectRoot, candidate);
    if (input.scannedPaths.has(relative)) return candidate;
  }
  return null;
}

/** True for specifiers that address an SFC; their resolution failure is recorded. */
function isVueSpecifier(specifier: string): boolean {
  const base = (specifier.split('?')[0] ?? '').trim().toLowerCase();
  return base.endsWith('.vue');
}

function evidence(missReason: string | null, constraints: string[]): RelationEvidence {
  return {
    sourceOfTruth: 'ts-ast',
    analysisVersion: ANALYZER_VERSION.typescript,
    constraints,
    missReason,
  };
}

/**
 * File-level dependency extraction for TS/TSX. Style specifiers are left to
 * the style chain (graph/style.ts) so one edge is never counted twice.
 */
export function extractDependencies(input: DependencyExtractionInput): DependencyExtractionResult {
  const dependencies: DependencyRecord[] = [];
  let dynamicImports = 0;
  let unresolved = 0;
  let crossRootEdges = 0;
  const sourceFiles = input.program
    .getSourceFiles()
    .filter(
      (sourceFile) => !sourceFile.isDeclarationFile && isInside(input.rootAbs, sourceFile.fileName),
    )
    .sort((left, right) => (left.fileName < right.fileName ? -1 : 1));

  for (const sourceFile of sourceFiles) {
    const sourceRelative = relativePosix(input.projectRoot, sourceFile.fileName);
    for (const raw of rawSpecifiers(sourceFile)) {
      if (isStyleSpecifier(raw.specifier, input.styleExtensions)) continue;
      const resolved = ts.resolveModuleName(
        raw.specifier,
        sourceFile.fileName,
        input.compilerOptions,
        ts.sys,
      ).resolvedModule;
      // Third-party packages live in `node_modules` and are outside the project
      // dependency graph: no edge, no unresolved count, no blind-spot noise
      // (docs/05 §5.7, docs/20 #30/#31). The one exception is a specifier that
      // names a *selected workspace package* — a hoisted `node_modules` symlink
      // can resolve as an external library while still being a real cross-root
      // edge — so that case continues to the package-boundary resolution below.
      const split = splitSpecifier(raw.specifier);
      const workspacePackage =
        split !== null && input.crossRoot?.hasPackage(split.packageName) === true;
      if (resolved?.isExternalLibraryImport === true && !workspacePackage) continue;
      if (raw.dynamic) dynamicImports += 1;
      const vueResolved =
        resolved === undefined
          ? resolveVueSpecifier({
              specifier: raw.specifier,
              sourceFileName: sourceFile.fileName,
              projectRoot: input.projectRoot,
              rootDirectory: input.rootAbs,
              compilerOptions: input.compilerOptions,
              scannedPaths: input.scannedPaths,
            })
          : null;
      const resolvedFile =
        resolved !== undefined
          ? path.resolve(resolved.resolvedFileName)
          : vueResolved === null
            ? null
            : path.resolve(vueResolved);

      if (resolvedFile !== null && isInside(input.rootAbs, resolvedFile)) {
        const targetRelative = relativePosix(input.projectRoot, resolvedFile);
        if (input.scannedPaths.has(targetRelative)) {
          const relationClass = raw.dynamic ? 'dynamic-unresolved' : 'certain';
          const confidence = raw.dynamic ? 'unresolved' : 'typed';
          const missReason = raw.dynamic ? 'dynamic-import' : null;
          if (raw.dynamic) unresolved += 1;
          dependencies.push({
            sourceFile: sourceRelative,
            targetFile: targetRelative,
            sourceRootId: input.rootId,
            targetRootId: input.rootId,
            isCrossRoot: false,
            depType: raw.depType,
            specifier: raw.specifier,
            relationClass,
            confidence,
            analysisEngine: 'ts-ast',
            line: raw.line,
            col: raw.col,
            unresolvedReason: missReason,
            evidence: evidence(missReason, ['types-resolved']),
          });
          continue;
        }
        unresolved += 1;
        dependencies.push({
          sourceFile: sourceRelative,
          targetFile: null,
          sourceRootId: input.rootId,
          targetRootId: null,
          isCrossRoot: false,
          depType: raw.depType,
          specifier: raw.specifier,
          relationClass: 'dynamic-unresolved',
          confidence: 'unresolved',
          analysisEngine: 'ts-ast',
          line: raw.line,
          col: raw.col,
          unresolvedReason: 'target-not-covered',
          evidence: evidence('ignored', ['types-resolved', 'target-not-scanned']),
        });
        continue;
      }

      const crossRoot = input.crossRoot?.resolve(raw.specifier) ?? null;
      if (resolvedFile !== null && crossRoot === null) {
        const externalLibrary = resolved?.isExternalLibraryImport === true;
        const insideProject = isInside(input.projectRoot, resolvedFile);
        if (insideProject && isInside(path.join(input.projectRoot, 'node_modules'), resolvedFile)) {
          // A real dependency: external to the project graph.
          continue;
        }
        if (!insideProject && externalLibrary) continue;
        if (insideProject || !externalLibrary) {
          unresolved += 1;
          dependencies.push({
            sourceFile: sourceRelative,
            targetFile: null,
            sourceRootId: input.rootId,
            targetRootId: null,
            isCrossRoot: false,
            depType: raw.depType,
            specifier: raw.specifier,
            relationClass: 'dynamic-unresolved',
            confidence: 'unresolved',
            analysisEngine: 'ts-ast',
            line: raw.line,
            col: raw.col,
            unresolvedReason: 'outside-root',
            evidence: evidence('out-of-scope', ['module-resolution-outside-root']),
          });
          continue;
        }
      }
      if (crossRoot !== null) {
        if (crossRoot.relationClass === 'certain') crossRootEdges += 1;
        else unresolved += 1;
        dependencies.push({
          sourceFile: sourceRelative,
          targetFile: crossRoot.targetFile,
          sourceRootId: input.rootId,
          targetRootId: crossRoot.targetRootId,
          isCrossRoot: true,
          depType: 'cross-package',
          specifier: raw.specifier,
          relationClass: crossRoot.relationClass,
          confidence: crossRoot.confidence,
          analysisEngine: crossRoot.analysisEngine,
          line: raw.line,
          col: raw.col,
          unresolvedReason: crossRoot.unresolvedReason,
          evidence: {
            sourceOfTruth: 'package-boundary',
            analysisVersion: PACKAGE_BOUNDARY_ANALYZER_VERSION,
            constraints: ['declared-dependency', 'exports-resolved'],
            missReason: crossRoot.unresolvedReason,
          },
        });
        continue;
      }

      if (
        raw.specifier.startsWith('.') ||
        raw.specifier.startsWith('/') ||
        // A `.vue` specifier that could not be resolved must be recorded as
        // unresolved instead of being silently dropped (docs/08 §8.4).
        isVueSpecifier(raw.specifier)
      ) {
        unresolved += 1;
        dependencies.push({
          sourceFile: sourceRelative,
          targetFile: null,
          sourceRootId: input.rootId,
          targetRootId: null,
          isCrossRoot: false,
          depType: raw.depType,
          specifier: raw.specifier,
          relationClass: 'dynamic-unresolved',
          confidence: 'unresolved',
          analysisEngine: 'ts-ast',
          line: raw.line,
          col: raw.col,
          unresolvedReason: 'not-found',
          evidence: evidence('not-found', ['module-resolution-failed']),
        });
      }
      // Bare external packages are out of the project graph; no edge, no noise.
    }
  }

  dependencies.sort((left, right) => {
    if (left.sourceFile !== right.sourceFile) return left.sourceFile < right.sourceFile ? -1 : 1;
    if (left.line !== right.line) return left.line - right.line;
    if (left.col !== right.col) return left.col - right.col;
    if (left.specifier !== right.specifier) return left.specifier < right.specifier ? -1 : 1;
    return (left.targetFile ?? '') < (right.targetFile ?? '') ? -1 : 1;
  });
  return { dependencies, dynamicImports, unresolved, crossRootEdges };
}

/** Project-relative POSIX path of a resolved file, or null when outside. */
export function projectRelative(input: {
  projectRoot: string;
  absolutePath: string;
}): string | null {
  if (!isInside(input.projectRoot, input.absolutePath)) return null;
  return toPosix(path.relative(input.projectRoot, input.absolutePath));
}

export interface VueScriptDependencyInput {
  projectRoot: string;
  rootAbs: string;
  rootId: string;
  vueFiles: readonly ScannedFile[];
  compilerOptions: ts.CompilerOptions;
  scannedPaths: ReadonlySet<string>;
  styleExtensions: ReadonlySet<string>;
  /** Resolves bare workspace-package specifiers (docs/05 5.7). */
  crossRoot?: CrossRootResolver | null;
}

export interface VueScriptDependencyResult {
  dependencies: DependencyRecord[];
  unresolved: number;
  dynamicImports: number;
  crossRootEdges: number;
}

interface ScriptRegion {
  start: number;
  text: string;
}

function scriptRegions(source: string): ScriptRegion[] {
  const regions: ScriptRegion[] = [];
  const pattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source)) !== null) {
    const inner = match[1] ?? '';
    const matchIndex = match.index ?? 0;
    const relative = match[0].indexOf(inner);
    regions.push({ start: matchIndex + (relative < 0 ? 0 : relative), text: inner });
  }
  return regions;
}

function offsetPosition(source: string, offset: number): { line: number; col: number } {
  const before = source.slice(0, offset);
  const line = before.split('\n').length;
  const lastBreak = before.lastIndexOf('\n');
  return { line, col: offset - (lastBreak + 1) };
}

/**
 * `.vue` files are not part of the TypeScript program, so the TS dependency
 * pass never sees `<script>` imports. Parse each SFC's script block and emit
 * file-level edges — including `.vue` -> `.vue` component imports, which used
 * to be missing from `nex deps` and `impact`.
 */
export function extractVueScriptDependencies(
  input: VueScriptDependencyInput,
): VueScriptDependencyResult {
  const dependencies: DependencyRecord[] = [];
  let unresolved = 0;
  let dynamicImports = 0;
  let crossRootEdges = 0;

  for (const file of input.vueFiles) {
    let source: string;
    try {
      source = fs.readFileSync(file.absolutePath, 'utf8');
    } catch {
      continue;
    }
    for (const region of scriptRegions(source)) {
      const scriptFile = ts.createSourceFile(
        `${file.path}?script`,
        region.text,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );
      const collected: Array<{
        specifier: string;
        depType: DependencyType;
        dynamic: boolean;
        offset: number;
      }> = [];
      for (const statement of scriptFile.statements) {
        if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
          collected.push({
            specifier: statement.moduleSpecifier.text,
            depType: statement.importClause?.isTypeOnly === true ? 'import-type' : 'import',
            dynamic: false,
            offset: statement.moduleSpecifier.getStart(scriptFile),
          });
          continue;
        }
        if (
          ts.isExportDeclaration(statement) &&
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteral(statement.moduleSpecifier)
        ) {
          collected.push({
            specifier: statement.moduleSpecifier.text,
            depType: 'export',
            dynamic: false,
            offset: statement.moduleSpecifier.getStart(scriptFile),
          });
        }
      }
      const stack: ts.Node[] = [scriptFile];
      while (stack.length > 0) {
        const node = stack.pop() as ts.Node;
        if (ts.isCallExpression(node) && node.arguments.length === 1) {
          const argument = node.arguments[0] as ts.Node;
          if (
            ts.isStringLiteral(argument) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword
          ) {
            collected.push({
              specifier: argument.text,
              depType: 'dynamic-import',
              dynamic: true,
              offset: argument.getStart(scriptFile),
            });
          }
        }
        for (const child of node.getChildren(scriptFile)) stack.push(child);
      }

      for (const raw of collected) {
        if (isStyleSpecifier(raw.specifier, input.styleExtensions)) continue;
        if (raw.dynamic) dynamicImports += 1;
        // `file.path` is project-relative; under a nested root
        // (`rootPath !== '.'`) joining it with `rootAbs` prefixes the root twice
        // and every `<script>` import fails to resolve (docs/24 §24.4).
        const absoluteScript = file.absolutePath;
        const resolved = ts.resolveModuleName(
          raw.specifier,
          absoluteScript,
          input.compilerOptions,
          ts.sys,
        ).resolvedModule;
        const vueResolved =
          resolved === undefined
            ? resolveVueSpecifier({
                specifier: raw.specifier,
                sourceFileName: absoluteScript,
                projectRoot: input.projectRoot,
                rootDirectory: input.rootAbs,
                compilerOptions: input.compilerOptions,
                scannedPaths: input.scannedPaths,
              })
            : null;
        const resolvedFile =
          resolved !== undefined
            ? path.resolve(resolved.resolvedFileName)
            : vueResolved === null
              ? null
              : path.resolve(vueResolved);
        const position = offsetPosition(source, region.start + raw.offset);
        const isRelative = raw.specifier.startsWith('.') || raw.specifier.startsWith('/');
        if (resolvedFile !== null) {
          const targetRelative = relativePosix(input.projectRoot, resolvedFile);
          if (input.scannedPaths.has(targetRelative)) {
            const relationClass = raw.dynamic ? 'dynamic-unresolved' : 'certain';
            if (raw.dynamic) unresolved += 1;
            dependencies.push({
              sourceFile: file.path,
              targetFile: targetRelative,
              sourceRootId: input.rootId,
              targetRootId: input.rootId,
              isCrossRoot: false,
              depType: raw.depType,
              specifier: raw.specifier,
              relationClass,
              confidence: raw.dynamic ? 'unresolved' : 'typed',
              analysisEngine: 'vue-script',
              line: position.line,
              col: position.col,
              unresolvedReason: raw.dynamic ? 'dynamic-import' : null,
              evidence: evidence(raw.dynamic ? 'dynamic-import' : null, [
                'vue-script-ast',
                'types-resolved',
              ]),
            });
            continue;
          }
          // ANX-B09: a relative import that resolves to a real file outside this
          // root's scanned set must use the same classification as the ts-ast
          // chain (`outside-root` / `target-not-covered`), not `not-found`, and
          // it must be eligible for the multi-root blind-spot group.
          if (isRelative) {
            const insideRoot = isInside(input.rootAbs, resolvedFile);
            unresolved += 1;
            dependencies.push({
              sourceFile: file.path,
              targetFile: null,
              sourceRootId: input.rootId,
              targetRootId: null,
              isCrossRoot: false,
              depType: raw.depType,
              specifier: raw.specifier,
              relationClass: 'dynamic-unresolved',
              confidence: 'unresolved',
              analysisEngine: 'vue-script',
              line: position.line,
              col: position.col,
              unresolvedReason: insideRoot ? 'target-not-covered' : 'outside-root',
              evidence: evidence(insideRoot ? 'ignored' : 'out-of-scope', [
                'vue-script-ast',
                insideRoot ? 'target-not-scanned' : 'module-resolution-outside-root',
              ]),
            });
            continue;
          }
        }
        // A bare specifier that names a workspace package is a cross-root edge,
        // not an external library. Without this branch the edge is silently
        // dropped (`!isRelative` below) because the target lives outside this
        // root's scan set — the component-library + docs-site case in docs/05 5.7.
        const crossSplit = splitSpecifier(raw.specifier);
        const crossRoot =
          crossSplit !== null && input.crossRoot?.hasPackage(crossSplit.packageName) === true
            ? input.crossRoot.resolve(raw.specifier)
            : null;
        if (crossRoot !== null) {
          if (crossRoot.relationClass === 'certain') crossRootEdges += 1;
          else unresolved += 1;
          dependencies.push({
            sourceFile: file.path,
            targetFile: crossRoot.targetFile,
            sourceRootId: input.rootId,
            targetRootId: crossRoot.targetRootId,
            isCrossRoot: true,
            depType: 'cross-package',
            specifier: raw.specifier,
            relationClass: crossRoot.relationClass,
            confidence: crossRoot.confidence,
            analysisEngine: 'vue-script',
            line: position.line,
            col: position.col,
            unresolvedReason: crossRoot.unresolvedReason,
            evidence: {
              sourceOfTruth: 'package-boundary',
              analysisVersion: PACKAGE_BOUNDARY_ANALYZER_VERSION,
              constraints: ['declared-dependency', 'exports-resolved'],
              missReason: crossRoot.unresolvedReason,
            },
          });
          continue;
        }
        // An unresolved bare specifier is normally an external package (no edge,
        // no noise). A `.vue` specifier is different: docs/08 §8.4 requires its
        // resolution failure to stay visible as a not-found edge.
        if (!isRelative && !isVueSpecifier(raw.specifier)) continue;
        unresolved += 1;
        dependencies.push({
          sourceFile: file.path,
          targetFile: null,
          sourceRootId: input.rootId,
          targetRootId: null,
          isCrossRoot: false,
          depType: raw.depType,
          specifier: raw.specifier,
          relationClass: 'dynamic-unresolved',
          confidence: 'unresolved',
          analysisEngine: 'vue-script',
          line: position.line,
          col: position.col,
          unresolvedReason: 'not-found',
          evidence: evidence('not-found', ['vue-script-ast', 'module-resolution-failed']),
        });
      }
    }
  }
  return { dependencies, unresolved, dynamicImports, crossRootEdges };
}
