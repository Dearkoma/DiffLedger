import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { missingEvidenceGaps, validateObservationEvent } from '../../observe/index.ts';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, HardwareLinkRef, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity, scenarioObservation } from '../../scenario/index.ts';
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
  hardwareLink?: HardwareLinkRef;
  onEvent?: (event: { type: 'compile' | 'spawn'; language: LibraryLanguage; module: string }) => void;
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
  durationMs: number;
};

type CallOutcome = { result: SidecarResult; durationMs: number } | { failure: string };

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
  "bufio"
  "encoding/json"
  "fmt"
  "os"
  "time"
)

func emit(payload map[string]any) {
  data, _ := json.Marshal(payload)
  fmt.Println(string(data))
}

type request struct {
  ExportName string \`json:"exportName"\`
  Args []json.RawMessage \`json:"args"\`
}

func main() {
  scanner := bufio.NewScanner(os.Stdin)
  scanner.Buffer(make([]byte, 0, 64*1024), 16*1024*1024)
  for scanner.Scan() {
    line := scanner.Bytes()
    if len(line) == 0 {
      continue
    }
    var req request
    if err := json.Unmarshal(line, &req); err != nil {
      emit(map[string]any{"ok": false, "error": map[string]string{"name": "TypeError", "message": "invalid sidecar request"}, "sideEffects": []any{}, "durationMs": 0.0})
      continue
    }
    args := make([]string, len(req.Args))
    for i, raw := range req.Args {
      args[i] = string(raw)
    }
    started := time.Now()
    value, err := Dispatch(req.ExportName, args)
    duration := float64(time.Since(started).Nanoseconds()) / 1e6
    if err != nil {
      emit(map[string]any{"ok": false, "error": map[string]string{"name": "Error", "message": err.Error()}, "sideEffects": []any{}, "durationMs": duration})
      continue
    }
    emit(map[string]any{"ok": true, "value": value, "sideEffects": []any{}, "durationMs": duration})
  }
}
`;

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

function parseInput(scenario: Scenario, baseCwd: string): LibraryInput {
  const raw = readInputValue(scenario);
  return { ...raw, module: resolve(baseCwd, raw.module) };
}

type Prepared = {
  java?: { dir: string; error?: string };
  go: Map<string, { dir: string; binary: string; error?: string }>;
  cleanup: () => void;
};

function prepareExecution(language: LibraryLanguage, inputs: LibraryInput[], options: LibraryRunOptions): Prepared {
  const directories: string[] = [];
  const prepared: Prepared = {
    go: new Map(),
    cleanup: () => {
      for (const directory of directories) rmSync(directory, { recursive: true, force: true });
    },
  };
  if (language === 'java') {
    const directory = mkdtempSync(join(tmpdir(), 'impactdiff-java-'));
    directories.push(directory);
    const modules = [...new Set(inputs.map((input) => input.module))];
    options.onEvent?.({ type: 'compile', language, module: modules.join(',') });
    const result = spawnSync(options.env?.JAVAC ?? process.env.JAVAC ?? 'javac', ['-d', directory, javaSidecar, ...modules], {
      encoding: 'utf8',
      windowsHide: true,
    });
    prepared.java = result.error || result.status !== 0
      ? { dir: directory, error: `java compilation failed: ${(result.stderr || result.stdout || result.error?.message || '').trim()}` }
      : { dir: directory };
  }
  if (language === 'go') {
    for (const module of [...new Set(inputs.map((input) => input.module))]) {
      const directory = mkdtempSync(join(tmpdir(), 'impactdiff-go-'));
      directories.push(directory);
      copyFileSync(module, join(directory, basename(module)));
      writeFileSync(join(directory, 'main.go'), goMain);
      writeFileSync(join(directory, 'go.mod'), 'module impactdiff-go-target\n\ngo 1.20\n');
      options.onEvent?.({ type: 'compile', language, module });
      const binary = join(directory, process.platform === 'win32' ? 'sidecar.exe' : 'sidecar');
      const result = spawnSync(options.env?.GO ?? process.env.GO ?? 'go', ['build', '-o', binary, '.'], {
        cwd: directory,
        encoding: 'utf8',
        windowsHide: true,
      });
      prepared.go.set(module, result.error || result.status !== 0
        ? { dir: directory, binary, error: `go compilation failed: ${(result.stderr || result.stdout || result.error?.message || '').trim()}` }
        : { dir: directory, binary });
    }
  }
  return prepared;
}

type Session = {
  call: (exportName: string, args: unknown[]) => Promise<CallOutcome>;
  close: () => Promise<void>;
};

function requestLine(language: LibraryLanguage, input: LibraryInput, prepared: Prepared, exportName: string, args: unknown[]): string {
  if (language === 'java') {
    const className = basename(input.module).replace(/\.java$/, '');
    return [className, exportName, ...args.map(encodeJavaArg)].join('\t');
  }
  return JSON.stringify({ exportName, args });
}

function startSession(
  language: LibraryLanguage,
  input: LibraryInput,
  prepared: Prepared,
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  onSpawn: () => void,
): Session {
  let command: string;
  let args: string[];
  if (language === 'node') {
    command = process.execPath;
    args = [nodeSidecar, input.module];
  } else if (language === 'python') {
    command = env.PYTHON ?? process.env.PYTHON ?? 'python';
    args = [pythonSidecar, input.module];
  } else if (language === 'java') {
    command = env.JAVA ?? process.env.JAVA ?? 'java';
    args = ['-cp', prepared.java!.dir, 'Sidecar'];
  } else if (language === 'go') {
    const artifact = prepared.go.get(input.module);
    if (!artifact) throw new TypeError(`missing go build for ${input.module}`);
    command = artifact.binary;
    args = [];
  } else {
    throw new TypeError(`unsupported library language: ${language}`);
  }
  onSpawn();
  const child: ChildProcess = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  let closed = false;
  let pending: { resolve: (outcome: CallOutcome) => void; timer: NodeJS.Timeout } | undefined;
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout! });
  const settle = (outcome: CallOutcome): void => {
    if (!pending) return;
    const current = pending;
    pending = undefined;
    clearTimeout(current.timer);
    current.resolve(outcome);
  };
  lines.on('line', (line) => {
    try {
      const parsed = JSON.parse(line) as Partial<SidecarResult>;
      if (typeof parsed.ok !== 'boolean' || !Array.isArray(parsed.sideEffects) || typeof parsed.durationMs !== 'number' || !Number.isFinite(parsed.durationMs) || parsed.durationMs < 0) {
        throw new TypeError('invalid sidecar payload');
      }
      if (!parsed.ok && (!parsed.error || typeof parsed.error.name !== 'string' || typeof parsed.error.message !== 'string')) {
        throw new TypeError('sidecar error payload missing name or message');
      }
      settle({ result: parsed as SidecarResult, durationMs: parsed.durationMs });
    } catch (error) {
      settle({ failure: `sidecar returned invalid payload: ${error instanceof Error ? error.message : String(error)}` });
    }
  });
  child.on('error', (error) => {
    closed = true;
    settle({ failure: `sidecar failed to start: ${error.message}` });
  });
  child.on('close', (code) => {
    closed = true;
    settle({ failure: `sidecar exited with code ${code}: ${stderr.trim() || 'no stderr'}` });
  });
  const call = (exportName: string, callArgs: unknown[]): Promise<CallOutcome> => {
    if (closed) return Promise.resolve({ failure: 'sidecar is closed' });
    return new Promise<CallOutcome>((resolveCall) => {
      let line: string;
      try {
        line = requestLine(language, input, prepared, exportName, callArgs);
      } catch (error) {
        resolveCall({ failure: error instanceof Error ? error.message : String(error) });
        return;
      }
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* process already exited */ }
        settle({ failure: `sidecar timed out after ${timeoutMs}ms` });
      }, timeoutMs);
      pending = { resolve: resolveCall, timer };
      child.stdin!.write(`${line}\n`, (error) => {
        if (error) settle({ failure: `failed to send request to sidecar: ${error.message}` });
      });
    });
  };
  const close = (): Promise<void> => new Promise<void>((resolveClose) => {
    if (closed || child.exitCode !== null) {
      closed = true;
      resolveClose();
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
      closed = true;
      resolveClose();
    }, 1500);
    child.once('close', () => {
      clearTimeout(timer);
      closed = true;
      resolveClose();
    });
    try { child.stdin!.end(); } catch { /* ignore */ }
  });
  return { call, close };
}

export async function runLibraryAnalysis(options: LibraryRunOptions): Promise<RunReport> {
  const language = options.language ?? 'node';
  if (language !== 'node' && language !== 'python' && language !== 'java' && language !== 'go') throw new TypeError(`unsupported library language: ${language}`);
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const inputs = options.scenarioSet.scenarios.map((scenario) => parseInput(scenario, options.cwd));
  if (language === 'java') {
    for (const input of inputs) input.args.forEach(encodeJavaArg);
  }
  const observations: Observation[] = [];
  const performanceSeries: PerformanceSeries[] = [];
  const coverageGaps: CoverageGap[] = [];
  let anyResources = false;
  for (const scenario of options.scenarioSet.scenarios) {
    if (scenarioObservation(scenario).resources) anyResources = true;
  }
  if (anyResources) {
    coverageGaps.push(
      { kind: 'metric-unavailable', reason: 'per-call cpuPct is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-call memoryBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-call diskBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-call networkBytes is not exposed by this runner' },
    );
  }
  const prepared = prepareExecution(language, inputs, options);
  try {
    for (const [index, scenario] of options.scenarioSet.scenarios.entries()) {
      const input = inputs[index]!;
      const inputHash = scenarioIdentity(scenario).inputHash;
      const compileError = language === 'java' ? prepared.java?.error : language === 'go' ? prepared.go.get(input.module)?.error : undefined;
      if (compileError) {
        observations.push({ scenarioId: scenario.id, inputHash, state: 'unknown', reason: compileError });
        coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: compileError });
        continue;
      }
      const session = startSession(language, input, prepared, options.cwd, options.env ?? {}, timeoutMs, () => {
        options.onEvent?.({ type: 'spawn', language, module: input.module });
      });
      try {
        const behavior = await session.call(input.exportName, input.args);
        if ('failure' in behavior) {
          observations.push({ scenarioId: scenario.id, inputHash, state: 'unknown', reason: behavior.failure });
          coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: behavior.failure });
          continue;
        }
        const observe = scenarioObservation(scenario);
        let providedEvents: ReturnType<typeof validateObservationEvent>[] = [];
        try {
          providedEvents = observe.sideEffects ? behavior.result.sideEffects.map(validateObservationEvent) : [];
        } catch (error) {
          const reason = `invalid observation event from target: ${error instanceof Error ? error.message : String(error)}`;
          observations.push({ scenarioId: scenario.id, inputHash, state: 'unknown', reason });
          coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason });
          continue;
        }
        observations.push({
          scenarioId: scenario.id,
          inputHash,
          state: 'observed',
          output: {
            value: behavior.result.ok ? behavior.result.value ?? null : null,
            error: behavior.result.ok ? null : behavior.result.error,
          },
          sideEffects: providedEvents.map((event) => ({ kind: event.kind, value: event.value })),
        });
        if (observe.sideEffects) coverageGaps.push(...missingEvidenceGaps(scenario.id, providedEvents));
        let callsOk = true;
        for (let callIndex = 0; callIndex < options.warmup; callIndex += 1) {
          const warmup = await session.call(input.exportName, input.args);
          if ('failure' in warmup) {
            callsOk = false;
            coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: `warmup call failed: ${warmup.failure}` });
            break;
          }
        }
        if (!callsOk) continue;
        const times: number[] = [];
        for (let callIndex = 0; callIndex < options.samples; callIndex += 1) {
          const sample = await session.call(input.exportName, input.args);
          if ('failure' in sample) {
            callsOk = false;
            coverageGaps.push({ kind: 'metric-unavailable', scenarioId: scenario.id, reason: `sample call failed: ${sample.failure}` });
            break;
          }
          times.push(sample.durationMs);
        }
        if (callsOk) {
          performanceSeries.push({
            scenarioId: scenario.id,
            metric: 'latencyMs',
            unit: 'ms',
            warmupSamples: options.warmup,
            samples: times,
          });
        }
      } finally {
        await session.close();
      }
    }
    const measurement = { warmup: options.warmup, samples: options.samples, mode: 'behavior-then-performance', version: 1 };
    const reportInput: RunReportInput = {
      schemaVersion: 1,
      reportId: `library-${language}-${Date.now()}-${randomUUID()}`,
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
      ...(options.hardwareLink !== undefined ? { hardwareLink: options.hardwareLink } : {}),
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    prepared.cleanup();
  }
}
