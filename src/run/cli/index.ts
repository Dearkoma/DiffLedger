import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, HardwareLinkRef, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { resolveScenarioRepeat, scenarioIdentity, scenarioObservation } from '../../scenario/index.ts';
import { currentCodeState, currentEnvironment, toolchainsForCommands } from '../context.ts';

export type CliRunOptions = {
  scenarioSet: ScenarioSet;
  cwd: string;
  out: string;
  env?: Record<string, string>;
  warmup?: number;
  samples?: number;
  timeoutMs?: number;
  hardwareLink?: HardwareLinkRef;
};

type CliInput = {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  watchDir?: string;
  stdin?: string;
};

const MAX_OUTPUT_CHARS = 1_000_000;
const DEFAULT_TIMEOUT_MS = 30_000;

function readInput(scenario: Scenario): CliInput {
  if (typeof scenario.input !== 'object' || scenario.input === null || Array.isArray(scenario.input)) {
    throw new TypeError(`${scenario.id}.input must be a CLI object`);
  }
  const value = scenario.input as Record<string, unknown>;
  if (typeof value.command !== 'string' || value.command.length === 0) {
    throw new TypeError(`${scenario.id}.input.command must be a non-empty string`);
  }
  if (value.args !== undefined && (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== 'string'))) {
    throw new TypeError(`${scenario.id}.input.args must be an array of strings`);
  }
  if (value.env !== undefined) {
    if (typeof value.env !== 'object' || value.env === null || Array.isArray(value.env)) {
      throw new TypeError(`${scenario.id}.input.env must be an object`);
    }
    for (const [key, item] of Object.entries(value.env as Record<string, unknown>)) {
      if (typeof item !== 'string') throw new TypeError(`${scenario.id}.input.env.${key} must be a string`);
    }
  }
  if (value.watchDir !== undefined && (typeof value.watchDir !== 'string' || value.watchDir.length === 0)) {
    throw new TypeError(`${scenario.id}.input.watchDir must be a non-empty string`);
  }
  if (value.stdin !== undefined && typeof value.stdin !== 'string') {
    throw new TypeError(`${scenario.id}.input.stdin must be a string`);
  }
  return value as CliInput;
}

function snapshot(directory: string): Map<string, string> {
  const files = new Map<string, string>();
  const visit = (current: string): void => {
    if (!existsSync(current)) return;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) files.set(relative(directory, full).split(sep).join('/'), hashEvidence(readFileSync(full)));
    }
  };
  visit(directory);
  return files;
}

type FileChange = { path: string; status: 'added' | 'modified' | 'deleted'; sha256: string | null };

function diffSnapshots(before: Map<string, string>, after: Map<string, string>): FileChange[] {
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes: FileChange[] = [];
  for (const path of paths) {
    const oldHash = before.get(path);
    const newHash = after.get(path);
    if (oldHash === newHash) continue;
    changes.push({
      path,
      status: oldHash === undefined ? 'added' : newHash === undefined ? 'deleted' : 'modified',
      sha256: newHash ?? null,
    });
  }
  return changes;
}

type CommandResult = {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
};

type CommandOutcome = { result: CommandResult } | { failure: string };

function terminateChild(child: ChildProcess): void {
  if (!child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else child.kill('SIGKILL');
  } catch {
    try { child.kill(); } catch { /* already gone */ }
  }
}

async function runCommand(input: CliInput, baseCwd: string, globalEnv: Record<string, string>, timeoutMs: number): Promise<CommandOutcome> {
  const cwd = resolve(baseCwd, input.cwd ?? '.');
  const args = input.args ?? [];
  const started = performance.now();
  const windowsScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(input.command);
  return await new Promise<CommandOutcome>((resolveRun) => {
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    const child = spawn(windowsScript ? input.command.replaceAll('/', '\\') : input.command, args, {
      cwd,
      env: { ...process.env, ...input.env, ...globalEnv },
      shell: windowsScript,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const finish = (outcome: CommandOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun(outcome);
    };
    const timer = setTimeout(() => {
      terminateChild(child);
      finish({ failure: `command timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_CHARS) {
        const remaining = MAX_OUTPUT_CHARS - stdout.length;
        if (remaining > 0) stdout += chunk.slice(0, remaining);
        stdoutTruncated = true;
      } else {
        stdout += chunk;
      }
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length + chunk.length > MAX_OUTPUT_CHARS) {
        const remaining = MAX_OUTPUT_CHARS - stderr.length;
        if (remaining > 0) stderr += chunk.slice(0, remaining);
        stderrTruncated = true;
      } else {
        stderr += chunk;
      }
    });
    child.on('error', (error) => finish({ failure: `failed to start CLI scenario: ${error.message}` }));
    child.on('close', (exitCode, signal) => {
      finish({
        result: {
          exitCode,
          signal,
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
          durationMs: performance.now() - started,
        },
      });
    });
    if (input.stdin !== undefined) child.stdin?.end(input.stdin);
    else child.stdin?.end();
  });
}

export async function runCliAnalysis(options: CliRunOptions): Promise<RunReport> {
  if (options.warmup !== undefined && (!Number.isInteger(options.warmup) || options.warmup < 0)) {
    throw new TypeError('warmup must be a non-negative integer');
  }
  if (options.samples !== undefined && (!Number.isInteger(options.samples) || options.samples < 1)) {
    throw new TypeError('samples must be a positive integer');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('timeoutMs must be a positive integer');
  const observations: Observation[] = [];
  const performanceSeries: PerformanceSeries[] = [];
  const coverageGaps: CoverageGap[] = [];
  const repeatPolicies: Record<string, { warmup: number; samples: number; source: string }> = {};
  const commands: string[] = [];
  let anyResources = false;
  for (const scenario of options.scenarioSet.scenarios) {
    const value = readInput(scenario);
    commands.push(value.command);
    const repeat = resolveScenarioRepeat(scenario, {
      ...(options.warmup !== undefined ? { warmup: options.warmup } : {}),
      ...(options.samples !== undefined ? { samples: options.samples } : {}),
    });
    const observe = scenarioObservation(scenario);
    repeatPolicies[scenario.id] = repeat;
    if (observe.resources) anyResources = true;
    const watchDir = value.watchDir ? resolve(options.cwd, value.watchDir) : undefined;
    const before = watchDir ? snapshot(watchDir) : undefined;
    const behavior = await runCommand(value, options.cwd, options.env ?? {}, timeoutMs);
    if ('failure' in behavior) {
      observations.push({ scenarioId: scenario.id, inputHash: scenarioIdentity(scenario).inputHash, state: 'unknown', reason: behavior.failure });
      coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: behavior.failure });
      continue;
    }
    const result = behavior.result;
    const after = watchDir ? snapshot(watchDir) : undefined;
    const files = before && after ? diffSnapshots(before, after) : [];
    observations.push({
      scenarioId: scenario.id,
      inputHash: scenarioIdentity(scenario).inputHash,
      state: 'observed',
      output: {
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        stdoutTruncated: result.stdoutTruncated,
        stderrTruncated: result.stderrTruncated,
        files,
      },
      sideEffects: [],
    });
    let callsOk = true;
    for (let index = 0; index < repeat.warmup; index += 1) {
      const warmup = await runCommand(value, options.cwd, options.env ?? {}, timeoutMs);
      if ('failure' in warmup) {
        callsOk = false;
        coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: `warmup failed: ${warmup.failure}` });
        break;
      }
    }
    if (!callsOk) continue;
    const times: number[] = [];
    for (let index = 0; index < repeat.samples; index += 1) {
      const sample = await runCommand(value, options.cwd, options.env ?? {}, timeoutMs);
      if ('failure' in sample) {
        callsOk = false;
        coverageGaps.push({ kind: 'metric-unavailable', scenarioId: scenario.id, reason: `sample failed: ${sample.failure}` });
        break;
      }
      times.push(sample.result.durationMs);
    }
    if (callsOk) {
      performanceSeries.push({
        scenarioId: scenario.id,
        metric: 'latencyMs',
        unit: 'ms',
        warmupSamples: repeat.warmup,
        samples: times,
      });
    }
  }
  if (anyResources) {
    coverageGaps.push(
      { kind: 'metric-unavailable', reason: 'per-process cpuPct is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process memoryBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process diskBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process networkBytes is not exposed by this runner' },
    );
  }
  const measurement = { mode: 'behavior-then-performance', version: 2, scenarios: repeatPolicies };
  const reportInput: RunReportInput = {
    schemaVersion: 1,
    reportId: `cli-${Date.now()}-${randomUUID()}`,
    createdAt: new Date().toISOString(),
    code: currentCodeState(options.cwd),
    scenarioSet: options.scenarioSet,
    environment: currentEnvironment(options.cwd, measurement, options.scenarioSet.hash, {
      toolchains: toolchainsForCommands(commands),
    }),
    observations,
    performance: performanceSeries,
    observer: { name: 'impactdiff-cli', version: '2', config: measurement },
    coverageGaps,
    ...(options.hardwareLink !== undefined ? { hardwareLink: options.hardwareLink } : {}),
    integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
  };
  const report = sealRunReport(reportInput);
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
