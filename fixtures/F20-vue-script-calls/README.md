# F20 vue-script-calls

Phase 04/0.1.3 fixture for the Vue `<script>` call graph. It covers:

- `<script setup>` calls: local function, imported function, imported alias,
  composable (`useCounter()`), top-level call;
- a plain `<script>` SFC (two calls);
- `<script>` + `<script setup>` coexisting in one SFC;
- a cross-SFC named export import (`Child.vue` → `Parent.vue`);
- an unresolved callee (`missingFunction()`) that must not become a certain edge;
- template-only calls (`@click="save()"`, `{{ renderLabel(1) }}`) that must
  produce **no** call edges;
- a function-local destructured helper (`increment()`) whose identity is not
  indexed; it is skipped rather than guessed.

Expected call rows are asserted in `packages/core/test/vue-calls.test.ts`, not
stored as a golden file, because the same test also checks positions, engine
tags, references/calls separation and 12.2 incremental/full equivalence.
