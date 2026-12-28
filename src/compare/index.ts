import { canonicalize, sha256Canonical } from '../report/canonical.ts';
import { verifyRunReport } from '../report/index.ts';
import type { NormalizationRule } from '../scenario/index.ts';
import type { CoverageGap, Observation, PerformanceSeries, RunReport } from '../report/types.ts';

export type PerformanceSummary = {
  count: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  throughputPerSecond: null;
  standardDeviation: number;
};

export type PerformanceComparison = {
  scenarioId: string;
  service?: string;
  metric: PerformanceSeries['metric'];
  baseline: PerformanceSummary;
  current: PerformanceSummary;
  status: 'changed' | 'uncertain' | 'insufficient-samples' | 'incomparable-measurement';
  direction: 'increased' | 'decreased' | 'unknown';
  meanDifference: number | null;
  differenceCi95: [number, number] | null;
};

export type ComparisonResult = {
  behavior: {
    status: 'changed' | 'unchanged' | 'unknown' | 'incomparable';
    changes: Array<{ scenarioId: string; inputHash: string; paths: string[] }>;
    reasons: string[];
  };
  performance: {
    status: 'comparable' | 'incomparable' | 'unknown' | 'changed' | 'uncertain' | 'insufficient-samples';
    reasons: string[];
    comparisons: PerformanceComparison[];
    percentChanges: Array<{
      scenarioId: string;
      service?: string;
      metric: PerformanceSeries['metric'];
      percent: number | null;
      baselineMean: number;
      currentMean: number;
    }>;
  };
  normalization: { auditedRules: NormalizationRule[] };
  coverageGaps: CoverageGap[];
};

export function summarizeSeries(series: Pick<PerformanceSeries, 'warmupSamples' | 'samples'>): PerformanceSummary {
  if (!Number.isInteger(series.warmupSamples) || series.warmupSamples < 0) {
    throw new TypeError('warmupSamples must be a non-negative integer');
  }
  if (series.samples.length === 0 || series.samples.some((value) => !Number.isFinite(value))) {
    throw new TypeError('performance samples must be finite and non-empty');
  }
  const sorted = [...series.samples].sort((a, b) => a - b);
  const mean = series.samples.reduce((sum, value) => sum + value, 0) / series.samples.length;
  const variance = series.samples.length === 1
    ? 0
    : series.samples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (series.samples.length - 1);
  return {
    count: series.samples.length,
    mean,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    throughputPerSecond: null,
    standardDeviation: Math.sqrt(variance),
  };
}

function percentile(sorted: number[], ratio: number): number {
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)]!;
}

function pointerParts(path: string): string[] {
  if (!path.startsWith('/')) throw new TypeError(`invalid JSON pointer: ${path}`);
  return path.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

function removePointer(value: unknown, path: string): unknown {
  const parts = pointerParts(path);
  let parent: unknown = value;
  for (const part of parts.slice(0, -1)) {
    if (Array.isArray(parent)) parent = parent[Number(part)];
    else if (typeof parent === 'object' && parent !== null) parent = (parent as Record<string, unknown>)[part];
    else return value;
  }
  const last = parts.at(-1)!;
  if (Array.isArray(parent)) parent.splice(Number(last), 1);
  else if (typeof parent === 'object' && parent !== null) delete (parent as Record<string, unknown>)[last];
  return value;
}

function normalize(value: unknown, rules: NormalizationRule[]): unknown {
  let result = structuredClone(value);
  for (const rule of rules) {
    if (rule.type === 'remove-json-pointer') result = removePointer(result, rule.path);
    if (rule.type === 'normalize-line-endings') result = normalizeLineEndings(result);
  }
  return result;
}

function normalizeLineEndings(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\r\n', '\n').replaceAll('\r', '\n');
  if (Array.isArray(value)) return value.map(normalizeLineEndings);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeLineEndings(item)]));
  }
  return value;
}

function diffValues(baseline: unknown, current: unknown, path: string, rules: NormalizationRule[]): string[] {
  const tolerance = rules.find(
    (rule): rule is Extract<NormalizationRule, { type: 'number-tolerance' }> =>
      rule.type === 'number-tolerance' && rule.path === (path || '/'),
  );
  if (tolerance && typeof baseline === 'number' && typeof current === 'number') {
    return Math.abs(baseline - current) <= tolerance.absolute ? [] : [path || '/'];
  }
  if (Object.is(baseline, current)) return [];
  if (Array.isArray(baseline) && Array.isArray(current)) {
    const paths = baseline.length === current.length ? [] : [`${path}/length`];
    const shared = Math.min(baseline.length, current.length);
    for (let index = 0; index < shared; index += 1) {
      paths.push(...diffValues(baseline[index], current[index], `${path}/${index}`, rules));
    }
    for (let index = shared; index < Math.max(baseline.length, current.length); index += 1) {
      paths.push(`${path}/${index}`);
    }
    return paths;
  }
  if (isObject(baseline) && isObject(current)) {
    const keys = [...new Set([...Object.keys(baseline), ...Object.keys(current)])].sort();
    return keys.flatMap((key) => {
      const child = `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (!(key in baseline) || !(key in current)) return [child];
      return diffValues(baseline[key], current[key], child, rules);
    });
  }
  return [path || '/'];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function observationKey(observation: Observation): string {
  return `${observation.scenarioId}|${observation.inputHash}`;
}

function gapsForUnknown(observation: Observation): CoverageGap {
  return {
    kind: 'observation-unavailable',
    scenarioId: observation.scenarioId,
    reason: observation.reason ?? 'observation unknown',
  };
}

const comparabilityKeys: ReadonlyArray<keyof RunReport['environment']> = [
  'os',
  'arch',
  'runtime',
  'cpuModel',
  'cpuCount',
  'memoryBytes',
  'resourceLimits',
  'datasetHash',
  'measurementHash',
];

function environmentReasons(baseline: RunReport, current: RunReport): string[] {
  const reasons: string[] = [];
  for (const key of comparabilityKeys) {
    if (canonicalize(baseline.environment[key]) !== canonicalize(current.environment[key])) reasons.push(`environment.${key}`);
  }
  if (canonicalize(baseline.environment.toolchains ?? {}) !== canonicalize(current.environment.toolchains ?? {})) {
    reasons.push('environment.toolchains');
  }
  if (canonicalize(baseline.observer) !== canonicalize(current.observer)) reasons.push('observer configuration');
  return reasons;
}

function standardError(samples: number[]): number {
  if (samples.length < 2) return Number.NaN;
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  const variance = samples.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (samples.length - 1);
  return Math.sqrt(variance / samples.length);
}

function comparePerformanceSeries(baseline: PerformanceSeries, current: PerformanceSeries): PerformanceComparison {
  const baseSummary = summarizeSeries(baseline);
  const currentSummary = summarizeSeries(current);
  const common = {
    scenarioId: baseline.scenarioId,
    ...(baseline.service !== undefined ? { service: baseline.service } : {}),
    metric: baseline.metric,
    baseline: baseSummary,
    current: currentSummary,
  };
  if (baseline.warmupSamples !== current.warmupSamples || baseline.unit !== current.unit) {
    return { ...common, status: 'incomparable-measurement', direction: 'unknown', meanDifference: null, differenceCi95: null };
  }
  if (baseline.samples.length < 2 || current.samples.length < 2) {
    return { ...common, status: 'insufficient-samples', direction: 'unknown', meanDifference: null, differenceCi95: null };
  }
  const meanDifference = currentSummary.mean - baseSummary.mean;
  const error = Math.sqrt(standardError(baseline.samples) ** 2 + standardError(current.samples) ** 2);
  const margin = 1.96 * error;
  const differenceCi95: [number, number] = [meanDifference - margin, meanDifference + margin];
  const changed = differenceCi95[0] > 0 || differenceCi95[1] < 0;
  return {
    ...common,
    status: changed ? 'changed' : 'uncertain',
    direction: changed ? (meanDifference > 0 ? 'increased' : 'decreased') : 'unknown',
    meanDifference,
    differenceCi95,
  };
}

export function compareReports(baseline: RunReport, current: RunReport): ComparisonResult {
  verifyRunReport(baseline);
  verifyRunReport(current);
  const baselineObservations = new Map(baseline.observations.map((item) => [observationKey(item), item]));
  const currentObservations = new Map(current.observations.map((item) => [observationKey(item), item]));
  const keys = [...new Set([...baselineObservations.keys(), ...currentObservations.keys()])].sort();
  const behaviorChanges: ComparisonResult['behavior']['changes'] = [];
  const behaviorReasons: string[] = [];
  const coverageGaps = [...baseline.coverageGaps, ...current.coverageGaps];
  let unknownBehavior = false;
  const auditedRules = new Map<string, NormalizationRule>();

  for (const key of keys) {
    const before = baselineObservations.get(key);
    const after = currentObservations.get(key);
    const scenarioId = before?.scenarioId ?? after?.scenarioId ?? 'unknown';
    if (!before || !after) {
      unknownBehavior = true;
      coverageGaps.push({ kind: 'scenario-not-run', scenarioId, reason: 'matching input is absent from one report' });
      continue;
    }
    if (before.state === 'unknown' || after.state === 'unknown') {
      unknownBehavior = true;
      if (before.state === 'unknown') coverageGaps.push(gapsForUnknown(before));
      if (after.state === 'unknown') coverageGaps.push(gapsForUnknown(after));
      continue;
    }
    const beforeScenario = baseline.scenarioSet.scenarios.find((item) => item.id === before.scenarioId);
    const afterScenario = current.scenarioSet.scenarios.find((item) => item.id === after.scenarioId);
    if (!beforeScenario || !afterScenario) {
      unknownBehavior = true;
      behaviorReasons.push(`scenario definition missing for ${before.scenarioId}`);
      continue;
    }
    for (const rule of [...beforeScenario.normalization, ...afterScenario.normalization]) {
      auditedRules.set(canonicalize(rule), rule);
    }
    if (sha256Canonical(beforeScenario.normalization) !== sha256Canonical(afterScenario.normalization)) {
      unknownBehavior = true;
      behaviorReasons.push(`normalization differs for ${before.scenarioId}`);
      continue;
    }
    const paths = diffValues(
      normalize(before.output, beforeScenario.normalization),
      normalize(after.output, afterScenario.normalization),
      '',
      beforeScenario.normalization,
    );
    paths.push(...diffValues(
      normalize(before.sideEffects ?? [], beforeScenario.normalization),
      normalize(after.sideEffects ?? [], afterScenario.normalization),
      '/sideEffects',
      beforeScenario.normalization,
    ));
    if (paths.length > 0) behaviorChanges.push({ scenarioId: before.scenarioId, inputHash: before.inputHash, paths });
  }

  const reasons = environmentReasons(baseline, current);
  const comparisons: PerformanceComparison[] = [];
  const percentChanges: ComparisonResult['performance']['percentChanges'] = [];
  if (reasons.length === 0) {
    const seriesKey = (item: PerformanceSeries): string => `${item.scenarioId}|${item.metric}|${item.service ?? ''}`;
    const baselineSeries = new Map(baseline.performance.map((item) => [seriesKey(item), item]));
    const currentSeries = new Map(current.performance.map((item) => [seriesKey(item), item]));
    const seriesKeys = [...new Set([...baselineSeries.keys(), ...currentSeries.keys()])].sort();
    for (const key of seriesKeys) {
      const before = baselineSeries.get(key);
      const after = currentSeries.get(key);
      if (!before || !after) {
        coverageGaps.push({
          kind: 'metric-unavailable',
          scenarioId: before?.scenarioId ?? after?.scenarioId ?? 'unknown',
          reason: 'matching performance series is absent from one report',
        });
        continue;
      }
      const comparison = comparePerformanceSeries(before, after);
      if (comparison.status === 'incomparable-measurement') {
        reasons.push(`measurement configuration differs for ${before.scenarioId}${before.service ? ` (${before.service})` : ''} ${before.metric}`);
      }
      comparisons.push(comparison);
      if (comparison.status === 'changed') {
        percentChanges.push({
          scenarioId: before.scenarioId,
          ...(before.service !== undefined ? { service: before.service } : {}),
          metric: before.metric,
          percent: comparison.baseline.mean === 0 ? null : (comparison.meanDifference! / comparison.baseline.mean) * 100,
          baselineMean: comparison.baseline.mean,
          currentMean: comparison.current.mean,
        });
      }
    }
  }

  const performanceStatus = reasons.length > 0
    ? 'incomparable'
    : comparisons.length === 0
      ? 'unknown'
      : comparisons.some((item) => item.status === 'changed')
      ? 'changed'
      : comparisons.some((item) => item.status === 'uncertain')
        ? 'uncertain'
        : comparisons.some((item) => item.status === 'insufficient-samples')
          ? 'insufficient-samples'
          : 'comparable';
  const behaviorStatus = behaviorChanges.length > 0
    ? 'changed'
    : unknownBehavior
      ? 'unknown'
      : behaviorReasons.length > 0
        ? 'incomparable'
        : 'unchanged';
  return {
    behavior: { status: behaviorStatus, changes: behaviorChanges, reasons: behaviorReasons },
    performance: { status: performanceStatus, reasons, comparisons, percentChanges },
    normalization: { auditedRules: [...auditedRules.values()] },
    coverageGaps,
  };
}
