/**
 * Round-3 regression tests for ANX-D03: `api-diff` must classify the breaking
 * and additive signature changes that docs/06-api-surface.md 6.4 enumerates
 * instead of collapsing them all to `ambiguous`.
 */
import { describe, expect, it } from 'vitest';

import {
  diffSnapshots,
  type SurfaceBaseline,
  type SurfaceEntry,
  type SurfaceSnapshot,
} from 'anemia-core';

function entry(
  overrides: Partial<SurfaceEntry> & { name: string; normalizedSignature: string },
): SurfaceEntry {
  return {
    kind: 'value',
    exportKind: 'value',
    isTypeOnly: false,
    runtimePresent: true,
    entryPath: '.',
    condition: null,
    evidenceSources: ['package-exports'],
    primaryEvidenceSource: 'package-exports',
    derived: false,
    stability: 'stable',
    since: '1.0.0',
    ownerModule: null,
    docLink: null,
    symbolId: 's_fixed',
    identityConfidence: 'high',
    ...overrides,
  };
}

function snapshotOf(entries: SurfaceEntry[]): SurfaceSnapshot {
  return {
    surfaceVersion: 1,
    surfaceHash: 'sh_test',
    roots: {
      r1: {
        surfaceVersion: 1,
        rootId: 'r1',
        rootPath: '.',
        packageName: 'pkg',
        buildId: 'b1',
        buildFingerprint: 'bf_1',
        packageVersion: '1.0.0',
        surfaceHash: 'sh_r1',
        entries,
        internal: [],
        opaque: [],
        deprecated: [],
        warnings: [],
      },
    },
    warnings: [],
  };
}

function baselineOf(entries: SurfaceEntry[]): SurfaceBaseline {
  return {
    baselineVersion: 1,
    surfaceHash: 'sh_base',
    roots: {
      r1: {
        rootPath: '.',
        packageName: 'pkg',
        buildFingerprint: 'bf_0',
        surfaceHash: 'sh_r1_base',
        entries,
        internal: [],
        opaque: [],
        deprecated: [],
      },
    },
  };
}

function diff(before: string, after: string) {
  return diffSnapshots(
    snapshotOf([entry({ name: 'format', normalizedSignature: after })]),
    baselineOf([entry({ name: 'format', normalizedSignature: before })]),
  );
}

describe('ANX-D03 signature compatibility grading (docs/06 6.4)', () => {
  it('classifies a parameter-order change as breaking', () => {
    const result = diff('format(a: string, b: number): void', 'format(b: number, a: string): void');
    expect(result.items[0]?.severity).toBe('breaking');
    expect(result.items[0]?.code).toBe('parameter-reordered');
  });

  it('classifies a narrowed return type as breaking', () => {
    const result = diff('format(): string', 'format(): "a"');
    expect(result.items[0]?.severity).toBe('breaking');
    expect(result.items[0]?.code).toBe('return-type-narrowed');
  });

  it('classifies a widened return type as additive', () => {
    const result = diff('format(): "a"', 'format(): string');
    expect(result.items[0]?.severity).toBe('additive');
    expect(result.items[0]?.code).toBe('return-type-widened');
  });

  it('classifies a widened parameter type as additive', () => {
    const result = diff('format(a: string): void', 'format(a: string | number): void');
    expect(result.items[0]?.severity).toBe('additive');
    expect(result.items[0]?.code).toBe('parameter-type-widened');
  });

  it('classifies a narrowed parameter type as breaking', () => {
    const result = diff('format(a: string | number): void', 'format(a: string): void');
    expect(result.items[0]?.severity).toBe('breaking');
    expect(result.items[0]?.code).toBe('parameter-type-narrowed');
  });

  it('classifies a required parameter addition as breaking', () => {
    const result = diff('format(a: string): void', 'format(a: string, b: number): void');
    expect(result.items[0]?.severity).toBe('breaking');
    expect(result.items[0]?.code).toBe('required-parameter-added');
  });

  it('classifies an optional parameter addition as additive', () => {
    const result = diff('format(a: string): void', 'format(a: string, b?: number): void');
    expect(result.items[0]?.severity).toBe('additive');
    expect(result.items[0]?.code).toBe('optional-parameter-added');
  });

  it('classifies an optional-to-required change as breaking', () => {
    const result = diff('format(a?: string): void', 'format(a: string): void');
    expect(result.items[0]?.severity).toBe('breaking');
    expect(result.items[0]?.code).toBe('parameter-became-required');
  });

  it('classifies a tightened generic constraint as breaking', () => {
    const result = diff(
      'format<T extends string | number>(value: T): void',
      'format<T extends string>(value: T): void',
    );
    expect(result.items[0]?.severity).toBe('breaking');
    expect(result.items[0]?.code).toBe('generic-constraint-narrowed');
  });

  it('falls back to ambiguous when the direction cannot be proven', () => {
    const result = diff('format(a: { x: string }): void', 'format(a: { y: number }): void');
    expect(result.items[0]?.severity).toBe('ambiguous');
  });
});
