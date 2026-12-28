import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { missingEvidenceGaps, startCollector } from '../../observe/index.ts';
import { hashEvidence, sealRunReport, writeRunReportOnce } from '../../report/index.ts';
import type { CoverageGap, HardwareLinkRef, Observation, PerformanceSeries, RunReport, RunReportInput } from '../../report/types.ts';
import type { ScenarioSet } from '../../scenario/index.ts';
import { scenarioIdentity, scenarioObservation } from '../../scenario/index.ts';
import { currentCodeState, currentEnvironment, detectToolchains } from '../context.ts';

export type KubernetesRunOptions = {
  scenarioSet: ScenarioSet;
  cwd: string;
  manifest: string;
  out: string;
  services: Record<string, string>;
  warmup: number;
  samples: number;
  collectMetrics?: boolean;
  hardwareLink?: HardwareLinkRef;
};

type KubeInput = {
  service: string;
  method: string;
  path: string;
  port: number;
  readyPath: string;
  headers?: Record<string, string>;
  body?: unknown;
};

type ServiceConfig = { port: number; readyPath: string };

function readInput(value: unknown, id: string): KubeInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${id}.input must be an object`);
  const record = value as Record<string, unknown>;
  if (typeof record.service !== 'string' || typeof record.method !== 'string' || typeof record.path !== 'string' || !record.path.startsWith('/')) {
    throw new TypeError(`${id}.input requires service, method and absolute path`);
  }
  if (!Number.isInteger(record.port) || (record.port as number) < 1 || (record.port as number) > 65535) {
    throw new TypeError(`${id}.input.port must be an integer between 1 and 65535`);
  }
  if (typeof record.readyPath !== 'string' || !record.readyPath.startsWith('/')) {
    throw new TypeError(`${id}.input.readyPath must be an absolute path`);
  }
  if (record.headers !== undefined) {
    if (typeof record.headers !== 'object' || record.headers === null || Array.isArray(record.headers)) {
      throw new TypeError(`${id}.input.headers must be an object`);
    }
    for (const [key, item] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof item !== 'string') throw new TypeError(`${id}.input.headers.${key} must be a string`);
    }
  }
  return record as unknown as KubeInput;
}

function kubectl(args: string[], cwd: string): string {
  return execFileSync('kubectl', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function podFor(service: string, cwd: string): string {
  const raw = kubectl(['get', 'pods', '-l', `app=${service}`, '-o', 'json'], cwd);
  const parsed = JSON.parse(raw) as {
    items?: Array<{
      metadata?: { name?: string; deletionTimestamp?: string };
      status?: { phase?: string; conditions?: Array<{ type?: string; status?: string }> };
    }>;
  };
  const pod = (parsed.items ?? []).find((item) =>
    item.metadata?.name !== undefined
    && item.metadata.deletionTimestamp === undefined
    && item.status?.phase === 'Running'
    && item.status.conditions?.some((condition) => condition.type === 'Ready' && condition.status === 'True'));
  if (!pod?.metadata?.name) throw new TypeError(`no ready pod found for service ${service}`);
  return pod.metadata.name;
}

function stopChild(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch (error) {
    const message = String(error);
    if (!message.includes('ESRCH') && !message.includes('not found')) throw error;
  }
}

async function startPortForward(service: string, port: number, cwd: string): Promise<{ url: string; child: ChildProcess }> {
  const pod = podFor(service, cwd);
  const child = spawn('kubectl', ['port-forward', `pod/${pod}`, `:${port}`, '--address', '127.0.0.1'], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let output = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopChild(child);
      rejectUrl(new TypeError(`port-forward for ${service} did not start: ${output.trim()}`));
    }, 15000);
    const onData = (chunk: Buffer): void => {
      output += chunk.toString('utf8');
      const match = /127\.0\.0\.1:(\d+)\s*->/.exec(output);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveUrl(`http://127.0.0.1:${match[1]}`);
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectUrl(new TypeError(`port-forward for ${service} failed to start: ${error.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectUrl(new TypeError(`port-forward for ${service} exited with code ${code}: ${output.trim()}`));
    });
  });
  return { url, child };
}

async function waitReady(baseUrl: string, readyPath: string, service: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}${readyPath}`);
      if (response.ok) return;
    } catch (error) {
      last = error;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new TypeError(`kubernetes service did not become ready: ${service} (${String(last)})`);
}

async function callService(baseUrl: string, input: KubeInput): Promise<{ output: { status: number; body: unknown }; durationMs: number }> {
  const started = performance.now();
  const response = await fetch(new URL(input.path, baseUrl), {
    method: input.method,
    headers: {
      connection: 'close',
      ...(input.body !== undefined && typeof input.body !== 'string' ? { 'content-type': 'application/json' } : {}),
      ...input.headers,
    },
    ...(input.method !== 'GET' && input.method !== 'HEAD' && input.body !== undefined
      ? { body: typeof input.body === 'string' ? input.body : JSON.stringify(input.body) }
      : {}),
  });
  const text = await response.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { body = text; }
  return { output: { status: response.status, body }, durationMs: performance.now() - started };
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

function serviceConfigs(options: KubernetesRunOptions): Map<string, ServiceConfig> {
  const configs = new Map<string, ServiceConfig>();
  for (const scenario of options.scenarioSet.scenarios) {
    const input = readInput(scenario.input, scenario.id);
    if (!(input.service in options.services)) throw new TypeError(`no service configured for ${input.service}`);
    const existing = configs.get(input.service);
    if (existing && (existing.port !== input.port || existing.readyPath !== input.readyPath)) {
      throw new TypeError(`scenarios disagree on port or readyPath for service ${input.service}`);
    }
    if (!existing) configs.set(input.service, { port: input.port, readyPath: input.readyPath });
  }
  return configs;
}

function hostGateway(): string {
  if (process.platform !== 'linux') return 'host.docker.internal';
  try {
    const output = execFileSync('docker', ['network', 'inspect', 'kind', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const gateways = output.split(/\s+/).filter(Boolean);
    return gateways.find((gateway) => /^\d{1,3}(\.\d{1,3}){3}$/.test(gateway)) ?? gateways[0] ?? 'host.docker.internal';
  } catch {
    return 'host.docker.internal';
  }
}

async function waitForServiceEndpoints(services: string[], cwd: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const ready = services.every((service) => {
      try {
        const addresses = kubectl(['get', 'endpoints', service, '-o', 'jsonpath={.subsets[*].addresses[*].ip}'], cwd);
        return addresses.split(/\s+/).filter(Boolean).length > 0;
      } catch {
        return false;
      }
    });
    if (ready) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 500));
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 200));
  }
  throw new TypeError(`kubernetes services did not expose ready endpoints: ${services.join(', ')}`);
}

async function assertNoResiduals(manifest: string, cwd: string, services: string[]): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const objects = kubectl(['get', '-f', manifest, '-o', 'name', '--ignore-not-found=true'], cwd);
    const pods = services.flatMap((service) => kubectl(['get', 'pods', '-l', `app=${service}`, '-o', 'name', '--ignore-not-found=true'], cwd)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean));
    if (objects.length === 0 && pods.length === 0) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  }
  throw new TypeError('kubernetes cleanup left cluster resources or pods');
}

export async function runKubernetesAnalysis(options: KubernetesRunOptions): Promise<RunReport> {
  if (!Number.isInteger(options.warmup) || options.warmup < 0 || !Number.isInteger(options.samples) || options.samples < 1) {
    throw new TypeError('warmup must be non-negative and samples must be positive');
  }
  const manifest = resolve(options.cwd, options.manifest);
  const configs = serviceConfigs(options);
  const collectMetrics = options.collectMetrics !== false;
  const forwards = new Map<string, { url: string; child: ChildProcess }>();
  const collector = await startCollector('0.0.0.0');
  const observationUrl = `http://${hostGateway()}:${new URL(collector.url).port}`;
  let primaryError: unknown;
  try {
    kubectl(['apply', '-f', manifest], options.cwd);
    const deployments = kubectl(['get', 'deployments', '-o', 'name'], options.cwd).split(/\r?\n/).filter(Boolean);
    for (const deployment of deployments) kubectl(['set', 'env', deployment, `IMPACTDIFF_OBSERVATION_URL=${observationUrl}`], options.cwd);
    for (const deployment of deployments) {
      kubectl(['rollout', 'status', deployment, '--timeout=120s'], options.cwd);
    }
    await waitForServiceEndpoints([...configs.keys()], options.cwd);
    for (const [service, config] of configs) {
      const forward = await startPortForward(service, config.port, options.cwd);
      forwards.set(service, forward);
      await waitReady(forward.url, config.readyPath, service);
    }
    const observations: Observation[] = [];
    const performanceSeries: PerformanceSeries[] = [];
    const coverageGaps: CoverageGap[] = [];
    const metricGaps = new Set<string>();
    if (!collectMetrics) metricGaps.add('kubernetes metrics collection disabled for this run');
    for (const scenario of options.scenarioSet.scenarios) {
      const input = readInput(scenario.input, scenario.id);
      const baseUrl = forwards.get(input.service)?.url;
      if (!baseUrl) throw new TypeError(`no port-forward for service ${input.service}`);
      const observe = scenarioObservation(scenario);
      collector.events.length = 0;
      const observed = await callService(baseUrl, input);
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
        await callService(baseUrl, input);
      }
      const times: number[] = [];
      const buckets = new Map<string, { cpu: number[]; memory: number[] }>();
      for (let index = 0; index < options.samples; index += 1) {
        collector.events.length = 0;
        const sample = await callService(baseUrl, input);
        times.push(sample.durationMs);
        if (collectMetrics) {
          for (const service of configs.keys()) {
            try {
              const stats = topPods(service, options.cwd);
              if (stats) {
                const bucket = buckets.get(service) ?? { cpu: [], memory: [] };
                bucket.cpu.push(stats.cpuPct);
                bucket.memory.push(stats.memoryBytes);
                buckets.set(service, bucket);
              }
            } catch (error) {
              metricGaps.add(error instanceof Error ? error.message.split(/\r?\n/)[0]! : String(error));
            }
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
        performanceSeries.push({ scenarioId: scenario.id, service, metric: 'cpuPct', unit: '%', warmupSamples: options.warmup, samples: bucket.cpu });
        performanceSeries.push({ scenarioId: scenario.id, service, metric: 'memoryBytes', unit: 'bytes', warmupSamples: options.warmup, samples: bucket.memory });
      }
      if (collectMetrics) {
        for (const service of configs.keys()) {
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
      reportId: `kubernetes-${Date.now()}-${randomUUID()}`,
      createdAt: new Date().toISOString(),
      code: currentCodeState(options.cwd),
      scenarioSet: options.scenarioSet,
      environment: currentEnvironment(options.cwd, measurement, options.scenarioSet.hash, {
        toolchains: detectToolchains(['kubectl', 'node']),
      }),
      observations,
      performance: performanceSeries,
      observer: { name: 'impactdiff-kubernetes', version: '1', config: measurement },
      coverageGaps,
      ...(options.hardwareLink !== undefined ? { hardwareLink: options.hardwareLink } : {}),
      integrity: { evidence: { scenarioSet: hashEvidence(JSON.stringify(options.scenarioSet)) } },
    };
    const report = sealRunReport(reportInput);
    writeRunReportOnce(options.out, report);
    return report;
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    for (const forward of forwards.values()) stopChild(forward.child);
    try {
      kubectl(['delete', '-f', manifest, '--ignore-not-found=true'], options.cwd);
      await assertNoResiduals(manifest, options.cwd, [...configs.keys()]);
    } catch (error) {
      if (primaryError === undefined) throw error;
      process.stderr.write(`kubernetes cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`);
    } finally {
      await collector.close();
    }
  }
}
