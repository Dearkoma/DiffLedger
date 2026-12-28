import { profileEquals, validateProfile } from '../mapping/index.ts';
import { canonicalize, sha256Canonical, sha256Text } from '../report/canonical.ts';
import type {
  EventKind,
  FidelityEvent,
  FidelityReport,
  FidelityReportInput,
  MappingProfile,
  MappingRule,
  RoundTrip,
} from '../report/types.ts';

export type BindingEvidence = { input: string; output: string; profile: MappingProfile };

export type CoverageInput = { pointer: string; detected?: string[] };

export type ReversibleEvent = EventKind;

const EVENT_KINDS: readonly EventKind[] = ['preserved', 'removed', 'degraded', 'flattened', 'approximated', 'opaque', 'unknown'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
}

function assertHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${label} must be a SHA-256 hash`);
}

function assertStringArray(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new TypeError(`${label} must be an array of strings`);
}

function sealBody(input: Record<string, unknown>): { algorithm: 'sha256'; reportHash: string } {
  return { algorithm: 'sha256', reportHash: sha256Canonical(input) };
}

export function sealFidelityReport(input: FidelityReportInput): FidelityReport {
  validateFidelityReportShape({ ...input, integrity: { algorithm: 'sha256', reportHash: '0'.repeat(64) } });
  const body = structuredClone(input) as unknown as Record<string, unknown>;
  return { ...(body as unknown as FidelityReportInput), integrity: sealBody(body) };
}

export function validateFidelityReportShape(value: unknown): FidelityReport {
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
  assertStringArray(value.coverage.checked, 'fidelity report.coverage.checked');
  assertStringArray(value.coverage.unchecked, 'fidelity report.coverage.unchecked');
  if (!Array.isArray(value.events)) throw new TypeError('fidelity report.events must be an array');
  for (const [index, event] of value.events.entries()) {
    if (!isRecord(event)) throw new TypeError(`fidelity report.events[${index}] must be an object`);
    assertString(event.source, `fidelity report.events[${index}].source`);
    if (typeof event.kind !== 'string' || !EVENT_KINDS.includes(event.kind as EventKind)) {
      throw new TypeError(`fidelity report.events[${index}].kind is invalid`);
    }
    if (event.target !== undefined) assertString(event.target, `fidelity report.events[${index}].target`);
    if (event.detail !== undefined && typeof event.detail !== 'string') throw new TypeError(`fidelity report.events[${index}].detail must be a string`);
    if (event.step !== undefined) assertString(event.step, `fidelity report.events[${index}].step`);
  }
  if (!isRecord(value.roundTrip) || !['verified', 'unsupported', 'unverified'].includes(String(value.roundTrip.status))) {
    throw new TypeError('fidelity report.roundTrip.status is invalid');
  }
  if (value.roundTrip.detail !== undefined && typeof value.roundTrip.detail !== 'string') {
    throw new TypeError('fidelity report.roundTrip.detail must be a string');
  }
  validateProfile(value.profile);
  if (!isRecord(value.integrity) || value.integrity.algorithm !== 'sha256') throw new TypeError('fidelity report.integrity must use sha256');
  assertHash(value.integrity.reportHash, 'fidelity report.integrity.reportHash');
  return value as unknown as FidelityReport;
}

export function verifyFidelityReportHash(value: unknown): FidelityReport {
  const report = validateFidelityReportShape(value);
  const { integrity: _integrity, ...body } = report;
  if (sha256Canonical(body) !== report.integrity.reportHash) throw new TypeError('fidelity report hash mismatch');
  return report;
}

export function verifyFidelityReportBinding(value: unknown, evidence: BindingEvidence): FidelityReport {
  const report = verifyFidelityReportHash(value);
  const profile = validateProfile(evidence.profile);
  if (!profileEquals(report.profile, profile)) throw new TypeError('report profile does not match supplied mapping profile');
  if (sha256Text(evidence.input) !== report.input.sha256 || Buffer.byteLength(evidence.input) !== report.input.size) {
    throw new TypeError('fidelity report input binding mismatch');
  }
  if (sha256Text(evidence.output) !== report.output.sha256 || Buffer.byteLength(evidence.output) !== report.output.size) {
    throw new TypeError('fidelity report output binding mismatch');
  }
  return report;
}

export function planCoverage(entries: CoverageInput[], profile: MappingProfile, detailFor?: (rule: MappingRule, detected: string[]) => string | undefined): {
  coverage: { checked: string[]; unchecked: string[] };
  events: FidelityEvent[];
} {
  const checked: string[] = [];
  const unchecked: string[] = [];
  const events: FidelityEvent[] = [];
  for (const entry of [...entries].sort((left, right) => left.pointer.localeCompare(right.pointer))) {
    const rule = profile.rules.find((item) => item.source === entry.pointer);
    const detected = entry.detected ?? [];
    if (rule) {
      checked.push(entry.pointer);
      const baseDetail = detailFor ? detailFor(rule, detected) : rule.detail;
      events.push({
        source: entry.pointer,
        kind: rule.disposition,
        ...(rule.target !== undefined ? { target: rule.target } : {}),
        ...(baseDetail !== undefined ? { detail: baseDetail } : {}),
      });
    } else {
      unchecked.push(entry.pointer);
      const traitText = detected.length > 0 ? `; detected: ${detected.join(', ')}` : '';
      events.push({ source: entry.pointer, kind: 'unknown', detail: `not covered by mapping profile${traitText}` });
    }
  }
  return { coverage: { checked, unchecked }, events };
}

export function validateCoverageAndEvents(
  report: FidelityReport,
  coverage: { checked: string[]; unchecked: string[] },
  events: FidelityEvent[],
): void {
  if (canonicalize(report.coverage.checked) !== canonicalize(coverage.checked) || canonicalize(report.coverage.unchecked) !== canonicalize(coverage.unchecked)) {
    throw new TypeError('fidelity report coverage does not match source inventory and mapping profile');
  }
  const actual = report.events.map((event) => canonicalize(event)).sort();
  const expected = events.map((event) => canonicalize(event)).sort();
  if (canonicalize(actual) !== canonicalize(expected)) {
    throw new TypeError('fidelity report events do not match source inventory and mapping profile');
  }
}

export function assertRoundTripClaim(report: FidelityReport, profile: MappingProfile, computed: RoundTrip): void {
  const verifiable = profile.rules.some((rule) => rule.disposition === 'preserved' || rule.disposition === 'flattened');
  if (verifiable && report.roundTrip.status !== 'verified') {
    throw new TypeError('round-trip is unverified for verifiable preserved/flattened rules');
  }
  if (report.roundTrip.status === 'verified') {
    if (computed.status !== 'verified') throw new TypeError(`round-trip claim failed: ${computed.detail ?? 'unknown'}`);
  }
  if (report.roundTrip.status === 'unsupported' && verifiable) {
    throw new TypeError('round-trip cannot be unsupported when verifiable rules exist');
  }
}

export function combineDetail(ruleDetail: string | undefined, detected: string[]): string | undefined {
  const trait = detected.length > 0 ? `detected: ${detected.join(', ')}` : undefined;
  return [ruleDetail, trait].filter((item): item is string => item !== undefined).join('; ') || undefined;
}

export type FidelityChainStep = { step: string; report: FidelityReport };

export type FidelityChainReport = {
  schemaVersion: 2;
  reportId: string;
  createdAt: string;
  input: FidelityReport['input'];
  output: FidelityReport['output'];
  steps: Array<{
    step: string;
    converter: FidelityReport['converter'];
    profile: MappingProfile;
    input: FidelityReport['input'];
    output: FidelityReport['output'];
    roundTrip: RoundTrip;
  }>;
  coverage: { checked: string[]; unchecked: string[] };
  events: FidelityEvent[];
  roundTrip: RoundTrip;
  integrity: { algorithm: 'sha256'; reportHash: string };
};

export type ChainOptions = { reportId?: string; createdAt?: string };

export function buildChainedReport(steps: FidelityChainStep[], options: ChainOptions = {}): FidelityChainReport {
  if (steps.length === 0) throw new TypeError('at least one fidelity step is required');
  const names = new Set<string>();
  const events: FidelityEvent[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];
  for (const step of steps) {
    assertString(step.step, 'chain step name');
    if (names.has(step.step)) throw new TypeError(`duplicate chain step name: ${step.step}`);
    names.add(step.step);
    const report = verifyFidelityReportHash(step.report);
    for (const event of report.events) {
      events.push({ ...event, step: step.step });
    }
    checked.push(...report.coverage.checked);
    unchecked.push(...report.coverage.unchecked);
  }
  const statuses = steps.map((step) => step.report.roundTrip.status);
  const roundTrip: RoundTrip = statuses.every((status) => status === 'verified')
    ? { status: 'verified', detail: `all ${steps.length} steps verified` }
    : statuses.some((status) => status === 'unverified')
      ? { status: 'unverified', detail: 'at least one step has an unverified round-trip' }
      : { status: 'unsupported', detail: 'no step could be round-trip verified' };
  const first = steps[0]!.report;
  const last = steps.at(-1)!.report;
  const body: Omit<FidelityChainReport, 'integrity'> = {
    schemaVersion: 2,
    reportId: options.reportId ?? `chain-${Date.now()}`,
    createdAt: options.createdAt ?? new Date().toISOString(),
    input: first.input,
    output: last.output,
    steps: steps.map((step) => ({
      step: step.step,
      converter: step.report.converter,
      profile: step.report.profile,
      input: step.report.input,
      output: step.report.output,
      roundTrip: step.report.roundTrip,
    })),
    coverage: { checked, unchecked },
    events,
    roundTrip,
  };
  return { ...body, integrity: sealBody(body as unknown as Record<string, unknown>) };
}

export function verifyChainedReport(value: unknown): FidelityChainReport {
  if (!isRecord(value)) throw new TypeError('chain report must be an object');
  const allowedKeys = ['schemaVersion', 'reportId', 'createdAt', 'input', 'output', 'steps', 'coverage', 'events', 'roundTrip', 'integrity'];
  for (const key of Object.keys(value)) if (!allowedKeys.includes(key)) throw new TypeError(`chain report has unsupported field ${key}`);
  if (value.schemaVersion !== 2) throw new TypeError('chain report.schemaVersion must be 2');
  assertString(value.reportId, 'chain report.reportId');
  assertString(value.createdAt, 'chain report.createdAt');
  if (!isRecord(value.integrity) || value.integrity.algorithm !== 'sha256') throw new TypeError('chain report.integrity must use sha256');
  assertHash(value.integrity.reportHash, 'chain report.integrity.reportHash');
  const { integrity: _integrity, ...body } = value;
  if (sha256Canonical(body) !== value.integrity.reportHash) throw new TypeError('chain report hash mismatch');
  if (!Array.isArray(value.steps) || value.steps.length === 0) throw new TypeError('chain report.steps must be non-empty');
  const stepNames = new Set<string>();
  for (const [index, step] of value.steps.entries()) {
    if (!isRecord(step)) throw new TypeError(`chain report.steps[${index}] must be an object`);
    assertString(step.step, `chain report.steps[${index}].step`);
    if (stepNames.has(step.step)) throw new TypeError(`chain report has duplicate step ${step.step}`);
    stepNames.add(step.step);
    validateProfile(step.profile);
  }
  if (!Array.isArray(value.events)) throw new TypeError('chain report.events must be an array');
  for (const [index, event] of value.events.entries()) {
    if (!isRecord(event)) throw new TypeError(`chain report.events[${index}] must be an object`);
    assertString(event.source, `chain report.events[${index}].source`);
    assertString(event.step, `chain report.events[${index}].step`);
    if (!stepNames.has(event.step as string)) throw new TypeError(`chain report event references unknown step ${event.step}`);
    if (typeof event.kind !== 'string' || !EVENT_KINDS.includes(event.kind as EventKind)) throw new TypeError('chain report event kind is invalid');
  }
  if (!isRecord(value.coverage)) throw new TypeError('chain report.coverage is required');
  assertStringArray(value.coverage.checked, 'chain report.coverage.checked');
  assertStringArray(value.coverage.unchecked, 'chain report.coverage.unchecked');
  if (!isRecord(value.roundTrip) || !['verified', 'unsupported', 'unverified'].includes(String(value.roundTrip.status))) {
    throw new TypeError('chain report.roundTrip.status is invalid');
  }
  return value as unknown as FidelityChainReport;
}

export function renderFidelitySummary(report: FidelityReport | FidelityChainReport): string {
  const unknown = report.events.filter((event) => event.kind === 'unknown').length;
  const lines = [
    `Report: ${report.reportId}`,
    `Events: ${report.events.length}`,
    `Checked: ${report.coverage.checked.length}`,
    `Unchecked: ${report.coverage.unchecked.length}`,
    `Unknown: ${unknown}`,
    `Round-trip: ${report.roundTrip.status}`,
  ];
  if (report.roundTrip.detail) lines.push(`Round-trip detail: ${report.roundTrip.detail}`);
  if ('steps' in report) lines.push(`Steps: ${report.steps.length}`);
  return lines.join('\n');
}
