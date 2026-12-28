import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { missingEvidenceGaps, startCollector } from '../../observe/index.ts';
import { hashEvidence, sealRunReport } from '../../report/index.ts';
import type { CoverageGap, HardwareLinkRef, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity, scenarioObservation } from '../../scenario/index.ts';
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
  collectMetrics?: boolean;
  hardwareLink?: HardwareLinkRef;
};

type ComposeInput = { service: string; method: string; path: string; headers?: Record<string, string>; body?: unknown };

function readInput(value: unknown, id: string): ComposeInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${id}.input must be an object`);
  const record = value as Record<string, unknown>;
  if (typeof record.service !== 'string' || typeof record.method !== 'string' || typeof record.path !== 'string' || !record.path.startsWith('/')) {
    throw new TypeError(`${id}.input requires service, method and absolute path`);
  }
  if (record.headers !== undefined) {
    if (typeof record.headers !== 'object' || record.headers === null || Array.isArray(record.headers)) {
      throw new TypeError(`${id}.input.headers must be an object`);
    }
    for (const [key, item] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof item !== 'string') throw new TypeError(`${id}.input.headers.${key} must be a string`);
    }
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

function containerMap(compose: string[], cwd: string, env: Record<string, string>, services: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const service of services) {
    const ids = docker([...compose, 'ps', '-q', service], cwd, env).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    for (const id of ids) result.set(id, service);
  }
  if (result.size === 0) throw new TypeError('compose produced no containers');
  return result;
}

function serviceStats(containers: Map<string, string>, cwd: string, env: Record<string, string>): Map<string, { cpuPct: number; memoryBytes: number }> {
  const ids = [...containers.keys()];
  const lines = docker(['stats', '--no-stream', '--no-trunc', '--format', '{{json .}}', ...ids], cwd, env).split(/\r?\n/).filter(Boolean);
  const result = new Map<string, { cpuPct: number; memoryBytes: number }>();
  for (const line of lines) {
    const item = JSON.parse(line) as { ID?: string; Container?: string; Name: string; CPUPerc: string; MemUsage: string };
    const id = item.ID ?? item.Container ?? '';
    const matched = [...containers.entries()].find(([containerId]) =>
      containerId === id || containerId.startsWith(id) || id.startsWith(containerId.slice(0, 12)));
    const service = matched
      ? matched[1]
      : [...containers.values()].find((name) => item.Name.includes(`-${name}-`) || item.Name.endsWith(`-${name}-1`) || item.Name === name);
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
  let overrideDirectory: string | undefined;
  if (process.platform === 'linux') {
    overrideDirectory = mkdtempSync(join(tmpdir(), 'impactdiff-compose-'));
    const overrideFile = join(overrideDirectory, 'compose.override.yml');
    const services = serviceNames.map((name) => `  ${name}:\n    extra_hosts:\n      - "host.docker.internal:host-gateway"`).join('\n');
    writeFileSync(overrideFile, `services:\n${services}\n`);
    compose.push('-f', overrideFile);
  }
  const collectMetrics = options.collectMetrics !== false;
  const collector = await startCollector('0.0.0.0');
  const dockerEnv = { ...env, IMPACTDIFF_OBSERVATION_URL: `http://host.docker.internal:${new URL(collector.url).port}` };
  let primaryError: unknown;
  try {
    docker([...compose, 'up', '-d', '--build'], options.cwd, dockerEnv);
    for (const url of Object.values(options.services)) await waitReady(url);
    const containers = collectMetrics ? containerMap(compose, options.cwd, env, serviceNames) : new Map<string, string>();
    const observations: Observation[] = [];
    const performanceSeries: PerformanceSeries[] = [];
    const coverageGaps: CoverageGap[] = [];
    const metricGaps = new Set<string>();
    if (!collectMetrics) metricGaps.add('compose metrics collection disabled for this run');
    for (const scenario of options.scenarioSet.scenarios) {
      const input = readInput(scenario.input, scenario.id);
      const baseUrl = options.services[input.service];
      if (!baseUrl) throw new TypeError(`no service URL for ${input.service}`);
      const observe = scenarioObservation(scenario);
      collector.events.length = 0;
      const observed = await call(baseUrl, input);
      const providedEvents = observe.sideEffects ? [...collector.events] : [];
      observations.push({
        scenarioId: scenario.id,
        inputHash: scenarioIdentity(scenario).inputHash,
        state: 'observed',
        output: { service: input.service, ...observed.output },
        sideEffects: providedEvents.map((event) => ({ kind: event.kind, value: event.value })),
      });
      if (observe.sideEffects) coverageGaps.push(...missingEvidenceGaps(scenario.id, providedEvents));
      if (options.warmup + options.samples > 0 && !['GET', 'HEAD', 'OPTIONS'].includes(input.method.toUpperCase())) {
        coverageGaps.push({
          kind: 'replay-risk',
          scenarioId: scenario.id,
          reason: `non-idempotent ${input.method.toUpperCase()} scenario was replayed ${options.warmup + options.samples + 1} times`,
        });
      }
      for (let index = 0; index < options.warmup; index += 1) {
        collector.events.length = 0;
        await call(baseUrl, input);
      }
      const times: number[] = [];
      const buckets = new Map<string, { cpu: number[]; memory: number[] }>();
      for (let index = 0; index < options.samples; index += 1) {
        collector.events.length = 0;
        const sample = await call(baseUrl, input);
        times.push(sample.durationMs);
        if (collectMetrics) {
          try {
            const stats = serviceStats(containers, options.cwd, env);
            for (const [service, item] of stats) {
              const bucket = buckets.get(service) ?? { cpu: [], memory: [] };
              bucket.cpu.push(item.cpuPct);
              bucket.memory.push(item.memoryBytes);
              buckets.set(service, bucket);
            }
          } catch (error) {
            metricGaps.add(error instanceof Error ? error.message.split(/\r?\n/)[0]! : String(error));
          }
        }
      }
      performanceSeries.push({ scenarioId: scenario.id, metric: 'latencyMs', unit: 'ms', warmupSamples: options.warmup, samples: times });
      if (times.every((value) => value > 0)) {
        performanceSeries.push({
          scenarioId: scenario.id,
          metric: 'throughputPerSecond',
          unit: 'requests/s',
          warmupSamples: options.warmup,
          samples: times.map((value) => 1000 / value),
        });
      } else {
        metricGaps.add(`${scenario.id} throughput is unavailable because a zero latency was recorded`);
      }
      for (const [service, bucket] of buckets) {
        performanceSeries.push({
          scenarioId: scenario.id,
          service,
          metric: 'cpuPct',
          unit: '%',
          warmupSamples: options.warmup,
          samples: bucket.cpu,
        });
        performanceSeries.push({
          scenarioId: scenario.id,
          service,
          metric: 'memoryBytes',
          unit: 'bytes',
          warmupSamples: options.warmup,
          samples: bucket.memory,
        });
      }
      if (collectMetrics) {
        for (const service of serviceNames) {
          if (!buckets.has(service)) metricGaps.add(`${scenario.id}: no resource samples were reported for service ${service}`);
        }
      }
    }
    for (const reason of metricGaps) coverageGaps.push({ kind: 'metric-unavailable', reason });
    coverageGaps.push({ kind: 'metric-unavailable', reason: 'per-service diskBytes is not exposed by this runner' });
    coverageGaps.push({ kind: 'metric-unavailable', reason: 'per-service networkBytes is not exposed by this runner' });
    const measurement = { warmup: options.warmup, samples: options.samples, mode: 'behavior-then-performance', version: 2 };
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
      ...(options.hardwareLink !== undefined ? { hardwareLink: options.hardwareLink } : {}),
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      docker([...compose, 'down', '-v', '--remove-orphans'], options.cwd, dockerEnv);
      const residual = docker([...compose, 'ps', '-q'], options.cwd, dockerEnv);
      if (residual.length > 0) throw new TypeError(`compose cleanup left containers: ${residual.split(/\r?\n/).join(', ')}`);
    } catch (error) {
      if (primaryError === undefined) throw error;
      process.stderr.write(`impactdiff compose cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      await collector.close();
      if (overrideDirectory !== undefined) rmSync(overrideDirectory, { recursive: true, force: true });
    }
  }
}
