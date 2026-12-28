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
import type { FidelityReport, MappingProfile, RoundTrip } from '../report/types.ts';

type Entry = { values: string[]; kinds: string[] };

function add(result: Map<string, Entry>, name: string, value: string, kind: string): void {
  const pointer = `/${name}`;
  const entry = result.get(pointer) ?? { values: [], kinds: [] };
  entry.values.push(value);
  if (!entry.kinds.includes(kind)) entry.kinds.push(kind);
  result.set(pointer, entry);
}

function stripTags(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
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
    let inFence = false;
    let fenceLines: string[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        if (inFence) {
          add(result, 'code', fenceLines.join('\n'), 'code');
          fenceLines = [];
        }
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        fenceLines.push(line);
        continue;
      }
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      if (/^(?:[-*+]|\d+\.)\s+/.test(trimmed)) {
        add(result, 'lists', trimmed.replace(/^(?:[-*+]|\d+\.)\s+/, ''), 'list');
        continue;
      }
      if (/^>\s?/.test(trimmed)) {
        add(result, 'quotes', trimmed.replace(/^>\s?/, ''), 'quote');
        continue;
      }
      for (const match of trimmed.matchAll(/`([^`]+)`/g)) add(result, 'code', match[1]!, 'code');
      if (/^#{1,6}\s+/.test(trimmed) || /^\|.+\|$/.test(trimmed)) continue;
      const residual = trimmed
        .replace(/!\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/\[[^\]]*\]\([^)]+\)/g, '')
        .replace(/`[^`]+`/g, '')
        .replace(/<[^>]+>/g, '')
        .replace(/(\*\*([^*]+)\*\*|\*([^*]+)\*|_([^_]+)_)/g, (_match, _full, bold, italic, underscore) => bold ?? italic ?? underscore ?? '')
        .trim();
      if (residual.length > 0) add(result, 'body', residual, 'body');
    }
    if (inFence && fenceLines.length > 0) add(result, 'code', fenceLines.join('\n'), 'code');
  } else {
    for (const match of text.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>/gi)) add(result, 'links', match[1]!, 'link');
    for (const match of text.matchAll(/<img\b[^>]*src=["']([^"']+)["'][^>]*>/gi)) add(result, 'images', match[1]!, 'image');
    for (const match of text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) add(result, 'headings', `${match[1]}:${stripTags(match[2]!)}`, 'structure');
    for (const match of text.matchAll(/\bstyle=["']([^"']*)["']/gi)) add(result, 'styles', match[1]!, 'style');
    for (const match of text.matchAll(/<table\b/gi)) add(result, 'tables', '<table>', 'unsupported-table');
    for (const match of text.matchAll(/<(video|audio|iframe)\b/gi)) add(result, 'media', match[1]!.toLowerCase(), 'unsupported-media');
    for (const match of text.matchAll(/<(form|input|select|textarea|button)\b[^>]*>/gi)) add(result, 'forms', match[1]!.toLowerCase(), 'form');
    let working = text;
    for (const match of working.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) add(result, 'scripts', match[1]!.trim() || '<script>', 'script');
    for (const match of working.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) add(result, 'styles', match[1]!.trim(), 'style');
    for (const match of working.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)) add(result, 'lists', stripTags(match[1]!), 'list');
    for (const match of working.matchAll(/<(pre|code)\b[^>]*>([\s\S]*?)<\/\1>/gi)) add(result, 'code', stripTags(match[2]!), 'code');
    working = working
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<li\b[^>]*>[\s\S]*?<\/li>/gi, ' ')
      .replace(/<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    for (const chunk of working.replace(/<[^>]+>/g, '\n').split(/\r?\n/)) {
      const value = chunk.replace(/\s+/g, ' ').trim();
      if (value.length > 0) add(result, 'body', value, 'body');
    }
  }
  if (result.size === 0) throw new TypeError(`${format} input has no recognizable content`);
  return result;
}

function roundTripMarkup(entries: Map<string, Entry>, outputText: string, profile: MappingProfile): RoundTrip {
  try {
    const output = JSON.parse(outputText) as Record<string, unknown>;
    const comparable = profile.rules.filter((rule) => rule.disposition === 'preserved' || rule.disposition === 'flattened');
    if (comparable.length === 0) return { status: 'unsupported', detail: 'no preserved or flattened rules to verify' };
    const reconstructed = new Map<string, string[]>();
    for (const rule of comparable) {
      if (rule.target === undefined) return { status: 'unverified', detail: `${rule.source} has no target for reverse mapping` };
      const actual = output[rule.target];
      const values = Array.isArray(actual) ? actual.map(String) : actual === null || actual === undefined ? [] : [String(actual)];
      reconstructed.set(rule.source, values);
    }
    for (const [source, values] of reconstructed) {
      const expected = entries.get(source)?.values ?? [];
      if (canonicalize(expected) !== canonicalize(values)) {
        return { status: 'unverified', detail: `reverse mapping differs at ${source}` };
      }
    }
    return { status: 'verified', detail: 'preserved and flattened values match in reverse-mapped markup' };
  } catch (error) {
    return { status: 'unverified', detail: error instanceof Error ? error.message : String(error) };
  }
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
    roundTrip: roundTripMarkup(entries, outputText, profile),
  });
  return { output: outputText, report };
}

export function verifyMarkupReport(value: unknown, evidence: { input: string; output: string; profile: MappingProfile }): FidelityReport {
  const report = verifyFidelityReportBinding(value, evidence);
  const profile = validateProfile(evidence.profile);
  const entries = parseMarkup(evidence.input, profile.sourceFormat as 'markdown' | 'html');
  let output: Record<string, unknown>;
  try {
    const parsed = JSON.parse(evidence.output) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new TypeError('target JSON must be an object');
    output = parsed as Record<string, unknown>;
  } catch (error) {
    throw new TypeError(`invalid target JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const events = new Map<string, (typeof report.events)[number]>();
  for (const event of report.events) {
    if (events.has(event.source)) throw new TypeError(`duplicate event for ${event.source}`);
    events.set(event.source, event);
  }
  for (const pointer of entries.keys()) {
    const rule = profile.rules.find((item) => item.source === pointer);
    const event = events.get(pointer);
    if (!rule && (!event || (event.kind !== 'unknown' && event.kind !== 'opaque'))) {
      throw new TypeError(`uncovered markup property ${pointer} is not reported as unknown or opaque`);
    }
    if (rule && !event) throw new TypeError(`missing fidelity event for ${pointer}`);
  }
  const plan = planCoverage(
    [...entries.entries()].map(([pointer, entry]) => ({ pointer, detected: entry.kinds })),
    profile,
    (rule, detected) => combineDetail(rule.detail, detected),
  );
  validateCoverageAndEvents(report, plan.coverage, plan.events);
  for (const rule of profile.rules) {
    if (rule.target !== undefined && rule.disposition !== 'removed' && !Object.hasOwn(output, rule.target)) {
      throw new TypeError(`target field ${rule.target} is missing from output`);
    }
  }
  for (const key of Object.keys(output)) {
    if (!profile.rules.some((rule) => rule.target === key)) throw new TypeError(`output field ${key} is not declared by the mapping profile`);
  }
  const computed = roundTripMarkup(entries, evidence.output, profile);
  assertRoundTripClaim(report, profile, computed);
  return report;
}
