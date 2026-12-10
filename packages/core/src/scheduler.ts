import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { RootCandidate } from './discovery/roots.js';

/**
 * Global Resource Coordinator (docs/05-data-model.md 5.10).
 *
 * One module decides budget, ordering, concurrency admission, degradation and
 * cancellation. The index layer only reports progress and peaks.
 */
export const DEGRADATION_LADDER = [
  'calls-off',
  'chunked',
  'vue-projection-reduced',
  'serialize',
  'abort-root',
] as const;

export type DegradationStage = (typeof DEGRADATION_LADDER)[number];

/** `auto` derives the cap; a number is an explicit user upper bound. */
export type ConcurrencyLimit = number | 'auto';

export interface ResourceConfig {
  /** Explicit global budget in MB. Absent means "derive from available memory". */
  maxMemoryMB?: number;
  concurrency: ConcurrencyLimit;
}

export interface ResourceBudget {
  globalBudgetMB: number;
  availableMemMB: number;
  dynamicBudgetMB: number;
  configuredMaxMemoryMB: number | null;
  cpuCores: number;
  concurrency: number;
  /** Upper bound before CPU/memory/root-count clamping. */
  userConcurrencyCap: number;
  source: {
    auto: boolean;
    configMaxMemoryMB: number | null;
    configConcurrency: ConcurrencyLimit;
    availableHalfMB: number;
    detection: 'process' | 'os' | 'fallback';
  };
}

const MIN_ROOT_BUDGET_MB = 64;
const MIN_DYNAMIC_BUDGET_MB = 128;
const FALLBACK_BUDGET_MB = 900;
/** Fixed cost of an extra Node.js process (runtime + module graph). */
export const WORKER_PROCESS_OVERHEAD_MB = 64;
/** Hard cap for `concurrency: "auto"`; memory/CPU usually bind first. */
export const AUTO_CONCURRENCY_CAP = 32;

export type ExecutionScope = 'process' | 'in-process';

export interface ResourceSummary {
  budgetMB: number;
  effectiveBudgetMB: number;
  availableMemMB: number;
  dynamicBudgetMB: number;
  configuredMaxMemoryMB: number | null;
  autoBudget: boolean;
  concurrency: number;
  peakRssMBGlobal: number;
  degradedStages: string[];
  /** Phase 08: execution-mode observability. Older manifests omit these. */
  executionMode?: 'process-parallel' | 'process-fallback' | 'serial';
  executionScope?: ExecutionScope;
  admissionLimitMB?: number;
  parentReserveMB?: number;
  systemReserveMB?: number;
  workerOverheadMB?: number;
  activeReservations?: number;
  activeReservedMB?: number;
  admissionRejections?: number;
  forcedSerialAdmissions?: number;
  /** Parent/coordinator process peak; never the sum of child worker peaks. */
  parentPeakRssMB?: number;
  /** Parent peak + one peak per observed root (conservative upper bound). */
  estimatedTotalPeakMB?: number;
}

/**
 * 5.10.3 budget source. Node 22.16 exposes `process.availableMemory()` and
 * `process.constrainedMemory()`; the latter reports a positive cgroup/container
 * limit. The effective free-memory figure is the smaller of the two. If the
 * APIs are unavailable or report nonsense, fall back to `os.freemem()` and
 * finally to the documented 900 MB baseline. This function never throws.
 */
export function detectAvailableMemoryMB(): {
  availableMemMB: number;
  detection: 'process' | 'os' | 'fallback';
} {
  const fromProcess = (): number | null => {
    try {
      const processLike = process as unknown as {
        availableMemory?: () => unknown;
        constrainedMemory?: () => unknown;
      };
      const available =
        typeof processLike.availableMemory === 'function' ? processLike.availableMemory() : null;
      const constrained =
        typeof processLike.constrainedMemory === 'function'
          ? processLike.constrainedMemory()
          : null;
      const candidates: number[] = [];
      if (typeof available === 'number' && Number.isFinite(available) && available > 0) {
        candidates.push(available);
      }
      if (typeof constrained === 'number' && Number.isFinite(constrained) && constrained > 0) {
        candidates.push(constrained);
      }
      if (candidates.length === 0) return null;
      return Math.floor(Math.min(...candidates) / (1024 * 1024));
    } catch {
      return null;
    }
  };
  const fromProcessMB = fromProcess();
  if (fromProcessMB !== null && fromProcessMB > 0) {
    return { availableMemMB: fromProcessMB, detection: 'process' };
  }
  try {
    const free = Math.floor(os.freemem() / (1024 * 1024));
    if (Number.isFinite(free) && free > 0) {
      return { availableMemMB: free, detection: 'os' };
    }
  } catch {
    // fall through
  }
  return { availableMemMB: FALLBACK_BUDGET_MB * 2, detection: 'fallback' };
}

export function computeResourceBudget(input: {
  config: ResourceConfig;
  rootCount: number;
  estimatedPeakMB?: number;
  availableMemMB?: number;
  cpuCores?: number;
  /** Fixed per-worker process cost added to the per-task peak estimate. */
  workerOverheadMB?: number;
  /**
   * Conservative discount for same-process concurrency: several TypeScript
   * programs still share one V8 heap even without extra Node processes.
   */
  inProcessMemoryFactor?: number;
}): ResourceBudget {
  const detected =
    input.availableMemMB !== undefined
      ? {
          availableMemMB: Math.max(0, Math.floor(input.availableMemMB)),
          detection: 'process' as const,
        }
      : detectAvailableMemoryMB();
  const availableMemMB = detected.availableMemMB;
  const cpuCores = input.cpuCores ?? Math.max(1, os.cpus().length);
  const configured = input.config.maxMemoryMB ?? null;
  const availableHalfMB = availableMemMB > 0 ? Math.floor(availableMemMB * 0.5) : 0;

  let dynamicBudgetMB: number;
  let globalBudgetMB: number;
  if (availableMemMB <= 0) {
    dynamicBudgetMB = FALLBACK_BUDGET_MB;
    globalBudgetMB = configured ?? FALLBACK_BUDGET_MB;
  } else {
    // Never exceed free memory: clamp the 128 MB floor for very small hosts.
    dynamicBudgetMB = Math.min(availableMemMB, Math.max(MIN_DYNAMIC_BUDGET_MB, availableHalfMB));
    globalBudgetMB =
      configured === null ? dynamicBudgetMB : Math.min(configured, Math.max(1, availableHalfMB));
  }

  const estimate = Math.max(
    MIN_ROOT_BUDGET_MB,
    input.estimatedPeakMB ?? Math.floor(globalBudgetMB / Math.max(1, input.rootCount)),
  );
  const perTaskEstimate = estimate + Math.max(0, input.workerOverheadMB ?? 0);
  const concurrencyBudgetMB =
    globalBudgetMB * Math.max(0.1, Math.min(1, input.inProcessMemoryFactor ?? 1));
  const byMemory = Math.max(1, Math.floor(concurrencyBudgetMB / perTaskEstimate));
  const byCpu = Math.max(1, cpuCores - 1);
  const userCap =
    input.config.concurrency === 'auto'
      ? AUTO_CONCURRENCY_CAP
      : Math.max(1, input.config.concurrency);
  const concurrency = Math.max(1, Math.min(userCap, byMemory, byCpu, Math.max(1, input.rootCount)));
  return {
    globalBudgetMB,
    availableMemMB,
    dynamicBudgetMB,
    configuredMaxMemoryMB: configured,
    cpuCores,
    concurrency,
    userConcurrencyCap: userCap,
    source: {
      auto: configured === null,
      configMaxMemoryMB: configured,
      configConcurrency: input.config.concurrency,
      availableHalfMB,
      detection: detected.detection,
    },
  };
}

export interface RootWeight {
  rootId: string;
  weight: number;
  estimateMB: number;
}

/** Weights are normalized from the previous build's peak RSS (5.10.3). */
export function computeRootWeights(input: {
  roots: readonly RootCandidate[];
  previousPeakMB: ReadonlyMap<string, number>;
  globalBudgetMB: number;
}): RootWeight[] {
  const peaks = input.roots.map((root) => Math.max(0, input.previousPeakMB.get(root.rootId) ?? 0));
  const total = peaks.reduce((sum, value) => sum + value, 0);
  const fallback = input.globalBudgetMB / Math.max(1, input.roots.length);
  return input.roots.map((root, index) => {
    const peak = peaks[index] ?? 0;
    const weight = total > 0 ? peak / total : 1 / Math.max(1, input.roots.length);
    return {
      rootId: root.rootId,
      weight,
      estimateMB: Math.max(MIN_ROOT_BUDGET_MB, Math.round(peak > 0 ? peak : fallback)),
    };
  });
}

function readPackageDependencies(root: RootCandidate): string[] {
  try {
    const packageFile = path.join(root.absolutePath, 'package.json');
    if (!fs.existsSync(packageFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(packageFile, 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    return [
      ...Object.keys(parsed.dependencies ?? {}),
      ...Object.keys(parsed.devDependencies ?? {}),
      ...Object.keys(parsed.peerDependencies ?? {}),
    ];
  } catch {
    return [];
  }
}

/**
 * Declared package dependency edges between selected roots. Only package
 * dependencies that resolve to another selected root are kept; unresolved
 * names and self-edges are ignored. The map is used both for static ordering
 * and for the ready-queue scheduler.
 */
export function computeRootDependencies(roots: readonly RootCandidate[]): Map<string, Set<string>> {
  const byPackage = new Map<string, RootCandidate>();
  for (const root of roots) {
    if (root.packageName !== null) byPackage.set(root.packageName, root);
  }
  const dependencies = new Map<string, Set<string>>();
  for (const root of roots) {
    const edges = new Set<string>();
    for (const name of readPackageDependencies(root)) {
      const target = byPackage.get(name);
      if (target !== undefined && target.rootId !== root.rootId) edges.add(target.rootId);
    }
    dependencies.set(root.rootId, edges);
  }
  return dependencies;
}

/**
 * Topological order: a depended-on root builds first (docs/05-data-model.md
 * 5.8.2). Cycles and unresolved packages fall back to stable `rootId` order.
 */
export function orderRootsByDependencies(roots: readonly RootCandidate[]): RootCandidate[] {
  const dependencies = computeRootDependencies(roots);
  const ordered: RootCandidate[] = [];
  const remaining = new Map(roots.map((root) => [root.rootId, root]));
  while (remaining.size > 0) {
    const ready = [...remaining.values()]
      .filter((root) => {
        const edges = dependencies.get(root.rootId) ?? new Set<string>();
        for (const target of edges) if (remaining.has(target)) return false;
        return true;
      })
      .sort((left, right) =>
        left.rootId < right.rootId ? -1 : left.rootId > right.rootId ? 1 : 0,
      );
    if (ready.length === 0) {
      // Cycle: stable order, never crash the build.
      const rest = [...remaining.values()].sort((left, right) =>
        left.rootId < right.rootId ? -1 : left.rootId > right.rootId ? 1 : 0,
      );
      ordered.push(...rest);
      break;
    }
    const next = ready[0] as RootCandidate;
    ordered.push(next);
    remaining.delete(next.rootId);
  }
  return ordered;
}

export interface DegradationFlags {
  disableCalls: boolean;
  chunked: boolean;
  reduceVueProjection: boolean;
  serialized: boolean;
  abort: boolean;
}

export interface CoordinatorOptions {
  budget: ResourceBudget;
  weights: readonly RootWeight[];
  /**
   * `process` reserves the fixed cost of an extra Node.js worker per task;
   * `in-process` shares one V8 heap, so only the per-root peak is reserved.
   */
  executionScope?: ExecutionScope;
  executionMode?: ResourceSummary['executionMode'];
  onEvent?: (event: {
    stage: DegradationStage;
    reason: string;
    peakMB: number;
    budgetMB: number;
  }) => void;
}

export interface AdmissionResult {
  ok: boolean;
  /** True when the task was admitted even though its estimate exceeds the limit. */
  forced: boolean;
  estimatedMB: number;
  reservedMB: number;
  availableMB: number;
  reason: string;
}

/**
 * Admission + degradation controller. Its order is fixed and must never be
 * rearranged (docs/05-data-model.md 5.10.4).
 *
 * Memory admission is conservative because cross-process RSS cannot be read
 * reliably on every platform (notably Windows): it uses historical peaks,
 * live reports from workers, and a post-build calibration instead of guessing
 * from the parent's own RSS.
 */
export class GlobalResourceCoordinator {
  private level = 0;
  private readonly budget: ResourceBudget;
  private readonly weights: readonly RootWeight[];
  private readonly onEvent: CoordinatorOptions['onEvent'];
  private readonly peaks = new Map<string, number>();
  private readonly estimates = new Map<string, number>();
  private readonly active = new Map<string, { reservedMB: number; livePeakMB: number }>();
  private readonly executionScope: ExecutionScope;
  private readonly executionMode: ResourceSummary['executionMode'];
  private readonly parentReserveMBValue: number;
  private readonly systemReserveMBValue: number;
  private readonly workerOverheadMBValue: number;
  private admissionRejectionsValue = 0;
  private forcedSerialAdmissionsValue = 0;
  private parentPeakMBValue = 0;

  constructor(options: CoordinatorOptions) {
    this.budget = options.budget;
    this.weights = options.weights;
    this.onEvent = options.onEvent;
    this.executionScope = options.executionScope ?? 'in-process';
    this.executionMode = options.executionMode;
    for (const weight of options.weights) {
      this.estimates.set(weight.rootId, Math.max(MIN_ROOT_BUDGET_MB, weight.estimateMB));
    }
    const global = Math.max(1, this.budget.globalBudgetMB);
    // Reserve the base runtime/SQLite footprint of the parent plus OS headroom.
    this.parentReserveMBValue = Math.min(256, Math.max(64, Math.floor(global * 0.1)));
    this.systemReserveMBValue = Math.max(16, Math.floor(global * 0.1));
    this.workerOverheadMBValue = this.executionScope === 'process' ? WORKER_PROCESS_OVERHEAD_MB : 0;
  }

  get globalBudgetMB(): number {
    return this.budget.globalBudgetMB;
  }

  get concurrency(): number {
    return this.level >= 3 ? 1 : this.budget.concurrency;
  }

  get executionScopeName(): ExecutionScope {
    return this.executionScope;
  }

  get admissionRejections(): number {
    return this.admissionRejectionsValue;
  }

  get forcedSerialAdmissions(): number {
    return this.forcedSerialAdmissionsValue;
  }

  get activeCount(): number {
    return this.active.size;
  }

  get activeReservedMB(): number {
    let total = 0;
    for (const entry of this.active.values()) {
      total += Math.max(entry.reservedMB, entry.livePeakMB);
    }
    return total;
  }

  /** Budget available for new worker/task estimates after fixed reserves. */
  get admissionLimitMB(): number {
    return Math.max(0, this.globalBudgetMB - this.parentReserveMBValue - this.systemReserveMBValue);
  }

  /** Parent process peak (the coordinator's own RSS), set after the build. */
  setParentPeak(peakMB: number): void {
    if (Number.isFinite(peakMB) && peakMB > 0) {
      this.parentPeakMBValue = Math.max(this.parentPeakMBValue, Math.round(peakMB));
    }
  }

  private sumObservedPeakMB(): number {
    let total = 0;
    for (const peak of this.peaks.values()) total += Math.max(0, peak);
    return total;
  }

  rootBudgetMB(rootId: string): number {
    const weight = this.weights.find((entry) => entry.rootId === rootId);
    if (weight === undefined) {
      return Math.max(
        MIN_ROOT_BUDGET_MB,
        Math.floor(this.budget.globalBudgetMB / Math.max(1, this.weights.length)),
      );
    }
    return Math.max(MIN_ROOT_BUDGET_MB, Math.round(this.budget.globalBudgetMB * weight.weight));
  }

  /** Current estimate for a root, calibrated by actual observed peaks. */
  estimateMB(rootId: string): number {
    return this.estimates.get(rootId) ?? this.rootBudgetMB(rootId);
  }

  /**
   * Try to reserve memory for a root. The first task is always admitted (a
   * single task over budget is still better than no build) and marked
   * `forced`; subsequent tasks require `used + estimate <= limit`.
   */
  reserve(rootId: string): AdmissionResult {
    const estimatedMB = this.estimateMB(rootId) + this.workerOverheadMBValue;
    const used = this.activeReservedMB;
    const limit = this.admissionLimitMB;
    const fits = used + estimatedMB <= limit;
    if (!fits && this.active.size > 0) {
      this.admissionRejectionsValue += 1;
      return {
        ok: false,
        forced: false,
        estimatedMB,
        reservedMB: used,
        availableMB: Math.max(0, limit - used),
        reason: 'insufficient memory budget',
      };
    }
    const forced = !fits;
    if (forced) this.forcedSerialAdmissionsValue += 1;
    this.active.set(rootId, { reservedMB: estimatedMB, livePeakMB: 0 });
    return {
      ok: true,
      forced,
      estimatedMB,
      reservedMB: used,
      availableMB: Math.max(0, limit - used),
      reason: forced ? 'single-task admission over budget' : 'admitted',
    };
  }

  /** Live peak reported by an executing worker (child RSS is never parent RSS). */
  reportLivePeak(rootId: string, peakMB: number): void {
    if (!Number.isFinite(peakMB) || peakMB <= 0) return;
    this.peaks.set(rootId, Math.max(this.peaks.get(rootId) ?? 0, peakMB));
    const entry = this.active.get(rootId);
    if (entry !== undefined) entry.livePeakMB = Math.max(entry.livePeakMB, peakMB);
  }

  /** Release the reservation and calibrate the next estimate from actual peak. */
  release(rootId: string): void {
    const entry = this.active.get(rootId);
    this.active.delete(rootId);
    if (entry === undefined) return;
    const actual = Math.max(entry.livePeakMB, this.peaks.get(rootId) ?? 0);
    if (actual > 0) {
      this.estimates.set(rootId, Math.max(MIN_ROOT_BUDGET_MB, Math.round(actual * 1.1)));
    }
  }

  flags(): DegradationFlags {
    return {
      disableCalls: this.level >= 1,
      chunked: this.level >= 2,
      reduceVueProjection: this.level >= 3,
      serialized: this.level >= 3,
      abort: this.level >= 4,
    };
  }

  currentStages(): DegradationStage[] {
    return DEGRADATION_LADDER.slice(0, this.level);
  }

  /** Called after each root build with its sampled peak. */
  observePeak(
    rootId: string,
    peakMB: number,
  ): { degraded: boolean; stage: DegradationStage | null } {
    if (Number.isFinite(peakMB) && peakMB > 0) {
      this.peaks.set(rootId, Math.max(this.peaks.get(rootId) ?? 0, peakMB));
      this.estimates.set(rootId, Math.max(MIN_ROOT_BUDGET_MB, Math.round(peakMB * 1.1)));
    }
    const budgetMB = this.rootBudgetMB(rootId);
    if (budgetMB <= 0 || peakMB < budgetMB * 0.85) {
      return { degraded: false, stage: null };
    }
    if (this.level >= DEGRADATION_LADDER.length - 1) {
      this.level = DEGRADATION_LADDER.length;
      const stage = DEGRADATION_LADDER[this.level - 1] as DegradationStage;
      this.onEvent?.({ stage, reason: 'rss-over-85-percent', peakMB, budgetMB });
      return { degraded: true, stage };
    }
    this.level += 1;
    const stage = DEGRADATION_LADDER[this.level - 1] as DegradationStage;
    this.onEvent?.({ stage, reason: 'rss-over-85-percent', peakMB, budgetMB });
    return { degraded: true, stage };
  }

  /** Explicit pressure injection used by tests and by failed RSS probes. */
  degrade(reason: string): DegradationStage | null {
    if (this.level >= DEGRADATION_LADDER.length) return null;
    this.level += 1;
    const stage = DEGRADATION_LADDER[this.level - 1] as DegradationStage;
    this.onEvent?.({
      stage,
      reason,
      peakMB: 0,
      budgetMB: this.globalBudgetMB,
    });
    return stage;
  }

  shouldAbort(): boolean {
    return this.level >= DEGRADATION_LADDER.length;
  }

  resourceSummary(): ResourceSummary {
    const observedSum = this.sumObservedPeakMB();
    const maxObserved = Math.max(0, ...this.peaks.values());
    // In-process concurrency shares one V8 heap, so summing per-root RSS would
    // double-count it. Child workers report their own RSS, which may overlap and
    // is therefore summed as a conservative upper bound.
    const estimatedTotal =
      this.executionScope === 'process'
        ? this.parentPeakMBValue + observedSum
        : Math.max(this.parentPeakMBValue, maxObserved);
    return {
      budgetMB: this.globalBudgetMB,
      effectiveBudgetMB: this.globalBudgetMB,
      availableMemMB: this.budget.availableMemMB,
      dynamicBudgetMB: this.budget.dynamicBudgetMB,
      configuredMaxMemoryMB: this.budget.configuredMaxMemoryMB,
      autoBudget: this.budget.source.auto,
      concurrency: this.concurrency,
      peakRssMBGlobal: maxObserved,
      degradedStages: [...this.currentStages()],
      executionMode: this.executionMode,
      executionScope: this.executionScope,
      admissionLimitMB: this.admissionLimitMB,
      parentReserveMB: this.parentReserveMBValue,
      systemReserveMB: this.systemReserveMBValue,
      workerOverheadMB: this.workerOverheadMBValue,
      activeReservations: this.active.size,
      activeReservedMB: this.activeReservedMB,
      admissionRejections: this.admissionRejectionsValue,
      forcedSerialAdmissions: this.forcedSerialAdmissionsValue,
      parentPeakRssMB: this.parentPeakMBValue,
      estimatedTotalPeakMB: estimatedTotal,
    };
  }
}
