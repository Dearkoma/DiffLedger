import { createServer, type Server } from 'node:http';
import type { CoverageGap } from '../report/types.ts';

export type CallChainSpan = {
  spanId: string;
  parentSpanId?: string;
  service: string;
  operation: string;
  durationMs: number;
  status?: string;
};

export type ObservationEvent =
  | { kind: 'call-chain'; value: { traceId: string; spans: CallChainSpan[] } }
  | { kind: 'sql'; value: { statement: string; operation?: string; table?: string; durationMs?: number; rows?: number } }
  | { kind: 'external-request'; value: { method: string; url: string; status?: number; durationMs?: number } };

export type Collector = {
  url: string;
  events: ObservationEvent[];
  close: () => Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be a non-empty string`);
  return value;
}

function optionalFiniteNumber(value: unknown, label: string, minimum = 0): void {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) {
    throw new TypeError(`${label} must be a finite number >= ${minimum}`);
  }
}

export function validateObservationEvent(value: unknown): ObservationEvent {
  if (!isRecord(value)) throw new TypeError('observation event must be an object');
  const kind = nonEmptyString(value.kind, 'observation event.kind');
  if (!isRecord(value.value)) throw new TypeError('observation event.value must be an object');
  const detail = value.value;
  if (kind === 'call-chain') {
    nonEmptyString(detail.traceId, 'call-chain.traceId');
    if (!Array.isArray(detail.spans) || detail.spans.length === 0) throw new TypeError('call-chain.spans must be a non-empty array');
    for (const [index, spanInput] of detail.spans.entries()) {
      const label = `call-chain.spans[${index}]`;
      if (!isRecord(spanInput)) throw new TypeError(`${label} must be an object`);
      nonEmptyString(spanInput.spanId, `${label}.spanId`);
      nonEmptyString(spanInput.service, `${label}.service`);
      nonEmptyString(spanInput.operation, `${label}.operation`);
      if (typeof spanInput.durationMs !== 'number' || !Number.isFinite(spanInput.durationMs) || spanInput.durationMs < 0) {
        throw new TypeError(`${label}.durationMs must be a finite number >= 0`);
      }
      if (spanInput.parentSpanId !== undefined) nonEmptyString(spanInput.parentSpanId, `${label}.parentSpanId`);
      if (spanInput.status !== undefined) nonEmptyString(spanInput.status, `${label}.status`);
    }
    return { kind: 'call-chain', value: detail as { traceId: string; spans: CallChainSpan[] } };
  }
  if (kind === 'sql') {
    nonEmptyString(detail.statement, 'sql.statement');
    if (detail.operation !== undefined) nonEmptyString(detail.operation, 'sql.operation');
    if (detail.table !== undefined) nonEmptyString(detail.table, 'sql.table');
    optionalFiniteNumber(detail.durationMs, 'sql.durationMs');
    optionalFiniteNumber(detail.rows, 'sql.rows');
    return {
      kind: 'sql',
      value: detail as { statement: string; operation?: string; table?: string; durationMs?: number; rows?: number },
    };
  }
  if (kind === 'external-request') {
    nonEmptyString(detail.method, 'external-request.method');
    nonEmptyString(detail.url, 'external-request.url');
    if (detail.status !== undefined && (!Number.isInteger(detail.status) || (detail.status as number) < 100)) {
      throw new TypeError('external-request.status must be an integer HTTP status');
    }
    optionalFiniteNumber(detail.durationMs, 'external-request.durationMs');
    return {
      kind: 'external-request',
      value: detail as { method: string; url: string; status?: number; durationMs?: number },
    };
  }
  throw new TypeError(`unsupported observation event kind: ${kind}`);
}

export function missingEvidenceGaps(scenarioId: string, events: ObservationEvent[]): CoverageGap[] {
  const kinds = new Set(events.map((event) => event.kind));
  const gaps: CoverageGap[] = [];
  if (!kinds.has('call-chain')) {
    gaps.push({ kind: 'observation-unavailable', scenarioId, reason: 'no call-chain evidence was provided; call counts are unknown' });
  }
  if (!kinds.has('sql')) {
    gaps.push({ kind: 'observation-unavailable', scenarioId, reason: 'no sql evidence was provided; SQL counts are unknown' });
  }
  return gaps;
}

export async function startCollector(host = '127.0.0.1'): Promise<Collector> {
  const events: ObservationEvent[] = [];
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/events') {
      response.writeHead(404).end();
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      try {
        const event = validateObservationEvent(JSON.parse(body));
        events.push(event);
        response.writeHead(204).end();
      } catch {
        response.writeHead(400).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new TypeError('collector address unavailable');
  return {
    url: `http://${host}:${address.port}`,
    events,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export async function emitObservation(baseUrl: string, event: ObservationEvent): Promise<void> {
  validateObservationEvent(event);
  const response = await fetch(`${baseUrl}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (!response.ok) throw new TypeError(`observation collector returned ${response.status}`);
}
