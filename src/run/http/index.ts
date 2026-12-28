import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { sha256Canonical } from '../../report/canonical.ts';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, HardwareLinkRef, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { resolveScenarioRepeat, scenarioIdentity, scenarioObservation } from '../../scenario/index.ts';
import { missingEvidenceGaps, startCollector } from '../../observe/index.ts';
import { currentCodeState, currentEnvironment, toolchainsForCommands } from '../context.ts';

export type HttpRunOptions = {
  scenarioSet: ScenarioSet;
  baseUrl: string;
  cwd: string;
  out: string;
  command?: string;
  env?: Record<string, string>;
  warmup?: number;
  samples?: number;
  readyPath?: string;
  timeoutMs?: number;
  hardwareLink?: HardwareLinkRef;
};

type HttpInput = {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
};

const DEFAULT_TIMEOUT_MS = 10_000;

function input(scenario: Scenario): HttpInput {
  if (typeof scenario.input !== 'object' || scenario.input === null || Array.isArray(scenario.input)) {
    throw new TypeError(`${scenario.id}.input must be an HTTP object`);
  }
  const value = scenario.input as Record<string, unknown>;
  if (typeof value.method !== 'string' || typeof value.path !== 'string' || !value.path.startsWith('/')) {
    throw new TypeError(`${scenario.id}.input requires method and absolute path`);
  }
  if (value.headers !== undefined) {
    if (typeof value.headers !== 'object' || value.headers === null || Array.isArray(value.headers)) {
      throw new TypeError(`${scenario.id}.input.headers must be an object`);
    }
    for (const [key, item] of Object.entries(value.headers as Record<string, unknown>)) {
      if (typeof item !== 'string') throw new TypeError(`${scenario.id}.input.headers.${key} must be a string`);
    }
  }
  return value as HttpInput;
}

async function request(
  baseUrl: string,
  scenario: Scenario,
  timeoutMs: number,
): Promise<{ ok: true; output: unknown; durationMs: number } | { ok: false; failure: string }> {
  const value = input(scenario);
  const started = performance.now();
  try {
    const response = await fetch(new URL(value.path, baseUrl), {
      method: value.method,
      headers: {
        ...(value.body !== undefined && typeof value.body !== 'string' ? { 'content-type': 'application/json' } : {}),
        ...value.headers,
      },
      ...(value.method !== 'GET' && value.method !== 'HEAD' && value.body !== undefined
        ? { body: typeof value.body === 'string' ? value.body : JSON.stringify(value.body) }
        : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    const durationMs = performance.now() - started;
    let body: unknown = text;
    if (response.headers.get('content-type')?.includes('json')) {
      try { body = JSON.parse(text); } catch { body = { invalidJson: text }; }
    }
    return {
      ok: true,
      durationMs,
      output: {
        status: response.status,
        headers: Object.fromEntries([...response.headers.entries()].sort(([left], [right]) => left.localeCompare(right))),
        body,
      },
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);
    const failure = name === 'TimeoutError' || /timed? out|timeout/i.test(message)
      ? `request timed out after ${timeoutMs}ms`
      : `request failed: ${message}`;
    return { ok: false, failure };
  }
}

async function waitReady(baseUrl: string, readyPath: string, child: ChildProcess | undefined, timeoutMs: number): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new TypeError(`target exited with ${child.exitCode}`);
    try {
      const response = await fetch(new URL(readyPath, baseUrl), { signal: AbortSignal.timeout(Math.min(timeoutMs, 2000)) });
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new TypeError(`target did not become ready at ${readyPath}: ${String(lastError)}`);
}

function processMetrics(pid: number): { cpuPct: number | null; memoryBytes: number } {
  if (process.platform === 'win32') {
    const output = execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Get-Process -Id ${pid} | Select-Object WorkingSet64 | ConvertTo-Json -Compress`,
    ], { encoding: 'utf8' });
    return { cpuPct: null, memoryBytes: Number(JSON.parse(output).WorkingSet64) };
  }
  const output = execFileSync('ps', ['-o', '%cpu=,rss=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  const [cpu, rss] = output.split(/\s+/);
  return { cpuPct: Number(cpu), memoryBytes: Number(rss) * 1024 };
}

function stopChild(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (!String(error).includes('ESRCH') && !String(error).includes('not found')) throw error;
  }
}

export async function runHttpAnalysis(options: HttpRunOptions): Promise<RunReport> {
  if (options.warmup !== undefined && (!Number.isInteger(options.warmup) || options.warmup < 0)) {
    throw new TypeError('warmup must be a non-negative integer');
  }
  if (options.samples !== undefined && (!Number.isInteger(options.samples) || options.samples < 1)) {
    throw new TypeError('samples must be a positive integer');
  }
  const readyPath = options.readyPath ?? '/health';
  if (!readyPath.startsWith('/')) throw new TypeError('readyPath must start with /');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('timeoutMs must be a positive integer');
  const collector = await startCollector();
  let child: ChildProcess | undefined;
  try {
    if (options.command) {
      child = spawn(options.command, {
        cwd: options.cwd,
        env: { ...process.env, PORT: new URL(options.baseUrl).port, IMPACTDIFF_OBSERVATION_URL: collector.url, ...options.env },
        shell: true,
        detached: process.platform !== 'win32',
        stdio: 'ignore',
      });
      await waitReady(options.baseUrl, readyPath, child, timeoutMs);
    }
    const observations: Observation[] = [];
    const performanceSeries: PerformanceSeries[] = [];
    const coverageGaps: CoverageGap[] = [];
    const resourceErrors = new Set<string>();
    const repeatPolicies: Record<string, { warmup: number; samples: number; source: string }> = {};
    let anyResources = false;
    for (const scenario of options.scenarioSet.scenarios) {
      const value = input(scenario);
      const repeat = resolveScenarioRepeat(scenario, {
        ...(options.warmup !== undefined ? { warmup: options.warmup } : {}),
        ...(options.samples !== undefined ? { samples: options.samples } : {}),
      });
      const observe = scenarioObservation(scenario);
      repeatPolicies[scenario.id] = repeat;
      if (observe.resources) anyResources = true;
      collector.events.length = 0;
      const behavior = await request(options.baseUrl, scenario, timeoutMs);
      if (!behavior.ok) {
        observations.push({
          scenarioId: scenario.id,
          inputHash: scenarioIdentity(scenario).inputHash,
          state: 'unknown',
          reason: behavior.failure,
        });
        coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: behavior.failure });
        continue;
      }
      const providedEvents = observe.sideEffects ? [...collector.events] : [];
      observations.push({
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'observed',
        output: behavior.output,
        sideEffects: providedEvents.map((event) => ({ kind: event.kind, value: event.value })),
      });
      if (observe.sideEffects) coverageGaps.push(...missingEvidenceGaps(scenario.id, providedEvents));
      if (repeat.warmup + repeat.samples > 0 && !['GET', 'HEAD', 'OPTIONS'].includes(value.method.toUpperCase())) {
        coverageGaps.push({
          kind: 'replay-risk',
          scenarioId: scenario.id,
          reason: `non-idempotent ${value.method.toUpperCase()} scenario was replayed ${repeat.warmup + repeat.samples + 1} times`,
        });
      }
      let callsOk = true;
      for (let index = 0; index < repeat.warmup; index += 1) {
        collector.events.length = 0;
        const warmup = await request(options.baseUrl, scenario, timeoutMs);
        if (!warmup.ok) {
          callsOk = false;
          coverageGaps.push({ kind: 'observation-unavailable', scenarioId: scenario.id, reason: `warmup failed: ${warmup.failure}` });
          break;
        }
      }
      if (!callsOk) continue;
      const latencies: number[] = [];
      const cpuSamples: number[] = [];
      const memorySamples: number[] = [];
      for (let index = 0; index < repeat.samples; index += 1) {
        collector.events.length = 0;
        const sample = await request(options.baseUrl, scenario, timeoutMs);
        if (!sample.ok) {
          callsOk = false;
          coverageGaps.push({ kind: 'metric-unavailable', scenarioId: scenario.id, reason: `sample failed: ${sample.failure}` });
          break;
        }
        latencies.push(sample.durationMs);
        if (observe.resources && child?.pid) {
          try {
            const metrics = processMetrics(child.pid);
            if (metrics.cpuPct !== null) cpuSamples.push(metrics.cpuPct);
            memorySamples.push(metrics.memoryBytes);
          } catch (error) {
            resourceErrors.add(String(error));
          }
        }
      }
      if (!callsOk) continue;
      performanceSeries.push({ scenarioId: scenario.id, metric: 'latencyMs', unit: 'ms', warmupSamples: repeat.warmup, samples: latencies });
      if (latencies.every((latency) => latency > 0)) {
        performanceSeries.push({
          scenarioId: scenario.id,
          metric: 'throughputPerSecond',
          unit: 'requests/s',
          warmupSamples: repeat.warmup,
          samples: latencies.map((latency) => 1000 / latency),
        });
      } else {
        resourceErrors.add(`${scenario.id} throughput is unavailable because a zero latency was recorded`);
      }
      if (cpuSamples.length > 0) performanceSeries.push({ scenarioId: scenario.id, metric: 'cpuPct', unit: '%', warmupSamples: repeat.warmup, samples: cpuSamples });
      if (memorySamples.length > 0) performanceSeries.push({ scenarioId: scenario.id, metric: 'memoryBytes', unit: 'bytes', warmupSamples: repeat.warmup, samples: memorySamples });
    }
    for (const reason of resourceErrors) coverageGaps.push({ kind: 'metric-unavailable', reason });
    if (anyResources) {
      coverageGaps.push({ kind: 'metric-unavailable', reason: 'per-process diskBytes is not exposed by this runner' });
      coverageGaps.push({ kind: 'metric-unavailable', reason: 'per-process networkBytes is not exposed by this runner' });
      if (!child?.pid) coverageGaps.push({ kind: 'metric-unavailable', reason: 'target process metrics require runner-managed command' });
    }
    const measurement = { mode: 'behavior-then-performance', version: 2, scenarios: repeatPolicies };
    const reportInput: RunReportInput = {
      schemaVersion: 1,
      reportId: `http-${Date.now()}-${randomUUID()}`,
      createdAt: new Date().toISOString(),
      code: currentCodeState(options.cwd),
      scenarioSet: options.scenarioSet,
      environment: currentEnvironment(options.cwd, measurement, options.scenarioSet.hash, {
        toolchains: toolchainsForCommands(options.command ? [options.command] : []),
      }),
      observations,
      performance: performanceSeries,
      observer: { name: 'impactdiff-http', version: '2', config: measurement },
      coverageGaps,
      ...(options.hardwareLink !== undefined ? { hardwareLink: options.hardwareLink } : {}),
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    stopChild(child);
    await collector.close();
  }
}

export function httpMeasurementHash(warmup: number, samples: number): string {
  return sha256Canonical({ warmup, samples, mode: 'behavior-then-performance', version: 2 });
}
