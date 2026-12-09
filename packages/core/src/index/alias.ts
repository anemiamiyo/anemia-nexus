import type { DeclarationRecord } from '../model.js';
import type { IdentityAssignment } from './mapping.js';

/**
 * An import binding that aliases another declaration. The field is attached by
 * the Vue collector (`VueDeclaration.importAlias`); plain TS declarations never
 * carry it because `collectDeclarations` does not index imports.
 */
export interface ImportAliasLike {
  importAlias?: {
    module: string;
    imported: string;
    targetPath: string | null;
  };
}

export function importAliasOf(
  declaration: DeclarationRecord,
): { module: string; imported: string; targetPath: string | null } | undefined {
  return (declaration as DeclarationRecord & ImportAliasLike).importAlias;
}

export interface ImportAliasRedirect {
  /** Import-binding symbolId -> symbolId every edge must point at. */
  redirect: Map<string, string>;
  /** Bindings folded into an in-root declaration they point at. */
  folded: number;
  /** Duplicate boundary bindings collapsed into one canonical symbol. */
  collapsed: number;
}

function compareDeclarations(left: DeclarationRecord, right: DeclarationRecord): number {
  if (left.path !== right.path) return left.path < right.path ? -1 : 1;
  if (left.startLine !== right.startLine) return left.startLine - right.startLine;
  return left.startCol - right.startCol;
}

/**
 * Import bindings are aliases, not declarations (docs/08-relations.md: explicit
 * `import`/`export` edges are relations, and docs/05-data-model.md 5.9 forbids
 * materializing a foreign root's symbols).
 *
 * The binding symbol itself stays queryable — the Vue oracle counts top-level
 * script bindings — but every relation it anchors is redirected:
 *
 * - A binding that resolves inside the indexed root redirects to the target
 *   declaration, so a template `component-use` points at the component symbol
 *   instead of a per-file import binding.
 * - A binding that resolves outside the root redirects to the canonical
 *   boundary binding for its `module + imported name` pair, so six files
 *   importing the same external component no longer produce six `#hash`
 *   variants (docs/05-data-model.md 5.9).
 */
export function computeImportAliasRedirect(
  assignments: readonly IdentityAssignment[],
): ImportAliasRedirect {
  const ordered = [...assignments].sort((left, right) =>
    compareDeclarations(left.declaration, right.declaration),
  );
  const components = new Map<string, string>();
  const named = new Map<string, string>();
  const defaults = new Map<string, string>();
  for (const assignment of ordered) {
    if (importAliasOf(assignment.declaration) !== undefined) continue;
    const declaration = assignment.declaration;
    if (declaration.kind === 'component') components.set(declaration.path, assignment.symbolId);
    named.set(`${declaration.path}\u0000${declaration.name}`, assignment.symbolId);
    if (declaration.exportKind === 'default') {
      defaults.set(declaration.path, assignment.symbolId);
    }
  }

  const redirect = new Map<string, string>();
  const canonicalByKey = new Map<string, string>();
  let folded = 0;
  let collapsed = 0;
  for (const assignment of ordered) {
    const alias = importAliasOf(assignment.declaration);
    if (alias === undefined) continue;
    let target: string | null = null;
    if (alias.targetPath !== null) {
      if (alias.targetPath.toLowerCase().endsWith('.vue')) {
        target = components.get(alias.targetPath) ?? null;
      }
      if (target === null) {
        target =
          alias.imported === 'default'
            ? (defaults.get(alias.targetPath) ?? null)
            : (named.get(`${alias.targetPath}\u0000${alias.imported}`) ?? null);
      }
    }
    if (target !== null) {
      if (target !== assignment.symbolId) {
        redirect.set(assignment.symbolId, target);
        folded += 1;
      }
      continue;
    }
    const key = `${alias.module}\u0000${alias.imported}`;
    const first = canonicalByKey.get(key);
    if (first === undefined) {
      canonicalByKey.set(key, assignment.symbolId);
      continue;
    }
    if (first !== assignment.symbolId) {
      redirect.set(assignment.symbolId, first);
      collapsed += 1;
    }
  }
  return { redirect, folded, collapsed };
}
