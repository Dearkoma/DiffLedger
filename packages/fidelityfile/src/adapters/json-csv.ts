import { csvCell, csvInventory } from '../csv/index.ts';
import { profileEquals, validateProfile } from '../mapping/index.ts';
import { canonicalize, sha256Canonical, sha256Text } from '../report/canonical.ts';
import type { FidelityEvent, FidelityReport, FidelityReportInput, MappingProfile, MappingRule, RoundTrip } from '../report/types.ts';
import { getPointer, inventoryJson, inventoryRecords, type JsonInventory } from '../inventory/json.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function seal(input: FidelityReportInput): FidelityReport {
  return {
    ...structuredClone(input),
    integrity: { algorithm: 'sha256', reportHash: sha256Canonical(input) },
  };
}

function encodeCell(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

function parseSource(inputText: string, sourceFormat: string): JsonInventory {
  if (sourceFormat === 'json') return inventoryJson(inputText);
  if (sourceFormat === 'jsonl') {
    const records: Record<string, unknown>[] = [];
    for (const [index, line] of inputText.split(/\r?\n/).entries()) {
      if (line.trim() === '') continue;
      const value = JSON.parse(line) as unknown;
      if (!isRecord(value)) throw new TypeError(`JSONL line ${index + 1} must be an object`);
      records.push(value);
    }
    if (records.length === 0) throw new TypeError('JSONL input has no records');
    return inventoryRecords(records);
  }
  throw new TypeError(`unsupported source format for CSV conversion: ${sourceFormat}`);
}

function setPointer(target: Record<string, unknown>, pointer: string, value: unknown): void {
  const parts = pointer.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
  let current = target;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(current[part])) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  current[parts.at(-1)!] = value;
}

function decodeCell(cell: string, rule: MappingRule): unknown {
  if (rule.valueType === undefined) throw new TypeError(`rule ${rule.source} needs valueType for round-trip verification`);
  if (rule.valueType === 'string') return cell;
  if (rule.valueType === 'boolean') {
    if (cell !== 'true' && cell !== 'false') throw new TypeError(`boolean cell for ${rule.source} is invalid`);
    return cell === 'true';
  }
  if (rule.valueType === 'number') {
    if (cell.trim() === '') return null;
    const number = Number(cell);
    if (!Number.isFinite(number)) throw new TypeError(`number cell for ${rule.source} is invalid`);
    return number;
  }
  return JSON.parse(cell) as unknown;
}

function roundTripJsonCsv(inputText: string, output: string, profile: MappingProfile): RoundTrip {
  try {
    const { records } = parseSource(inputText, profile.sourceFormat);
    const { header, rows } = csvInventory(output);
    if (rows.length !== records.length) return { status: 'unverified', detail: 'CSV row count differs from source records' };
    const targetRules = profile.rules.filter((rule) => rule.target !== undefined);
    const indexes = targetRules.map((rule) => header.indexOf(rule.target!));
    if (indexes.some((index) => index < 0)) return { status: 'unverified', detail: 'target column missing from CSV' };
    const comparable = targetRules.filter((rule) => rule.disposition === 'preserved' || rule.disposition === 'flattened');
    if (comparable.some((rule) => rule.valueType === undefined)) {
      return { status: 'unverified', detail: 'valueType missing for a comparable rule' };
    }
    for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
      const reconstructed: Record<string, unknown> = {};
      for (const rule of comparable) {
        const index = header.indexOf(rule.target!);
        setPointer(reconstructed, rule.source, decodeCell(rows[rowIndex]![index]!, rule));
      }
      for (const rule of comparable) {
        const sourceValue = getPointer(records[rowIndex]!, rule.source);
        const roundValue = getPointer(reconstructed, rule.source);
        if (canonicalize(sourceValue) !== canonicalize(roundValue)) {
          return { status: 'unverified', detail: `round-trip differs at ${rule.source} record ${rowIndex}` };
        }
      }
    }
    return { status: 'verified', detail: 'preserved and flattened values match after round-trip' };
  } catch (error) {
    return { status: 'unverified', detail: error instanceof Error ? error.message : String(error) };
  }
}

export type BuildOptions = { reportId?: string; createdAt?: string };

export function buildJsonToCsvReport(inputText: string, profileInput: MappingProfile, options: BuildOptions = {}): {
  output: string;
  report: FidelityReport;
} {
  const profile = validateProfile(profileInput);
  if ((profile.sourceFormat !== 'json' && profile.sourceFormat !== 'jsonl') || profile.targetFormat !== 'csv') {
    throw new TypeError('this adapter requires sourceFormat=json or jsonl and targetFormat=csv');
  }
  for (const rule of profile.rules) {
    if (rule.target !== undefined && rule.disposition === 'removed') throw new TypeError(`removed rule ${rule.source} cannot have a target column`);
    if (rule.target === undefined && rule.disposition !== 'removed' && rule.disposition !== 'opaque' && rule.disposition !== 'unknown') {
      throw new TypeError(`rule ${rule.source} with disposition ${rule.disposition} requires a target`);
    }
  }
  const { records, entries } = parseSource(inputText, profile.sourceFormat);
  const targetRules = profile.rules.filter((rule) => rule.target !== undefined);
  const header = targetRules.map((rule) => rule.target!);
  const lines = [header.map(csvCell).join(',')];
  for (const record of records) {
    lines.push(targetRules.map((rule) => csvCell(encodeCell(getPointer(record, rule.source)))).join(','));
  }
  const output = `${lines.join('\n')}\n`;
  const events: FidelityEvent[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];
  for (const entry of [...entries.values()].sort((left, right) => left.pointer.localeCompare(right.pointer))) {
    const rule = profile.rules.find((item) => item.source === entry.pointer);
    if (rule) {
      checked.push(entry.pointer);
      events.push({
        source: entry.pointer,
        kind: rule.disposition,
        ...(rule.target !== undefined ? { target: rule.target } : {}),
        ...(rule.detail !== undefined ? { detail: rule.detail } : {}),
      });
    } else {
      unchecked.push(entry.pointer);
      events.push({ source: entry.pointer, kind: 'unknown', detail: 'not covered by mapping profile' });
    }
  }
  const report = seal({
    schemaVersion: 1,
    reportId: options.reportId ?? `json-csv-${Date.now()}`,
    createdAt: options.createdAt ?? new Date().toISOString(),
    converter: { name: 'impactdiff-reference-json-csv', version: '1' },
    profile,
    input: { sha256: sha256Text(inputText), size: Buffer.byteLength(inputText) },
    output: { sha256: sha256Text(output), size: Buffer.byteLength(output) },
    coverage: { checked, unchecked },
    events,
    roundTrip: roundTripJsonCsv(inputText, output, profile),
  });
  return { output, report };
}

export type VerifyEvidence = { input: string; output: string; profile: MappingProfile };

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
}

function assertHash(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new TypeError(`${label} must be a SHA-256 hash`);
}

function validateReportShape(value: unknown): asserts value is FidelityReport {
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
}

export function verifyBinding(value: unknown, evidence: VerifyEvidence): FidelityReport {
  validateReportShape(value);
  const report = value;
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

export function verifyJsonToCsvReport(value: unknown, evidence: VerifyEvidence): FidelityReport {
  const report = verifyBinding(value, evidence);
  const profile = validateProfile(evidence.profile);
  const { entries } = parseSource(evidence.input, profile.sourceFormat);
  const { header } = csvInventory(evidence.output);
  const events = new Map<string, FidelityEvent>();
  for (const event of report.events) {
    if (!isRecord(event)) throw new TypeError('fidelity event must be an object');
    assertString(event.source, 'fidelity event.source');
    if (typeof event.kind !== 'string') throw new TypeError('fidelity event.kind must be a string');
    if (events.has(event.source)) throw new TypeError(`duplicate fidelity event for ${event.source}`);
    events.set(event.source, event as FidelityEvent);
  }
  const checked: string[] = [];
  const unchecked: string[] = [];
  for (const pointer of [...entries.keys()].sort((left, right) => left.localeCompare(right))) {
    const rule = profile.rules.find((item) => item.source === pointer);
    const event = events.get(pointer);
    if (rule) {
      checked.push(pointer);
      if (!event) throw new TypeError(`missing fidelity event for ${pointer}`);
      if (event.kind !== rule.disposition) throw new TypeError(`event kind mismatch for ${pointer}`);
      if ((event.target ?? null) !== (rule.target ?? null)) throw new TypeError(`event target mismatch for ${pointer}`);
    } else {
      unchecked.push(pointer);
      if (!event || (event.kind !== 'unknown' && event.kind !== 'opaque')) {
        throw new TypeError(`uncovered source path ${pointer} is not reported as unknown or opaque`);
      }
    }
  }
  for (const source of events.keys()) {
    if (!entries.has(source)) throw new TypeError(`fidelity event references unknown source path ${source}`);
  }
  for (const rule of profile.rules) {
    if (rule.target !== undefined && rule.disposition !== 'removed' && !header.includes(rule.target)) {
      throw new TypeError(`target column ${rule.target} is missing from CSV`);
    }
  }
  for (const column of header) {
    if (!profile.rules.some((rule) => rule.target === column && rule.disposition !== 'removed')) {
      throw new TypeError(`CSV column ${column} is not declared by the mapping profile`);
    }
  }
  if (canonicalize(report.coverage.checked) !== canonicalize(checked) || canonicalize(report.coverage.unchecked) !== canonicalize(unchecked)) {
    throw new TypeError('fidelity report coverage does not match mapping coverage');
  }
  if (report.roundTrip.status === 'verified') {
    const roundTrip = roundTripJsonCsv(evidence.input, evidence.output, profile);
    if (roundTrip.status !== 'verified') throw new TypeError(`round-trip claim failed: ${roundTrip.detail ?? 'unknown'}`);
  }
  return report;
}

export function buildJsonlToCsvReport(inputText: string, profileInput: MappingProfile, options: BuildOptions = {}): {
  output: string;
  report: FidelityReport;
} {
  const profile = validateProfile(profileInput);
  if (profile.sourceFormat !== 'jsonl') throw new TypeError('this adapter requires sourceFormat=jsonl');
  return buildJsonToCsvReport(inputText, profile, options);
}

export function parseFidelityReport(text: string, evidence: VerifyEvidence): FidelityReport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new TypeError(`invalid fidelity report JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return verifyJsonToCsvReport(value, evidence);
}
