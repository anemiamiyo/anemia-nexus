import fs from 'node:fs';
import path from 'node:path';

import type { NexusError } from 'anemia-core';
import type { OutputFormat } from './context.js';
import { createStyle, type Style } from './style.js';

export interface RenderInput {
  command: string;
  data: Record<string, unknown>;
}

export interface RenderOptions {
  color: boolean;
  width: number;
  /** Fold pretty lines to `width`; set only when the user passed `--width`. */
  wrap?: boolean;
  explain: boolean;
}

type Row = Record<string, unknown>;

const PLAIN = createStyle(false);

function asRecord(value: unknown): Row | null {
  return typeof value === 'object' && value !== null ? (value as Row) : null;
}

function rowsOf(data: Row, key = 'items'): Row[] {
  const value = data[key];
  if (!Array.isArray(value)) return [];
  return value.map((entry) => asRecord(entry)).filter((entry): entry is Row => entry !== null);
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function field(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return value;
  return JSON.stringify(value);
}

function summaryFields(data: Row, s: Style = PLAIN): string[] {
  const parts: string[] = [];
  const counts = asRecord(data.counts);
  if (counts) {
    for (const key of [
      'total',
      'returned',
      'certain',
      'heuristic',
      'dynamicUnresolved',
      'partial',
      'breaking',
      'additive',
      'internal',
      'ambiguous',
      'roots',
      'entries',
      'deprecated',
      'symbols',
      'files',
    ]) {
      const value = num(counts[key]);
      if (value !== null) parts.push(`${s.label(`counts.${key}`)}=${s.num(value)}`);
    }
  }
  const coverage = asRecord(data.coverage);
  if (coverage) {
    for (const key of [
      'filesCovered',
      'filesSkipped',
      'filesIgnored',
      'filesFailed',
      'resolved',
      'unresolved',
      'unmapped',
      'filteredInternal',
    ]) {
      const value = num(coverage[key]);
      if (value !== null) parts.push(`${s.label(`coverage.${key}`)}=${s.num(value)}`);
    }
  }
  for (const key of ['truncated', 'nextCursor', 'staleness', 'buildFingerprint']) {
    if (key in data) {
      const value = data[key];
      const rendered =
        key === 'staleness'
          ? s.status(String(field(value)))
          : key === 'buildFingerprint' && typeof value === 'string'
            ? s.fingerprint(value)
            : field(value);
      parts.push(`${s.label(key)}=${rendered}`);
    }
  }
  const degraded = data.degraded;
  if (Array.isArray(degraded)) {
    parts.push(
      `${s.label('degraded')}=${degraded.length === 0 ? '[]' : degraded.map((entry) => s.warn(String(entry))).join(',')}`,
    );
  }
  return parts;
}

function footer(data: Row, s: Style = PLAIN): string {
  const fields = summaryFields(data, s);
  return fields.length === 0 ? '' : `${s.label('summary')} ${fields.join(' ')}`;
}

function relativeLocation(item: Row, s: Style, lineKey = 'line', colKey = 'col'): string {
  return s.location(
    str(item.path, str(item.sourceFile)),
    field(item[lineKey]),
    field(item[colKey]),
  );
}

function relationPrefix(item: Row, s: Style): string {
  return s.prefix(str(item.relationClass, 'certain'));
}

function referenceLines(data: Row, s: Style = PLAIN): string[] {
  return rowsOf(data).map((item) => {
    const relationClass = str(item.relationClass, 'certain');
    return `${relationPrefix(item, s)} ${relativeLocation(item, s)}  ${s.kind(str(item.kind))}  ${s.symbol(str(item.symbolId))}  ${s.dim(str(item.reason))}  ${s.relation(relationClass)}  ${s.confidence(str(item.confidence))}`;
  });
}

function symbolLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  for (const item of rowsOf(data)) {
    lines.push(
      `${s.location(str(item.path), field(item.startLine), field(item.startCol))}  ${s.kind(str(item.kind))}  ${s.symbol(str(item.symbolId))}  ${s.bold(str(item.nameChain))}  ${s.status(str(item.identityConfidence))}  ${s.surface(str(item.surface, 'unknown'))}`,
    );
    const api = asRecord(item.api);
    if (api !== null) {
      lines.push(
        `  ${s.label('surface')} ${s.bold(str(api.primaryEvidenceSource))} ${s.label('evidence')}=${s.evidence(Array.isArray(api.evidenceSources) ? api.evidenceSources.join(',') : '')} ${s.label('exportKind')}=${s.value(str(api.exportKind))} ${s.label('entry')}=${s.path(str(api.entryPath, '-'))} ${s.label('condition')}=${field(api.condition) === 'null' ? '-' : s.value(str(api.condition, '-'))} ${s.label('stability')}=${s.status(str(api.stability))}`,
      );
    }
    const component = asRecord(item.component);
    if (component !== null) {
      const coverage = asRecord(component.propsCoverage);
      const props = Array.isArray(component.props) ? component.props.length : 0;
      const emits = Array.isArray(component.emits) ? component.emits.length : 0;
      const slots = Array.isArray(component.slots) ? component.slots.length : 0;
      lines.push(
        `  ${s.label('component')} ${s.label('props')}=${s.num(props)} ${s.label('emits')}=${s.num(emits)} ${s.label('slots')}=${s.num(slots)} ${s.label('propsCoverage')}=${s.num(coverage?.resolved ?? 0)}/${s.num(coverage?.total ?? 0)} ${s.label('source')}=${s.value(str(component.source, 'none'))}`,
      );
    }
  }
  return lines;
}

function fileLine(item: Row, s: Style = PLAIN): string {
  const match = str(item.match, 'match');
  return `${s.path(str(item.path))}  ${s.dim(str(item.language, 'file'))}  ${s.label(match)}  ${s.label('score')}=${s.num(item.score)}`;
}

function fileLines(data: Row, s: Style = PLAIN): string[] {
  return rowsOf(data, 'files').map((item) => fileLine(item, s));
}

function statusLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  lines.push(`${s.label('state')} ${s.status(str(data.state, 'uninitialized'))}`);
  lines.push(`${s.label('staleness')} ${s.status(str(data.staleness, 'uninitialized'))}`);
  lines.push(`${s.label('activeRoot')} ${s.bold(str(data.activeRoot, '-'))}`);
  for (const root of rowsOf(data, 'roots')) {
    lines.push(
      `${s.label('root')} ${s.bold(str(root.rootId))}  ${s.path(str(root.rootPath))}  ${s.status(str(root.state))}/${s.status(str(root.staleness))}  ${s.label('files')}=${s.num(root.files)} ${s.label('symbols')}=${s.num(root.symbols)} ${s.label('refs')}=${s.num(root.references)} ${s.label('deps')}=${s.num(root.dependencies)} ${s.label('calls')}=${s.num(root.calls)} ${s.label('tests')}=${s.num(root.tests)}  ${s.label('build')}=${s.fingerprint(str(root.buildFingerprintPrefix, '-'))}  ${s.label('surface')}=${s.num(root.surfaceEntries)}`,
    );
    if (Array.isArray(root.staleReason) && root.staleReason.length > 0) {
      lines.push(
        `  ${s.label('staleReason')} ${root.staleReason.map((entry) => s.warn(String(entry))).join(', ')}`,
      );
    }
    const surfaceWarnings = Array.isArray(root.surfaceWarnings)
      ? root.surfaceWarnings.map((entry) => String(entry))
      : [];
    if (surfaceWarnings.length > 0 || Number(root.surfaceOpaque ?? 0) > 0) {
      lines.push(
        `  ${s.label('surfaceWarnings')} ${s.warn(
          `${surfaceWarnings.length}${Number(root.surfaceOpaque ?? 0) > 0 ? `, opaque=${Number(root.surfaceOpaque)}` : ''}${surfaceWarnings.length > 0 ? `: ${surfaceWarnings[0]}` : ''}`,
        )}`,
      );
    }
    const vue = asRecord(root.vue);
    if (vue !== null) {
      lines.push(
        `  ${s.label('vue')} ${s.label('files')}=${s.num(vue.files)} ${s.label('projected')}=${s.num(vue.projected)} ${s.label('components')}=${s.num(vue.components)} ${s.label('mapped')}=${s.num(vue.mappedSymbols)} ${s.label('unmapped')}=${s.num(vue.unmappedSymbols)} ${s.label('filteredInternal')}=${s.num(vue.filteredInternal)}`,
      );
    }
  }
  const capabilities = asRecord(data.capabilities);
  if (capabilities) {
    lines.push(
      `${s.label('capabilities')} ${s.label('styleDependency')}=${s.value(field(capabilities.styleDependency))} ${s.label('styleSelector')}=${s.value(field(capabilities.styleSelector))} ${s.label('htmlFileRef')}=${s.value(field(capabilities.htmlFileRef))} ${s.label('vue')}=${s.value(field(capabilities.vue))} ${s.label('templateReferences')}=${s.value(field(capabilities.templateReferences))} ${s.label('apiSurface')}=${s.value(field(capabilities.apiSurface))} ${s.label('dependencyGraph')}=${s.value(field(capabilities.dependencyGraph))} ${s.label('callGraph')}=${s.value(field(capabilities.callGraph))} ${s.label('architectureRules')}=${s.value(field(capabilities.architectureRules))} ${s.label('incremental')}=${s.value(field(capabilities.incremental))} ${s.label('mcpFormats')}=${s.value(field(capabilities.mcpFormats))}`,
    );
  }
  const onboarding = asRecord(data.onboarding);
  if (onboarding !== null) {
    const environment = asRecord(onboarding.environment);
    if (environment !== null) {
      const tsconfig = asRecord(environment.tsconfig);
      lines.push(
        `${s.label('onboarding')} ${s.label('node')}=${s.value(str(environment.nodeVersion))} ${s.label('satisfied')}=${s.status(field(environment.nodeSatisfied) === 'true' ? 'pass' : 'fail')} ${s.label('config')}=${s.value(str(environment.configKind))} ${s.label('needsTrust')}=${s.value(field(environment.needsTrust))} ${s.label('tsconfig')}=${tsconfig?.found === true ? s.path(str(tsconfig.path)) : s.warn('missing')} ${s.label('git')}=${s.value(str(environment.git))} ${s.label('typecheck')}=${s.status(str(environment.typecheck))}`,
      );
    }
    for (const candidate of Array.isArray(onboarding.candidates) ? onboarding.candidates : []) {
      const entry = asRecord(candidate);
      if (entry === null) continue;
      lines.push(
        `${s.label('onboarding candidate')} ${s.bold(str(entry.rootId))}  ${s.path(str(entry.rootPath))}  ${s.label('indexable')}=${s.value(field(entry.indexable))}`,
      );
    }
    const estimate = asRecord(onboarding.estimateSeconds);
    if (estimate !== null) {
      lines.push(
        `${s.label('onboarding estimate')} ${s.num(estimate.min)}-${s.num(estimate.max)}s ${s.label('basis')}=${s.dim(str(estimate.basis))}`,
      );
    }
    for (const command of Array.isArray(onboarding.nextCommands) ? onboarding.nextCommands : []) {
      lines.push(`${s.label('onboarding next')} ${s.value(String(command))}`);
    }
    for (const asset of Array.isArray(onboarding.assets) ? onboarding.assets : []) {
      lines.push(`${s.label('onboarding asset')} ${s.value(String(asset))}`);
    }
  }
  for (const step of Array.isArray(data.guidance) ? data.guidance : []) {
    lines.push(`${s.label('next')} ${s.value(String(step))}`);
  }
  validateLineLength(lines, 0);
  return lines;
}

function doctorLines(data: Row, s: Style = PLAIN): string[] {
  const lines = rowsOf(data, 'checks').map(
    (check) =>
      `${s.status(str(check.status))}  ${s.bold(str(check.id))}  ${s.dim(str(check.detail))}`,
  );
  const repair = asRecord(data.repair);
  if (repair !== null) {
    if (repair.skipped === true) {
      lines.push(`${s.warn('repair skipped')} ${s.dim('(not confirmed)')}`);
    } else {
      for (const actionEntry of Array.isArray(repair.actions) ? repair.actions : []) {
        const action = asRecord(actionEntry);
        if (action === null) continue;
        lines.push(
          `${s.label('repair')} ${s.status(str(action.status))}  ${s.bold(str(action.id))}  ${s.dim(str(action.detail))}`,
        );
      }
      const removed = Array.isArray(repair.removedOrphans) ? repair.removedOrphans : [];
      if (removed.length > 0) {
        lines.push(
          `${s.label('repair removedOrphans')}=${removed.map((entry) => s.path(String(entry))).join(',')}`,
        );
      }
    }
  }
  const summary = asRecord(data.summary);
  if (summary) {
    lines.push(
      `${s.label('summary')} ${s.status('pass')}=${s.num(summary.pass)} ${s.status('warn')}=${s.num(summary.warn)} ${s.status('fail')}=${s.num(summary.fail)}`,
    );
  }
  return lines;
}

function initLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  const selected = Array.isArray(data.selected) ? data.selected : [];
  lines.push(`${s.label('selected')} ${selected.map((entry) => s.bold(String(entry))).join(', ')}`);
  lines.push(`${s.label('written')} ${s.value(field(data.written))}`);
  for (const candidate of rowsOf(data, 'candidates')) {
    lines.push(
      `${s.label('candidate')} ${s.bold(str(candidate.rootId))}  ${s.path(str(candidate.rootPath))}  ${s.label('indexable')}=${s.value(field(candidate.indexable))}  ${s.label('typecheck')}=${s.status(str(candidate.typecheck, 'not-run'))}`,
    );
    // ANX-E19: excluded candidates must say why; previously the lines format
    // silently dropped `reasons`, leaving users to guess.
    const reasons = Array.isArray(candidate.reasons)
      ? candidate.reasons.map((entry) => String(entry)).filter((entry) => entry !== '')
      : [];
    if (reasons.length > 0) {
      lines.push(`  ${s.label('reason')} ${s.dim(reasons[0] as string)}`);
    }
  }
  for (const message of Array.isArray(data.messages) ? data.messages : []) {
    lines.push(`${s.label('message')} ${s.dim(String(message))}`);
  }
  return lines;
}

function apiSnapshotLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  lines.push(
    `${s.label('baseline')} ${s.path(str(data.path, '-'))} ${s.label('hash')}=${s.fingerprint(str(data.surfaceHash, '-'))} ${s.label('overwritten')}=${s.value(field(data.overwritten))}`,
  );
  for (const root of rowsOf(data, 'roots')) {
    lines.push(
      `${s.label('root')} ${s.bold(str(root.rootId))}  ${s.label('entries')}=${s.num(root.entries)} ${s.label('internal')}=${s.num(root.internal)} ${s.label('opaque')}=${s.num(root.opaque)} ${s.label('deprecated')}=${s.num(root.deprecated)} ${s.label('hash')}=${s.fingerprint(str(root.surfaceHash, '-'))}`,
    );
  }
  return lines;
}

function apiDiffLines(data: Row, s: Style = PLAIN): string[] {
  const lines = rowsOf(data).map((item) => {
    const before = asRecord(item.before);
    const after = asRecord(item.after);
    return `${s.severity(str(item.severity))}  ${s.bold(str(item.code))}  ${s.bold(str(item.rootId))}  ${s.value(str(item.name))}  ${s.path(`${str(item.entryPath, '-')}#${str(item.condition, '-')}`)}  ${s.dim(str(item.rationale))}${before === null && after !== null ? ` ${s.ok('[added]')}` : before !== null && after === null ? ` ${s.error('[removed]')}` : ''}`;
  });
  const counts = asRecord(data.counts);
  if (counts) {
    lines.push(
      `${s.label('summary')} ${s.label('breaking')}=${s.num(counts.breaking)} ${s.label('additive')}=${s.num(counts.additive)} ${s.label('internal')}=${s.num(counts.internal)} ${s.label('ambiguous')}=${s.num(counts.ambiguous)} ${s.label('total')}=${s.num(counts.total)} ${s.label('failOn')}=${s.value(str(data.failOn))}`,
    );
  }
  return lines;
}

function buildLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  for (const root of rowsOf(data, 'roots')) {
    if (root.ok === true) {
      lines.push(
        `${s.label('root')} ${s.bold(str(root.rootId))}  ${s.ok('ok')}  ${s.label('files')}=${s.num(root.files)} ${s.label('symbols')}=${s.num(root.symbols)} ${s.label('refs')}=${s.num(root.references)} ${s.label('ms')}=${s.num(root.durationMs)} ${s.label('build')}=${s.fingerprint(str(root.buildFingerprint, '').slice(0, 12))}`,
      );
    } else {
      lines.push(
        `${s.label('root')} ${s.bold(str(root.rootId))}  ${s.error('failed')}  ${s.label('code')}=${s.error(str(root.errorCode, 'E23'))}  ${s.dim(str(root.errorMessage))}`,
      );
      if (root.errorSuggestion !== undefined && root.errorSuggestion !== null) {
        lines.push(`  ${s.label('suggestion')} ${s.dim(str(root.errorSuggestion))}`);
      }
    }
  }
  const failed = Array.isArray(data.failedRoots) ? data.failedRoots : [];
  lines.push(
    `${s.label('failedRoots')} ${failed.length === 0 ? '-' : failed.map((entry) => s.error(String(entry))).join(',')}`,
  );
  lines.push(`${s.label('totalMs')} ${s.num(data.totalMs)}`);
  return lines;
}

function updateLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  for (const root of rowsOf(data, 'roots')) {
    if (root.ok === true) {
      const changed = asRecord(root.changed);
      const mode = str(root.mode, 'full');
      lines.push(
        `${s.label('root')} ${s.bold(str(root.rootId))}  ${s.label('mode')}=${s.status(mode)}  ${s.label('files')}=${s.num(root.files)} ${s.label('symbols')}=${s.num(root.symbols)} ${s.label('refs')}=${s.num(root.references)} ${s.label('changed')}=${s.num(changed?.total ?? 0)} (${s.ok(`+${field(changed?.added ?? 0)}`)} ${s.warn(`~${field(changed?.modified ?? 0)}`)} ${s.error(`-${field(changed?.deleted ?? 0)}`)} ${s.path(`>${field(changed?.renamed ?? 0)}`)}) ${s.label('ms')}=${s.num(root.durationMs)} ${s.label('build')}=${s.fingerprint(str(root.buildFingerprint, '').slice(0, 12))}${root.skipped === true ? `  ${s.warn('skipped')}` : ''}`,
      );
    } else {
      lines.push(
        `${s.label('root')} ${s.bold(str(root.rootId))}  ${s.error('failed')}  ${s.label('code')}=${s.error(str(root.errorCode, 'E23'))}  ${s.dim(str(root.errorMessage))}`,
      );
      if (root.errorSuggestion !== undefined && root.errorSuggestion !== null) {
        lines.push(`  ${s.label('suggestion')} ${s.dim(str(root.errorSuggestion))}`);
      }
    }
  }
  const failed = Array.isArray(data.failedRoots) ? data.failedRoots : [];
  lines.push(
    `${s.label('failedRoots')} ${failed.length === 0 ? '-' : failed.map((entry) => s.error(String(entry))).join(',')}`,
  );
  lines.push(`${s.label('totalMs')} ${s.num(data.totalMs)}`);
  const resources = asRecord(data.resources);
  if (resources !== null) {
    lines.push(
      `${s.label('resources')} ${s.label('budgetMB')}=${s.num(resources.budgetMB)} ${s.label('concurrency')}=${s.num(resources.concurrency)} ${s.label('peakRssMB')}=${s.num(resources.peakRssMBGlobal)} ${s.label('availableMemMB')}=${s.num(resources.availableMemMB)} ${s.label('dynamicBudgetMB')}=${s.num(resources.dynamicBudgetMB)} ${s.label('configuredMaxMemoryMB')}=${s.value(field(resources.configuredMaxMemoryMB ?? 'auto'))} ${s.label('degraded')}=${Array.isArray(resources.degradedStages) ? (resources.degradedStages.length === 0 ? '[]' : resources.degradedStages.map((entry) => s.warn(String(entry))).join(',')) : '[]'}`,
    );
  }
  const execution = asRecord(data.execution);
  if (execution !== null) {
    const fallback = typeof execution.fallbackReason === 'string' ? execution.fallbackReason : null;
    lines.push(
      `${s.label('execution')} ${s.label('mode')}=${s.value(String(execution.mode ?? '-'))} ${s.label('workers')}=${s.num(execution.concurrency)} ${s.label('processWorkers')}=${s.num(execution.processWorkers)} ${s.label('inProcessRoots')}=${s.num(execution.inProcessRoots)}${fallback === null ? '' : ` ${s.label('fallback')}=${s.warn(fallback)}`}`,
    );
  }
  const recovery = asRecord(data.recovery);
  if (recovery !== null) {
    const repaired = Array.isArray(recovery.repaired) ? recovery.repaired : [];
    const invalid = Array.isArray(recovery.invalid) ? recovery.invalid : [];
    if (repaired.length > 0 || invalid.length > 0) {
      lines.push(
        `${s.label('recovery')} ${s.label('repaired')}=${repaired.length === 0 ? '-' : repaired.map((entry) => s.ok(String(entry))).join(',')} ${s.label('invalid')}=${invalid.length === 0 ? '-' : invalid.map((entry) => s.error(String(entry))).join(',')}`,
      );
    }
  }
  return lines;
}

function depsLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  for (const item of rowsOf(data)) {
    const relationClass = str(item.relationClass, 'certain');
    const prefix = s.prefix(relationClass);
    const kind = str(item.kind, 'dependency');
    if (kind === 'module-edge') {
      lines.push(
        `  ${s.label('module')} ${s.path(str(item.sourceFile))} ${s.dim('->')} ${s.path(str(item.targetFile))}  ${s.value(str(item.depType))}  ${s.label('edges')}=${s.num(item.edgeCount ?? 0)}  ${s.relation(relationClass)}  ${field(item.edgeCounts ?? {})}`,
      );
      continue;
    }
    if (kind === 'violation') {
      lines.push(
        `${prefix} ${s.error('violation')} ${s.bold(str(item.ruleId))}  ${s.location(str(item.sourceFile), field(item.line), field(item.col))}  ${s.path(str(item.sourceModule))} ${s.dim('->')} ${s.path(str(item.targetModule))}  ${s.value(str(item.depType))}`,
      );
      continue;
    }
    if (kind === 'call') {
      const callee = str(item.calleeName) || str(item.calleeSymbolId) || '<unresolved>';
      lines.push(
        `${prefix} ${s.label('call')} ${s.location(str(item.sourceFile), field(item.line), field(item.col))}  ${s.bold(str(item.callerName) || '<top-level>')} ${s.dim('->')} ${s.bold(callee)}  ${s.relation(relationClass)}  ${s.confidence(str(item.confidence))}  ${s.dim(str(item.unresolvedReason, '-'))}`,
      );
      continue;
    }
    const target =
      str(item.targetFile) ||
      `${str(item.specifier, '?')} (${str(item.unresolvedReason, 'unresolved')})`;
    lines.push(
      `${prefix} ${s.location(str(item.sourceFile), field(item.line), field(item.col))}  ${s.value(str(item.depType))} ${s.dim('->')} ${s.path(target)}  ${s.relation(relationClass)}  ${s.confidence(str(item.confidence))}  ${s.dim(str(item.unresolvedReason, '-'))}`,
    );
  }
  const architecture = asRecord(data.architecture);
  if (architecture !== null) {
    const modules = Array.isArray(architecture.modules) ? architecture.modules.length : 0;
    const violations = Array.isArray(architecture.violations) ? architecture.violations.length : 0;
    lines.push(
      `${s.label('architecture')} ${s.label('modules')}=${s.num(modules)} ${s.label('violations')}=${s.num(violations)}`,
    );
  }
  const blindSpots = Array.isArray(data.blindSpots) ? data.blindSpots : [];
  if (blindSpots.length > 0) {
    for (const spot of blindSpots) {
      const record = asRecord(spot);
      if (record === null) continue;
      lines.push(
        `${s.warn('blindSpot')} ${s.value(str(record.category))}/${s.value(str(record.missReason))} ${s.label('files')}=${s.num(record.affectedFiles)} ${s.label('symbols')}=${s.num(record.potentiallyAffectedSymbols)} ${s.label('hint')}=${s.dim(str(record.manualCheckHint))}`,
      );
    }
  }
  return lines;
}

function impactLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  const risk = asRecord(data.risk);
  const target = asRecord(data.target);
  lines.push(
    `${s.label('risk')} ${s.risk(str(risk?.level, 'Low'))}  ${s.label('target')} ${s.value(str(target?.kind, 'file'))} ${s.path(str(target?.filePath, str(target?.name, '-')))}  ${s.label('fanout')}=${s.num(data.impactFanout)}`,
  );
  for (const reason of Array.isArray(risk?.reasons) ? risk.reasons : []) {
    const record = asRecord(reason);
    if (record === null) continue;
    lines.push(`  ${s.label('reason')} ${s.bold(str(record.rule))}  ${s.dim(str(record.detail))}`);
  }
  const direct = asRecord(data.direct);
  const indirect = asRecord(data.indirect);
  lines.push(
    `${s.label('direct')} ${s.num(direct?.count)}  ${s.label('indirect')} ${s.num(indirect?.count)} ${s.label('depth')}=${s.num(indirect?.depth)}`,
  );
  for (const [label, section] of [
    ['direct', direct],
    ['indirect', indirect],
  ] as const) {
    const items = Array.isArray(section?.items) ? section.items : [];
    for (const entry of items.slice(0, 100)) {
      const item = asRecord(entry);
      if (item === null) continue;
      const relationClass = str(item.relationClass, 'certain');
      lines.push(
        `${s.prefix(relationClass)} ${s.label(label)} ${s.kind(str(item.kind))} ${s.location(str(item.path), field(item.line), field(item.col))} ${s.bold(str(item.name, str(item.symbolId, '-')))} ${s.dim(str(item.reason))} ${s.relation(relationClass)} ${s.confidence(str(item.confidence))}`,
      );
    }
  }
  const surface = asRecord(data.surface);
  if (surface !== null) {
    lines.push(
      `${s.label('surface')} ${s.label('diffLevel')}=${s.value(str(surface.diffLevel))} ${s.label('basis')}=${s.value(str(surface.basis))} ${s.label('entries')}=${s.num(Array.isArray(surface.affected) ? surface.affected.length : 0)}`,
    );
    for (const entry of Array.isArray(surface.affected) ? surface.affected.slice(0, 20) : []) {
      const item = asRecord(entry);
      if (item === null) continue;
      lines.push(
        `  ${s.label('surface')} ${s.bold(str(item.name))} ${s.label('evidence')}=${s.value(str(item.primaryEvidenceSource))} ${s.label('exportKind')}=${s.value(str(item.exportKind))}`,
      );
    }
  }
  for (const [key, label] of [
    ['components', 'component'],
    ['types', 'type'],
  ] as const) {
    const section = asRecord(data[key]);
    const items = Array.isArray(section?.affected) ? section.affected : [];
    for (const entry of items.slice(0, 20)) {
      const item = asRecord(entry);
      if (item === null) continue;
      lines.push(
        `  ${s.label(label)} ${s.bold(str(item.name))} ${s.location(str(item.path), field(item.line), '0')}`,
      );
    }
  }
  const tests = asRecord(data.tests);
  if (tests !== null) {
    lines.push(
      `${s.label('tests')} ${s.label('related')}=${s.num(Array.isArray(tests.related) ? tests.related.length : 0)}`,
    );
    for (const entry of Array.isArray(tests.related) ? tests.related.slice(0, 20) : []) {
      const item = asRecord(entry);
      if (item === null) continue;
      lines.push(
        `  ${s.label('test')} ${s.location(str(item.testFile), field(item.line), '0')} ${s.value(str(item.testType))} ${s.relation(str(item.relationClass))}`,
      );
    }
    for (const suggestion of Array.isArray(tests.suggestedCommands)
      ? tests.suggestedCommands
      : []) {
      lines.push(`  ${s.label('verify')} ${s.value(String(suggestion))}`);
    }
  }
  const docs = asRecord(data.docs);
  if (docs !== null) {
    for (const entry of Array.isArray(docs.related) ? docs.related.slice(0, 20) : []) {
      const item = asRecord(entry);
      if (item === null) continue;
      lines.push(
        `  ${s.label('doc')} ${s.location(str(item.path), field(item.line), '0')} ${s.dim(str(item.match))}`,
      );
    }
  }
  for (const entry of Array.isArray(data.styleDependents) ? data.styleDependents : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `  ${s.label('styleDependent')} ${s.location(str(item.sourceFile), field(item.line), '0')} ${s.value(str(item.depType))} ${s.confidence(str(item.confidence))}`,
    );
  }
  for (const entry of Array.isArray(data.blindSpots) ? data.blindSpots : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.warn('blindSpot')} ${s.value(str(item.category))}/${s.value(str(item.missReason))} ${s.label('files')}=${s.num(item.affectedFiles)} ${s.label('symbols')}=${s.num(item.potentiallyAffectedSymbols)}`,
    );
  }
  return lines;
}

function preflightLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  const risk = asRecord(data.risk);
  lines.push(
    `${s.label('risk')} ${s.risk(str(risk?.level, 'Low'))}  ${s.label('scope')}=${s.value(str(data.scope))}`,
  );
  const similar = asRecord(data.similar);
  if (similar !== null) {
    lines.push(
      `${s.label('similar')} ${s.label('rules')}=${s.value(str(similar.rulesVersion))} ${s.label('candidates')}=${s.num(Array.isArray(similar.candidates) ? similar.candidates.length : 0)} ${s.label('noSimilarFound')}=${s.value(field(similar.noSimilarFound))}`,
    );
    for (const entry of Array.isArray(similar.candidates) ? similar.candidates.slice(0, 20) : []) {
      const item = asRecord(entry);
      if (item === null) continue;
      const candidate = asRecord(item.candidate);
      const location = asRecord(item.location);
      lines.push(
        `${s.warn('?')} ${s.num(item.score)} ${s.bold(str(candidate?.name))} ${s.location(str(location?.path), field(location?.line), field(location?.col))} ${s.label('suggestion')}=${s.value(str(item.suggestion))} ${s.label('basis')}=${s.evidence(Array.isArray(item.matchBasis) ? item.matchBasis.join(',') : '')}`,
      );
    }
  }
  for (const entry of Array.isArray(data.existingApis) ? data.existingApis : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.label('existingApi')} ${s.bold(str(item.name))} ${s.label('evidence')}=${s.value(str(item.primaryEvidenceSource))} ${s.label('exportKind')}=${s.value(str(item.exportKind))}`,
    );
  }
  for (const entry of Array.isArray(data.sources) ? data.sources : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.label('source')} ${s.location(str(item.path), field(item.line), field(item.col))} ${s.kind(str(item.kind))} ${s.bold(str(item.nameChain))}`,
    );
  }
  const deps = asRecord(data.dependencies);
  lines.push(
    `${s.label('dependencies')} ${s.label('direct')}=${s.num(deps?.direct)} ${s.label('indirect')}=${s.num(deps?.indirect)}`,
  );
  for (const entry of Array.isArray(data.blindSpots) ? data.blindSpots : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.warn('blindSpot')} ${s.value(str(item.category))}/${s.value(str(item.missReason))} ${s.label('files')}=${s.num(item.affectedFiles)}`,
    );
  }
  return lines;
}

function postflightLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  lines.push(
    `${s.label('base')} ${s.path(str(data.base))} ${s.label('staleness')}=${s.status(str(data.staleness))} ${s.label('confidence')}=${s.confidence(str(data.confidence))} ${s.label('scope')}=${s.value(str(data.scope))}`,
  );
  const changed = asRecord(data.changed);
  const files = Array.isArray(changed?.files) ? changed.files : [];
  const symbols = Array.isArray(changed?.symbols) ? changed.symbols : [];
  lines.push(
    `${s.label('changed')} ${s.label('files')}=${s.num(files.length)} ${s.label('symbols')}=${s.num(symbols.length)} ${s.label('unidentified')}=${s.num(Array.isArray(changed?.unidentified) ? changed.unidentified.length : 0)}`,
  );
  for (const entry of files.slice(0, 50)) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.status(str(item.status))} ${s.path(str(item.path))} ${s.label('symbols')}=${s.num(item.symbols)} ${s.label('lines')}=${s.num(item.lines)}`,
    );
  }
  for (const entry of symbols.slice(0, 100)) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.value(str(item.change))} ${s.kind(str(item.kind))} ${s.location(str(item.path), field(item.line), '0')} ${s.bold(str(item.nameChain ?? item.name))} ${s.symbol(str(item.symbolId, '-'))}`,
    );
  }
  for (const entry of Array.isArray(data.findings) ? data.findings : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.severity(str(item.severity))} ${s.bold(str(item.code))} ${s.value(str(item.origin))} ${s.location(str(item.file), field(item.line), '0')} ${s.dim(str(item.suggestion))}`,
    );
  }
  const surface = asRecord(data.surfaceDiff);
  if (surface !== null) {
    lines.push(
      `${s.label('surface')} ${s.label('breaking')}=${s.num(Array.isArray(surface.breaking) ? surface.breaking.length : 0)} ${s.label('additive')}=${s.num(Array.isArray(surface.additive) ? surface.additive.length : 0)} ${s.label('ambiguous')}=${s.num(Array.isArray(surface.ambiguous) ? surface.ambiguous.length : 0)} ${s.label('internal')}=${s.num(Array.isArray(surface.internal) ? surface.internal.length : 0)}`,
    );
  }
  for (const entry of Array.isArray(data.dependencyChanges) ? data.dependencyChanges : []) {
    const item = asRecord(entry);
    if (item === null) continue;
    lines.push(
      `${s.label('deps')} ${s.path(str(item.file))} ${s.ok(`+${Array.isArray(item.added) ? item.added.join(',') : ''}`)} ${s.error(`-${Array.isArray(item.removed) ? item.removed.join(',') : ''}`)}`,
    );
  }
  const verification = asRecord(data.verification);
  if (verification !== null) {
    for (const entry of Array.isArray(verification.commands) ? verification.commands : []) {
      const item = asRecord(entry);
      if (item === null) continue;
      lines.push(
        `${s.label('verify')} ${s.bold(str(item.id))} ${s.status(str(item.status))} ${s.label('exit')}=${s.num(item.exitCode)} ${s.num(item.durationMs)}ms ${s.value(str(item.cmd))} ${s.dim(Array.isArray(item.args) ? item.args.join(' ') : '')}`,
      );
    }
    for (const entry of Array.isArray(verification.skipped) ? verification.skipped : []) {
      const item = asRecord(entry);
      if (item === null) continue;
      lines.push(
        `${s.label('verify')} ${s.bold(str(item.id))} ${s.warn('skipped')} ${s.dim(str(item.reason))}`,
      );
    }
  }
  const exit = asRecord(data.exit);
  const exitCode = num(exit?.code);
  lines.push(
    `${s.label('exit')} ${s.label('code')}=${exitCode !== null && exitCode !== 0 ? s.error(String(exitCode)) : s.ok(String(exitCode ?? 0))} ${s.label('blocking')}=${s.num(exit?.blocking)} ${s.label('warnings')}=${s.num(exit?.warnings)} ${s.label('failOn')}=${s.value(str(exit?.failOn))}`,
  );
  return lines;
}

function verifyLines(data: Row, s: Style = PLAIN): string[] {
  return (Array.isArray(data.commands) ? data.commands : []).map((entry) => {
    const item = asRecord(entry) ?? {};
    return `${s.status(str(item.status))} ${s.bold(str(item.id))} ${s.label('exit')}=${s.num(item.exitCode)} ${s.num(item.durationMs)}ms ${s.value(str(item.cmd))} ${s.dim(Array.isArray(item.args) ? item.args.join(' ') : '')} ${s.label('cwd')}=${s.path(str(item.cwd))} ${s.label('timeout')}=${s.num(item.timeoutMs)}ms ${s.label('auth')}=${s.value(str(item.authorization))}`;
  });
}

function similarLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  const target = asRecord(data.target);
  if (target === null) {
    lines.push(`${s.label('target')} -`);
  } else {
    lines.push(
      `${s.label('target')} ${s.location(str(target.path), field(target.line), field(target.col))}  ${s.kind(str(target.kind))}  ${s.symbol(str(target.symbolId))}  ${s.bold(str(target.nameChain))} ${s.label('module')}=${s.value(str(target.module, '-'))}`,
    );
  }
  lines.push(
    `${s.label('rules')} ${s.value(str(data.rulesVersion))}  ${s.label('isHeuristic')}=${s.value(field(data.isHeuristic))}  ${s.label('noSimilarFound')}=${s.value(field(data.noSimilarFound))}  ${s.label('scope')}=${s.value(str(data.scope))}  ${s.label('roots')}=${s.value(Array.isArray(data.roots) ? data.roots.join(',') : '')}`,
  );
  const candidates = Array.isArray(data.candidates) ? data.candidates : [];
  for (const entry of candidates) {
    const candidate = asRecord(entry);
    if (candidate === null) continue;
    const symbol = asRecord(candidate.candidate) ?? {};
    const location = asRecord(candidate.location) ?? {};
    const breakdown = asRecord(candidate.scoreBreakdown) ?? {};
    lines.push(
      `${s.warn('?')} ${s.location(str(location.path), field(location.line), field(location.col))}  ${s.kind(str(symbol.kind))}  ${s.symbol(str(symbol.symbolId))}  ${s.bold(str(symbol.name))}  ${s.label('score')}=${s.num(candidate.score)}  ${s.value(str(candidate.suggestion))}  ${s.label('basis')}=${s.evidence(Array.isArray(candidate.matchBasis) ? candidate.matchBasis.join(',') : '')}`,
    );
    lines.push(
      `  ${s.label('breakdown')} ${s.label('name')}=${s.num(breakdown.nameScore)} ${s.label('paramCount')}=${s.num(breakdown.paramCountScore)} ${s.label('paramTypes')}=${s.num(breakdown.paramTypeScore)} ${s.label('return')}=${s.num(breakdown.returnTypeScore)} ${s.label('module')}=${s.num(breakdown.moduleScore)} ${s.label('surface')}=${s.num(breakdown.surfaceScore)} ${s.label('structure')}=${s.num(breakdown.structuralScore)}`,
    );
  }
  if (data.noSimilarFound === true) {
    lines.push(
      `${s.warn('no-similar-found')} ${s.label('scope')}=${s.value(str(data.scope))} ${s.label('roots')}=${s.value(Array.isArray(data.roots) ? data.roots.join(',') : '')} ${s.label('rules')}=${s.value(str(data.rulesVersion))}`,
    );
  }
  return lines;
}

function duplicatesLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  lines.push(
    `${s.label('disclaimer')} ${s.dim(str(data.disclaimer, 'similar is not equivalent; manual confirmation required'))}`,
  );
  lines.push(
    `${s.label('rules')} ${s.value(str(data.rulesVersion))}  ${s.label('threshold')}=${s.num(data.threshold)}  ${s.label('scope')}=${s.value(str(data.scope))}  ${s.label('relationClass')}=${s.relation(str(data.relationClass, 'heuristic'))}  ${s.label('groups')}=${s.num(asRecord(data.counts)?.groups ?? 0)}`,
  );
  const groups = Array.isArray(data.groups) ? data.groups : [];
  for (const entry of groups) {
    const group = asRecord(entry);
    if (group === null) continue;
    lines.push(
      `${s.warn('group')} ${s.bold(str(group.id))}  ${s.label('maxScore')}=${s.num(group.maxScore)}  ${s.label('members')}=${s.num(group.memberCount)}  ${s.label('relationClass')}=${s.relation(str(group.relationClass, 'heuristic'))}`,
    );
    for (const memberEntry of Array.isArray(group.members) ? group.members : []) {
      const member = asRecord(memberEntry);
      if (member === null) continue;
      lines.push(
        `  ${s.label('member')} ${s.location(str(member.path), field(member.line), field(member.col))}  ${s.kind(str(member.kind))}  ${s.symbol(str(member.symbolId))}  ${s.bold(str(member.nameChain))}  ${s.label('lines')}=${s.num(member.implementationLines)}  ${s.label('module')}=${s.value(str(member.module, '-'))}`,
      );
    }
    for (const diffEntry of Array.isArray(group.differences) ? group.differences : []) {
      const diff = asRecord(diffEntry);
      if (diff === null) continue;
      lines.push(
        `  ${s.label('diff')} ${s.symbol(str(diff.symbolId))}  ${s.label('paramCountDelta')}=${s.num(diff.paramCountDelta)}  ${s.label('paramTypes')}=${s.num(diff.paramTypeMatches)}/${s.num(diff.paramTypeCompared)}  ${s.label('returnTypeMatch')}=${s.value(field(diff.returnTypeMatch))}  ${s.label('lines')}=${s.num(diff.implementationLines)}  ${s.label('lineDelta')}=${s.num(diff.implementationLineDelta)}`,
      );
    }
  }
  if (data.truncated === true) {
    lines.push(
      `${s.warn('truncated')} ${s.dim(Array.isArray(data.truncationReasons) ? data.truncationReasons.join('; ') : '')}`,
    );
  }
  return lines;
}

function contextLines(data: Row, s: Style = PLAIN): string[] {
  const lines: string[] = [];
  const target = asRecord(data.target);
  lines.push(
    `${s.label('context')} ${s.label('task')}=${s.value(str(data.task, '-'))}  ${s.label('target')}=${target === null ? '-' : `${s.path(str(target.filePath, str(target.name, '-')))}${s.dim(':')}${s.num(target.line)}`}  ${s.label('staleness')}=${s.status(str(data.staleness, '-'))}`,
  );
  const layers = asRecord(data.layers);
  if (layers !== null) {
    for (const layer of ['summary', 'relations', 'source'] as const) {
      const items = Array.isArray(layers[layer]) ? (layers[layer] as unknown[]) : [];
      if (items.length === 0) continue;
      lines.push(`${s.label('layer')} ${s.bold(layer)} ${s.label('items')}=${s.num(items.length)}`);
      for (const entry of items) {
        const item = asRecord(entry);
        if (item === null) continue;
        lines.push(
          `  ${s.value(str(item.kind))} ${s.location(str(item.path), field(item.line), '0')}  ${s.symbol(str(item.symbolId, '-'))}  ${s.bold(str(item.name, '-'))}  ${s.dim(str(item.reason))}  ${s.relation(str(item.relationClass))}  ${s.confidence(str(item.confidence))}`,
        );
        if (typeof item.excerpt === 'string') {
          for (const excerptLine of item.excerpt.split('\n')) {
            lines.push(`    ${s.dim('|')} ${s.dim(excerptLine)}`);
          }
        }
      }
    }
  }
  const blindSpots = Array.isArray(data.blindSpots) ? data.blindSpots : [];
  for (const spotEntry of blindSpots) {
    const spot = asRecord(spotEntry);
    if (spot === null) continue;
    lines.push(
      `${s.warn('blindSpot')} ${s.value(str(spot.category))}/${s.value(str(spot.missReason))} ${s.label('files')}=${s.num(spot.affectedFiles)} ${s.label('hint')}=${s.dim(str(spot.manualCheckHint))}`,
    );
  }
  if (data.nextCursor !== null && data.nextCursor !== undefined) {
    lines.push(`${s.label('nextCursor')} ${s.value(String(data.nextCursor))}`);
  }
  return lines;
}

function entriesFor(command: string, data: Row, s: Style = PLAIN): string[] {
  switch (command) {
    case 'references':
      return referenceLines(data, s);
    case 'deps':
      return depsLines(data, s);
    case 'impact':
      return impactLines(data, s);
    case 'preflight':
      return preflightLines(data, s);
    case 'postflight':
      return postflightLines(data, s);
    case 'verify':
      return verifyLines(data, s);
    case 'similar':
      return similarLines(data, s);
    case 'audit-duplicates':
      return duplicatesLines(data, s);
    case 'context':
      return contextLines(data, s);
    case 'symbol':
    case 'search':
      return symbolLines(data, s);
    case 'status':
      return statusLines(data, s);
    case 'doctor':
      return doctorLines(data, s);
    case 'init':
      return initLines(data, s);
    case 'build':
      return buildLines(data, s);
    case 'update':
      return updateLines(data, s);
    case 'api-snapshot':
      return apiSnapshotLines(data, s);
    case 'api-diff':
      return apiDiffLines(data, s);
    default:
      return [];
  }
}

function validateLineLength(lines: string[], _width: number): void {
  void lines;
  void _width;
}

export function renderLines(input: RenderInput): string {
  const groups = Array.isArray(input.data.byRoot) ? input.data.byRoot : [];
  const entries =
    groups.length > 1
      ? groups.flatMap((group) => {
          const record = asRecord(group) ?? {};
          const rootId = str(record.rootId);
          const groupData = {
            ...input.data,
            ...record,
            counts: record.counts,
            coverage: record.coverage,
            items: record.items,
            files: [],
          };
          return entriesFor(input.command, groupData).map((line) => `[${rootId}] ${line}`);
        })
      : entriesFor(input.command, input.data);
  const files =
    groups.length > 1
      ? rowsOf(input.data, 'files').map((item) => `[${str(item.rootId)}] ${fileLine(item, PLAIN)}`)
      : fileLines(input.data, PLAIN);
  const summary = footer(input.data);
  const notes = Array.isArray(input.data.notes)
    ? input.data.notes.map((entry) => `note ${String(entry)}`)
    : [];
  return [...entries, ...files, ...notes, ...(summary === '' ? [] : [summary])].join('\n');
}

function markdownTable(headers: string[], rows: string[][]): string {
  const escape = (value: string): string => value.replaceAll('|', '\\|').replaceAll('\n', ' ');
  const lines = [
    `| ${headers.map(escape).join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(escape).join(' | ')} |`),
  ];
  return lines.join('\n');
}

export function renderMarkdown(input: RenderInput): string {
  const { command, data } = input;
  const groups = Array.isArray(data.byRoot) ? data.byRoot : [];
  if (groups.length > 1) {
    const sections: string[] = [`# nex ${command}`, ''];
    for (const group of groups) {
      const record = asRecord(group) ?? {};
      const groupData = {
        ...data,
        ...record,
        counts: record.counts,
        coverage: record.coverage,
        items: record.items,
        byRoot: undefined,
        files: [],
        notes: record.notes,
      };
      const rendered = renderMarkdown({ command, data: groupData }).split('\n');
      const body = rendered.slice(1).join('\n').replace(/^\n+/, '');
      sections.push(`## Root ${str(record.rootId)} (${str(record.staleness)})`, '', body, '');
    }
    const files = rowsOf(data, 'files');
    if (files.length > 0) {
      sections.push(
        '## Files',
        '',
        markdownTable(
          ['Root', 'Path', 'Language', 'Match', 'Score'],
          files.map((item) => [
            str(item.rootId),
            str(item.path),
            str(item.language),
            str(item.match),
            field(item.score),
          ]),
        ),
        '',
      );
    }
    const notes = Array.isArray(data.notes) ? data.notes.map((entry) => String(entry)) : [];
    if (notes.length > 0) sections.push('## Notes', '', ...notes.map((entry) => `- ${entry}`), '');
    return sections.join('\n').trimEnd();
  }
  const lines: string[] = [`# nex ${command}`, ''];
  const summary = summaryFields(data);
  if (summary.length > 0) {
    lines.push('## Summary', '', ...summary.map((entry) => `- ${entry}`), '');
  }
  if (command === 'references') {
    const rows = rowsOf(data).map((item) => [
      `${str(item.path)}:${field(item.line)}:${field(item.col)}`,
      str(item.kind),
      str(item.symbolId),
      str(item.reason),
      str(item.relationClass),
      str(item.confidence),
    ]);
    if (rows.length > 0) {
      lines.push(
        '## References',
        '',
        markdownTable(['Location', 'Kind', 'Symbol', 'Reason', 'Relation', 'Confidence'], rows),
        '',
      );
    }
  } else if (command === 'symbol' || command === 'search') {
    const rows = rowsOf(data).map((item) => [
      `${str(item.path)}:${field(item.startLine)}:${field(item.startCol)}`,
      str(item.kind),
      str(item.symbolId),
      str(item.nameChain),
      str(item.identityConfidence),
    ]);
    if (rows.length > 0) {
      lines.push(
        '## Symbols',
        '',
        markdownTable(['Location', 'Kind', 'SymbolId', 'Name', 'Identity'], rows),
        '',
      );
    }
    const files = rowsOf(data, 'files');
    if (files.length > 0) {
      lines.push(
        '## Files',
        '',
        markdownTable(
          ['Path', 'Language', 'Match', 'Score'],
          files.map((item) => [
            str(item.path),
            str(item.language),
            str(item.match),
            field(item.score),
          ]),
        ),
        '',
      );
    }
  } else if (command === 'deps') {
    const rows = rowsOf(data).map((item) => [
      str(item.kind, 'dependency'),
      `${str(item.sourceFile)}:${field(item.line)}:${field(item.col)}`,
      str(item.depType),
      str(item.targetFile) || str(item.specifier, '-'),
      str(item.relationClass),
      str(item.confidence),
      str(item.unresolvedReason, '-'),
    ]);
    if (rows.length > 0) {
      lines.push(
        '## Relations',
        '',
        markdownTable(
          ['Kind', 'Source', 'Type', 'Target', 'Relation', 'Confidence', 'Reason'],
          rows,
        ),
        '',
      );
    }
    const blindSpots = Array.isArray(data.blindSpots) ? data.blindSpots : [];
    if (blindSpots.length > 0) {
      lines.push(
        '## Blind spots',
        '',
        markdownTable(
          ['Category', 'Reason', 'Files', 'Symbols', 'Hint'],
          blindSpots.map((entry) => {
            const spot = asRecord(entry) ?? {};
            return [
              str(spot.category),
              str(spot.missReason),
              field(spot.affectedFiles),
              field(spot.potentiallyAffectedSymbols),
              str(spot.manualCheckHint),
            ];
          }),
        ),
        '',
      );
    }
  } else if (command === 'status') {
    const rows = rowsOf(data, 'roots').map((root) => [
      str(root.rootId),
      str(root.rootPath),
      `${str(root.state)}/${str(root.staleness)}`,
      field(root.files),
      field(root.symbols),
      field(root.references),
      str(root.buildFingerprintPrefix, '-'),
    ]);
    lines.push(
      '## Roots',
      '',
      markdownTable(
        ['Root', 'Path', 'State', 'Files', 'Symbols', 'References', 'Fingerprint'],
        rows,
      ),
      '',
    );
  } else if (command === 'doctor') {
    const rows = rowsOf(data, 'checks').map((check) => [
      str(check.status),
      str(check.id),
      str(check.detail),
    ]);
    lines.push('## Checks', '', markdownTable(['Status', 'Check', 'Detail'], rows), '');
  } else if (command === 'init') {
    const rows = rowsOf(data, 'candidates').map((candidate) => [
      str(candidate.rootId),
      str(candidate.rootPath),
      field(candidate.indexable),
      str(candidate.typecheck, 'not-run'),
    ]);
    lines.push(
      '## Candidates',
      '',
      markdownTable(['Root', 'Path', 'Indexable', 'Typecheck'], rows),
      '',
    );
  } else if (command === 'api-snapshot') {
    const rows = rowsOf(data, 'roots').map((root) => [
      str(root.rootId),
      field(root.entries),
      field(root.internal),
      field(root.opaque),
      field(root.deprecated),
      str(root.surfaceHash, '-'),
    ]);
    lines.push(
      '## Roots',
      '',
      markdownTable(['Root', 'Entries', 'Internal', 'Opaque', 'Deprecated', 'Hash'], rows),
      '',
    );
  } else if (command === 'api-diff') {
    const rows = rowsOf(data).map((item) => [
      str(item.severity),
      str(item.code),
      str(item.rootId),
      str(item.name),
      `${str(item.entryPath, '-')}#${str(item.condition, '-')}`,
      str(item.rationale),
    ]);
    if (rows.length > 0) {
      lines.push(
        '## Differences',
        '',
        markdownTable(['Severity', 'Code', 'Root', 'Name', 'Entry', 'Rationale'], rows),
        '',
      );
    }
  } else if (command === 'build' || command === 'update') {
    const rows = rowsOf(data, 'roots').map((root) => [
      str(root.rootId),
      field(root.ok),
      str(root.mode, 'full'),
      field(root.symbols),
      field(root.references),
      field(root.durationMs),
      root.ok === true ? str(root.buildFingerprint).slice(0, 12) : str(root.errorCode),
    ]);
    lines.push(
      '## Roots',
      '',
      markdownTable(['Root', 'OK', 'Mode', 'Symbols', 'References', 'ms', 'Build/Error'], rows),
      '',
    );
  } else if (command === 'similar') {
    const rows = (Array.isArray(data.candidates) ? data.candidates : []).map((entry) => {
      const candidate = asRecord(entry) ?? {};
      const symbol = asRecord(candidate.candidate) ?? {};
      const location = asRecord(candidate.location) ?? {};
      return [
        `${str(location.path)}:${field(location.line)}:${field(location.col)}`,
        str(symbol.kind),
        str(symbol.symbolId),
        str(symbol.name),
        field(candidate.score),
        str(candidate.suggestion),
        Array.isArray(candidate.matchBasis) ? candidate.matchBasis.join(',') : '',
      ];
    });
    lines.push(
      '> Similarity is heuristic; it is not equivalence and never a deletion signal.',
      '',
      '## Candidates',
      '',
      markdownTable(['Location', 'Kind', 'SymbolId', 'Name', 'Score', 'Suggestion', 'Basis'], rows),
      '',
    );
  } else if (command === 'audit-duplicates') {
    const rows = (Array.isArray(data.groups) ? data.groups : []).map((entry) => {
      const group = asRecord(entry) ?? {};
      const members = Array.isArray(group.members) ? group.members : [];
      return [
        str(group.id),
        field(group.maxScore),
        field(group.memberCount),
        members.length > 0 ? str(asRecord(members[0])?.path) : '-',
        str(group.relationClass),
      ];
    });
    lines.push(
      `> ${str(data.disclaimer, 'Similarity is not equivalence; manual confirmation is required.')}`,
      '',
      '## Groups',
      '',
      markdownTable(['Group', 'Score', 'Members', 'Representative', 'Relation'], rows),
      '',
    );
  } else if (command === 'context') {
    const layers = asRecord(data.layers) ?? {};
    const rows: string[][] = [];
    for (const layer of ['summary', 'relations', 'source'] as const) {
      for (const entry of Array.isArray(layers[layer]) ? (layers[layer] as unknown[]) : []) {
        const item = asRecord(entry) ?? {};
        rows.push([
          layer,
          `${str(item.path)}:${field(item.line)}`,
          str(item.kind),
          str(item.name, '-'),
          str(item.reason),
          str(item.relationClass),
        ]);
      }
    }
    lines.push(
      '## Context layers',
      '',
      markdownTable(['Layer', 'Location', 'Kind', 'Name', 'Reason', 'Relation'], rows),
      '',
    );
  } else if (['impact', 'preflight', 'postflight', 'verify'].includes(command)) {
    const details = entriesFor(command, data);
    if (details.length > 0) {
      lines.push('## Details', '', '```text', ...details.slice(0, 500), '```', '');
    }
  }
  const notes = Array.isArray(data.notes) ? data.notes.map((entry) => String(entry)) : [];
  if (notes.length > 0) lines.push('## Notes', '', ...notes.map((entry) => `- ${entry}`), '');
  return lines.join('\n').trimEnd();
}

function conclusion(command: string, data: Row): string {
  switch (command) {
    case 'status':
      return `Index state: ${str(data.state, 'uninitialized')} (${str(data.staleness, 'uninitialized')})`;
    case 'references':
      return `References: ${field(asRecord(data.counts)?.total ?? 0)} matches, staleness ${str(data.staleness, 'fresh')}`;
    case 'deps':
      return `Dependencies (${str(data.type, 'file')}): ${field(asRecord(data.counts)?.total ?? 0)} relations, ${field(asRecord(data.counts)?.certain ?? 0)} certain, ${field(asRecord(data.counts)?.heuristic ?? 0)} heuristic, ${field(asRecord(data.counts)?.dynamicUnresolved ?? 0)} unresolved`;
    case 'symbol':
      return `Symbol: ${str(rowsOf(data)[0]?.nameChain)}`;
    case 'search': {
      const counts = asRecord(data.counts);
      return `Search: ${field(counts?.symbols ?? counts?.total ?? 0)} symbol(s), ${field(counts?.files ?? 0)} file(s)`;
    }
    case 'doctor':
      return `Doctor: ${field(asRecord(data.summary)?.pass ?? 0)} pass, ${field(asRecord(data.summary)?.warn ?? 0)} warn, ${field(asRecord(data.summary)?.fail ?? 0)} fail`;
    case 'build':
      return `Build: ${Array.isArray(data.failedRoots) && data.failedRoots.length > 0 ? 'failed' : 'ok'}`;
    case 'update':
      return `Update: ${Array.isArray(data.failedRoots) && data.failedRoots.length > 0 ? 'failed' : 'ok'}, ${rowsOf(data, 'roots').filter((root) => root.mode === 'fresh').length} fresh`;
    case 'api-snapshot':
      return `API baseline: ${str(data.path, '-')} (${field(asRecord(data.counts)?.entries ?? 0)} entries)`;
    case 'api-diff':
      return `API diff: ${field(asRecord(data.counts)?.breaking ?? 0)} breaking, ${field(asRecord(data.counts)?.additive ?? 0)} additive, ${field(asRecord(data.counts)?.ambiguous ?? 0)} ambiguous`;
    case 'impact':
      return `Impact: risk ${str(asRecord(data.risk)?.level, 'Low')}, ${field(asRecord(data.direct)?.count ?? 0)} direct / ${field(asRecord(data.indirect)?.count ?? 0)} indirect, staleness ${str(data.staleness, 'fresh')}`;
    case 'preflight':
      return `Preflight: risk ${str(asRecord(data.risk)?.level, 'Low')}, ${Array.isArray(asRecord(data.similar)?.candidates) ? (asRecord(data.similar)?.candidates as unknown[]).length : 0} similar candidate(s)`;
    case 'postflight':
      return `Postflight: ${field(asRecord(data.counts)?.total ?? 0)} changed symbol(s), confidence ${str(data.confidence)}, exit ${field(asRecord(data.exit)?.code ?? 0)}`;
    case 'verify':
      return `Verify: ${field(asRecord(data.counts)?.total ?? 0)} command(s), ${field(data.failed ?? 0)} failed`;
    case 'similar':
      return `Similar: ${field(asRecord(data.counts)?.returned ?? 0)} candidate(s), rules ${str(data.rulesVersion)}, heuristic only`;
    case 'audit-duplicates':
      return `Duplicate audit: ${field(asRecord(data.counts)?.groups ?? 0)} group(s) at threshold ${field(data.threshold)}, heuristic only`;
    case 'context':
      return `Context: ${field(Array.isArray(asRecord(data.layers)?.summary) ? (asRecord(data.layers)?.summary as unknown[]).length : 0)} summary item(s), staleness ${str(data.staleness, 'fresh')}`;
    case 'init':
      return `Init: ${field(data.written) === 'true' ? 'configuration written' : 'dry run'}`;
    default:
      return command;
  }
}

export function renderPretty(input: RenderInput, options: RenderOptions): string {
  const { command, data } = input;
  const s = createStyle(options.color);
  const lines: string[] = [];
  lines.push(s.bold(conclusion(command, data)));
  const groups = Array.isArray(data.byRoot) ? data.byRoot : [];
  if (groups.length > 1) {
    for (const group of groups) {
      const record = asRecord(group) ?? {};
      lines.push('');
      lines.push(
        `${s.label('root')} ${s.bold(str(record.rootId))} ${s.dim(`(${str(record.staleness)})`)}`,
      );
      const groupData = {
        ...data,
        ...record,
        counts: record.counts,
        coverage: record.coverage,
        items: record.items,
        files: [],
      };
      lines.push(...entriesFor(command, groupData, s));
    }
  } else {
    const entries = entriesFor(command, data, s);
    if (entries.length > 0) {
      lines.push('');
      lines.push(...entries);
    }
  }
  const files = fileLines(data, s);
  if (files.length > 0) {
    lines.push('');
    lines.push(s.label(`Files (${files.length})`));
    lines.push(...files);
  }
  const summary = footer(data, s);
  if (summary !== '') {
    lines.push('');
    lines.push(s.label('Coverage & completeness'));
    lines.push(summary);
  }
  const notes = Array.isArray(data.notes) ? data.notes.map((entry) => String(entry)) : [];
  const guidance = Array.isArray(data.guidance) ? data.guidance.map((entry) => String(entry)) : [];
  if (notes.length > 0 || guidance.length > 0) {
    lines.push('');
    lines.push(s.label('Next steps'));
    for (const note of notes) lines.push(`  ${s.warn('note')} ${s.dim(note)}`);
    for (const step of guidance) lines.push(`  ${s.ok('next')} ${s.value(step)}`);
  }
  if (options.explain && rowsOf(data).length > 0) {
    lines.push('');
    lines.push(s.label('Evidence'));
    for (const item of rowsOf(data)) {
      if (command === 'deps') {
        lines.push(
          `  ${s.location(str(item.sourceFile), field(item.line), field(item.col))} ${s.value(str(item.depType))} ${s.evidence(field(item.evidence))}`,
        );
        continue;
      }
      if (typeof item.identityEvidence === 'object' && item.identityEvidence !== null) {
        lines.push(
          `  ${s.bold(str(item.nameChain, str(item.symbolId)))}: ${s.evidence(field(item.identityEvidence))}`,
        );
      }
    }
  }
  const text = lines.join('\n');
  return options.wrap === true ? wrapVisibleLines(text, options.width) : text;
}

/**
 * Length of the ANSI SGR sequence starting at `index`, or 0 when there is none.
 * Scanning avoids a `no-control-regex` lint suppression for the ESC byte.
 */
function ansiSequenceLength(text: string, index: number): number {
  if (text[index] !== '\u001b' || text[index + 1] !== '[') return 0;
  let cursor = index + 2;
  while (cursor < text.length) {
    const code = text.charCodeAt(cursor);
    if (code === 0x6d) return cursor - index + 1; // 'm'
    const isDigit = code >= 0x30 && code <= 0x39;
    if (!isDigit && code !== 0x3b) return 0; // ';'
    cursor += 1;
  }
  return 0;
}

/**
 * ANX-E12: `--width` used to be inert. Pretty output is folded to the requested
 * visible width (ANSI sequences do not count). Wrapping is a hard fold because
 * the pretty track is a fixed structure, not prose.
 */
function visibleLength(text: string): number {
  let width = 0;
  for (let index = 0; index < text.length;) {
    const ansi = ansiSequenceLength(text, index);
    if (ansi > 0) {
      index += ansi;
      continue;
    }
    const codePoint = text.codePointAt(index) ?? 0;
    index += codePoint > 0xffff ? 2 : 1;
    width += 1;
  }
  return width;
}

function wrapVisibleLine(line: string, width: number): string[] {
  if (width <= 0 || visibleLength(line) <= width) return [line];
  const output: string[] = [];
  let current = '';
  let visible = 0;
  for (let index = 0; index < line.length;) {
    const ansi = ansiSequenceLength(line, index);
    if (ansi > 0) {
      current += line.slice(index, index + ansi);
      index += ansi;
      continue;
    }
    if (visible >= width) {
      output.push(current);
      current = '';
      visible = 0;
    }
    const codePoint = line.codePointAt(index) ?? 0;
    const size = codePoint > 0xffff ? 2 : 1;
    current += line.slice(index, index + size);
    index += size;
    visible += 1;
  }
  if (current !== '') output.push(current);
  return output;
}

function wrapVisibleLines(text: string, width: number): string {
  if (!Number.isInteger(width) || width <= 0) return text;
  return text
    .split('\n')
    .flatMap((line) => wrapVisibleLine(line, width))
    .join('\n');
}

export function renderOutput(
  input: RenderInput,
  format: OutputFormat,
  options: RenderOptions,
): string {
  switch (format) {
    case 'json':
      return `${JSON.stringify(input.data, null, 2)}`;
    case 'markdown':
      return renderMarkdown(input);
    case 'pretty':
      return renderPretty(input, options);
    case 'lines':
    default:
      return renderLines(input);
  }
}

export interface ErrorRender {
  text: string;
  exitCode: number;
}

function relativeProjectHint(): string {
  return 'Run `nex status` to inspect Node, configuration and index state.';
}

function errorFile(error: NexusError): string | null {
  if (error.file === null || error.file === '') return null;
  if (!path.isAbsolute(error.file)) return error.file.replaceAll('\\', '/');
  const relative = path.relative(process.cwd(), error.file);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return path.basename(error.file);
  return relative.replaceAll('\\', '/');
}

export function renderError(
  error: NexusError,
  format: OutputFormat,
  exitCode: number,
  color = false,
): string {
  const s = createStyle(color);
  if (format === 'json') {
    return JSON.stringify(
      {
        code: error.code,
        category: error.category,
        severity: error.severity,
        message: error.message,
        reason: error.reason,
        file: errorFile(error),
        suggestion: error.suggestion,
        evidence: error.evidence,
        coverage: null,
        exitCode,
      },
      null,
      2,
    );
  }
  const hasTsconfig = fs.existsSync(path.join(process.cwd(), 'tsconfig.json'));
  const hasConfig = fs.existsSync(path.join(process.cwd(), '.nexus', 'nexus.config.json'));
  const hasGit = fs.existsSync(path.join(process.cwd(), '.git'));
  const lines = [
    `${s.error(error.message)} ${s.dim('—')} ${s.warn(error.reason)} ${s.label(`(${error.code})`)}`,
    error.suggestion === ''
      ? s.dim(relativeProjectHint())
      : `${s.label('Run:')} ${s.value(error.suggestion)}`,
    s.dim(
      `Check: node ${process.versions.node} (requires >=22.16.0); tsconfig ${hasTsconfig ? 'present' : 'missing'}; configuration ${hasConfig ? 'present' : 'missing'}; git ${hasGit ? 'present' : 'missing-or-worktree'}.`,
    ),
    s.dim(
      'If the command name collides with another package, use the backup command: anex. An unapproved TypeScript config is never executed.',
    ),
  ];
  return lines.join('\n');
}
