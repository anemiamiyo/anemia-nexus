import { sha256Base32 } from '../util/hash.js';
import { stableStringify } from '../util/stable-json.js';
import type {
  SurfaceBaseline,
  SurfaceDiff,
  SurfaceDiffItem,
  SurfaceDiffSeverity,
  SurfaceEntry,
  SurfaceEvidenceSource,
  SurfaceInternalRecord,
  SurfaceSnapshot,
} from './types.js';

function evidenceRank(value: SurfaceEvidenceSource): number {
  switch (value) {
    case 'manual-override':
      return 0;
    case 'package-exports':
      return 1;
    case 'explicit-entry':
      return 2;
    case 'barrel-derived':
      return 3;
    default:
      return 4;
  }
}

function keyOf(entry: {
  name: string;
  entryPath: string | null;
  condition: string | null;
}): string {
  return `${entry.name}\u0000${entry.entryPath ?? ''}\u0000${entry.condition ?? ''}`;
}

function itemId(rootId: string, key: string, code: string): string {
  return `sd_${sha256Base32(stableStringify({ rootId, key, code }), 12)}`;
}

function baseItem(input: {
  severity: SurfaceDiffSeverity;
  code: string;
  rootId: string;
  key: string;
  before: SurfaceEntry | SurfaceInternalRecord | null;
  after: SurfaceEntry | SurfaceInternalRecord | null;
  rationale: string;
}): SurfaceDiffItem {
  const reference = input.after ?? input.before;
  const publicReference = reference as SurfaceEntry | null;
  const entryPath = publicReference?.entryPath ?? null;
  const condition = publicReference?.condition ?? null;
  const beforeEvidence =
    input.before !== null && 'evidenceSources' in input.before ? input.before.evidenceSources : [];
  const afterEvidence =
    input.after !== null && 'evidenceSources' in input.after ? input.after.evidenceSources : [];
  return {
    id: itemId(input.rootId, input.key, input.code),
    severity: input.severity,
    code: input.code,
    rootId: input.rootId,
    name: reference?.name ?? '',
    entryPath,
    condition,
    before: input.before,
    after: input.after,
    evidence: {
      beforeEvidenceSources: beforeEvidence,
      afterEvidenceSources: afterEvidence,
      beforeExportKind:
        input.before !== null && 'exportKind' in input.before ? input.before.exportKind : null,
      afterExportKind:
        input.after !== null && 'exportKind' in input.after ? input.after.exportKind : null,
      symbolId: reference?.symbolId ?? null,
    },
    rationale: input.rationale,
  };
}

interface ParamInfo {
  name: string;
  type: string;
  optional: boolean;
  rest: boolean;
}

interface ParsedSignature {
  callable: boolean;
  params: ParamInfo[];
  returnType: string;
  generics: string;
}

interface SignatureChange {
  severity: SurfaceDiffSeverity;
  code: string;
  rationale: string;
}

const SEVERITY_RANK: Record<SurfaceDiffSeverity, number> = {
  internal: 0,
  additive: 1,
  ambiguous: 2,
  breaking: 3,
};

function worseSeverity(left: SurfaceDiffSeverity, right: SurfaceDiffSeverity): SurfaceDiffSeverity {
  return SEVERITY_RANK[left] >= SEVERITY_RANK[right] ? left : right;
}

function normalizeType(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let current = '';
  let depth = 0;
  for (const character of text) {
    if ('(<[{'.includes(character)) depth += 1;
    else if (')>]}'.includes(character)) depth = Math.max(depth - 1, 0);
    if (character === separator && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  parts.push(current);
  return parts;
}

function findParamOpen(text: string): number {
  let from = 0;
  for (;;) {
    const open = text.indexOf('(', from);
    if (open === -1) return -1;
    const prefix = text.slice(0, open);
    let angle = 0;
    for (const character of prefix) {
      if (character === '<') angle += 1;
      else if (character === '>') angle -= 1;
    }
    if (angle <= 0) return open;
    // Generic parameter list before the callable: skip to its closing '>'.
    let depth = angle;
    let index = open;
    while (index < text.length && depth > 0) {
      if (text.charAt(index) === '<') depth += 1;
      else if (text.charAt(index) === '>') depth -= 1;
      index += 1;
    }
    from = index;
  }
}

function matchingClose(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text.charAt(index) === '(') depth += 1;
    else if (text.charAt(index) === ')') {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function parseParam(raw: string): ParamInfo {
  let text = raw.trim();
  let rest = false;
  if (text.startsWith('...')) {
    rest = true;
    text = text.slice(3).trim();
  }
  text = text.replace(/^(public|private|protected|readonly|override)\s+/, '');
  let colon = -1;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text.charAt(index);
    if ('(<[{'.includes(character)) depth += 1;
    else if (')>]}'.includes(character)) depth = Math.max(depth - 1, 0);
    else if (character === ':' && depth === 0) {
      colon = index;
      break;
    }
  }
  const namePart = (colon >= 0 ? text.slice(0, colon) : text).trim();
  const type = colon >= 0 ? normalizeType(text.slice(colon + 1)) : '';
  const hasDefault = namePart.includes('=');
  const optional = rest || hasDefault || namePart.includes('?');
  const withoutDefault = namePart.split('=')[0] ?? '';
  const name = withoutDefault.replaceAll('?', '').trim();
  return { name, type, optional, rest };
}

function parseSignature(signature: string): ParsedSignature {
  const text = signature.replace(/\s+/g, ' ').trim();
  const open = findParamOpen(text);
  if (open === -1) return { callable: false, params: [], returnType: '', generics: '' };
  const close = matchingClose(text, open);
  if (close === -1) return { callable: false, params: [], returnType: '', generics: '' };
  const beforeParen = text.slice(0, open);
  const genericOpen = beforeParen.lastIndexOf('<');
  const generics =
    genericOpen >= 0 && beforeParen.endsWith('>') ? beforeParen.slice(genericOpen) : '';
  const body = text.slice(open + 1, close).trim();
  const params =
    body === ''
      ? []
      : splitTopLevel(body, ',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
          .map(parseParam);
  const tail = text.slice(close + 1).trim();
  let returnType = '';
  if (tail.startsWith(':')) returnType = normalizeType(tail.slice(1));
  else if (tail.startsWith('=>')) returnType = normalizeType(tail.slice(2));
  return { callable: true, params, returnType, generics };
}

function isLiteralType(value: string): boolean {
  return /^(['"]).*\1$/.test(value);
}

function primitiveCovers(primitive: string, literal: string): boolean {
  if (!isLiteralType(literal)) return false;
  const body = literal.slice(1, -1);
  if (primitive === 'string') return true;
  if (primitive === 'number') return /^-?\d+(\.\d+)?$/.test(body);
  if (primitive === 'boolean') return body === 'true' || body === 'false';
  if (primitive === 'bigint') return /^-?\d+n$/.test(body);
  return false;
}

/**
 * Direction of a type substitution for compatibility grading (docs/06 6.4):
 * `after` narrower than `before` is breaking, wider is additive.
 */
function typeRelation(before: string, after: string): 'same' | 'wider' | 'narrower' | 'unknown' {
  const left = normalizeType(before);
  const right = normalizeType(after);
  if (left === right) return 'same';
  if (left === 'any' || left === 'unknown') {
    return right === 'any' || right === 'unknown' ? 'same' : 'narrower';
  }
  if (right === 'any' || right === 'unknown') return 'wider';
  const leftSet = splitTopLevel(left, '|').map(normalizeType);
  const rightSet = splitTopLevel(right, '|').map(normalizeType);
  const subset = (narrow: string[], wide: string[]): boolean =>
    narrow.every(
      (value) =>
        wide.includes(value) ||
        (isLiteralType(value) && wide.some((candidate) => primitiveCovers(candidate, value))),
    );
  const afterSubset = subset(rightSet, leftSet);
  const beforeSubset = subset(leftSet, rightSet);
  if (afterSubset && !beforeSubset) return 'narrower';
  if (beforeSubset && !afterSubset) return 'wider';
  return 'unknown';
}

function genericConstraints(generics: string): Map<string, string> {
  const map = new Map<string, string>();
  const inner = generics.startsWith('<') ? generics.slice(1, -1) : generics;
  for (const entry of splitTopLevel(inner, ',')) {
    const text = entry.trim();
    if (text === '') continue;
    const match = /^([A-Za-z_$][\w$]*)\s*(?:extends\s+(.+))?$/.exec(text);
    if (match === null) continue;
    map.set(match[1] ?? '', normalizeType(match[2] ?? ''));
  }
  return map;
}

function compareGenerics(before: string, after: string): SignatureChange | null {
  if (normalizeType(before) === normalizeType(after)) return null;
  const left = genericConstraints(before);
  const right = genericConstraints(after);
  let severity: SurfaceDiffSeverity = 'internal';
  for (const [name, constraint] of right) {
    if (!left.has(name)) {
      // New generic parameter: additive for callers, breaking only if it has a
      // constraint that narrows previously valid calls.
      if (constraint === '') continue;
      severity = worseSeverity(severity, 'ambiguous');
      continue;
    }
    const previous = left.get(name) ?? '';
    const relation = typeRelation(previous, constraint);
    if (relation === 'narrower') {
      return {
        severity: 'breaking',
        code: 'generic-constraint-narrowed',
        rationale: `generic constraint for ${name} became narrower (${previous} -> ${constraint})`,
      };
    }
    if (relation === 'wider') severity = worseSeverity(severity, 'additive');
    else if (relation === 'unknown') severity = worseSeverity(severity, 'ambiguous');
  }
  for (const name of left.keys()) {
    if (!right.has(name)) severity = worseSeverity(severity, 'ambiguous');
  }
  if (severity === 'internal') return null;
  return {
    severity,
    code: severity === 'additive' ? 'generic-constraint-widened' : 'generic-constraint-changed',
    rationale: 'the generic constraint set changed; review the compatibility direction',
  };
}

function paramKey(param: ParamInfo): string {
  return `${param.rest ? '...' : ''}${param.type}${param.optional ? '?' : ''}`;
}

function compareCallableStrings(before: string, after: string): SignatureChange | null {
  const left = parseSignature(before);
  const right = parseSignature(after);
  if (!left.callable || !right.callable) return null;
  const generics = compareGenerics(left.generics, right.generics);
  if (generics !== null) return generics;

  const leftKeys = left.params.map(paramKey);
  const rightKeys = right.params.map(paramKey);
  if (leftKeys.length === rightKeys.length) {
    const sortedLeft = [...leftKeys].sort();
    const sortedRight = [...rightKeys].sort();
    const sameSet = sortedLeft.every((key, index) => key === sortedRight[index]);
    const sameOrder = leftKeys.every((key, index) => key === rightKeys[index]);
    if (sameSet && !sameOrder) {
      return {
        severity: 'breaking',
        code: 'parameter-reordered',
        rationale:
          'parameters were reordered; positional callers now pass values of the wrong type',
      };
    }
  }
  if (right.params.length < left.params.length) {
    return {
      severity: 'breaking',
      code: 'parameter-removed',
      rationale: 'a parameter was removed; callers that pass it no longer type-check',
    };
  }
  if (right.params.length > left.params.length) {
    const prefixSame = leftKeys.every((key, index) => key === rightKeys[index]);
    const extra = right.params.slice(left.params.length);
    if (prefixSame && extra.every((param) => param.optional || param.rest)) {
      return {
        severity: 'additive',
        code: 'optional-parameter-added',
        rationale: 'an optional parameter or overload was added',
      };
    }
    if (!prefixSame) {
      return {
        severity: 'breaking',
        code: 'parameter-reordered',
        rationale: 'existing parameters changed position',
      };
    }
    return {
      severity: 'breaking',
      code: 'required-parameter-added',
      rationale: 'a required parameter was added',
    };
  }

  let severity: SurfaceDiffSeverity = 'internal';
  let code = 'parameter-renamed';
  let rationale = 'only parameter names changed; the callable shape is compatible';
  for (let index = 0; index < left.params.length; index += 1) {
    const beforeParam = left.params[index] as ParamInfo;
    const afterParam = right.params[index] as ParamInfo;
    if (beforeParam.optional && !afterParam.optional) {
      return {
        severity: 'breaking',
        code: 'parameter-became-required',
        rationale: `parameter ${afterParam.name} became required`,
      };
    }
    if (!beforeParam.optional && afterParam.optional) {
      severity = worseSeverity(severity, 'additive');
      code = 'parameter-became-optional';
      rationale = `parameter ${afterParam.name} became optional`;
    }
    const relation = typeRelation(beforeParam.type, afterParam.type);
    if (relation === 'narrower') {
      return {
        severity: 'breaking',
        code: 'parameter-type-narrowed',
        rationale: `parameter ${afterParam.name} type narrowed (${beforeParam.type} -> ${afterParam.type})`,
      };
    }
    if (relation === 'wider') {
      severity = worseSeverity(severity, 'additive');
      if (SEVERITY_RANK[severity] === SEVERITY_RANK.additive) {
        code = 'parameter-type-widened';
        rationale = `parameter ${afterParam.name} type widened (${beforeParam.type} -> ${afterParam.type})`;
      }
    } else if (relation === 'unknown') {
      severity = worseSeverity(severity, 'ambiguous');
      code = 'parameter-type-changed';
      rationale = `parameter ${afterParam.name} type changed (${beforeParam.type} -> ${afterParam.type}); compatibility direction cannot be proven`;
    }
    if (beforeParam.name !== afterParam.name && relation === 'same') {
      severity = worseSeverity(severity, 'internal');
    }
  }

  const returnRelation = typeRelation(left.returnType, right.returnType);
  if (returnRelation === 'narrower') {
    return {
      severity: 'breaking',
      code: 'return-type-narrowed',
      rationale: `return type narrowed (${left.returnType} -> ${right.returnType})`,
    };
  }
  if (returnRelation === 'wider') {
    if (SEVERITY_RANK[severity] < SEVERITY_RANK.additive) {
      severity = 'additive';
      code = 'return-type-widened';
      rationale = `return type widened (${left.returnType} -> ${right.returnType})`;
    }
  } else if (returnRelation === 'unknown') {
    severity = worseSeverity(severity, 'ambiguous');
    if (SEVERITY_RANK[severity] === SEVERITY_RANK.ambiguous) {
      code = 'return-type-changed';
      rationale = `return type changed (${left.returnType} -> ${right.returnType}); compatibility direction cannot be proven`;
    }
  }

  if (severity === 'internal') {
    return { severity, code, rationale };
  }
  return { severity, code, rationale };
}

function signatureLines(entry: SurfaceEntry): string[] {
  if (entry.signatures !== undefined && entry.signatures.length > 0) return entry.signatures;
  return entry.normalizedSignature.split('\n').filter((line) => line.trim() !== '');
}

function signatureChange(before: SurfaceEntry, after: SurfaceEntry): SignatureChange {
  if (before.normalizedSignature === after.normalizedSignature) {
    return { severity: 'internal', code: 'signature-changed', rationale: '' };
  }
  const left = signatureLines(before);
  const right = signatureLines(after);
  // Overload sets: an added overload is additive, a removed one is breaking.
  const remainingLeft = [...left];
  const remainingRight = [...right];
  for (const line of [...remainingLeft]) {
    const index = remainingRight.indexOf(line);
    if (index !== -1) {
      remainingLeft.splice(remainingLeft.indexOf(line), 1);
      remainingRight.splice(index, 1);
    }
  }
  if (remainingLeft.length === 0 && remainingRight.length > 0) {
    return {
      severity: 'additive',
      code: 'overload-added',
      rationale: 'an additional overload was added',
    };
  }
  if (remainingRight.length === 0 && remainingLeft.length > 0) {
    return {
      severity: 'breaking',
      code: 'overload-removed',
      rationale: 'an overload was removed',
    };
  }
  if (remainingLeft.length === 1 && remainingRight.length === 1) {
    const callable = compareCallableStrings(
      remainingLeft[0] as string,
      remainingRight[0] as string,
    );
    if (callable !== null) return callable;
    // Non-callable declarations (classes, interfaces, type aliases): compare
    // the normalized type text conservatively.
    const relation = typeRelation(remainingLeft[0] as string, remainingRight[0] as string);
    if (relation === 'narrower') {
      return {
        severity: 'breaking',
        code: 'type-narrowed',
        rationale: 'the exported type became narrower',
      };
    }
    if (relation === 'wider') {
      return {
        severity: 'additive',
        code: 'type-widened',
        rationale: 'the exported type became wider',
      };
    }
  }
  return {
    severity: 'ambiguous',
    code: 'signature-changed',
    rationale:
      'the normalized signatures differ but cannot be ordered safely; human review is required',
  };
}

function comparePublic(
  before: SurfaceEntry,
  after: SurfaceEntry,
): {
  severity: SurfaceDiffSeverity;
  code: string;
  rationale: string;
} | null {
  if (before.normalizedSignature !== after.normalizedSignature) {
    const change = signatureChange(before, after);
    if (change.severity === 'internal' && change.rationale === '') return null;
    return change;
  }
  if (before.exportKind !== after.exportKind) {
    if (before.exportKind === 'type' && after.exportKind !== 'type') {
      return {
        severity: 'breaking',
        code: 'type-export-removed',
        rationale: 'the entry was a pure type export and now exposes only runtime values',
      };
    }
    if (before.exportKind !== 'type' && after.exportKind === 'type') {
      return {
        severity: 'breaking',
        code: 'runtime-export-removed',
        rationale: 'the runtime export disappeared and only a type export remains',
      };
    }
    if (before.exportKind === 'both' && after.exportKind === 'value') {
      return {
        severity: 'breaking',
        code: 'type-level-export-removed',
        rationale: 'the type-level half of a both-kind export was removed',
      };
    }
    return {
      severity: 'additive',
      code: 'export-kind-widened',
      rationale: 'the export now covers an additional type/runtime dimension',
    };
  }
  const beforeRank = evidenceRank(before.primaryEvidenceSource);
  const afterRank = evidenceRank(after.primaryEvidenceSource);
  if (afterRank < beforeRank) {
    return {
      severity: 'additive',
      code: 'evidence-upgraded',
      rationale: `exposure evidence strengthened from ${before.primaryEvidenceSource} to ${after.primaryEvidenceSource}`,
    };
  }
  if (afterRank > beforeRank) {
    return {
      severity: 'ambiguous',
      code: 'evidence-downgraded',
      rationale: `exposure evidence weakened from ${before.primaryEvidenceSource} to ${after.primaryEvidenceSource}; confirm external consumers manually`,
    };
  }
  if (before.stability !== after.stability) {
    return {
      severity: 'ambiguous',
      code: 'stability-changed',
      rationale: `stability changed from ${before.stability} to ${after.stability}`,
    };
  }
  const beforeProps = before.propsCoverage;
  const afterProps = after.propsCoverage;
  if (beforeProps !== undefined && afterProps !== undefined) {
    if (afterProps.total < beforeProps.total) {
      return {
        severity: 'breaking',
        code: 'props-removed',
        rationale: 'component props were removed or became unresolvable',
      };
    }
    if (afterProps.total > beforeProps.total) {
      return {
        severity: 'additive',
        code: 'props-added',
        rationale: 'component props were added',
      };
    }
  }
  return null;
}

function compareInternal(
  before: SurfaceInternalRecord,
  after: SurfaceInternalRecord,
): SurfaceDiffItem['severity'] {
  if (before.normalizedSignature !== after.normalizedSignature) return 'internal';
  if (before.exportKind !== after.exportKind) return 'internal';
  return 'internal';
}

export function diffSnapshots(current: SurfaceSnapshot, baseline: SurfaceBaseline): SurfaceDiff {
  const items: SurfaceDiffItem[] = [];
  const rootIds = [
    ...new Set([...Object.keys(current.roots), ...Object.keys(baseline.roots)]),
  ].sort();

  for (const rootId of rootIds) {
    const currentRoot = current.roots[rootId];
    const baselineRoot = baseline.roots[rootId];
    if (currentRoot === undefined || baselineRoot === undefined) {
      const exists = currentRoot ?? baselineRoot;
      if (exists === undefined) continue;
      for (const entry of currentRoot?.entries ?? baselineRoot?.entries ?? []) {
        items.push(
          baseItem({
            severity: currentRoot === undefined ? 'breaking' : 'additive',
            code: currentRoot === undefined ? 'root-removed' : 'root-added',
            rootId,
            key: keyOf(entry),
            before: currentRoot === undefined ? entry : null,
            after: currentRoot === undefined ? null : entry,
            rationale:
              currentRoot === undefined
                ? `root ${rootId} disappeared from the current surface`
                : `root ${rootId} is new in the current surface`,
          }),
        );
      }
      continue;
    }

    const beforeMap = new Map(baselineRoot.entries.map((entry) => [keyOf(entry), entry]));
    const afterMap = new Map(currentRoot.entries.map((entry) => [keyOf(entry), entry]));
    const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
    for (const key of keys) {
      const before = beforeMap.get(key) ?? null;
      const after = afterMap.get(key) ?? null;
      if (before === null && after !== null) {
        items.push(
          baseItem({
            severity: 'additive',
            code: 'surface-added',
            rootId,
            key,
            before: null,
            after,
            rationale: 'a new public export entered the Surface',
          }),
        );
        continue;
      }
      if (before !== null && after === null) {
        items.push(
          baseItem({
            severity: 'breaking',
            code: 'surface-removed',
            rootId,
            key,
            before,
            after: null,
            rationale: before.isTypeOnly
              ? 'a pure type export was removed; TypeScript consumers break at the type level'
              : 'a public export was removed or renamed',
          }),
        );
        continue;
      }
      if (before === null || after === null) continue;
      const change = comparePublic(before, after);
      if (change !== null) {
        items.push(
          baseItem({
            severity: change.severity,
            code: change.code,
            rootId,
            key,
            before,
            after,
            rationale: change.rationale,
          }),
        );
      }
    }

    const beforeInternal = new Map(
      baselineRoot.internal.map((entry) => [`${entry.name}\u0000${entry.symbolId}`, entry]),
    );
    const afterInternal = new Map(
      currentRoot.internal.map((entry) => [`${entry.name}\u0000${entry.symbolId}`, entry]),
    );
    const internalKeys = [...new Set([...beforeInternal.keys(), ...afterInternal.keys()])].sort();
    for (const key of internalKeys) {
      const before = beforeInternal.get(key) ?? null;
      const after = afterInternal.get(key) ?? null;
      if (before !== null && after !== null) {
        if (compareInternal(before, after) === 'internal') {
          if (
            before.normalizedSignature !== after.normalizedSignature ||
            before.exportKind !== after.exportKind
          ) {
            items.push(
              baseItem({
                severity: 'internal',
                code: 'internal-changed',
                rootId,
                key,
                before,
                after,
                rationale: 'only the internal layer changed; no public Surface entry was affected',
              }),
            );
          }
        }
        continue;
      }
      items.push(
        baseItem({
          severity: 'internal',
          code: before === null ? 'internal-added' : 'internal-removed',
          rootId,
          key,
          before,
          after,
          rationale: 'internal symbol set changed; public Surface is unaffected',
        }),
      );
    }
  }

  items.sort((left, right) => {
    if (left.rootId !== right.rootId) return left.rootId < right.rootId ? -1 : 1;
    if (left.severity !== right.severity) return left.severity < right.severity ? -1 : 1;
    if (left.name !== right.name) return left.name < right.name ? -1 : 1;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });

  return {
    command: 'api-diff',
    base: '',
    buildFingerprint: current.roots[Object.keys(current.roots)[0] ?? '']?.buildFingerprint ?? null,
    counts: {
      total: items.length,
      breaking: items.filter((item) => item.severity === 'breaking').length,
      additive: items.filter((item) => item.severity === 'additive').length,
      internal: items.filter((item) => item.severity === 'internal').length,
      ambiguous: items.filter((item) => item.severity === 'ambiguous').length,
    },
    surfaceHash: current.surfaceHash,
    baselineSurfaceHash: baseline.surfaceHash,
    items,
    warnings: [],
    notes: [],
  };
}
