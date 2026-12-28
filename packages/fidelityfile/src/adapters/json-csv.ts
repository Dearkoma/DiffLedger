import {
  planCoverage,
  sealFidelityReport,
  validateCoverageAndEvents,
  verifyFidelityReportBinding,
} from '../core/index.ts';
import { csvCell, csvInventory } from '../csv/index.ts';
import { validateProfile } from '../mapping/index.ts';
import { canonicalize, sha256Text } from '../report/canonical.ts';
import type { FidelityReport, MappingProfile, MappingRule, RoundTrip } from '../report/types.ts';
import { getPointer, inventoryJson, inventoryRecords, type JsonInventory } from '../inventory/json.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
    if (comparable.length === 0) return { status: 'unsupported', detail: 'no preserved or flattened rules to verify' };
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
  const plan = planCoverage([...entries.values()].map((entry) => ({ pointer: entry.pointer })), profile);
  const report = sealFidelityReport({
    schemaVersion: 1,
    reportId: options.reportId ?? `json-csv-${Date.now()}`,
    createdAt: options.createdAt ?? new Date().toISOString(),
    converter: { name: 'impactdiff-reference-json-csv', version: '1' },
    profile,
    input: { sha256: sha256Text(inputText), size: Buffer.byteLength(inputText) },
    output: { sha256: sha256Text(output), size: Buffer.byteLength(output) },
    coverage: plan.coverage,
    events: plan.events,
    roundTrip: roundTripJsonCsv(inputText, output, profile),
  });
  return { output, report };
}

export type VerifyEvidence = { input: string; output: string; profile: MappingProfile };

export function verifyBinding(value: unknown, evidence: VerifyEvidence): FidelityReport {
  return verifyFidelityReportBinding(value, evidence);
}

export function verifyJsonToCsvReport(value: unknown, evidence: VerifyEvidence): FidelityReport {
  const report = verifyFidelityReportBinding(value, evidence);
  const profile = validateProfile(evidence.profile);
  const { entries } = parseSource(evidence.input, profile.sourceFormat);
  const { header } = csvInventory(evidence.output);
  const events = new Map<string, { source: string; kind: string; target?: string }>();
  for (const event of report.events) {
    if (events.has(event.source)) throw new TypeError(`duplicate fidelity event for ${event.source}`);
    events.set(event.source, event);
  }
  for (const pointer of [...entries.keys()].sort((left, right) => left.localeCompare(right))) {
    const rule = profile.rules.find((item) => item.source === pointer);
    const event = events.get(pointer);
    if (rule) {
      if (!event) throw new TypeError(`missing fidelity event for ${pointer}`);
      if (event.kind !== rule.disposition) throw new TypeError(`event kind mismatch for ${pointer}`);
      if ((event.target ?? null) !== (rule.target ?? null)) throw new TypeError(`event target mismatch for ${pointer}`);
    } else if (!event || (event.kind !== 'unknown' && event.kind !== 'opaque')) {
      throw new TypeError(`uncovered source path ${pointer} is not reported as unknown or opaque`);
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
  const plan = planCoverage([...entries.values()].map((entry) => ({ pointer: entry.pointer })), profile);
  validateCoverageAndEvents(report, plan.coverage, plan.events);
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
