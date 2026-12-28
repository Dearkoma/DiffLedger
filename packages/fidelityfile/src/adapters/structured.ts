import {
  assertRoundTripClaim,
  combineDetail,
  planCoverage,
  sealFidelityReport,
  validateCoverageAndEvents,
  verifyFidelityReportBinding,
} from '../core/index.ts';
import { validateProfile } from '../mapping/index.ts';
import { canonicalize, sha256Text } from '../report/canonical.ts';
import type { FidelityReport, FidelityEvent, MappingProfile, RoundTrip } from '../report/types.ts';

export type StructuredFormat = 'vcard' | 'icalendar';

type Property = { name: string; params: string[]; value: string };

function parseProperties(text: string): Property[] {
  const unfolded = text.replace(/\r?\n[ \t]/g, '');
  const properties: Property[] = [];
  for (const rawLine of unfolded.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || /^BEGIN:/i.test(line) || /^END:/i.test(line)) continue;
    const colon = line.indexOf(':');
    if (colon <= 0) throw new TypeError(`invalid structured line: ${line}`);
    const head = line.slice(0, colon);
    const value = line.slice(colon + 1);
    const [name, ...params] = head.split(';');
    if (!name) throw new TypeError(`missing property name in line: ${line}`);
    properties.push({ name: name.toUpperCase(), params: params.map((item) => item.toUpperCase()), value });
  }
  if (properties.length === 0) throw new TypeError('structured input has no properties');
  return properties;
}

function inventory(properties: Property[]): Map<string, { values: string[]; kinds: string[] }> {
  const result = new Map<string, { values: string[]; kinds: string[] }>();
  for (const property of properties) {
    const pointer = `/${property.name}`;
    const entry = result.get(pointer) ?? { values: [], kinds: [] };
    entry.values.push(property.value);
    const kinds = new Set(entry.kinds);
    if (entry.values.length > 1) kinds.add('repeated');
    if (property.name.startsWith('X-')) kinds.add('extension');
    if (property.name === 'PHOTO' || property.name === 'ATTACH') kinds.add('attachment');
    if (property.name === 'TZ' || property.params.some((param) => param.startsWith('TZID='))) kinds.add('timezone');
    if (kinds.size === 0) kinds.add('value');
    entry.kinds = [...kinds].sort();
    result.set(pointer, entry);
  }
  return result;
}

function valuesOf(entries: Map<string, { values: string[] }>, name: string): string[] {
  return entries.get(`/${name}`)?.values ?? [];
}

export type StructuredBuildOptions = { reportId?: string; createdAt?: string };

export function buildStructuredReport(
  sourceText: string,
  profileInput: MappingProfile,
  options: StructuredBuildOptions = {},
): { output: string; report: FidelityReport } {
  const profile = validateProfile(profileInput);
  if (profile.sourceFormat !== 'vcard' && profile.sourceFormat !== 'icalendar') {
    throw new TypeError('structured adapter requires vcard or icalendar sourceFormat');
  }
  if (profile.targetFormat !== 'json') throw new TypeError('structured adapter requires json targetFormat');
  const properties = parseProperties(sourceText);
  const entries = inventory(properties);
  const output: Record<string, unknown> = {};
  for (const rule of profile.rules) {
    if (rule.target === undefined) continue;
    if (rule.disposition === 'removed') throw new TypeError(`removed rule ${rule.source} cannot have a target`);
    const values = valuesOf(entries, rule.source.slice(1));
    output[rule.target] = values.length <= 1 ? values[0] ?? null : values;
  }
  const outputText = `${JSON.stringify(output, null, 2)}\n`;
  const plan = planCoverage(
    [...entries.entries()].map(([pointer, entry]) => ({ pointer, detected: entry.kinds })),
    profile,
    (rule, detected) => combineDetail(rule.detail, detected),
  );
  const report = sealFidelityReport({
    schemaVersion: 1,
    reportId: options.reportId ?? `${profile.sourceFormat}-${Date.now()}`,
    createdAt: options.createdAt ?? new Date().toISOString(),
    converter: { name: `diffledger-reference-${profile.sourceFormat}`, version: '1' },
    profile,
    input: { sha256: sha256Text(sourceText), size: Buffer.byteLength(sourceText) },
    output: { sha256: sha256Text(outputText), size: Buffer.byteLength(outputText) },
    coverage: plan.coverage,
    events: plan.events,
    roundTrip: roundTripStructured(entries, outputText, profile),
  });
  return { output: outputText, report };
}

function roundTripStructured(entries: Map<string, { values: string[] }>, outputText: string, profile: MappingProfile): RoundTrip {
  try {
    const output = JSON.parse(outputText) as Record<string, unknown>;
    const comparable = profile.rules.filter((rule) => rule.disposition === 'preserved' || rule.disposition === 'flattened');
    if (comparable.length === 0) return { status: 'unsupported', detail: 'no preserved or flattened rules to verify' };
    for (const rule of comparable) {
      if (rule.target === undefined) return { status: 'unverified', detail: `${rule.source} has no target for reverse mapping` };
      if (!Object.hasOwn(output, rule.target)) return { status: 'unverified', detail: `${rule.source} target ${rule.target} is missing from output` };
      const actual = output[rule.target];
      const reconstructed = Array.isArray(actual) ? actual.map(String) : actual === null || actual === undefined ? [] : [String(actual)];
      const expected = entries.get(rule.source)?.values ?? [];
      if (canonicalize(expected) !== canonicalize(reconstructed)) {
        return { status: 'unverified', detail: `reverse mapping differs at ${rule.source}` };
      }
    }
    return { status: 'verified', detail: 'preserved and flattened values match after reverse mapping' };
  } catch (error) {
    return { status: 'unverified', detail: error instanceof Error ? error.message : String(error) };
  }
}

export type StructuredEvidence = { input: string; output: string; profile: MappingProfile };

export function verifyStructuredReport(value: unknown, evidence: StructuredEvidence): FidelityReport {
  const report = verifyFidelityReportBinding(value, evidence);
  const profile = validateProfile(evidence.profile);
  const entries = inventory(parseProperties(evidence.input));
  let output: Record<string, unknown>;
  try {
    const parsed = JSON.parse(evidence.output) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError('target JSON must be an object');
    output = parsed as Record<string, unknown>;
  } catch (error) {
    throw new TypeError(`invalid target JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const events = new Map<string, FidelityEvent>();
  for (const event of report.events) {
    if (events.has(event.source)) throw new TypeError(`duplicate event for ${event.source}`);
    events.set(event.source, event);
  }
  for (const pointer of entries.keys()) {
    const rule = profile.rules.find((item) => item.source === pointer);
    const event = events.get(pointer);
    if (!rule && (!event || (event.kind !== 'unknown' && event.kind !== 'opaque'))) {
      throw new TypeError(`uncovered source property ${pointer} is not reported as unknown or opaque`);
    }
    if (rule && !event) throw new TypeError(`missing fidelity event for ${pointer}`);
  }
  const plan = planCoverage(
    [...entries.entries()].map(([pointer, entry]) => ({ pointer, detected: entry.kinds })),
    profile,
    (rule, detected) => combineDetail(rule.detail, detected),
  );
  for (const rule of profile.rules) {
    if (rule.target !== undefined && rule.disposition !== 'removed' && !Object.hasOwn(output, rule.target)) {
      throw new TypeError(`target field ${rule.target} is missing from output`);
    }
  }
  for (const key of Object.keys(output)) {
    if (!profile.rules.some((rule) => rule.target === key)) throw new TypeError(`output field ${key} is not declared by the mapping profile`);
  }
  validateCoverageAndEvents(report, plan.coverage, plan.events);
  const computed = roundTripStructured(entries, evidence.output, profile);
  assertRoundTripClaim(report, profile, computed);
  return report;
}
