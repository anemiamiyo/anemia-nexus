import path from 'node:path';
import ts from 'typescript';

import type { ReferenceRecord } from '../model.js';
import { isInside, relativePosix } from '../util/paths.js';
import { resolveVueSpecifier } from './dependencies.js';

export interface VueImportReferenceInput {
  projectRoot: string;
  rootAbs: string;
  buildId: string;
  program: ts.Program;
  compilerOptions: ts.CompilerOptions;
  scannedPaths: ReadonlySet<string>;
  /** Project-relative `.vue` path -> component symbolId. */
  componentSymbolByPath: ReadonlyMap<string, string>;
}

interface ImportBinding {
  nameNode: ts.Node;
  imported: string;
}

function importBindings(statement: ts.ImportDeclaration): ImportBinding[] {
  const clause = statement.importClause;
  if (clause === undefined) return [];
  const bindings: ImportBinding[] = [];
  if (clause.name !== undefined) bindings.push({ nameNode: clause.name, imported: 'default' });
  const named = clause.namedBindings;
  if (named === undefined) return bindings;
  if (ts.isNamedImports(named)) {
    for (const element of named.elements) {
      bindings.push({
        nameNode: element.name,
        imported: element.propertyName?.text ?? element.name.text,
      });
    }
  } else {
    bindings.push({ nameNode: named.name, imported: '*' });
  }
  return bindings;
}

/**
 * Explicit `.vue` imports are certain import edges (docs/08-relations.md 8.1).
 * TypeScript cannot resolve `.vue`, so the symbol pipeline never sees them;
 * this pass turns each import binding into a reference to the SFC component so
 * `references` and `impact` do not silently miss the consumer.
 */
export function collectVueImportReferences(input: VueImportReferenceInput): ReferenceRecord[] {
  const references: ReferenceRecord[] = [];
  const seen = new Set<string>();
  const sourceFiles = input.program
    .getSourceFiles()
    .filter(
      (sourceFile) => !sourceFile.isDeclarationFile && isInside(input.rootAbs, sourceFile.fileName),
    )
    .sort((left, right) => (left.fileName < right.fileName ? -1 : 1));

  for (const sourceFile of sourceFiles) {
    for (const statement of sourceFile.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      if (!specifier.toLowerCase().endsWith('.vue')) continue;
      const resolved = resolveVueSpecifier({
        specifier,
        sourceFileName: sourceFile.fileName,
        projectRoot: input.projectRoot,
        compilerOptions: input.compilerOptions,
        scannedPaths: input.scannedPaths,
      });
      if (resolved === null) continue;
      const targetPath = relativePosix(input.projectRoot, path.resolve(resolved));
      const targetSymbolId = input.componentSymbolByPath.get(targetPath);
      if (targetSymbolId === undefined) continue;
      const sourceFileRelative = relativePosix(input.projectRoot, sourceFile.fileName);
      for (const binding of importBindings(statement)) {
        const position = sourceFile.getLineAndCharacterOfPosition(
          binding.nameNode.getStart(sourceFile),
        );
        const line = position.line + 1;
        const col = position.character;
        const key = `${sourceFileRelative}\u0000${line}\u0000${col}\u0000${targetSymbolId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        references.push({
          targetSymbolId,
          targetScipSymbol: null,
          sourceSymbolId: null,
          sourceFile: sourceFileRelative,
          kind: 'import',
          role: 'import',
          relationClass: 'certain',
          confidence: 'typed',
          analysisEngine: 'ts-ast',
          line,
          col,
          unresolvedReason: null,
          buildId: input.buildId,
        });
      }
    }
  }
  return references;
}
