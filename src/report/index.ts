import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { sha256Canonical } from './canonical.ts';
import { scenarioIdentity, validateScenarioSet } from '../scenario/index.ts';
import { validateObservationEvent } from '../observe/index.ts';
import { assertAllowedKeys, assertRecord, requiredString } from './validation.ts';
import type { RunReport, RunReportInput } from './types.ts';

export * from './canonical.ts';
export * from './types.ts';

const metrics = new Set(['latencyMs', 'throughputPerSecond', 'cpuPct', 'memoryBytes', 'diskBytes', 'networkBytes']);

function validateReport(value: unknown, sealed: boolean): RunReport {
  assertRecord(value, 'run report');
  for (const field of ['schemaVersion', 'reportId', 'createdAt', 'code', 'scenarioSet', 'environment', 'observations', 'performance', 'observer', 'coverageGaps', 'integrity']) {
    if (!Object.hasOwn(value, field)) throw new TypeError(`run report missing required field ${field}`);
  }
  if (value.schemaVersion !== 1 && value.schemaVersion !== 2) throw new TypeError('unsupported run report schema');
  const report = value as unknown as RunReport;
  requiredString(value, 'reportId', 'run report');
  requiredString(value, 'createdAt', 'run report');
  assertRecord(value.code, 'run report.code');
  requiredString(value.code, 'revision', 'run report.code');
  requiredString(value.code, 'dependenciesHash', 'run report.code');
  if (typeof value.code.dirty !== 'boolean') throw new TypeError('run report.code.dirty must be boolean');
  assertRecord(value.scenarioSet, 'run report.scenarioSet');
  requiredString(value.scenarioSet, 'hash', 'run report.scenarioSet');
  const { hash: _hash, ...scenarioValue } = value.scenarioSet;
  if (validateScenarioSet(scenarioValue).hash !== value.scenarioSet.hash) throw new TypeError('scenarioSet.hash mismatch');
  assertRecord(value.environment, 'run report.environment');
  for (const key of ['os', 'arch', 'runtime', 'cpuModel', 'cpuCount', 'memoryBytes', 'resourceLimits', 'datasetHash', 'measurementHash']) {
    if (!Object.hasOwn(value.environment, key)) throw new TypeError(`environment missing ${key}`);
  }
  if (value.environment.toolchains !== undefined) {
    assertRecord(value.environment.toolchains, 'run report.environment.toolchains');
    for (const [name, version] of Object.entries(value.environment.toolchains)) {
      if (typeof version !== 'string' || version.length === 0) throw new TypeError(`environment.toolchains.${name} must be a non-empty string`);
    }
  }
  if (!Array.isArray(value.observations)) throw new TypeError('observations must be an array');
  const scenarios = new Map(report.scenarioSet.scenarios.map((scenario) => [scenario.id, scenario]));
  for (const observation of report.observations) {
    const scenario = scenarios.get(observation.scenarioId);
    if (!scenario) throw new TypeError(`unknown scenario ${observation.scenarioId}`);
    if (scenarioIdentity(scenario).inputHash !== observation.inputHash) throw new TypeError(`inputHash mismatch for ${observation.scenarioId}`);
    if (observation.state === 'unknown' && !observation.reason) throw new TypeError('unknown observation requires reason');
    if (observation.state === 'observed' && !Object.hasOwn(observation, 'output')) throw new TypeError('observed output is required');
    if (observation.sideEffects !== undefined) {
      if (!Array.isArray(observation.sideEffects)) throw new TypeError('observation sideEffects must be an array');
      for (const event of observation.sideEffects) validateObservationEvent(event);
    }
  }
  if (!Array.isArray(report.performance)) throw new TypeError('performance must be an array');
  for (const series of report.performance) {
    if (!scenarios.has(series.scenarioId)) throw new TypeError(`unknown performance scenario ${series.scenarioId}`);
    if (!metrics.has(series.metric)) throw new TypeError(`unsupported metric ${series.metric}`);
    if (!Array.isArray(series.samples) || series.samples.length === 0 || series.samples.some((sample) => !Number.isFinite(sample))) {
      throw new TypeError('performance samples must be finite and non-empty');
    }
    if (series.service !== undefined && (typeof series.service !== 'string' || series.service.length === 0)) {
      throw new TypeError('performance service must be a non-empty string');
    }
  }
  if (!Array.isArray(report.coverageGaps)) throw new TypeError('coverageGaps must be an array');
  if (value.hardwareLink !== undefined) {
    assertRecord(value.hardwareLink, 'run report.hardwareLink');
    assertAllowedKeys(value.hardwareLink, ['callId', 'recordPath', 'projectHash'], 'run report.hardwareLink');
    requiredString(value.hardwareLink, 'callId', 'run report.hardwareLink');
    requiredString(value.hardwareLink, 'recordPath', 'run report.hardwareLink');
    requiredString(value.hardwareLink, 'projectHash', 'run report.hardwareLink');
  }
  if (value.correction !== undefined) {
    if (value.schemaVersion !== 2) throw new TypeError('run report.correction requires schemaVersion 2');
    assertRecord(value.correction, 'run report.correction');
    assertAllowedKeys(value.correction, ['correctsReportId', 'correctsReportHash', 'reason'], 'run report.correction');
    requiredString(value.correction, 'correctsReportId', 'run report.correction');
    const correctsReportHash = requiredString(value.correction, 'correctsReportHash', 'run report.correction');
    if (!/^[a-f0-9]{64}$/.test(correctsReportHash)) throw new TypeError('run report.correction.correctsReportHash must be a SHA-256 hash');
    if (value.correction.reason !== undefined && (typeof value.correction.reason !== 'string' || value.correction.reason.length === 0)) {
      throw new TypeError('run report.correction.reason must be a non-empty string');
    }
  } else if (value.schemaVersion === 2) {
    throw new TypeError('run report schemaVersion 2 requires correction');
  }
  assertRecord(value.integrity, 'run report.integrity');
  assertRecord(value.integrity.evidence, 'run report.integrity.evidence');
  for (const hash of Object.values(value.integrity.evidence)) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new TypeError('invalid evidence hash');
  }
  if (sealed) {
    requiredString(value.integrity, 'reportHash', 'run report.integrity');
    if (value.integrity.algorithm !== 'sha256') throw new TypeError('unsupported report hash algorithm');
  }
  return report;
}

export function sealRunReport(input: RunReportInput): RunReport {
  validateReport(input, false);
  const report = structuredClone(input) as RunReport;
  report.integrity.algorithm = 'sha256';
  report.integrity.reportHash = '';
  const { integrity: _integrity, ...body } = report;
  report.integrity.reportHash = sha256Canonical(body);
  return report;
}

export function sealCorrectionReport(input: RunReportInput, previousValue: unknown, reason?: string): RunReport {
  const previous = verifyRunReport(previousValue);
  if (input.correction !== undefined) throw new TypeError('corrected report input must not already contain a correction relation');
  if (input.reportId === previous.reportId) throw new TypeError('correction report must use a new reportId');
  if (reason !== undefined && (typeof reason !== 'string' || reason.trim().length === 0)) {
    throw new TypeError('correction reason must be a non-empty string');
  }
  const body = structuredClone(input);
  return sealRunReport({
    ...body,
    schemaVersion: 2,
    correction: {
      correctsReportId: previous.reportId,
      correctsReportHash: previous.integrity.reportHash,
      ...(reason !== undefined ? { reason } : {}),
    },
  });
}

export function verifyCorrectionReport(value: unknown, previousValue: unknown): RunReport {
  const report = verifyRunReport(value);
  const previous = verifyRunReport(previousValue);
  if (report.correction === undefined) throw new TypeError('run report is not a correction report');
  if (report.correction.correctsReportId !== previous.reportId || report.correction.correctsReportHash !== previous.integrity.reportHash) {
    throw new TypeError('run report correction does not reference the supplied previous report');
  }
  return report;
}

export function writeRunReportOnce(outPath: string, report: RunReport): void {
  if (typeof outPath !== 'string' || outPath.length === 0) throw new TypeError('report output path is required');
  const verified = verifyRunReport(report);
  if (existsSync(outPath)) throw new TypeError(`refusing to overwrite existing report: ${outPath}`);
  mkdirSync(dirname(outPath), { recursive: true });
  try {
    writeFileSync(outPath, `${JSON.stringify(verified, null, 2)}\n`, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new TypeError(`refusing to overwrite existing report: ${outPath}`);
    }
    throw error;
  }
}

export function verifyRunReport(value: unknown, evidenceContents?: Record<string, string | Uint8Array>): RunReport {
  const report = validateReport(value, true);
  const { integrity: _integrity, ...body } = report;
  if (!equalHash(report.integrity.reportHash, sha256Canonical(body))) throw new TypeError('reportHash mismatch');
  if (evidenceContents) {
    for (const [path, expected] of Object.entries(report.integrity.evidence)) {
      const content = evidenceContents[path];
      if (content === undefined || hashEvidence(content) !== expected) throw new TypeError(`evidence mismatch: ${path}`);
    }
  }
  return report;
}

export function parseRunReport(text: string, evidenceContents?: Record<string, string | Uint8Array>): RunReport {
  try {
    return verifyRunReport(JSON.parse(text), evidenceContents);
  } catch (error) {
    if (error instanceof SyntaxError) throw new TypeError(`invalid report JSON: ${error.message}`);
    throw error;
  }
}

export function hashEvidence(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

function equalHash(left: string, right: string): boolean {
  if (!/^[a-f0-9]{64}$/.test(left) || !/^[a-f0-9]{64}$/.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
