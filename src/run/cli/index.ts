import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity } from '../../scenario/index.ts';
import { currentCodeState, currentEnvironment, toolchainsForCommands } from '../context.ts';

export type CliRunOptions = {
  scenarioSet: ScenarioSet;
  cwd: string;
  out: string;
  env?: Record<string, string>;
  warmup: number;
  samples: number;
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

async function runCommand(input: CliInput, baseCwd: string, globalEnv: Record<string, string>): Promise<CommandResult> {
  const cwd = resolve(baseCwd, input.cwd ?? '.');
  const args = input.args ?? [];
  const started = performance.now();
  return await new Promise<CommandResult>((resolveRun, rejectRun) => {
    const child = spawn(input.command, args, {
      cwd,
      env: { ...process.env, ...input.env, ...globalEnv },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > MAX_OUTPUT_CHARS) {
        const remaining = MAX_OUTPUT_CHARS - stdout.length;
        if (remaining > 0) stdout += chunk.slice(0, remaining);
        stdoutTruncated = true;
      } else {
        stdout += chunk;
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length + chunk.length > MAX_OUTPUT_CHARS) {
        const remaining = MAX_OUTPUT_CHARS - stderr.length;
        if (remaining > 0) stderr += chunk.slice(0, remaining);
        stderrTruncated = true;
      } else {
        stderr += chunk;
      }
    });
    child.on('error', (error) => rejectRun(new TypeError(`failed to start CLI scenario: ${error.message}`)));
    child.on('close', (exitCode, signal) => {
      resolveRun({
        exitCode,
        signal,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        durationMs: performance.now() - started,
      });
    });
    if (input.stdin !== undefined) child.stdin.end(input.stdin);
    else child.stdin.end();
  });
}

export async function runCliAnalysis(options: CliRunOptions): Promise<RunReport> {
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
  const observations: Observation[] = [];
  const performanceSeries: PerformanceSeries[] = [];
  const commands: string[] = [];
  for (const scenario of options.scenarioSet.scenarios) {
    const value = readInput(scenario);
    commands.push(value.command);
    const watchDir = value.watchDir ? resolve(options.cwd, value.watchDir) : undefined;
    const before = watchDir ? snapshot(watchDir) : undefined;
    const result = await runCommand(value, options.cwd, options.env ?? {});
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
    for (let index = 0; index < options.warmup; index += 1) await runCommand(value, options.cwd, options.env ?? {});
    const times: number[] = [];
    for (let index = 0; index < options.samples; index += 1) {
      const sample = await runCommand(value, options.cwd, options.env ?? {});
      times.push(sample.durationMs);
    }
    performanceSeries.push({
      scenarioId: scenario.id,
      metric: 'latencyMs',
      unit: 'ms',
      warmupSamples: options.warmup,
      samples: times,
    });
  }
  const measurement = { warmup: options.warmup, samples: options.samples, mode: 'behavior-then-performance', version: 1 };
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
    observer: { name: 'impactdiff-cli', version: '1', config: measurement },
    coverageGaps: [
      { kind: 'metric-unavailable', reason: 'per-process cpuPct is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process memoryBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process diskBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process networkBytes is not exposed by this runner' },
    ],
    integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
  };
  const report = sealRunReport(reportInput);
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
