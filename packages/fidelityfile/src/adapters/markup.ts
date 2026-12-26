import { profileEquals, validateProfile } from '../mapping/index.ts';
import { canonicalize, sha256Canonical, sha256Text } from '../report/canonical.ts';
import type { FidelityEvent, FidelityReport, FidelityReportInput, MappingProfile } from '../report/types.ts';
import { validateReportBinding } from './binding.ts';

type Entry = { values: string[]; kinds: string[] };

function add(result: Map<string, Entry>, name: string, value: string, kind: string): void {
  const pointer = `/${name}`;
  const entry = result.get(pointer) ?? { values: [], kinds: [] };
  entry.values.push(value);
  if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
  result.set(pointer, entry);
}

export function parseMarkup(text: string, format: 'markdown' | 'html'): Map<string, Entry> {
  const result = new Map<string, Entry>();
  if (format === 'markdown') {
    for (const match of text.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)) add(result, 'links', match[2]!, 'link');
    for (const match of text.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)) add(result, 'images', match[2]!, 'image');
    for (const match of text.matchAll(/^(#{1,6})\s+(.+)$/gm)) add(result, 'headings', `${match[1]!.length}:${match[2]!.trim()}`, 'structure');
    for (const match of text.matchAll(/(\*\*[^*]+\*\*|\*[^*]+\*|_[^_]+_)/g)) add(result, 'styles', match[0]!, 'style');
    for (const match of text.matchAll(/^\|.+\|$/gm)) add(result, 'tables', match[0]!, 'unsupported-table');
    for (const match of text.matchAll(/<[^>]+>/g)) add(result, 'raw-html', match[0]!, 'opaque');
  } else {
    for (const match of text.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) add(result, 'links', match[1]!, 'link');
    for (const match of text.matchAll(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi)) add(result, 'images', match[1]!, 'image');
    for (const match of text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) add(result, 'headings', `${match[1]}:${match[2]!.replace(/<[^>]+>/g, '').trim()}`, 'structure');
    for (const match of text.matchAll(/\bstyle=["']([^"']*)["']/gi)) add(result, 'styles', match[1]!, 'style');
    for (const match of text.matchAll(/<table\b/gi)) add(result, 'tables', '<table>', 'unsupported-table');
    for (const match of text.matchAll(/<(video|audio|iframe)\b/gi)) add(result, 'media', match[1]!.toLowerCase(), 'unsupported-media');
  }
  if (result.size === 0) throw new TypeError(`${format} input has no recognizable content`);
  return result;
}

function seal(input: FidelityReportInput): FidelityReport {
  return { ...structuredClone(input), integrity: { algorithm: 'sha256', reportHash: sha256Canonical(input) } };
}

export function buildMarkupReport(
  sourceText: string,
  profileInput: MappingProfile,
  options: { reportId?: string; createdAt?: string } = {},
): { output: string; report: FidelityReport } {
  const profile = validateProfile(profileInput);
  if (profile.sourceFormat !== 'markdown' && profile.sourceFormat !== 'html') throw new TypeError('markup adapter requires markdown or html sourceFormat');
  if (profile.targetFormat !== 'json') throw new TypeError('markup adapter requires json targetFormat');
  const entries = parseMarkup(sourceText, profile.sourceFormat);
  const output: Record<string, unknown> = {};
  for (const rule of profile.rules) {
    if (rule.target === undefined) continue;
    if (rule.disposition === 'removed') throw new TypeError(`removed rule ${rule.source} cannot have a target`);
    const values = entries.get(rule.source)?.values ?? [];
    output[rule.target] = values.length <= 1 ? values[0] ?? null : values;
  }
  const outputText = `${JSON.stringify(output, null, 2)}\n`;
  const events: FidelityEvent[] = [];
  const checked: string[] = [];
  const unchecked: string[] = [];
  for (const pointer of [...entries.keys()].sort()) {
    const rule = profile.rules.find((item) => item.source === pointer);
    if (rule) {
      checked.push(pointer);
      events.push({ source: pointer, kind: rule.disposition, ...(rule.target !== undefined ? { target: rule.target } : {}), ...(rule.detail !== undefined ? { detail: rule.detail } : {}) });
    } else {
      unchecked.push(pointer);
      events.push({ source: pointer, kind: 'unknown', detail: 'not covered by mapping profile' });
    }
  }
  const report = seal({
    schemaVersion: 1,
    reportId: options.reportId ?? `${profile.sourceFormat}-${Date.now()}`,
    createdAt: options.createdAt ?? new Date().toISOString(),
    converter: { name: `impactdiff-reference-${profile.sourceFormat}`, version: '1' },
    profile,
    input: { sha256: sha256Text(sourceText), size: Buffer.byteLength(sourceText) },
    output: { sha256: sha256Text(outputText), size: Buffer.byteLength(outputText) },
    coverage: { checked, unchecked },
    events,
    roundTrip: roundTripMarkup(entries, outputText, profile),
  });
  return { output: outputText, report };
}

function roundTripMarkup(entries: Map<string, Entry>, outputText: string, profile: MappingProfile): FidelityReport['roundTrip'] {
  try {
    const output = JSON.parse(outputText) as Record<string, unknown>;
    const comparable = profile.rules.filter((rule) => rule.disposition === 'preserved' || rule.disposition === 'flattened');
    if (comparable.length === 0) return { status: 'unsupported', detail: 'no preserved or flattened rules to verify' };
    for (const rule of comparable) {
      if (rule.target === undefined) return { status: 'unverified', detail: `${rule.source} has no target` };
      const expected = entries.get(rule.source)?.values ?? [];
      const actual = output[rule.target];
      const reconstructed = Array.isArray(actual) ? actual.map(String) : actual === null || actual === undefined ? [] : [String(actual)];
      if (canonicalize(expected) !== canonicalize(reconstructed)) return { status: 'unverified', detail: `round-trip differs at ${rule.source}` };
    }
    return { status: 'verified', detail: 'preserved and flattened markup properties match in target JSON' };
  } catch (error) {
    return { status: 'unverified', detail: error instanceof Error ? error.message : String(error) };
  }
}

export function verifyMarkupReport(value: unknown, evidence: { input: string; output: string; profile: MappingProfile }): FidelityReport {
  const report = validateReportBinding(value, evidence);
  const profile = validateProfile(evidence.profile);
  if (!profileEquals(report.profile, profile)) throw new TypeError('report profile does not match supplied profile');
  const entries = parseMarkup(evidence.input, profile.sourceFormat as 'markdown' | 'html');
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
    if (rule) {
      if (!event) throw new TypeError(`missing fidelity event for ${pointer}`);
      if (event.kind !== rule.disposition) throw new TypeError(`event kind mismatch for ${pointer}`);
    } else if (!event || (event.kind !== 'unknown' && event.kind !== 'opaque')) {
      throw new TypeError(`uncovered markup property ${pointer} is not reported as unknown or opaque`);
    }
  }
  for (const rule of profile.rules) {
    if (rule.target !== undefined && rule.disposition !== 'removed' && !Object.hasOwn(output, rule.target)) {
      throw new TypeError(`target field ${rule.target} is missing from output`);
    }
  }
  for (const key of Object.keys(output)) {
    if (!profile.rules.some((rule) => rule.target === key)) throw new TypeError(`output field ${key} is not declared by the mapping profile`);
  }
  if (report.roundTrip.status === 'verified') {
    const check = roundTripMarkup(entries, evidence.output, profile);
    if (check.status !== 'verified') throw new TypeError(`round-trip claim failed: ${check.detail ?? 'unknown'}`);
  }
  return report;
}
