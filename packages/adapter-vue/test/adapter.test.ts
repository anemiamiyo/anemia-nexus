import { describe, expect, it } from 'vitest';

import {
  ADAPTER_VUE_IMPLEMENTED,
  assertVueAdapterImplemented,
  VueAdapterNotImplementedError,
} from '../src/index.ts';

describe('anemia-adapter-vue is an explicit placeholder (ANX-F15)', () => {
  it('declares that no adapter API is implemented', () => {
    expect(ADAPTER_VUE_IMPLEMENTED).toBe(false);
  });

  it('fails loudly with an actionable error instead of a fake capability', () => {
    expect(() => assertVueAdapterImplemented('createVueAdapter()')).toThrow(
      VueAdapterNotImplementedError,
    );
    try {
      assertVueAdapterImplemented('createVueAdapter()');
      expect.unreachable('assertVueAdapterImplemented must throw');
    } catch (error) {
      expect(error).toBeInstanceOf(VueAdapterNotImplementedError);
      const adapterError = error as VueAdapterNotImplementedError;
      expect(adapterError.code).toBe('E24');
      expect(adapterError.operation).toBe('createVueAdapter()');
      expect(adapterError.message).toContain('anemia-core');
    }
  });
});
