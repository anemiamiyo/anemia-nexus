# anemia-adapter-vue

**Compatibility placeholder — no Vue adapter API is implemented here.**

Vue 3 SFC projection, coordinate translation and template-edge modelling are
implemented in **`anemia-core`** (`packages/core/src/vue/**`) and are consumed
through the core query layer and the MCP/CLI tools (`search`, `symbol`,
`references`, `deps`, `impact`, `context`). This workspace package exists only
so that npm-workspace references keep resolving while the public adapter
surface is undecided.

Importing `anemia-adapter-vue` is side-effect free. Calling
`assertVueAdapterImplemented()` (or constructing `VueAdapterNotImplementedError`)
throws a clear `E24`-coded error explaining that the capability lives in core;
it never silently succeeds.

`ADAPTER_VUE_IMPLEMENTED` is exported as `false` for runtime introspection.
