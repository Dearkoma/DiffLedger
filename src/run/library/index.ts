import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity } from '../../scenario/index.ts';
import { currentCodeState, currentEnvironment, detectToolchains } from '../context.ts';

export type LibraryLanguage = 'node' | 'python' | 'java' | 'go';

export type LibraryRunOptions = {
  scenarioSet: ScenarioSet;
  cwd: string;
  out: string;
  env?: Record<string, string>;
  warmup: number;
  samples: number;
  language?: LibraryLanguage;
  timeoutMs?: number;
};

type LibraryInput = {
  module: string;
  exportName: string;
  args: unknown[];
};

type SidecarResult = {
  ok: boolean;
  value?: unknown;
  error?: { name: string; message: string };
  sideEffects: Array<{ kind: string; value: unknown }>;
};

const DEFAULT_TIMEOUT_MS = 30_000;
const nodeSidecar = fileURLToPath(new URL('../../../sidecars/node/index.ts', import.meta.url));
const pythonSidecar = fileURLToPath(new URL('../../../sidecars/python/sidecar.py', import.meta.url));
const javaSidecar = fileURLToPath(new URL('../../../sidecars/java/Sidecar.java', import.meta.url));

function encodeJavaArg(value: unknown): string {
  if (value === null) return 'z:null';
  if (typeof value === 'number' && Number.isFinite(value)) return `n:${value}`;
  if (typeof value === 'string') return `s:${value}`;
  if (typeof value === 'boolean') return `b:${value}`;
  throw new TypeError(`unsupported Java library argument: ${JSON.stringify(value)}`);
}

const goMain = `package main

import (
  "encoding/json"
  "fmt"
  "os"
)

func emit(payload map[string]any) {
  data, _ := json.Marshal(payload)
  fmt.Println(string(data))
}

func main() {
  if len(os.Args) < 2 {
    emit(map[string]any{"ok": false, "error": map[string]string{"name": "UsageError", "message": "missing export name"}, "sideEffects": []any{}})
    return
  }
  value, err := Dispatch(os.Args[1], os.Args[2:])
  if err != nil {
    emit(map[string]any{"ok": false, "error": map[string]string{"name": "Error", "message": err.Error()}, "sideEffects": []any{}})
    return
  }
  emit(map[string]any{"ok": true, "value": value, "sideEffects": []any{}})
}
`;

type SidecarInvocation = { command: string; args: string[]; stdin: string; cwd?: string; cleanup?: () => void };

function sidecarInvocation(language: LibraryLanguage, input: LibraryInput): SidecarInvocation {
  if (language === 'node') return { command: process.execPath, args: [nodeSidecar], stdin: JSON.stringify(input) };
  if (language === 'python') return { command: process.env.PYTHON ?? 'python', args: [pythonSidecar], stdin: JSON.stringify(input) };
  if (language === 'java') {
    return {
      command: process.env.JAVA ?? 'java',
      args: [javaSidecar, input.module, input.exportName, ...input.args.map(encodeJavaArg)],
      stdin: '',
    };
  }
  if (language === 'go') {
    const directory = mkdtempSync(join(tmpdir(), 'impactdiff-go-'));
    copyFileSync(input.module, join(directory, basename(input.module)));
    writeFileSync(join(directory, 'main.go'), goMain);
    writeFileSync(join(directory, 'go.mod'), 'module impactdiff-go-target\n\ngo 1.20\n');
    return {
      command: process.env.GO ?? 'go',
      args: ['run', '.', input.exportName, ...input.args.map((value) => JSON.stringify(value))],
      stdin: '',
      cwd: directory,
      cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
  }
  throw new TypeError(`unsupported library language: ${language}`);
}

function parseInput(scenario: Scenario, baseCwd: string): LibraryInput {
  const raw = readInputValue(scenario);
  return { ...raw, module: resolve(baseCwd, raw.module) };
}

function readInputValue(scenario: Scenario): LibraryInput {
  if (typeof scenario.input !== 'object' || scenario.input === null || Array.isArray(scenario.input)) {
    throw new TypeError(`${scenario.id}.input must be a library call object`);
  }
  const value = scenario.input as Record<string, unknown>;
  if (typeof value.module !== 'string' || value.module.length === 0) throw new TypeError(`${scenario.id}.input.module is required`);
  if (typeof value.exportName !== 'string' || value.exportName.length === 0) throw new TypeError(`${scenario.id}.input.exportName is required`);
  if (!Array.isArray(value.args)) throw new TypeError(`${scenario.id}.input.args must be an array`);
  return { module: value.module, exportName: value.exportName, args: value.args };
}

async function invokeSidecar(
  input: LibraryInput,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  language: LibraryLanguage,
): Promise<{ result: SidecarResult | null; durationMs: number; failure?: string }> {
  const started = performance.now();
  const invocation = sidecarInvocation(language, input);
  return await new Promise((resolveCall) => {
    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd ?? cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: SidecarResult | null, failure?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      invocation.cleanup?.();
      resolveCall({ result, durationMs: performance.now() - started, ...(failure ? { failure } : {}) });
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(null, `sidecar timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.on('error', (error) => finish(null, `sidecar failed to start: ${error.message}`));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null, `sidecar exited with code ${code}: ${stderr.trim() || 'no stderr'}`);
        return;
      }
      try {
        const line = stdout.trim().split(/\r?\n/).at(-1) ?? '';
        const parsed = JSON.parse(line) as SidecarResult;
        if (typeof parsed.ok !== 'boolean' || !Array.isArray(parsed.sideEffects)) throw new TypeError('invalid sidecar payload');
        if (!parsed.ok && (!parsed.error || typeof parsed.error.name !== 'string' || typeof parsed.error.message !== 'string')) {
          throw new TypeError('sidecar error payload missing name or message');
        }
        finish(parsed);
      } catch (error) {
        finish(null, `sidecar returned invalid payload: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    child.stdin.end(invocation.stdin);
  });
}

export async function runLibraryAnalysis(options: LibraryRunOptions): Promise<RunReport> {
  const language = options.language ?? 'node';
  if (language !== 'node' && language !== 'python' && language !== 'java' && language !== 'go') throw new TypeError(`unsupported library language: ${language}`);
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const observations: Observation[] = [];
  const performanceSeries: PerformanceSeries[] = [];
  const coverageGaps: CoverageGap[] = [
    { kind: 'observation-unavailable', reason: 'internal calls and SQL are not instrumented; only fetch side effects are observed' },
    { kind: 'metric-unavailable', reason: 'per-call cpuPct is not exposed by this runner' },
    { kind: 'metric-unavailable', reason: 'per-call memoryBytes is not exposed by this runner' },
    { kind: 'metric-unavailable', reason: 'per-call diskBytes is not exposed by this runner' },
    { kind: 'metric-unavailable', reason: 'per-call networkBytes is not exposed by this runner' },
  ];
  for (const scenario of options.scenarioSet.scenarios) {
    const input = parseInput(scenario, options.cwd);
    const behavior = await invokeSidecar(input, options.cwd, options.env ?? {}, timeoutMs, language);
    if (!behavior.result) {
      observations.push({
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'unknown',
        reason: behavior.failure ?? 'sidecar unavailable',
      });
      coverageGaps.push({
        kind: 'observation-unavailable',
        scenarioId: scenario.id,
        reason: behavior.failure ?? 'sidecar unavailable',
      });
    } else {
      observations.push({
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'observed',
        output: {
          value: behavior.result.ok ? behavior.result.value ?? null : null,
          error: behavior.result.ok ? null : behavior.result.error,
        },
        sideEffects: behavior.result.sideEffects,
      });
    }
    for (let index = 0; index < options.warmup; index += 1) await invokeSidecar(input, options.cwd, options.env ?? {}, timeoutMs, language);
    const times: number[] = [];
    for (let index = 0; index < options.samples; index += 1) {
      const sample = await invokeSidecar(input, options.cwd, options.env ?? {}, timeoutMs, language);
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
    reportId: `library-node-${Date.now()}-${randomUUID()}`,
    createdAt: new Date().toISOString(),
    code: currentCodeState(options.cwd),
    scenarioSet: options.scenarioSet,
    environment: currentEnvironment(options.cwd, measurement, options.scenarioSet.hash, {
      toolchains: detectToolchains([language, 'node']),
    }),
    observations,
    performance: performanceSeries,
    observer: { name: `impactdiff-library-${language}`, version: '1', config: measurement },
    coverageGaps,
    integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
  };
  const report = sealRunReport(reportInput);
  mkdirSync(dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
