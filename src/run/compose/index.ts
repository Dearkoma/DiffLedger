import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity } from '../../scenario/index.ts';
import { currentCodeState, currentEnvironment, detectToolchains } from '../context.ts';

export type ComposeRunOptions = {
  scenarioSet: ScenarioSet;
  cwd: string;
  composeFile: string;
  out: string;
  services: Record<string, string>;
  env?: Record<string, string>;
  warmup: number;
  samples: number;
};

type ComposeInput = { service: string; method: string; path: string; headers?: Record<string, string>; body?: unknown };

function readInput(value: unknown, id: string): ComposeInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${id}.input must be an object`);
  const record = value as Record<string, unknown>;
  if (typeof record.service !== 'string' || typeof record.method !== 'string' || typeof record.path !== 'string' || !record.path.startsWith('/')) {
    throw new TypeError(`${id}.input requires service, method and absolute path`);
  }
  return record as unknown as ComposeInput;
}

function docker(args: string[], cwd: string, env: Record<string, string>): string {
  return execFileSync('docker', args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function waitReady(url: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch (error) {
      last = error;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new TypeError(`service did not become ready: ${String(last)}`);
}

async function call(serviceUrl: string, input: ComposeInput): Promise<{ output: { status: number; body: unknown }; durationMs: number }> {
  const started = performance.now();
  const response = await fetch(new URL(input.path, serviceUrl), {
    method: input.method,
    headers: { ...(input.body !== undefined ? { 'content-type': 'application/json' } : {}), ...input.headers },
    ...(input.method !== 'GET' && input.body !== undefined ? { body: typeof input.body === 'string' ? input.body : JSON.stringify(input.body) } : {}),
  });
  const text = await response.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { body = text; }
  return { output: { status: response.status, body }, durationMs: performance.now() - started };
}

function parseBytes(text: string): number | null {
  const match = /^([0-9.]+)\s*([KMG]?i?B)/i.exec(text.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2]!.toUpperCase();
  const factor = unit.startsWith('G') ? 1024 ** 3 : unit.startsWith('M') ? 1024 ** 2 : unit.startsWith('K') ? 1024 : 1;
  return Math.round(value * factor);
}

function serviceStats(cwd: string, env: Record<string, string>, services: string[]): Map<string, { cpuPct: number; memoryBytes: number }> {
  const lines = docker(['stats', '--no-stream', '--format', '{{json .}}'], cwd, env).split(/\r?\n/).filter(Boolean);
  const result = new Map<string, { cpuPct: number; memoryBytes: number }>();
  for (const line of lines) {
    const item = JSON.parse(line) as { Name: string; CPUPerc: string; MemUsage: string };
    const service = services.find((name) => item.Name.includes(`-${name}-`) || item.Name.endsWith(`-${name}-1`) || item.Name === name);
    if (!service) continue;
    const cpu = Number(item.CPUPerc.replace('%', '').trim());
    const memory = parseBytes(item.MemUsage.split('/')[0] ?? '');
    if (Number.isFinite(cpu) && memory !== null) result.set(service, { cpuPct: cpu, memoryBytes: memory });
  }
  return result;
}

export async function runComposeAnalysis(options: ComposeRunOptions): Promise<RunReport> {
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
  const composeFile = resolve(options.cwd, options.composeFile);
  const env = options.env ?? {};
  const serviceNames = Object.keys(options.services);
  for (const name of serviceNames) if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new TypeError(`invalid service name: ${name}`);
  const compose = ['compose', '-f', composeFile];
  try {
    docker([...compose, 'up', '-d', '--build'], options.cwd, env);
    for (const url of Object.values(options.services)) await waitReady(url);
    const observations: Observation[] = [];
    const performanceSeries: PerformanceSeries[] = [];
    const coverageGaps: CoverageGap[] = [];
    const cpuSamples = new Map<string, number[]>();
    const memorySamples = new Map<string, number[]>();
    let statsUnavailable: string | undefined;
    for (const scenario of options.scenarioSet.scenarios) {
      const input = readInput(scenario.input, scenario.id);
      const baseUrl = options.services[input.service];
      if (!baseUrl) throw new TypeError(`no service URL for ${input.service}`);
      const observed = await call(baseUrl, input);
      observations.push({
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'observed',
        output: { service: input.service, ...observed.output },
        sideEffects: [],
      });
      for (let index = 0; index < options.warmup; index += 1) await call(baseUrl, input);
      const times: number[] = [];
      for (let index = 0; index < options.samples; index += 1) {
        const sample = await call(baseUrl, input);
        times.push(sample.durationMs);
        try {
          for (const [service, stats] of serviceStats(options.cwd, env, serviceNames)) {
            (cpuSamples.get(service) ?? cpuSamples.set(service, []).get(service)!).push(stats.cpuPct);
            (memorySamples.get(service) ?? memorySamples.set(service, []).get(service)!).push(stats.memoryBytes);
          }
        } catch (error) {
          statsUnavailable = error instanceof Error ? error.message : String(error);
        }
      }
      performanceSeries.push({ scenarioId: scenario.id, metric: 'latencyMs', unit: 'ms', warmupSamples: options.warmup, samples: times });
    }
    const firstScenario = options.scenarioSet.scenarios[0]!.id;
    for (const service of serviceNames) {
      const cpu = cpuSamples.get(service);
      const memory = memorySamples.get(service);
      if (cpu && cpu.length > 0) performanceSeries.push({ scenarioId: firstScenario, metric: 'cpuPct', unit: `% (${service})`, warmupSamples: 0, samples: cpu });
      if (memory && memory.length > 0) performanceSeries.push({ scenarioId: firstScenario, metric: 'memoryBytes', unit: `bytes (${service})`, warmupSamples: 0, samples: memory });
    }
    if (statsUnavailable) coverageGaps.push({ kind: 'metric-unavailable', reason: statsUnavailable });
    coverageGaps.push({ kind: 'observation-unavailable', reason: 'internal service calls beyond observed HTTP boundaries are not instrumented' });
    const measurement = { warmup: options.warmup, samples: options.samples, mode: 'behavior-then-performance', version: 1 };
    const reportInput: RunReportInput = {
      schemaVersion: 1,
      reportId: `compose-${Date.now()}-${randomUUID()}`,
      createdAt: new Date().toISOString(),
      code: currentCodeState(options.cwd),
      scenarioSet: options.scenarioSet,
      environment: currentEnvironment(options.cwd, measurement, options.scenarioSet.hash, {
        toolchains: detectToolchains(['docker', 'docker-compose']),
      }),
      observations,
      performance: performanceSeries,
      observer: { name: 'impactdiff-compose', version: '1', config: measurement },
      coverageGaps,
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } finally {
    try {
      docker([...compose, 'down', '-v', '--remove-orphans'], options.cwd, env);
    } catch (error) {
      process.stderr.write(`impactdiff compose cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
}
