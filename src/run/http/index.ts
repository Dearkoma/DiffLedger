import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { sha256Canonical } from '../../report/canonical.ts';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity } from '../../scenario/index.ts';
import { startCollector } from '../../observe/index.ts';
import { currentCodeState, currentEnvironment, toolchainsForCommands } from '../context.ts';

export type HttpRunOptions = {
  scenarioSet: ScenarioSet;
  baseUrl: string;
  cwd: string;
  out: string;
  command?: string;
  env?: Record<string, string>;
  warmup: number;
  samples: number;
};

type HttpInput = {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
};

function input(scenario: Scenario): HttpInput {
  if (typeof scenario.input !== 'object' || scenario.input === null || Array.isArray(scenario.input)) {
    throw new TypeError(`${scenario.id}.input must be an HTTP object`);
  }
  const value = scenario.input as Record<string, unknown>;
  if (typeof value.method !== 'string' || typeof value.path !== 'string' || !value.path.startsWith('/')) {
    throw new TypeError(`${scenario.id}.input requires method and absolute path`);
  }
  return value as HttpInput;
}

async function request(baseUrl: string, scenario: Scenario): Promise<{ output: unknown; durationMs: number }> {
  const value = input(scenario);
  const started = performance.now();
  const response = await fetch(new URL(value.path, baseUrl), {
    method: value.method,
    headers: {
      ...(value.body !== undefined && typeof value.body !== 'string' ? { 'content-type': 'application/json' } : {}),
      ...value.headers,
    },
    ...(value.method !== 'GET' && value.method !== 'HEAD' && value.body !== undefined
      ? { body: typeof value.body === 'string' ? value.body : JSON.stringify(value.body) }
      : {}),
  });
  const text = await response.text();
  const durationMs = performance.now() - started;
  let body: unknown = text;
  if (response.headers.get('content-type')?.includes('json')) {
    try { body = JSON.parse(text); } catch { body = { invalidJson: text }; }
  }
  return {
    durationMs,
    output: {
      status: response.status,
      headers: Object.fromEntries([...response.headers.entries()].sort(([left], [right]) => left.localeCompare(right))),
      body,
    },
  };
}

async function waitReady(baseUrl: string, child: ChildProcess | undefined): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) throw new TypeError(`target exited with ${child.exitCode}`);
    try {
      const response = await fetch(new URL('/health', baseUrl));
      if (response.ok) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new TypeError(`target did not become ready: ${String(lastError)}`);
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
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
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
      await waitReady(options.baseUrl, child);
    }
    const observations: Observation[] = [];
    const performanceSeries: PerformanceSeries[] = [];
    const resourceErrors = new Set<string>();
    for (const scenario of options.scenarioSet.scenarios) {
      collector.events.length = 0;
      const result = await request(options.baseUrl, scenario);
      observations.push({
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'observed',
        output: result.output,
        sideEffects: collector.events.map((event) => ({ kind: event.kind, value: event.value })),
      });
      for (let index = 0; index < options.warmup; index += 1) await request(options.baseUrl, scenario);
      const latencies: number[] = [];
      const cpuSamples: number[] = [];
      const memorySamples: number[] = [];
      for (let index = 0; index < options.samples; index += 1) {
        const sample = await request(options.baseUrl, scenario);
        latencies.push(sample.durationMs);
        if (child?.pid) {
          try {
            const metrics = processMetrics(child.pid);
            if (metrics.cpuPct !== null) cpuSamples.push(metrics.cpuPct);
            memorySamples.push(metrics.memoryBytes);
          } catch (error) {
            resourceErrors.add(String(error));
          }
        }
      }
      performanceSeries.push({ scenarioId: scenario.id, metric: 'latencyMs', unit: 'ms', warmupSamples: options.warmup, samples: latencies });
      if (latencies.every((latency) => latency > 0)) {
        performanceSeries.push({
          scenarioId: scenario.id,
          metric: 'throughputPerSecond',
          unit: 'requests/s',
          warmupSamples: options.warmup,
          samples: latencies.map((latency) => 1000 / latency),
        });
      } else {
        resourceErrors.add(`${scenario.id} throughput is unavailable because a zero latency was recorded`);
      }
      if (cpuSamples.length > 0) performanceSeries.push({ scenarioId: scenario.id, metric: 'cpuPct', unit: '%', warmupSamples: options.warmup, samples: cpuSamples });
      if (memorySamples.length > 0) performanceSeries.push({ scenarioId: scenario.id, metric: 'memoryBytes', unit: 'bytes', warmupSamples: options.warmup, samples: memorySamples });
    }
    const coverageGaps: CoverageGap[] = [
      ...[...resourceErrors].map((reason): CoverageGap => ({ kind: 'metric-unavailable', reason })),
      { kind: 'metric-unavailable', reason: 'per-process diskBytes is not exposed by this runner' },
      { kind: 'metric-unavailable', reason: 'per-process networkBytes is not exposed by this runner' },
    ];
    if (!child?.pid) coverageGaps.push({ kind: 'metric-unavailable', reason: 'target process metrics require runner-managed command' });
    const measurement = { warmup: options.warmup, samples: options.samples, mode: 'behavior-then-performance', version: 1 };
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
      observer: { name: 'impactdiff-http', version: '1', config: measurement },
      coverageGaps,
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    stopChild(child);
    await collector.close();
  }
}

export function httpMeasurementHash(warmup: number, samples: number): string {
  return sha256Canonical({ warmup, samples, mode: 'behavior-then-performance', version: 1 });
}
