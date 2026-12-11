import path from 'node:path';

import ts from 'typescript';

import type { CallRecord, Confidence, DeclarationRecord, RelationClass } from '../model.js';
import { ANALYZER_VERSION } from '../index/analyzer.js';
import { isInside, relativePosix } from '../util/paths.js';
import type { IdentityAssignment } from '../index/mapping.js';
import {
  generatedToSource,
  isInsideTemplate,
  offsetToPosition,
  type VueProjection,
} from '../vue/project.js';
import { frameworkCalleeReason, type MissReason } from './reasons.js';

export interface CallExtractionInput {
  program: ts.Program;
  checker: ts.TypeChecker;
  projectRoot: string;
  rootAbs: string;
  assignments: readonly IdentityAssignment[];
  /** Call candidates already extracted from Vue shadow programs (docs/08 8.1). */
  vueScriptCalls?: readonly VueCallCandidate[];
}

export interface CallExtractionResult {
  calls: CallRecord[];
  byResolution: Record<Confidence, number>;
  unresolved: number;
}

interface DeclarationIndex {
  byAnchor: Map<string, string>;
  byPath: Map<string, DeclarationRecord[]>;
  byNameByPath: Map<string, Map<string, DeclarationRecord[]>>;
}

function anchorKey(relativePath: string, line: number, col: number): string {
  return `${relativePath}:${line}:${col}`;
}

function nameNodeOf(declaration: ts.Declaration): ts.Node | null {
  const name = (declaration as ts.NamedDeclaration).name;
  return name ?? null;
}

function buildIndex(assignments: readonly IdentityAssignment[]): DeclarationIndex {
  const byAnchor = new Map<string, string>();
  const byPath = new Map<string, DeclarationRecord[]>();
  const byNameByPath = new Map<string, Map<string, DeclarationRecord[]>>();
  for (const assignment of assignments) {
    const declaration = assignment.declaration;
    const relative = declaration.path.replaceAll('\\\\', '/');
    byAnchor.set(
      anchorKey(relative, declaration.nameLine, declaration.nameCol),
      assignment.symbolId,
    );
    const list = byPath.get(relative) ?? [];
    list.push(declaration);
    byPath.set(relative, list);
    const names = byNameByPath.get(relative) ?? new Map<string, DeclarationRecord[]>();
    const nameList = names.get(declaration.name) ?? [];
    nameList.push(declaration);
    names.set(declaration.name, nameList);
    byNameByPath.set(relative, names);
  }
  for (const list of byPath.values()) {
    list.sort((left, right) => left.startOffset - right.startOffset);
  }
  return { byAnchor, byPath, byNameByPath };
}

function findEnclosing(
  declarations: readonly DeclarationRecord[] | undefined,
  offset: number,
): DeclarationRecord | null {
  if (declarations === undefined) return null;
  let best: DeclarationRecord | null = null;
  let low = 0;
  let high = declarations.length - 1;
  let candidate = -1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const current = declarations[middle] as DeclarationRecord;
    if (current.startOffset <= offset) {
      candidate = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  for (let index = candidate; index >= 0; index -= 1) {
    const current = declarations[index] as DeclarationRecord;
    if (current.endOffset <= offset) break;
    if (offset >= current.startOffset && offset < current.endOffset) {
      if (best === null || current.startOffset > best.startOffset) best = current;
    }
  }
  return best;
}

function symbolIdForDeclaration(
  declaration: ts.Declaration,
  projectRoot: string,
  index: DeclarationIndex,
): { symbolId: string | null; path: string | null } {
  const sourceFile = declaration.getSourceFile();
  const nameNode = nameNodeOf(declaration);
  if (nameNode === null) return { symbolId: null, path: null };
  const position = sourceFile.getLineAndCharacterOfPosition(nameNode.getStart(sourceFile));
  const relative = relativePosix(projectRoot, sourceFile.fileName);
  const symbolId =
    index.byAnchor.get(anchorKey(relative, position.line + 1, position.character)) ?? null;
  return { symbolId, path: relative };
}

function calleeSymbolOf(checker: ts.TypeChecker, expression: ts.Expression): ts.Symbol | null {
  let symbol: ts.Symbol | undefined;
  if (ts.isPropertyAccessExpression(expression)) {
    symbol = checker.getSymbolAtLocation(expression.name);
  } else if (ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression;
    if (argument !== undefined && ts.isStringLiteralLike(argument)) {
      symbol = checker.getSymbolAtLocation(argument);
    }
  } else {
    symbol = checker.getSymbolAtLocation(expression);
  }
  if (symbol === undefined) return null;
  let target = symbol;
  if ((target.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      target = checker.getAliasedSymbol(target);
    } catch {
      // unresolved alias: keep the original symbol
    }
  }
  return target;
}

function resolvedSymbolId(
  checker: ts.TypeChecker,
  expression: ts.Expression,
  projectRoot: string,
  index: DeclarationIndex,
): { symbolId: string | null; path: string | null; symbol: ts.Symbol | null } {
  const target = calleeSymbolOf(checker, expression);
  if (target === null) return { symbolId: null, path: null, symbol: null };
  for (const declaration of target.declarations ?? []) {
    const mapped = symbolIdForDeclaration(declaration, projectRoot, index);
    if (mapped.symbolId !== null) {
      return { symbolId: mapped.symbolId, path: mapped.path, symbol: target };
    }
  }
  return { symbolId: null, path: null, symbol: target };
}

function expressionName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression !== undefined &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return null;
}

function isDynamicCallee(expression: ts.Expression): string | null {
  if (ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression;
    if (argument === undefined || !ts.isStringLiteralLike(argument)) return 'dynamic-callee';
  }
  if (ts.isIdentifier(expression)) {
    if (expression.text === 'eval') return 'eval';
    if (expression.text === 'Function') return 'reflection';
  }
  if (ts.isPropertyAccessExpression(expression)) {
    if (expression.name.text === 'call' || expression.name.text === 'apply') {
      return 'dynamic-call-target';
    }
  }
  return null;
}

function relationFor(resolution: Confidence): RelationClass {
  if (resolution === 'direct' || resolution === 'typed') return 'certain';
  if (resolution === 'heuristic') return 'heuristic';
  return 'dynamic-unresolved';
}

/**
 * ANX-B03: an external callee is normally outside the project call graph, but
 * documented dynamic classes (provide/inject, event bus, runtime registration,
 * reflection) must still be recorded as unresolved so the blind-spot inventory
 * can report them instead of silently dropping the relation
 * (docs/08-relations.md §8.2).
 */
function frameworkReasonFor(expression: ts.Expression): MissReason | null {
  if (ts.isIdentifier(expression)) {
    return frameworkCalleeReason({
      identifier: expression.text,
      property: null,
      receiverName: null,
    });
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return frameworkCalleeReason({
      identifier: null,
      property: expression.name.text,
      receiverName: ts.isIdentifier(expression.expression) ? expression.expression.text : null,
    });
  }
  return null;
}

/** Project-relative source anchor of a callee declaration. */
export interface VueCallAnchor {
  path: string;
  nameLine: number;
  nameCol: number;
}

/**
 * One `CallExpression`/`NewExpression` found in a Vue shadow program and mapped
 * back to `.vue` source coordinates. Symbol identity is resolved later against
 * `IdentityAssignment[]`, because assignments are computed after the shadow
 * program has been released (docs/04-architecture.md 4.1.1).
 */
export interface VueCallCandidate {
  callerFile: string;
  /** UTF-16 offset of the callee expression in the `.vue` source. */
  sourceOffset: number;
  line: number;
  col: number;
  calleeName: string | null;
  dynamicReason: string | null;
  calleeAnchors: readonly VueCallAnchor[];
  symbolFound: boolean;
  hasDeclarations: boolean;
}

export interface VueCallExtractionInput {
  program: ts.Program;
  projectRoot: string;
  rootAbs: string;
  projections: readonly VueProjection[];
  /** Project-relative `.vue` path -> absolute shadow implementation file. */
  shadowAbsoluteByProjectPath: ReadonlyMap<string, string>;
}

function shadowDeclarationAnchor(
  declaration: ts.Declaration,
  input: VueCallExtractionInput,
  shadowToProjection: ReadonlyMap<string, VueProjection>,
): VueCallAnchor | null {
  const nameNode = nameNodeOf(declaration);
  if (nameNode === null) return null;
  const declarationFile = declaration.getSourceFile();
  const absolute = path.resolve(declarationFile.fileName);
  let projection = shadowToProjection.get(absolute);
  if (projection === undefined && absolute.endsWith('.d.vue.ts')) {
    projection = shadowToProjection.get(path.resolve(absolute.replace(/\.d\.vue\.ts$/, '.vue.ts')));
  }
  if (projection !== undefined) {
    const sourceOffset = generatedToSource(projection, nameNode.getStart(declarationFile));
    if (sourceOffset === null || isInsideTemplate(projection, sourceOffset)) return null;
    const position = offsetToPosition(projection.sourceLineStarts, sourceOffset);
    return { path: projection.path, nameLine: position.line, nameCol: position.col };
  }
  if (declarationFile.isDeclarationFile || !isInside(input.rootAbs, declarationFile.fileName)) {
    return null;
  }
  const position = declarationFile.getLineAndCharacterOfPosition(
    nameNode.getStart(declarationFile),
  );
  return {
    path: relativePosix(input.projectRoot, declarationFile.fileName),
    nameLine: position.line + 1,
    nameCol: position.character,
  };
}

/**
 * Walks only the shadow implementation files (`<vue>.vue.ts`) for script calls
 * and maps each callee expression back to `.vue` source coordinates. Template
 * expressions are rejected via `isInsideTemplate`; compiler-generated helpers
 * fail `generatedToSource` and are skipped. docs/08 8.1: no call edge may be
 * invented for template code.
 */
export function collectVueScriptCalls(input: VueCallExtractionInput): VueCallCandidate[] {
  const projectionByPath = new Map(input.projections.map((entry) => [entry.path, entry]));
  const shadowToProjection = new Map<string, VueProjection>();
  for (const [projectPath, absolute] of input.shadowAbsoluteByProjectPath) {
    const projection = projectionByPath.get(projectPath);
    if (projection !== undefined) shadowToProjection.set(path.resolve(absolute), projection);
  }
  const checker = input.program.getTypeChecker();
  const candidates: VueCallCandidate[] = [];
  const seen = new Set<string>();

  for (const projection of input.projections) {
    const shadowAbsolute = input.shadowAbsoluteByProjectPath.get(projection.path);
    if (shadowAbsolute === undefined) continue;
    const sourceFile = input.program.getSourceFile(shadowAbsolute);
    if (sourceFile === undefined) continue;
    const stack: ts.Node[] = [sourceFile];
    while (stack.length > 0) {
      const node = stack.pop() as ts.Node;
      const isCall =
        (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
        !(ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword);
      if (isCall) {
        const call = node as ts.CallExpression | ts.NewExpression;
        const expression = call.expression;
        const sourceOffset = generatedToSource(projection, expression.getStart(sourceFile));
        if (sourceOffset !== null && !isInsideTemplate(projection, sourceOffset)) {
          const key = `${projection.path}\u0000${sourceOffset}`;
          if (!seen.has(key)) {
            seen.add(key);
            const position = offsetToPosition(projection.sourceLineStarts, sourceOffset);
            const symbol = calleeSymbolOf(checker, expression);
            const anchors: VueCallAnchor[] = [];
            for (const declaration of symbol?.declarations ?? []) {
              const anchor = shadowDeclarationAnchor(declaration, input, shadowToProjection);
              if (anchor !== null) anchors.push(anchor);
            }
            candidates.push({
              callerFile: projection.path,
              sourceOffset,
              line: position.line,
              col: position.col,
              calleeName: expressionName(expression),
              dynamicReason: isDynamicCallee(expression),
              calleeAnchors: anchors,
              symbolFound: symbol !== null,
              hasDeclarations: (symbol?.declarations?.length ?? 0) > 0,
            });
          }
        }
      }
      const children = node.getChildren(sourceFile);
      for (let index = children.length - 1; index >= 0; index -= 1) {
        stack.push(children[index] as ts.Node);
      }
    }
  }
  return candidates;
}

/**
 * Static call graph for TS/TSX (docs/08-relations.md 8.1). The walk is
 * iterative; Vue script calls are deliberately not invented here.
 */
export function extractCalls(input: CallExtractionInput): CallExtractionResult {
  const index = buildIndex(input.assignments);
  const calls: CallRecord[] = [];
  const byResolution: Record<Confidence, number> = {
    direct: 0,
    typed: 0,
    heuristic: 0,
    unresolved: 0,
  };
  let unresolved = 0;

  const sourceFiles = input.program
    .getSourceFiles()
    .filter(
      (sourceFile) => !sourceFile.isDeclarationFile && isInside(input.rootAbs, sourceFile.fileName),
    )
    .sort((left, right) => (left.fileName < right.fileName ? -1 : 1));

  for (const sourceFile of sourceFiles) {
    const callerFile = relativePosix(input.projectRoot, sourceFile.fileName);
    const declarations = index.byPath.get(callerFile);
    const stack: ts.Node[] = [sourceFile];
    while (stack.length > 0) {
      const node = stack.pop() as ts.Node;
      const isCall =
        (ts.isCallExpression(node) || ts.isNewExpression(node)) &&
        !(ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword);
      if (isCall) {
        const call = node as ts.CallExpression | ts.NewExpression;
        const expression = call.expression;
        const position = sourceFile.getLineAndCharacterOfPosition(expression.getStart(sourceFile));
        const caller = findEnclosing(declarations, expression.getStart(sourceFile));
        const callerSymbolId =
          caller === null
            ? null
            : (index.byAnchor.get(anchorKey(callerFile, caller.nameLine, caller.nameCol)) ?? null);
        const dynamicReason = isDynamicCallee(expression);
        const resolved = resolvedSymbolId(input.checker, expression, input.projectRoot, index);
        let resolution: Confidence;
        let calleeSymbolId: string | null = null;
        let calleeFile: string | null = null;
        let reason: string | null = null;
        if (dynamicReason !== null) {
          resolution = 'unresolved';
          reason = dynamicReason;
        } else if (resolved.symbolId !== null) {
          calleeSymbolId = resolved.symbolId;
          calleeFile = resolved.path;
          resolution = calleeFile === callerFile ? 'direct' : 'typed';
        } else if (resolved.symbol !== null && (resolved.symbol.declarations?.length ?? 0) === 0) {
          // Transient symbols (for example a property on `any`) have no
          // declaration. A unique same-file name is the only honest evidence.
          const name = expressionName(expression);
          const candidates =
            name === null ? [] : (index.byNameByPath.get(callerFile)?.get(name) ?? []);
          if (candidates.length === 1) {
            const candidate = candidates[0] as DeclarationRecord;
            calleeSymbolId =
              index.byAnchor.get(anchorKey(callerFile, candidate.nameLine, candidate.nameCol)) ??
              null;
            calleeFile = candidate.path;
            resolution = calleeSymbolId === null ? 'unresolved' : 'heuristic';
            if (resolution === 'unresolved') reason = 'unresolved-symbol';
          } else {
            resolution = 'unresolved';
            reason = 'unresolved-symbol';
          }
        } else if (resolved.symbol !== null) {
          // A symbol exists but is external (lib / node_modules): not a project
          // call edge and not a blind spot.
          resolution = 'typed';
          calleeSymbolId = null;
        } else {
          const name = expressionName(expression);
          const candidates =
            name === null ? [] : (index.byNameByPath.get(callerFile)?.get(name) ?? []);
          if (candidates.length === 1) {
            const candidate = candidates[0] as DeclarationRecord;
            calleeSymbolId =
              index.byAnchor.get(anchorKey(callerFile, candidate.nameLine, candidate.nameCol)) ??
              null;
            calleeFile = candidate.path;
            resolution = calleeSymbolId === null ? 'unresolved' : 'heuristic';
            if (resolution === 'unresolved') reason = 'unresolved-symbol';
          } else {
            resolution = 'unresolved';
            reason = 'unresolved-symbol';
          }
        }
        if (calleeSymbolId === null && resolution !== 'unresolved') {
          // External project call (lib / node_modules). Keep the call edge only
          // when the callee shape is a documented dynamic class (ANX-B03);
          // otherwise skip rather than emit a misleading unresolved row.
          const frameworkReason = frameworkReasonFor(expression);
          if (frameworkReason === null) {
            const children = node.getChildren(sourceFile);
            for (let indexChild = children.length - 1; indexChild >= 0; indexChild -= 1) {
              stack.push(children[indexChild] as ts.Node);
            }
            continue;
          }
          resolution = 'unresolved';
          reason = frameworkReason;
        }
        const relationClass = relationFor(resolution);
        if (resolution === 'unresolved') unresolved += 1;
        byResolution[resolution] += 1;
        calls.push({
          callerSymbolId,
          calleeSymbolId,
          callerFile,
          calleeFile,
          line: position.line + 1,
          col: position.character,
          resolution,
          relationClass,
          confidence: resolution,
          analysisEngine: 'ts-ast',
          unresolvedReason: reason,
          evidence: {
            sourceOfTruth: 'ts-ast',
            analysisVersion: ANALYZER_VERSION.typescript,
            constraints: ['types-resolved'],
            missReason: reason,
          },
        });
      }
      const children = node.getChildren(sourceFile);
      for (let indexChild = children.length - 1; indexChild >= 0; indexChild -= 1) {
        stack.push(children[indexChild] as ts.Node);
      }
    }
  }

  for (const candidate of input.vueScriptCalls ?? []) {
    const callerFile = candidate.callerFile;
    const declarations = index.byPath.get(callerFile);
    const caller = findEnclosing(declarations, candidate.sourceOffset);
    const callerSymbolId =
      caller === null
        ? null
        : (index.byAnchor.get(anchorKey(callerFile, caller.nameLine, caller.nameCol)) ?? null);
    let resolution: Confidence;
    let calleeSymbolId: string | null = null;
    let calleeFile: string | null = null;
    let reason: string | null = null;
    if (candidate.dynamicReason !== null) {
      resolution = 'unresolved';
      reason = candidate.dynamicReason;
    } else {
      let matched: { symbolId: string; path: string } | null = null;
      for (const anchor of candidate.calleeAnchors) {
        const symbolId = index.byAnchor.get(
          anchorKey(anchor.path, anchor.nameLine, anchor.nameCol),
        );
        if (symbolId !== undefined) {
          matched = { symbolId, path: anchor.path };
          break;
        }
      }
      if (matched !== null) {
        calleeSymbolId = matched.symbolId;
        calleeFile = matched.path;
        resolution = calleeFile === callerFile ? 'direct' : 'typed';
      } else if (candidate.symbolFound && candidate.hasDeclarations) {
        // The declaration exists but the identity index cannot map it (for
        // example a function-local declaration). Skip rather than invent a
        // call edge; docs/08 8.1 "宁可少给，也不能错给". Vue framework APIs
        // (provide/inject, bus.on, ...) are still recorded as a documented
        // dynamic class (ANX-B03).
        const frameworkReason = frameworkCalleeReason({
          identifier: candidate.calleeName,
          property: null,
          receiverName: null,
        });
        if (frameworkReason === null) continue;
        resolution = 'unresolved';
        reason = frameworkReason;
      } else {
        const candidates =
          candidate.calleeName === null
            ? []
            : (index.byNameByPath.get(callerFile)?.get(candidate.calleeName) ?? []);
        if (candidates.length === 1) {
          const declaration = candidates[0] as DeclarationRecord;
          calleeSymbolId =
            index.byAnchor.get(anchorKey(callerFile, declaration.nameLine, declaration.nameCol)) ??
            null;
          calleeFile = declaration.path;
          resolution = calleeSymbolId === null ? 'unresolved' : 'heuristic';
          if (resolution === 'unresolved') reason = 'unresolved-symbol';
        } else {
          resolution = 'unresolved';
          reason = 'unresolved-symbol';
        }
      }
    }
    if (calleeSymbolId === null && resolution !== 'unresolved') continue;
    const relationClass = relationFor(resolution);
    if (resolution === 'unresolved') unresolved += 1;
    byResolution[resolution] += 1;
    calls.push({
      callerSymbolId,
      calleeSymbolId,
      callerFile,
      calleeFile,
      line: candidate.line,
      col: candidate.col,
      resolution,
      relationClass,
      confidence: resolution,
      analysisEngine: 'vue-script',
      unresolvedReason: reason,
      evidence: {
        sourceOfTruth: 'vue-script',
        analysisVersion: ANALYZER_VERSION.typescript,
        constraints: ['vue-script-ast', 'types-resolved'],
        missReason: reason,
      },
    });
  }

  calls.sort((left, right) => {
    if (left.callerFile !== right.callerFile) return left.callerFile < right.callerFile ? -1 : 1;
    if (left.line !== right.line) return left.line - right.line;
    if (left.col !== right.col) return left.col - right.col;
    return (left.calleeSymbolId ?? '') < (right.calleeSymbolId ?? '') ? -1 : 1;
  });
  return { calls, byResolution, unresolved };
}
