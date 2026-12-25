import { createHash } from 'node:crypto';
import { validateScenarioSet, type ScenarioSet } from '../scenario/index.ts';

export type HttpScenarioInput = {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
};

export function httpScenarioId(method: string, path: string): string {
  const digest = createHash('sha256').update(`${method.toUpperCase()} ${path}`).digest('hex').slice(0, 12);
  return `http-${digest}`;
}

function scenarioSet(entries: HttpScenarioInput[]): ScenarioSet {
  for (const entry of entries) {
    if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'].includes(entry.method.toUpperCase())) {
      throw new TypeError(`unsupported HTTP method: ${entry.method}`);
    }
    if (typeof entry.path !== 'string' || !entry.path.startsWith('/')) throw new TypeError('HTTP scenario path must start with /');
  }
  return validateScenarioSet({
    schemaVersion: 1,
    scenarios: entries.map((input) => ({
      id: httpScenarioId(input.method, input.path),
      target: 'http',
      input,
      normalization: [],
    })),
  });
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  return value as Record<string, unknown>;
}

export function importOpenApi(text: string): ScenarioSet {
  const document = object(JSON.parse(text), 'OpenAPI document');
  if (typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) {
    throw new TypeError('only OpenAPI 3 JSON documents are supported');
  }
  const paths = object(document.paths, 'OpenAPI paths');
  const entries: HttpScenarioInput[] = [];
  for (const [path, pathValue] of Object.entries(paths)) {
    const pathItem = object(pathValue, `OpenAPI path ${path}`);
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      if (!(method in pathItem)) continue;
      const operation = object(pathItem[method], `${method} ${path}`);
      const custom = operation['x-impactdiff-input'];
      if (custom !== undefined) {
        const input = object(custom, `${method} ${path} x-impactdiff-input`) as unknown as HttpScenarioInput;
        entries.push({ ...input, method: input.method.toUpperCase() });
        continue;
      }
      const parameters = Array.isArray(pathItem.parameters) ? pathItem.parameters : [];
      let resolvedPath = path;
      for (const parameter of parameters) {
        const item = object(parameter, `${path} parameter`);
        if (item.in !== 'path' || typeof item.name !== 'string') continue;
        const schema = typeof item.schema === 'object' && item.schema !== null ? item.schema as Record<string, unknown> : {};
        const example = item.example ?? schema.default ?? schema.example ?? 'example';
        resolvedPath = resolvedPath.replaceAll(`{${item.name}}`, encodeURIComponent(String(example)));
      }
      entries.push({ method: method.toUpperCase(), path: resolvedPath });
    }
  }
  if (entries.length === 0) throw new TypeError('OpenAPI document has no supported operations');
  return scenarioSet(entries);
}

export function importHar(text: string): ScenarioSet {
  const document = object(JSON.parse(text), 'HAR document');
  const log = object(document.log, 'HAR log');
  if (!Array.isArray(log.entries)) throw new TypeError('HAR log.entries must be an array');
  const entries = log.entries.map((entry, index): HttpScenarioInput => {
    const record = object(entry, `HAR entry ${index}`);
    const request = object(record.request, `HAR entry ${index} request`);
    if (typeof request.method !== 'string' || typeof request.url !== 'string') {
      throw new TypeError(`HAR entry ${index} requires method and url`);
    }
    const url = new URL(request.url);
    const headers = Array.isArray(request.headers)
      ? Object.fromEntries(request.headers.flatMap((header) => {
          const item = object(header, `HAR entry ${index} header`);
          return typeof item.name === 'string' && typeof item.value === 'string' && !['host', 'content-length'].includes(item.name.toLowerCase())
            ? [[item.name, item.value]]
            : [];
        }))
      : undefined;
    const postData = typeof request.postData === 'object' && request.postData !== null
      ? request.postData as Record<string, unknown>
      : undefined;
    return {
      method: request.method.toUpperCase(),
      path: `${url.pathname}${url.search}`,
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      ...(postData && typeof postData.text === 'string' ? { body: postData.text } : {}),
    };
  });
  return scenarioSet(entries);
}
