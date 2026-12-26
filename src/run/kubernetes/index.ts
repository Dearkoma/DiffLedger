import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { Scenario, ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity } from '../../scenario/index.ts';
import { currentCodeState, currentEnvironment } from '../context.ts';

export type KubernetesRunOptions = {
  scenarioSet: ScenarioSet;
  cwd: string;
  manifest: string;
  out: string;
  services: Record<string, string>;
  warmup: number;
  samples: number;
};

type KubeInput = { service: string; method: string; path: string; body?: unknown };

function readInput(value: unknown, id: string): KubeInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${id}.input must be an object`);
  const record = value as Record<string, unknown>;
  if (typeof record.service !== 'string' || typeof record.method !== 'string' || typeof record.path !== 'string' || !record.path.startsWith('/')) {
    throw new TypeError(`${id}.input requires service, method and absolute path`);
  }
  return record as unknown as KubeInput;
}

function kubectl(args: string[], cwd: string): string {
  return execFileSync('kubectl', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function fetchWithRetry(url: URL, init?: RequestInit): Promise<Response> {
  let last: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      last = error;
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    }
  }
  throw last;
}

async function call(baseUrl: string, input: KubeInput): Promise<{ output: { status: number; body: unknown }; durationMs: number }> {
  const started = performance.now();
  const response = await fetchWithRetry(new URL(input.path, baseUrl), {
    method: input.method,
    headers: input.body !== undefined ? { 'content-type': 'application/json' } : {},
    ...(input.method !== 'GET' && input.body !== undefined ? { body: typeof input.body === 'string' ? input.body : JSON.stringify(input.body) } : {}),
  });
  const text = await response.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { body = text; }
  return { output: { status: response.status, body }, durationMs: performance.now() - started };
}

async function waitReady(url: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetchWithRetry(new URL('/health', url));
      if (response.ok) return;
    } catch (error) { last = error; }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new TypeError(`kubernetes service did not become ready: ${String(last)}`);
}

function parseCpu(value: string): number {
  if (value.endsWith('m')) return Number(value.slice(0, -1)) / 1000;
  return Number(value);
}

function parseMemory(value: string): number {
  const match = /^([0-9.]+)([KMG]i?)?$/.exec(value.trim());
  if (!match) throw new TypeError(`invalid memory value: ${value}`);
  const factor = match[2]?.startsWith('G') ? 1024 ** 3 : match[2]?.startsWith('M') ? 1024 ** 2 : match[2]?.startsWith('K') ? 1024 : 1;
  return Math.round(Number(match[1]) * factor);
}

function topPods(service: string, cwd: string): { cpuPct: number; memoryBytes: number } | null {
  const output = kubectl(['top', 'pod', '-l', `app=${service}`, '--no-headers'], cwd);
  const lines = output.split(/\r?\n/).filter(Boolean);
  if (lines.length === 0) return null;
  let cpu = 0;
  let memory = 0;
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    cpu += parseCpu(parts[1]!);
    memory += parseMemory(parts[2]!);
  }
  return { cpuPct: cpu * 100, memoryBytes: memory };
}

function killPortForward(child: ChildProcess | undefined): void {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch (error) { process.stderr.write(`port-forward cleanup failed: ${String(error)}\n`); }
}

export async function runKubernetesAnalysis(options: KubernetesRunOptions): Promise<RunReport> {
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
  const manifest = resolve(options.cwd, options.manifest);
  const forwards: ChildProcess[] = [];
  try {
    kubectl(['apply', '-f', manifest], options.cwd);
    for (const deployment of kubectl(['get', 'deployments', '-o', 'name'], options.cwd).split(/\r?\n/).filter(Boolean)) {
      kubectl(['rollout', 'status', deployment, '--timeout=120s'], options.cwd);
    }
    for (const [service, url] of Object.entries(options.services)) {
      const localPort = new URL(url).port;
      const child = spawn('kubectl', ['port-forward', `svc/${service}`, `${localPort}:3000`, '--address', '127.0.0.1'], { cwd: options.cwd, stdio: 'ignore' });
      forwards.push(child);
    }
    for (const url of Object.values(options.services)) await waitReady(url);
    const observations: Observation[] = [];
    const performanceSeries: PerformanceSeries[] = [];
    const coverageGaps: CoverageGap[] = [];
    const resourceSamples = new Map<string, { cpu: number[]; memory: number[] }>();
    let metricsUnavailable: string | undefined;
    for (const scenario of options.scenarioSet.scenarios) {
      const input = readInput(scenario.input, scenario.id);
      const baseUrl = options.services[input.service];
      if (!baseUrl) throw new TypeError(`no service URL for ${input.service}`);
      const observed = await call(baseUrl, input);
      observations.push({ scenarioId: scenario.id, inputHash: scenarioIdentity(scenario).inputHash, state: 'observed', output: { service: input.service, ...observed.output }, sideEffects: [] });
      for (let index = 0; index < options.warmup; index += 1) await call(baseUrl, input);
      const times: number[] = [];
      for (let index = 0; index < options.samples; index += 1) {
        times.push((await call(baseUrl, input)).durationMs);
        for (const service of Object.keys(options.services)) {
          try {
            const stats = topPods(service, options.cwd);
            if (stats) {
              const bucket = resourceSamples.get(service) ?? { cpu: [], memory: [] };
              bucket.cpu.push(stats.cpuPct);
              bucket.memory.push(stats.memoryBytes);
              resourceSamples.set(service, bucket);
            }
          } catch (error) {
            metricsUnavailable = error instanceof Error ? error.message.split(/\r?\n/)[0] : String(error);
          }
        }
      }
      performanceSeries.push({ scenarioId: scenario.id, metric: 'latencyMs', unit: 'ms', warmupSamples: options.warmup, samples: times });
    }
    const firstScenario = options.scenarioSet.scenarios[0]!.id;
    for (const [service, bucket] of resourceSamples) {
      if (bucket.cpu.length > 0) performanceSeries.push({ scenarioId: firstScenario, metric: 'cpuPct', unit: `% (${service})`, warmupSamples: 0, samples: bucket.cpu });
      if (bucket.memory.length > 0) performanceSeries.push({ scenarioId: firstScenario, metric: 'memoryBytes', unit: `bytes (${service})`, warmupSamples: 0, samples: bucket.memory });
    }
    if (metricsUnavailable) coverageGaps.push({ kind: 'metric-unavailable', reason: metricsUnavailable });
    coverageGaps.push({ kind: 'observation-unavailable', reason: 'cluster-internal calls beyond observed HTTP boundaries are not instrumented' });
    const measurement = { warmup: options.warmup, samples: options.samples, mode: 'behavior-then-performance', version: 1 };
    const reportInput: RunReportInput = {
      schemaVersion: 1,
      reportId: `kubernetes-${Date.now()}-${randomUUID()}`,
      createdAt: new Date().toISOString(),
      code: currentCodeState(options.cwd),
      scenarioSet: options.scenarioSet,
      environment: currentEnvironment(options.cwd, measurement, options.scenarioSet.hash),
      observations,
      performance: performanceSeries,
      observer: { name: 'impactdiff-kubernetes', version: '1', config: measurement },
      coverageGaps,
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    for (const child of forwards) killPortForward(child);
    try {
      kubectl(['delete', '-f', manifest, '--ignore-not-found'], options.cwd);
    } catch (error) {
      process.stderr.write(`kubernetes cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
