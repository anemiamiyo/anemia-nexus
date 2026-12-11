import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

/**
 * Narrow file fast path performance collector (docs/24-implementation-status.md §24.4).
 *
 * usage: node tools/perf/fastpath.mjs --loc 1000,5000,10000 --updates 3 [--output file]
 *
 * For every LOC level it generates one synthetic project, copies it into a
 * `fastpath` and a `baseline` twin (identical sources, `.nexus` config, no
 * index), builds both, then applies the same body-only edit N times and runs
 * `update` in each twin:
 *   - baseline: NEXUS_FILE_FASTPATH unset  → existing root-level rebuild
 *   - fastpath: NEXUS_FILE_FASTPATH=1      → experimental narrow fast path
 *
 * Reported per level: cold build, per-update wall clock (median), manifest
 * stage timings (scan/analyze/scip/map/graph/write/total), peak RSS and the
 * fast-path decision read from the CLI progress log.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CLI = path.join(REPO, 'packages', 'cli', 'dist', 'main.js');
const WORK = path.join(REPO, '.nexus', 'test-tmp', 'fastpath-perf');
const LINES_PER_FILE = 100;

const args = process.argv.slice(2);
function arg(name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}
const locs = String(arg('--loc', '1000,5000,10000'))
  .split(',')
  .map((value) => Number(value.trim()))
  .filter((value) => Number.isFinite(value) && value > 0);
const updates = Math.max(1, Number(arg('--updates', '3')));
const output = arg('--output', null);

function rm(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function runCli(cliArgs, cwd, env = {}) {
  const started = performance.now();
  const result = spawnSync(process.execPath, [CLI, ...cliArgs], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: 30 * 60 * 1000,
    windowsHide: true,
  });
  const durationMs = Math.round(performance.now() - started);
  const json = parseJson(result.stdout);
  return {
    status: result.status,
    durationMs,
    json,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

function readManifest(rootDir) {
  const roots = path.join(rootDir, '.nexus', 'roots');
  if (!fs.existsSync(roots)) return null;
  for (const entry of fs.readdirSync(roots)) {
    if (entry.endsWith('.lock')) continue;
    const file = path.join(roots, entry, 'manifest.json');
    if (fs.existsSync(file)) {
      try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch {
        return null;
      }
    }
  }
  return null;
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

function copyProject(source, target) {
  rm(target);
  fs.cpSync(source, target, { recursive: true });
}

function editBodyOnly(projectDir, index) {
  const file = path.join(projectDir, 'src', 'file0.ts');
  const text = fs.readFileSync(file, 'utf8');
  // Insert one statement inside the body of the first generated function: a
  // body-only edit that changes neither exports, signatures nor imports.
  const needle = 'export function fn0_0(x: number): number {\n  const y = x + 0;\n';
  if (!text.includes(needle)) throw new Error(`body pattern not found in ${file}`);
  fs.writeFileSync(
    file,
    text.replace(needle, `${needle}  const fastpathExtra${index} = ${index};\n`),
    'utf8',
  );
}

function stageTimings(manifest) {
  const timings = manifest?.timings ?? {};
  return {
    scanMs: timings.scanMs ?? null,
    analyzeMs: timings.analyzeMs ?? null,
    scipMs: timings.scipMs ?? null,
    mapMs: timings.mapMs ?? null,
    graphMs: timings.graphMs ?? null,
    writeMs: timings.writeMs ?? null,
    totalMs: timings.totalMs ?? null,
    peakRssMB: manifest?.memory?.peakRssMB ?? null,
  };
}

function decisions(stderr) {
  return String(stderr ?? '')
    .split(/\r?\n/)
    .filter((line) => line.includes('fastpath-'))
    .map((line) => line.trim());
}

const machine = {
  nodeVersion: process.versions.node,
  os: os.platform(),
  osVersion: os.version(),
  cpuModel: os.cpus()[0]?.model ?? 'unknown',
  cpuCores: os.cpus().length,
  availableMemMB: Math.round(os.freemem() / (1024 * 1024)),
};

const results = [];
fs.mkdirSync(WORK, { recursive: true });

for (const loc of locs) {
  const files = Math.max(10, Math.round(loc / LINES_PER_FILE));
  const base = path.join(WORK, `loc-${loc}-base`);
  rm(base);
  const generated = spawnSync(
    process.execPath,
    [path.join(HERE, 'generate.mjs'), base, String(files), String(LINES_PER_FILE)],
    { cwd: REPO, encoding: 'utf8', windowsHide: true },
  );
  if (generated.status !== 0) throw new Error(`generate failed: ${generated.stderr}`);
  const init = runCli(
    ['init', '--roots', 'all', '--write-config', '--yes', '--no-typecheck'],
    base,
  );
  if (init.status !== 0) throw new Error(`init failed: ${init.stderr}`);

  const fast = path.join(WORK, `loc-${loc}-fastpath`);
  const slow = path.join(WORK, `loc-${loc}-baseline`);
  copyProject(base, fast);
  copyProject(base, slow);

  const coldFast = runCli(['build', '--format', 'json'], fast, { NEXUS_FILE_FASTPATH: '1' });
  if (coldFast.status !== 0) throw new Error(`fastpath cold build failed: ${coldFast.stderr}`);
  const coldSlow = runCli(['build', '--format', 'json'], slow);
  if (coldSlow.status !== 0) throw new Error(`baseline cold build failed: ${coldSlow.stderr}`);

  const fastWalls = [];
  const slowWalls = [];
  const fastStages = [];
  const slowStages = [];
  const fastDecisions = [];
  for (let iteration = 0; iteration < updates; iteration += 1) {
    editBodyOnly(fast, iteration);
    editBodyOnly(slow, iteration);
    const fastRun = runCli(['update', '--format', 'json'], fast, { NEXUS_FILE_FASTPATH: '1' });
    if (fastRun.status !== 0) throw new Error(`fastpath update failed: ${fastRun.stderr}`);
    const slowRun = runCli(['update', '--format', 'json'], slow);
    if (slowRun.status !== 0) throw new Error(`baseline update failed: ${slowRun.stderr}`);
    fastWalls.push(fastRun.durationMs);
    slowWalls.push(slowRun.durationMs);
    fastStages.push(stageTimings(readManifest(fast)));
    slowStages.push(stageTimings(readManifest(slow)));
    fastDecisions.push(...decisions(fastRun.stderr));
  }

  const applied = fastDecisions.filter((line) => line.includes('fastpath-applied')).length;
  const fellBack = fastDecisions.filter((line) => line.includes('fastpath-fallback')).length;
  results.push({
    scenario: 'P3-narrow-fastpath',
    loc,
    fileCount: files,
    updates,
    coldBuildMs: { fastpath: coldFast.durationMs, baseline: coldSlow.durationMs },
    updateWallMs: {
      fastpathMedian: median(fastWalls),
      baselineMedian: median(slowWalls),
      fastpathAll: fastWalls,
      baselineAll: slowWalls,
      speedupPct: Math.round((1 - median(fastWalls) / median(slowWalls)) * 1000) / 10,
    },
    fastpathStageMedian: {
      scanMs: median(fastStages.map((entry) => entry.scanMs ?? 0)),
      analyzeMs: median(fastStages.map((entry) => entry.analyzeMs ?? 0)),
      scipMs: median(fastStages.map((entry) => entry.scipMs ?? 0)),
      mapMs: median(fastStages.map((entry) => entry.mapMs ?? 0)),
      graphMs: median(fastStages.map((entry) => entry.graphMs ?? 0)),
      writeMs: median(fastStages.map((entry) => entry.writeMs ?? 0)),
      totalMs: median(fastStages.map((entry) => entry.totalMs ?? 0)),
      peakRssMB: median(fastStages.map((entry) => entry.peakRssMB ?? 0)),
    },
    baselineStageMedian: {
      scanMs: median(slowStages.map((entry) => entry.scanMs ?? 0)),
      analyzeMs: median(slowStages.map((entry) => entry.analyzeMs ?? 0)),
      scipMs: median(slowStages.map((entry) => entry.scipMs ?? 0)),
      mapMs: median(slowStages.map((entry) => entry.mapMs ?? 0)),
      graphMs: median(slowStages.map((entry) => entry.graphMs ?? 0)),
      writeMs: median(slowStages.map((entry) => entry.writeMs ?? 0)),
      totalMs: median(slowStages.map((entry) => entry.totalMs ?? 0)),
      peakRssMB: median(slowStages.map((entry) => entry.peakRssMB ?? 0)),
    },
    hitRate: {
      eligible: applied,
      fallback: fellBack,
      total: updates,
      ratio: updates === 0 ? 0 : Math.round((applied / updates) * 1000) / 1000,
    },
    fastpathDecisions: fastDecisions,
    ...machine,
  });
}

// Vue scenario: a root containing `.vue` files is refused by design (the SFC
// shadow SCIP is per-build), so the measured hit rate must be 0 for both a
// `.ts` change inside a Vue root and a `.vue` script body change.
{
  const vueBase = path.join(WORK, 'vue-base');
  rm(vueBase);
  fs.cpSync(path.join(REPO, 'fixtures', 'F22-vue-script-fastpath'), vueBase, { recursive: true });
  const initVue = runCli(
    ['init', '--roots', 'all', '--write-config', '--yes', '--no-typecheck'],
    vueBase,
  );
  if (initVue.status !== 0) throw new Error(`vue init failed: ${initVue.stderr}`);
  const fast = path.join(WORK, 'vue-fastpath');
  copyProject(vueBase, fast);
  const slow = path.join(WORK, 'vue-baseline');
  copyProject(vueBase, slow);
  const cold = runCli(['build', '--format', 'json'], fast, { NEXUS_FILE_FASTPATH: '1' });
  if (cold.status !== 0) throw new Error(`vue cold build failed: ${cold.stderr}`);
  const coldSlow = runCli(['build', '--format', 'json'], slow);
  if (coldSlow.status !== 0) throw new Error(`vue baseline build failed: ${coldSlow.stderr}`);

  const edits = [
    (project, index) => {
      const file = path.join(project, 'src', 'helper.ts');
      const text = fs.readFileSync(file, 'utf8');
      const needle = 'export function greet(name: string): string {\n';
      if (!text.includes(needle)) throw new Error('vue helper pattern missing');
      fs.writeFileSync(
        file,
        text.replace(needle, `${needle}  const vueExtra${index} = ${index};\n`),
        'utf8',
      );
    },
    (project, index) => {
      const file = path.join(project, 'src', 'App.vue');
      const text = fs.readFileSync(file, 'utf8');
      const needle = 'function run(name: string): string {\n';
      if (!text.includes(needle)) throw new Error('vue script pattern missing');
      fs.writeFileSync(
        file,
        text.replace(needle, `${needle}  const scriptExtra${index} = ${index};\n`),
        'utf8',
      );
    },
  ];
  const vueWalls = [];
  const vueSlowWalls = [];
  const vueDecisions = [];
  for (let index = 0; index < edits.length; index += 1) {
    edits[index](fast, index);
    edits[index](slow, index);
    const fastRun = runCli(['update', '--format', 'json'], fast, { NEXUS_FILE_FASTPATH: '1' });
    if (fastRun.status !== 0) throw new Error(`vue fastpath update failed: ${fastRun.stderr}`);
    const slowRun = runCli(['update', '--format', 'json'], slow);
    if (slowRun.status !== 0) throw new Error(`vue baseline update failed: ${slowRun.stderr}`);
    vueWalls.push(fastRun.durationMs);
    vueSlowWalls.push(slowRun.durationMs);
    vueDecisions.push(...decisions(fastRun.stderr));
  }
  const applied = vueDecisions.filter((line) => line.includes('fastpath-applied')).length;
  const fellBack = vueDecisions.filter((line) => line.includes('fastpath-fallback')).length;
  results.push({
    scenario: 'P3-narrow-fastpath-vue',
    loc: null,
    fileCount: null,
    updates: edits.length,
    coldBuildMs: { fastpath: cold.durationMs, baseline: coldSlow.durationMs },
    updateWallMs: {
      fastpathMedian: median(vueWalls),
      baselineMedian: median(vueSlowWalls),
      fastpathAll: vueWalls,
      baselineAll: vueSlowWalls,
      speedupPct:
        median(vueSlowWalls) === 0
          ? 0
          : Math.round((1 - median(vueWalls) / median(vueSlowWalls)) * 1000) / 10,
    },
    fastpathStageMedian: null,
    baselineStageMedian: null,
    hitRate: {
      eligible: applied,
      fallback: fellBack,
      total: edits.length,
      ratio: edits.length === 0 ? 0 : Math.round((applied / edits.length) * 1000) / 1000,
    },
    fastpathDecisions: vueDecisions,
    ...machine,
  });
}

const payload = {
  collectedAt: new Date().toISOString(),
  command: 'node tools/perf/fastpath.mjs',
  machine,
  results,
};
const text = `${JSON.stringify(payload, null, 2)}\n`;
process.stdout.write(text);
if (output !== null) fs.writeFileSync(path.resolve(output), text, 'utf8');
