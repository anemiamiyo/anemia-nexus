/**
 * anemia-adapter-vue — compatibility placeholder (1.0.0).
 *
 * This package intentionally implements **no** Vue adapter API. Vue 3 SFC
 * projection, coordinate translation and template-edge modelling live in
 * `anemia-core` (`packages/core/src/vue/**`) and are consumed through the core
 * query layer (search / symbol / references / deps / impact / context).
 *
 * The package exists so npm-workspace references keep resolving while the
 * public adapter surface is undecided. Importing it is side-effect free; any
 * attempt to use a Vue adapter entry point must fail loudly instead of
 * pretending the capability exists (ANX-F15, docs/20 #20).
 */
export const ADAPTER_VUE_IMPLEMENTED = false as const;

/** Explicit, actionable error for callers that expect an adapter API. */
export class VueAdapterNotImplementedError extends Error {
  readonly code = 'E24';
  readonly operation: string;

  constructor(operation: string) {
    super(
      `${operation} is not implemented in anemia-adapter-vue: this package is a compatibility placeholder. ` +
        'Vue 3 SFC projection is provided by anemia-core (packages/core/src/vue); use the MCP/CLI queries instead.',
    );
    this.name = 'VueAdapterNotImplementedError';
    this.operation = operation;
  }
}

/**
 * Throws `VueAdapterNotImplementedError`. Kept as the single documented entry
 * point so an accidental dependency on this package fails with a clear remedy
 * rather than a missing-export error.
 */
export function assertVueAdapterImplemented(operation = 'the Vue adapter API'): never {
  throw new VueAdapterNotImplementedError(operation);
}
