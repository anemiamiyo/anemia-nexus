import ts from 'typescript';

import { parse as parseSfcDescriptor } from '@vue/compiler-sfc';

import type { DeclarationRecord } from '../model.js';
import { contentHash } from '../util/hash.js';
import { collectDeclarationNodesFromSourceFile, declarationSignatureText } from './declarations.js';
import { locatorKey } from './mapping.js';
import { computeAnonymousSymbolId, computeSymbolId } from './symbol-id.js';

/**
 * Experimental **narrow file fast path** ("方案 D", docs/24-implementation-status.md §24.4).
 *
 * This module is deliberately pure: source texts in, decision out. It never
 * reads the filesystem, the database or any global state, so every rule below
 * is unit-testable. The build layer is responsible for obtaining the previous
 * committed source text and for falling back to a full root rebuild whenever
 * this module does not answer `eligible: true`.
 *
 * Scope (v1): a single `.ts` / `.tsx` file whose only edits are inside
 * function-like bodies, with an unchanged export set, unchanged declaration
 * signatures, unchanged top-level structure and unchanged import/export
 * declarations. `.vue` is evaluated (so the reason codes are meaningful) but
 * always ends in `vue-scip-full-required`: a `.vue` script edit cannot be
 * re-analysed without the whole-SFC shadow SCIP, whose symbol strings are
 * scoped to the per-build shadow directory.
 *
 * Nothing here may be treated as a performance promise: the flag is off by
 * default and every uncertainty falls back to the existing root rebuild.
 */

/** Internal switch; intentionally not part of the public CLI or config schema. */
export const FILE_FASTPATH_ENV = 'NEXUS_FILE_FASTPATH';

export function fileFastPathEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[FILE_FASTPATH_ENV];
  if (raw === undefined) return false;
  const value = raw.trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

/**
 * Every reason code is a distinct, stable string so logs and tests can assert
 * on the exact cause instead of a free-form message.
 */
export type FastPathReasonCode =
  | 'not-a-single-file'
  | 'file-added'
  | 'file-deleted'
  | 'file-renamed'
  | 'unsupported-file-type'
  | 'old-content-unavailable'
  | 'old-build-not-committed'
  | 'old-build-mismatch'
  | 'source-cache-mismatch'
  | 'identity-collisions'
  | 'old-source-parse-error'
  | 'new-source-parse-error'
  | 'top-level-structure-changed'
  | 'export-set-changed'
  | 'signature-changed'
  | 'symbol-id-changed'
  | 'import-export-changed'
  | 'change-outside-function-body'
  | 'unsupported-syntax'
  | 'vue-template-changed'
  | 'vue-style-changed'
  | 'vue-custom-block-changed'
  | 'vue-macro-changed'
  | 'vue-script-top-level-changed'
  | 'vue-shadow-ast-unavailable'
  | 'vue-source-map-failed'
  | 'vue-scip-full-required'
  | 'scip-document-mismatch'
  | 'scip-single-file-failed'
  | 'vue-root-requires-shadow-program'
  | 'fastpath-error';

export interface FastPathDecision {
  eligible: boolean;
  reasonCode: FastPathReasonCode | null;
  /** Human-readable one-liner; never parsed by callers. */
  detail: string;
}

function eligible(): FastPathDecision {
  return { eligible: true, reasonCode: null, detail: 'eligible' };
}

function reject(reasonCode: FastPathReasonCode, detail: string): FastPathDecision {
  return { eligible: false, reasonCode, detail };
}

/* ------------------------------------------------------------------------- */
/* Declaration / token measurements                                           */
/* ------------------------------------------------------------------------- */

interface DeclarationFact {
  key: string;
  kind: string;
  nameChain: string;
  overloadOrdinal: number;
  symbolId: string;
  isExported: boolean;
  exportKind: string;
  isTypeOnly: boolean;
  visibility: string;
  signature: string;
}

/** Symbols the previous committed build assigned to this file, keyed by locator. */
export type PreviousSymbolIds = ReadonlyMap<string, string>;

function symbolIdFor(
  declaration: DeclarationRecord,
  rootId: string,
  previous: PreviousSymbolIds,
): string {
  const prior = previous.get(locatorKey(declaration));
  if (prior !== undefined) return prior;
  if (declaration.isAnonymous) {
    return computeAnonymousSymbolId({
      rootId,
      kind: declaration.kind,
      path: declaration.path,
      startLine: declaration.startLine,
      startCol: declaration.startCol,
      syntaxContextHash: declaration.syntaxContextHash,
    });
  }
  return computeSymbolId({
    rootId,
    kind: declaration.kind,
    nameChain: declaration.nameChain,
    structuralFingerprint: declaration.structuralFingerprint,
  });
}

function declarationFacts(
  sf: ts.SourceFile,
  input: { rootId: string; path: string; previous: PreviousSymbolIds },
): DeclarationFact[] {
  const collected = collectDeclarationNodesFromSourceFile(sf, {
    rootId: input.rootId,
    path: input.path,
    sourceHash: contentHash(sf.text),
  });
  return collected.map(({ declaration, node, nameNode }) => ({
    key: `${declaration.kind}\u0000${declaration.nameChain}\u0000${declaration.overloadOrdinal}`,
    kind: declaration.kind,
    nameChain: declaration.nameChain,
    overloadOrdinal: declaration.overloadOrdinal,
    symbolId: symbolIdFor(declaration, input.rootId, input.previous),
    isExported: declaration.isExported,
    exportKind: declaration.exportKind,
    isTypeOnly: declaration.isTypeOnly,
    visibility: declaration.visibility,
    signature: declarationSignatureText(node, nameNode, sf),
  }));
}

function tokenize(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text);
  const parts: string[] = [];
  let token = scanner.scan();
  while (token !== ts.SyntaxKind.EndOfFileToken) {
    parts.push(scanner.getTokenText());
    token = scanner.scan();
  }
  return parts.join(' ');
}

/**
 * Tokenized text of the file's top-level import/export declarations.
 * `export default <expression>` / `export =` are intentionally excluded: their
 * expression may contain function bodies, so they are covered by the token
 * skeleton instead (which skips those bodies).
 */
function importExportSignature(sf: ts.SourceFile): string {
  const parts: string[] = [];
  for (const statement of sf.statements) {
    if (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) {
      parts.push(tokenize(statement.getText(sf)));
    }
  }
  return parts.join('\u0001');
}

const BODY_MARKER = '\u0000body\u0000';
const MAX_SYNTAX_DEPTH = 800;

class SkeletonDepthError extends Error {}

/**
 * Token skeleton with every function-like body replaced by a placeholder.
 *
 * Two files have an identical skeleton iff every token outside a
 * function/method/constructor/accessor/arrow body is the same: signatures,
 * decorators, imports, exports, top-level statements and type declarations are
 * all covered, while trivia (comments, whitespace) is ignored because
 * `getChildren` does not include it. A changed skeleton therefore means an AST
 * node outside a function body changed — the exact condition the fast path
 * must refuse.
 */
function tokenSkeleton(sf: ts.SourceFile): string {
  const parts: string[] = [];
  const visit = (node: ts.Node, depth: number): void => {
    if (depth > MAX_SYNTAX_DEPTH) throw new SkeletonDepthError('syntax nesting too deep');
    if (ts.isFunctionLike(node) && (node as ts.FunctionLikeDeclaration).body !== undefined) {
      const body = (node as ts.FunctionLikeDeclaration).body;
      for (const child of node.getChildren(sf)) {
        if (child === body) {
          parts.push(BODY_MARKER);
          continue;
        }
        visit(child, depth + 1);
      }
      return;
    }
    const children = node.getChildren(sf);
    if (children.length === 0) {
      parts.push(String(node.kind));
      parts.push(sf.text.slice(node.getStart(sf), node.getEnd()));
      return;
    }
    for (const child of children) visit(child, depth + 1);
  };
  visit(sf, 0);
  return parts.join('\u0002');
}

function parseDiagnosticsOf(sf: ts.SourceFile): readonly ts.Diagnostic[] {
  const candidate = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] })
    .parseDiagnostics;
  return Array.isArray(candidate) ? candidate : [];
}

function parseSource(
  path: string,
  text: string,
): { ok: true; sf: ts.SourceFile } | { ok: false; reason: string } {
  // `.tsx` needs the TSX ScriptKind; everything else (`.ts`, and the script
  // blocks of a `.vue`) parses as TS.
  const scriptKind = path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, scriptKind);
  const diagnostics = parseDiagnosticsOf(sf);
  if (diagnostics.length > 0) {
    const first = diagnostics[0] as ts.Diagnostic;
    return {
      ok: false,
      reason: ts.flattenDiagnosticMessageText(first.messageText, ' '),
    };
  }
  return { ok: true, sf };
}

/* ------------------------------------------------------------------------- */
/* TS / TSX eligibility                                                       */
/* ------------------------------------------------------------------------- */

export interface DetectInput {
  /** Project-relative POSIX path. */
  path: string;
  rootId: string;
  /** Previous committed source text, or null when it cannot be recovered. */
  oldText: string | null;
  newText: string;
  /** Locator → symbolId of the previous committed build. */
  previousSymbolIds?: PreviousSymbolIds;
  /** Source hash recorded by the previous committed build (integrity check). */
  expectedOldSourceHash?: string;
}

export interface DetectFacts {
  declarations: number;
  signal?: string;
}

function detectTsEligibility(input: DetectInput): FastPathDecision {
  if (input.oldText === null) {
    return reject('old-content-unavailable', 'previous committed source text is not cached');
  }
  if (
    input.expectedOldSourceHash !== undefined &&
    contentHash(input.oldText) !== input.expectedOldSourceHash
  ) {
    return reject(
      'source-cache-mismatch',
      'cached source does not hash to the previous build sourceHash',
    );
  }
  const oldSource = parseSource(input.path, input.oldText);
  if (!oldSource.ok) {
    return reject('old-source-parse-error', `previous source does not parse: ${oldSource.reason}`);
  }
  const newSource = parseSource(input.path, input.newText);
  if (!newSource.ok) {
    return reject('new-source-parse-error', `new source does not parse: ${newSource.reason}`);
  }
  const previous = input.previousSymbolIds ?? new Map<string, string>();
  const oldFacts = declarationFacts(oldSource.sf, {
    rootId: input.rootId,
    path: input.path,
    previous,
  });
  const newFacts = declarationFacts(newSource.sf, {
    rootId: input.rootId,
    path: input.path,
    previous,
  });

  if (oldFacts.length !== newFacts.length) {
    return reject(
      'top-level-structure-changed',
      `declaration count changed (${oldFacts.length} → ${newFacts.length})`,
    );
  }
  for (let index = 0; index < oldFacts.length; index += 1) {
    const before = oldFacts[index] as DeclarationFact;
    const after = newFacts[index] as DeclarationFact;
    if (before.key !== after.key) {
      return reject(
        'top-level-structure-changed',
        `declaration #${index} changed (${before.nameChain} → ${after.nameChain})`,
      );
    }
    if (
      before.isExported !== after.isExported ||
      before.exportKind !== after.exportKind ||
      before.visibility !== after.visibility ||
      before.isTypeOnly !== after.isTypeOnly
    ) {
      return reject('export-set-changed', `export shape of ${before.nameChain} changed`);
    }
    if (before.signature !== after.signature) {
      return reject('signature-changed', `signature of ${before.nameChain} changed`);
    }
    if (before.symbolId !== after.symbolId) {
      return reject('symbol-id-changed', `symbolId of ${before.nameChain} changed`);
    }
  }

  if (importExportSignature(oldSource.sf) !== importExportSignature(newSource.sf)) {
    return reject('import-export-changed', 'import/export declarations changed');
  }

  let oldSkeleton: string;
  let newSkeleton: string;
  try {
    oldSkeleton = tokenSkeleton(oldSource.sf);
    newSkeleton = tokenSkeleton(newSource.sf);
  } catch (error) {
    if (error instanceof SkeletonDepthError) {
      return reject('unsupported-syntax', error.message);
    }
    throw error;
  }
  if (oldSkeleton !== newSkeleton) {
    return reject(
      'change-outside-function-body',
      'tokens outside function bodies changed (top-level statement, signature or type)',
    );
  }

  return eligible();
}

/* ------------------------------------------------------------------------- */
/* Vue eligibility (evaluated for reason codes; never fast-pathed)            */
/* ------------------------------------------------------------------------- */

const VUE_MACROS = new Set([
  'defineProps',
  'defineEmits',
  'defineExpose',
  'defineOptions',
  'defineSlots',
  'defineModel',
  'withDefaults',
]);

interface VueScriptBlock {
  content: string;
  attrs: Record<string, string | true>;
}

function vueScriptBlocks(text: string): { blocks: VueScriptBlock[]; error: string | null } {
  try {
    const parsed = parseSfcDescriptor(text, { filename: 'fastpath.vue' });
    if (parsed.errors.length > 0) {
      return { blocks: [], error: String(parsed.errors[0]?.message ?? 'SFC parse errors') };
    }
    const blocks: VueScriptBlock[] = [];
    const push = (
      block: { content: string; attrs: Record<string, string | true> } | null,
    ): void => {
      if (block !== null) blocks.push({ content: block.content, attrs: block.attrs });
    };
    push(parsed.descriptor.script as VueScriptBlock | null);
    push(parsed.descriptor.scriptSetup as VueScriptBlock | null);
    return { blocks, error: null };
  } catch (error) {
    return { blocks: [], error: error instanceof Error ? error.message : String(error) };
  }
}

function vueDescriptor(text: string): ReturnType<typeof parseSfcDescriptor> | null {
  try {
    const parsed = parseSfcDescriptor(text, { filename: 'fastpath.vue' });
    if (parsed.errors.length > 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

function macroSignature(sf: ts.SourceFile): string {
  const parts: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      VUE_MACROS.has(node.expression.text)
    ) {
      const typeArgs = node.typeArguments?.map((argument) => argument.getText(sf)).join(',') ?? '';
      const args = node.arguments.map((argument) => argument.getText(sf)).join(',');
      parts.push(`${node.expression.text}::${typeArgs}::${args}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return parts.join('\u0001');
}

function scriptBlockFacts(
  block: VueScriptBlock,
): { ok: true; sf: ts.SourceFile } | { ok: false; reason: string } {
  return parseSource('script-setup.ts', block.content);
}

function detectVueEligibility(input: DetectInput): FastPathDecision {
  if (input.oldText === null) {
    return reject('old-content-unavailable', 'previous committed source text is not cached');
  }
  if (
    input.expectedOldSourceHash !== undefined &&
    contentHash(input.oldText) !== input.expectedOldSourceHash
  ) {
    return reject(
      'source-cache-mismatch',
      'cached source does not hash to the previous build sourceHash',
    );
  }
  const oldDescriptor = vueDescriptor(input.oldText);
  const newDescriptor = vueDescriptor(input.newText);
  if (oldDescriptor === null || newDescriptor === null) {
    return reject('vue-source-map-failed', 'SFC descriptor could not be derived');
  }

  const oldTemplate = oldDescriptor.descriptor.template?.content ?? null;
  const newTemplate = newDescriptor.descriptor.template?.content ?? null;
  if (oldTemplate !== newTemplate) {
    return reject('vue-template-changed', '<template> block content changed');
  }

  const styleShape = (descriptor: typeof oldDescriptor.descriptor): string =>
    descriptor.styles
      .map((style) => `${JSON.stringify(style.attrs)}\u0000${style.content}`)
      .join('\u0001');
  if (styleShape(oldDescriptor.descriptor) !== styleShape(newDescriptor.descriptor)) {
    return reject('vue-style-changed', '<style> block content changed');
  }

  const customShape = (descriptor: typeof oldDescriptor.descriptor): string =>
    descriptor.customBlocks
      .map((block) => `${block.type}\u0000${JSON.stringify(block.attrs)}\u0000${block.content}`)
      .join('\u0001');
  if (customShape(oldDescriptor.descriptor) !== customShape(newDescriptor.descriptor)) {
    return reject('vue-custom-block-changed', 'custom block content changed');
  }

  const oldScripts = vueScriptBlocks(input.oldText);
  const newScripts = vueScriptBlocks(input.newText);
  if (oldScripts.error !== null || newScripts.error !== null) {
    return reject(
      'vue-source-map-failed',
      `script blocks could not be extracted: ${oldScripts.error ?? newScripts.error ?? ''}`,
    );
  }
  if (oldScripts.blocks.length !== newScripts.blocks.length) {
    return reject('vue-script-top-level-changed', 'script block count changed');
  }
  for (let index = 0; index < oldScripts.blocks.length; index += 1) {
    const before = oldScripts.blocks[index] as VueScriptBlock;
    const after = newScripts.blocks[index] as VueScriptBlock;
    if (JSON.stringify(before.attrs) !== JSON.stringify(after.attrs)) {
      return reject('vue-script-top-level-changed', 'script block attributes changed');
    }
    const oldParsed = scriptBlockFacts(before);
    const newParsed = scriptBlockFacts(after);
    if (!oldParsed.ok) {
      return reject(
        'vue-shadow-ast-unavailable',
        `old script block does not parse: ${oldParsed.reason}`,
      );
    }
    if (!newParsed.ok) {
      return reject(
        'vue-shadow-ast-unavailable',
        `new script block does not parse: ${newParsed.reason}`,
      );
    }
    if (macroSignature(oldParsed.sf) !== macroSignature(newParsed.sf)) {
      return reject('vue-macro-changed', 'compiler macro usage changed');
    }
    const previous = input.previousSymbolIds ?? new Map<string, string>();
    const oldFacts = declarationFacts(oldParsed.sf, {
      rootId: input.rootId,
      path: `${input.path}?script`,
      previous,
    });
    const newFacts = declarationFacts(newParsed.sf, {
      rootId: input.rootId,
      path: `${input.path}?script`,
      previous,
    });
    if (oldFacts.length !== newFacts.length) {
      return reject('vue-script-top-level-changed', 'script top-level declaration count changed');
    }
    for (let decl = 0; decl < oldFacts.length; decl += 1) {
      if ((oldFacts[decl] as DeclarationFact).key !== (newFacts[decl] as DeclarationFact).key) {
        return reject('vue-script-top-level-changed', 'script top-level declaration changed');
      }
    }
    if (importExportSignature(oldParsed.sf) !== importExportSignature(newParsed.sf)) {
      return reject('vue-script-top-level-changed', 'script import/export declarations changed');
    }
    let oldSkeleton: string;
    let newSkeleton: string;
    try {
      oldSkeleton = tokenSkeleton(oldParsed.sf);
      newSkeleton = tokenSkeleton(newParsed.sf);
    } catch (error) {
      if (error instanceof SkeletonDepthError) {
        return reject('unsupported-syntax', error.message);
      }
      throw error;
    }
    if (oldSkeleton !== newSkeleton) {
      return reject(
        'vue-script-top-level-changed',
        'script tokens outside function bodies changed',
      );
    }
  }

  // Every `.vue` condition except the analysis stage holds; the analysis stage
  // needs the whole-SFC shadow SCIP (see module docs), so the narrow fast path
  // refuses `.vue` in v1 instead of running an inequivalent partial pipeline.
  return reject(
    'vue-scip-full-required',
    'script-body-only change, but .vue requires the full-SFC shadow SCIP',
  );
}

/* ------------------------------------------------------------------------- */
/* Entry point                                                                */
/* ------------------------------------------------------------------------- */

export function isFastPathCandidatePath(filePath: string): boolean {
  if (filePath.endsWith('.d.ts') || filePath.endsWith('.d.mts') || filePath.endsWith('.d.cts')) {
    return false;
  }
  return filePath.endsWith('.ts') || filePath.endsWith('.tsx');
}

export type FastPathChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface FastPathChangePlanShape {
  mode: 'fresh' | 'incremental' | 'full';
  files: ReadonlyArray<{ kind: FastPathChangeKind }>;
}

/**
 * First gate of the fast path: exactly one modified file, no additions,
 * deletions or renames (docs/12-indexing.md 12.1: those invalidate reverse
 * edges, the surface and the file set).
 */
export function checkChangePlan(plan: FastPathChangePlanShape): FastPathDecision {
  if (plan.mode !== 'incremental') {
    return reject('not-a-single-file', `change plan mode is ${plan.mode}`);
  }
  if (plan.files.length === 0) {
    return reject('not-a-single-file', 'change plan has no changed files');
  }
  if (plan.files.length > 1) {
    return reject('not-a-single-file', `${plan.files.length} files changed`);
  }
  const only = plan.files[0] as { kind: FastPathChangeKind };
  switch (only.kind) {
    case 'modified':
      return eligible();
    case 'added':
      return reject('file-added', 'file was added');
    case 'deleted':
      return reject('file-deleted', 'file was deleted');
    case 'renamed':
      return reject('file-renamed', 'file was renamed');
    default:
      return reject('not-a-single-file', `unsupported change kind ${String(only.kind)}`);
  }
}

/**
 * Decides whether one changed file may take the narrow fast path.
 * Conservative by construction: anything not provably body-only is rejected.
 */
export function detectFileFastPath(input: DetectInput): FastPathDecision {
  if (input.path.endsWith('.vue')) return detectVueEligibility(input);
  if (!isFastPathCandidatePath(input.path)) {
    return reject('unsupported-file-type', `${input.path} is not a supported .ts/.tsx file`);
  }
  return detectTsEligibility(input);
}
