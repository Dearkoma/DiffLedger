import { profileEquals, validateProfile } from '../mapping/index.ts';
import { sha256Canonical, sha256Text } from '../report/canonical.ts';
import type { FidelityReport, MappingProfile } from '../report/types.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
}

function assertHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${label} must be a SHA-256 hash`);
}

export type BindingEvidence = { input: string; output: string; profile: MappingProfile };

export function validateReportBinding(value: unknown, evidence: BindingEvidence): FidelityReport {
  if (!isRecord(value)) throw new TypeError('fidelity report must be an object');
  if (value.schemaVersion !== 1) throw new TypeError('fidelity report.schemaVersion must be 1');
  assertString(value.reportId, 'fidelity report.reportId');
  assertString(value.createdAt, 'fidelity report.createdAt');
  if (!isRecord(value.converter)) throw new TypeError('fidelity report.converter must be an object');
  assertString(value.converter.name, 'fidelity report.converter.name');
  assertString(value.converter.version, 'fidelity report.converter.version');
  if (!isRecord(value.input) || !isRecord(value.output)) throw new TypeError('fidelity report input and output are required');
  assertHash(value.input.sha256, 'fidelity report.input.sha256');
  assertHash(value.output.sha256, 'fidelity report.output.sha256');
  if (typeof value.input.size !== 'number' || value.input.size < 0) throw new TypeError('fidelity report.input.size must be non-negative');
  if (typeof value.output.size !== 'number' || value.output.size < 0) throw new TypeError('fidelity report.output.size must be non-negative');
  if (!isRecord(value.coverage) || !Array.isArray(value.coverage.checked) || !Array.isArray(value.coverage.unchecked)) {
    throw new TypeError('fidelity report.coverage must contain checked and unchecked arrays');
  }
  if (!Array.isArray(value.events)) throw new TypeError('fidelity report.events must be an array');
  if (!isRecord(value.roundTrip) || !['verified', 'unsupported', 'unverified'].includes(String(value.roundTrip.status))) {
    throw new TypeError('fidelity report.roundTrip.status is invalid');
  }
  if (!isRecord(value.integrity) || value.integrity.algorithm !== 'sha256') throw new TypeError('fidelity report.integrity must use sha256');
  assertHash(value.integrity.reportHash, 'fidelity report.integrity.reportHash');
  validateProfile(value.profile);
  const report = value as unknown as FidelityReport;
  const profile = validateProfile(evidence.profile);
  if (!profileEquals(report.profile, profile)) throw new TypeError('report profile does not match supplied mapping profile');
  const { integrity: _integrity, ...body } = report;
  if (sha256Canonical(body) !== report.integrity.reportHash) throw new TypeError('fidelity report hash mismatch');
  if (sha256Text(evidence.input) !== report.input.sha256 || Buffer.byteLength(evidence.input) !== report.input.size) {
    throw new TypeError('fidelity report input binding mismatch');
  }
  if (sha256Text(evidence.output) !== report.output.sha256 || Buffer.byteLength(evidence.output) !== report.output.size) {
    throw new TypeError('fidelity report output binding mismatch');
  }
  return report;
}
