# F23-vue-script-subroot

Regression fixture for Vue `<script>` dependency resolution when the workspace
root is **not** the project root (`rootPath !== '.'`).

`ScannedFile.path` is project-relative (`packages/app/src/App.vue`), so joining
it with the root's absolute path produced
`<project>/packages/app/packages/app/src/App.vue` and every `<script>` import
came back `not-found`. F20 could not catch it because its root *is* the project
root.

Expected edges from `packages/app/src/App.vue`:

| specifier | target | confidence |
|---|---|---|
| `./Child.vue` | `packages/app/src/Child.vue` | typed/certain |
| `./math` | `packages/app/src/math.ts` | typed/certain |
