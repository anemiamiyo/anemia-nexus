import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import {
  checkChangePlan,
  detectFileFastPath,
  fileFastPathEnabled,
  isFastPathCandidatePath,
  type DetectInput,
  type FastPathReasonCode,
} from '../src/index/fastpath.js';
import { collectDeclarationNodesFromSourceFile } from '../src/index/declarations.js';
import { locatorKey } from '../src/index/mapping.js';
import { computeAnonymousSymbolId, computeSymbolId } from '../src/index/symbol-id.js';
import { contentHash } from '../src/util/hash.js';

/**
 * Unit tests for the narrow file fast path detector
 * (`packages/core/src/index/fastpath.ts`). The detector is pure, so every rule
 * and every reason code can be exercised without building an index.
 */

const ROOT_ID = 'test-root';

function parse(text: string, path: string): ts.SourceFile {
  return ts.createSourceFile(
    path,
    text,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** Mirrors what a first full build would store for `previousSymbolIds`. */
function previousIdsFor(oldText: string, path: string): Map<string, string> {
  const sf = parse(oldText, path);
  const collected = collectDeclarationNodesFromSourceFile(sf, {
    rootId: ROOT_ID,
    path,
    sourceHash: contentHash(oldText),
  });
  const map = new Map<string, string>();
  for (const { declaration } of collected) {
    const symbolId = declaration.isAnonymous
      ? computeAnonymousSymbolId({
          rootId: ROOT_ID,
          kind: declaration.kind,
          path: declaration.path,
          startLine: declaration.startLine,
          startCol: declaration.startCol,
          syntaxContextHash: declaration.syntaxContextHash,
        })
      : computeSymbolId({
          rootId: ROOT_ID,
          kind: declaration.kind,
          nameChain: declaration.nameChain,
          structuralFingerprint: declaration.structuralFingerprint,
        });
    map.set(locatorKey(declaration), symbolId);
  }
  return map;
}

function detect(oldText: string, newText: string, path = 'src/a.ts'): DetectInput {
  return {
    path,
    rootId: ROOT_ID,
    oldText,
    newText,
    previousSymbolIds: previousIdsFor(oldText, path),
    expectedOldSourceHash: contentHash(oldText),
  };
}

function reasonOf(input: DetectInput): FastPathReasonCode | null {
  const decision = detectFileFastPath(input);
  expect(decision.eligible, `unexpected eligibility: ${decision.reasonCode ?? ''}`).toBe(false);
  return decision.reasonCode;
}

function expectEligible(input: DetectInput): void {
  const decision = detectFileFastPath(input);
  expect(decision, `expected eligible, got ${decision.reasonCode ?? ''}`).toBeTruthy();
  expect({
    eligible: decision.eligible,
    reason: decision.reasonCode,
    detail: decision.detail,
  }).toEqual({ eligible: true, reason: null, detail: 'eligible' });
}

/* ------------------------------------------------------------------------- */

describe('fileFastPathEnabled', () => {
  it('is off by default and off for unrelated values', () => {
    expect(fileFastPathEnabled({})).toBe(false);
    expect(fileFastPathEnabled({ NEXUS_FILE_FASTPATH: '0' })).toBe(false);
    expect(fileFastPathEnabled({ NEXUS_FILE_FASTPATH: 'no' })).toBe(false);
    expect(fileFastPathEnabled({ NEXUS_FILE_FASTPATH: '' })).toBe(false);
  });

  it('accepts the documented truthy spellings', () => {
    for (const value of ['1', 'true', 'TRUE', ' yes ', 'on']) {
      expect(fileFastPathEnabled({ NEXUS_FILE_FASTPATH: value })).toBe(true);
    }
  });
});

describe('isFastPathCandidatePath', () => {
  it('accepts .ts/.tsx and rejects everything else v1 does not support', () => {
    expect(isFastPathCandidatePath('src/a.ts')).toBe(true);
    expect(isFastPathCandidatePath('src/a.tsx')).toBe(true);
    expect(isFastPathCandidatePath('src/a.d.ts')).toBe(false);
    expect(isFastPathCandidatePath('src/a.vue')).toBe(false);
    expect(isFastPathCandidatePath('package.json')).toBe(false);
    expect(isFastPathCandidatePath('tsconfig.json')).toBe(false);
    expect(isFastPathCandidatePath('src/a.css')).toBe(false);
  });
});

describe('checkChangePlan', () => {
  const plan = (mode: 'fresh' | 'incremental' | 'full', kinds: string[]) =>
    ({ mode, files: kinds.map((kind) => ({ kind })) }) as Parameters<typeof checkChangePlan>[0];

  it('accepts exactly one modified file in an incremental plan', () => {
    expect(checkChangePlan(plan('incremental', ['modified'])).eligible).toBe(true);
  });

  it('rejects every non single-file plan with its own reason code', () => {
    expect(checkChangePlan(plan('incremental', ['modified', 'modified'])).reasonCode).toBe(
      'not-a-single-file',
    );
    expect(checkChangePlan(plan('incremental', [])).reasonCode).toBe('not-a-single-file');
    expect(checkChangePlan(plan('full', ['modified'])).reasonCode).toBe('not-a-single-file');
    expect(checkChangePlan(plan('fresh', [])).reasonCode).toBe('not-a-single-file');
    expect(checkChangePlan(plan('incremental', ['added'])).reasonCode).toBe('file-added');
    expect(checkChangePlan(plan('incremental', ['deleted'])).reasonCode).toBe('file-deleted');
    expect(checkChangePlan(plan('incremental', ['renamed'])).reasonCode).toBe('file-renamed');
  });
});

/* ------------------------------------------------------------------------- */
/* TS / TSX positives                                                         */
/* ------------------------------------------------------------------------- */

const TS_BASE = `import { helper } from './helper';

export interface Point {
  x: number;
  y: number;
}

export class Shape {
  constructor(private readonly name: string) {}

  area(): number {
    return 0;
  }
}

export function sum(a: number, b: number): number {
  return a + b;
}

export const scale = (value: number): number => value * 2;

export const LABEL = 'shape';
`;

describe('detector: TS/TSX positives', () => {
  it('accepts a single exported function body change', () => {
    const next = TS_BASE.replace('return a + b;', 'const total = a + b;\n  return total * 1;');
    expectEligible(detect(TS_BASE, next));
  });

  it('accepts a method body change inside an exported class', () => {
    const next = TS_BASE.replace(
      'area(): number {\n    return 0;\n  }',
      'area(): number {\n    return 1 + 1;\n  }',
    );
    expectEligible(detect(TS_BASE, next));
  });

  it('accepts an arrow function body change', () => {
    const next = TS_BASE.replace(
      '(value: number): number => value * 2',
      '(value: number): number => value * 3',
    );
    expectEligible(detect(TS_BASE, next));
  });

  it('accepts adding and removing function-local variables', () => {
    const next = TS_BASE.replace(
      'return a + b;',
      'const tmp = a * 2;\n  const unused = helper;\n  return tmp + b;',
    );
    expectEligible(detect(TS_BASE, next));
  });

  it('accepts a nested function body change', () => {
    const before = `export function outer(): number {\n  const inner = (v: number): number => v;\n  return inner(1);\n}\n`;
    const after = `export function outer(): number {\n  const inner = (v: number): number => v + 1;\n  return inner(1);\n}\n`;
    expectEligible(detect(before, after));
  });

  it('accepts a constructor body change', () => {
    const before = `export class A {\n  value: number;\n  constructor() {\n    this.value = 1;\n  }\n}\n`;
    const after = `export class A {\n  value: number;\n  constructor() {\n    this.value = 1 + 1;\n  }\n}\n`;
    expectEligible(detect(before, after));
  });

  it('accepts a getter body change', () => {
    const before = `export class A {\n  get doubled(): number {\n    return 2;\n  }\n}\n`;
    const after = `export class A {\n  get doubled(): number {\n    return 4;\n  }\n}\n`;
    expectEligible(detect(before, after));
  });

  it('accepts .tsx bodies', () => {
    const before = `export function view(): JSX.Element {\n  return <div>before</div>;\n}\n`;
    const after = `export function view(): JSX.Element {\n  return <span>after</span>;\n}\n`;
    expectEligible(detect(before, after, 'src/view.tsx'));
  });

  it('ignores comment-only edits (no AST change)', () => {
    const next = `// leading comment\nexport function f(): number {\n  return 1;\n}\n`;
    const before = `export function f(): number {\n  return 1;\n}\n`;
    expectEligible(detect(before, next));
  });
});

/* ------------------------------------------------------------------------- */
/* TS / TSX negatives                                                         */
/* ------------------------------------------------------------------------- */

describe('detector: TS/TSX negative reason codes', () => {
  it('rejects a changed exported signature', () => {
    const next = TS_BASE.replace(
      'export function sum(a: number, b: number): number',
      'export function sum(a: number, b: string): number',
    );
    expect(reasonOf(detect(TS_BASE, next))).toBe('signature-changed');
  });

  it('rejects a changed return type', () => {
    const next = TS_BASE.replace(
      'export function sum(a: number, b: number): number',
      'export function sum(a: number, b: number): string',
    );
    expect(reasonOf(detect(TS_BASE, next))).toBe('signature-changed');
  });

  it('rejects a changed variable type annotation', () => {
    const before = 'export const value: number = 1;\n';
    const after = 'export const value: string = 1;\n';
    expect(reasonOf(detect(before, after))).toBe('signature-changed');
  });

  it('rejects an added export', () => {
    const next = `${TS_BASE}\nexport const EXTRA = 1;\n`;
    expect(reasonOf(detect(TS_BASE, next))).toBe('top-level-structure-changed');
  });

  it('rejects a removed export', () => {
    const next = TS_BASE.replace("export const LABEL = 'shape';\n", '');
    expect(reasonOf(detect(TS_BASE, next))).toBe('top-level-structure-changed');
  });

  it('rejects changing an existing declaration to exported', () => {
    const before = 'const hidden = 1;\nexport function f(): number {\n  return hidden;\n}\n';
    const after = 'export const hidden = 1;\nexport function f(): number {\n  return hidden;\n}\n';
    expect(reasonOf(detect(before, after))).toBe('export-set-changed');
  });

  it('rejects an added import', () => {
    const before = "import { a } from './a';\nexport function f(): number {\n  return a;\n}\n";
    const after =
      "import { a } from './a';\nimport { b } from './b';\nexport function f(): number {\n  return a + b;\n}\n";
    expect(reasonOf(detect(before, after))).toBe('import-export-changed');
  });

  it('rejects a changed import specifier', () => {
    const before = "import { a } from './a';\nexport function f(): number {\n  return a;\n}\n";
    const after = "import { a } from './other';\nexport function f(): number {\n  return a;\n}\n";
    expect(reasonOf(detect(before, after))).toBe('import-export-changed');
  });

  it('rejects a changed export re-export', () => {
    const before = "export { a } from './a';\n";
    const after = "export { a, b } from './a';\n";
    expect(reasonOf(detect(before, after))).toBe('import-export-changed');
  });

  it('rejects a top-level statement addition', () => {
    const before = 'export function f(): number {\n  return 1;\n}\n';
    const after = 'export function f(): number {\n  return 1;\n}\nconsole.log(f());\n';
    expect(reasonOf(detect(before, after))).toBe('change-outside-function-body');
  });

  it('rejects a changed module-level initializer', () => {
    const before = 'export const x = compute(1);\n';
    const after = 'export const x = compute(2);\n';
    expect(reasonOf(detect(before, after))).toBe('change-outside-function-body');
  });

  it('rejects a changed type alias', () => {
    const before = 'export type A = string;\n';
    const after = 'export type A = number;\n';
    expect(reasonOf(detect(before, after))).toBe('signature-changed');
  });

  it('rejects a changed interface member', () => {
    const before = 'export interface A {\n  value: string;\n}\n';
    const after = 'export interface A {\n  value: number;\n}\n';
    expect(reasonOf(detect(before, after))).toBe('signature-changed');
  });

  it('rejects a changed enum member', () => {
    const before = 'export enum E {\n  A = 1,\n}\n';
    const after = 'export enum E {\n  A = 2,\n}\n';
    expect(reasonOf(detect(before, after))).toBe('signature-changed');
  });

  it('rejects a changed decorator', () => {
    const before = 'export class A {\n  m(): number {\n    return 1;\n  }\n}\n';
    const after = '@sealed\nexport class A {\n  m(): number {\n    return 1;\n  }\n}\n';
    expect(reasonOf(detect(before, after))).toBe('signature-changed');
  });

  it('rejects an anonymous default export whose anchor moved', () => {
    const before = `export function a(): number {\n  return 1;\n}\nexport default function () {\n  return 1;\n}\n`;
    const after = `export function a(): number {\n  const extra = 1;\n  return 1 + extra;\n}\nexport default function () {\n  return 1;\n}\n`;
    expect(reasonOf(detect(before, after))).toBe('symbol-id-changed');
  });

  it('rejects .d.ts, .json and config files as unsupported types', () => {
    expect(
      reasonOf(detect('declare const a: number;\n', 'declare const a: number;\n', 'types/a.d.ts')),
    ).toBe('unsupported-file-type');
    expect(reasonOf(detect('{"a":1}', '{"a":2}', 'package.json'))).toBe('unsupported-file-type');
    expect(reasonOf(detect('a=1', 'a=2', 'src/config.css'))).toBe('unsupported-file-type');
  });

  it('rejects when the previous committed content is unavailable', () => {
    const decision = detectFileFastPath({
      path: 'src/a.ts',
      rootId: ROOT_ID,
      oldText: null,
      newText: 'export function f(): number {\n  return 2;\n}\n',
    });
    expect(decision.reasonCode).toBe('old-content-unavailable');
  });

  it('rejects when the cached source does not hash to the recorded sourceHash', () => {
    const before = 'export function f(): number {\n  return 1;\n}\n';
    const input = detect(before, 'export function f(): number {\n  return 2;\n}\n');
    const decision = detectFileFastPath({ ...input, expectedOldSourceHash: 'deadbeef' });
    expect(decision.reasonCode).toBe('source-cache-mismatch');
  });

  it('rejects unparseable old and new sources', () => {
    expect(
      reasonOf(detect('export function f( {\n', 'export function f(): number {\n  return 1;\n}\n')),
    ).toBe('old-source-parse-error');
    expect(
      reasonOf(detect('export function f(): number {\n  return 1;\n}\n', 'export function f( {\n')),
    ).toBe('new-source-parse-error');
  });
});

/* ------------------------------------------------------------------------- */
/* Vue                                                                        */
/* ------------------------------------------------------------------------- */

const VUE_BASE = `<template>
  <div>{{ label }}</div>
</template>

<script setup lang="ts">
import { ref } from 'vue';

const label = ref('hello');

function greet(name: string): string {
  return 'hi ' + name;
}

const double = (value: number): number => value * 2;
</script>

<style scoped>
div { color: red; }
</style>
`;

describe('detector: Vue reason codes', () => {
  it('accepts every script-body-only rule but refuses .vue (full-SFC SCIP required)', () => {
    const next = VUE_BASE.replace("return 'hi ' + name;", "return 'hello ' + name;").replace(
      'const double = (value: number): number => value * 2;',
      'const double = (value: number): number => value * 3;',
    );
    expect(reasonOf(detect(VUE_BASE, next, 'src/App.vue'))).toBe('vue-scip-full-required');
  });

  it('reaches the same conclusion for a <script> method body change', () => {
    const base = `<template><div /></template>\n<script lang="ts">\nexport default {\n  methods: {\n    save(): number {\n      return 1;\n    },\n  },\n};\n</script>\n`;
    const next = base.replace('return 1;', 'return 2;');
    expect(reasonOf(detect(base, next, 'src/C.vue'))).toBe('vue-scip-full-required');
  });

  it('rejects a template change', () => {
    const next = VUE_BASE.replace('<div>{{ label }}</div>', '<span>{{ label }}</span>');
    expect(reasonOf(detect(VUE_BASE, next, 'src/App.vue'))).toBe('vue-template-changed');
  });

  it('rejects a style change', () => {
    const next = VUE_BASE.replace('div { color: red; }', 'div { color: blue; }');
    expect(reasonOf(detect(VUE_BASE, next, 'src/App.vue'))).toBe('vue-style-changed');
  });

  it('rejects a custom block change', () => {
    const base = `${VUE_BASE}\n<i18n>\n{ "hello": "hello" }\n</i18n>\n`;
    const next = base.replace('"hello": "hello"', '"hello": "hi"');
    expect(reasonOf(detect(base, next, 'src/App.vue'))).toBe('vue-custom-block-changed');
  });

  it('rejects a macro change', () => {
    const base = `<script setup lang="ts">\nconst props = defineProps<{ value: string }>();\nfunction f(): number {\n  return 1;\n}\n</script>\n`;
    const next = base.replace('{ value: string }', '{ value: number }');
    expect(reasonOf(detect(base, next, 'src/M.vue'))).toBe('vue-macro-changed');
  });

  it('rejects a script top-level declaration change', () => {
    const next = VUE_BASE.replace(
      "const label = ref('hello');",
      "const label = ref('hello');\nconst extra = 1;",
    );
    expect(reasonOf(detect(VUE_BASE, next, 'src/App.vue'))).toBe('vue-script-top-level-changed');
  });

  it('rejects a script import change', () => {
    const next = VUE_BASE.replace(
      "import { ref } from 'vue';",
      "import { ref, computed } from 'vue';",
    );
    expect(reasonOf(detect(VUE_BASE, next, 'src/App.vue'))).toBe('vue-script-top-level-changed');
  });

  it('reports an unparseable script as an unavailable shadow AST', () => {
    const base = `<template><div /></template>\n<script setup lang="ts">\nconst x = ;\n</script>\n`;
    const next = `${base}\n`;
    expect(reasonOf(detect(base, next, 'src/B.vue'))).toBe('vue-shadow-ast-unavailable');
  });

  it('reports a broken SFC as a source-map failure', () => {
    const base = `<template><div></template>\n<script setup lang="ts">\nconst x = 1;\n</script>\n`;
    const next = `${base}\n`;
    expect(reasonOf(detect(base, next, 'src/Broken.vue'))).toBe('vue-source-map-failed');
  });
});
