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

// Minimal YAML subset for OpenAPI documents: block mappings/sequences, quoted/plain scalars,
// booleans/null/numbers, and JSON-compatible inline flow values. Anchors, aliases, multi-line
// scalars and inline comments are intentionally rejected/unsupported.
function parseScalar(text: string): unknown {
  const value = text.trim();
  if (value === '') return null;
  if (value.startsWith('"') && value.endsWith('"')) return JSON.parse(value) as unknown;
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (value.startsWith('{') || value.startsWith('[')) {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      throw new TypeError(`unsupported YAML flow value: ${value}`);
    }
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return Number(value);
  return value;
}

function splitKeyValue(text: string): { key: string; rest: string } | null {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ':' && (index + 1 === text.length || text[index + 1] === ' ')) {
      let key = text.slice(0, index).trim();
      if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
        key = String(parseScalar(key));
      }
      if (key.length === 0) throw new TypeError('YAML key must not be empty');
      return { key, rest: text.slice(index + 1).trim() };
    }
  }
  return null;
}

function parseYamlSubset(text: string): unknown {
  type Line = { indent: number; text: string };
  const lines: Line[] = [];
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (raw.includes('\t')) throw new TypeError('YAML indentation must use spaces');
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, text: trimmed });
  }
  if (lines.length === 0) throw new TypeError('YAML document is empty');

  const parseBlock = (start: number, indent: number): { value: unknown; next: number } => {
    const first = lines[start];
    if (!first || first.indent !== indent) throw new TypeError('YAML indentation is inconsistent');
    if (first.text.startsWith('- ') || first.text === '-') return parseList(start, indent);
    return parseMap(start, indent);
  };

  const parseMap = (start: number, indent: number, initial?: Record<string, unknown>): { value: Record<string, unknown>; next: number } => {
    const result: Record<string, unknown> = initial ?? {};
    let index = start;
    while (index < lines.length) {
      const line = lines[index]!;
      if (line.indent < indent) break;
      if (line.indent > indent) throw new TypeError(`unexpected YAML indentation at: ${line.text}`);
      if (line.text.startsWith('- ') || line.text === '-') break;
      const pair = splitKeyValue(line.text);
      if (!pair) throw new TypeError(`invalid YAML mapping line: ${line.text}`);
      index += 1;
      if (pair.rest === '') {
        const next = lines[index];
        if (next && next.indent > indent) {
          const child = parseBlock(index, next.indent);
          result[pair.key] = child.value;
          index = child.next;
        } else {
          result[pair.key] = null;
        }
      } else {
        result[pair.key] = parseScalar(pair.rest);
      }
    }
    return { value: result, next: index };
  };

  const parseList = (start: number, indent: number): { value: unknown[]; next: number } => {
    const result: unknown[] = [];
    let index = start;
    while (index < lines.length) {
      const line = lines[index]!;
      if (line.indent < indent) break;
      if (line.indent !== indent || !(line.text.startsWith('- ') || line.text === '-')) break;
      const rest = line.text === '-' ? '' : line.text.slice(2).trim();
      index += 1;
      if (rest === '') {
        const next = lines[index];
        if (next && next.indent > indent) {
          const child = parseBlock(index, next.indent);
          result.push(child.value);
          index = child.next;
        } else {
          result.push(null);
        }
        continue;
      }
      const pair = splitKeyValue(rest);
      if (pair) {
        const item: Record<string, unknown> = {};
        if (pair.rest === '') {
          const next = lines[index];
          if (next && next.indent > indent) {
            const child = parseBlock(index, next.indent);
            item[pair.key] = child.value;
            index = child.next;
          } else {
            item[pair.key] = null;
          }
        } else {
          item[pair.key] = parseScalar(pair.rest);
        }
        const next = lines[index];
        if (next && next.indent > indent) {
          const child = parseMap(index, next.indent, item);
          index = child.next;
        }
        result.push(item);
      } else {
        result.push(parseScalar(rest));
      }
    }
    return { value: result, next: index };
  };

  const parsed = parseBlock(0, lines[0]!.indent);
  if (parsed.next !== lines.length) throw new TypeError('unsupported YAML structure');
  return parsed.value;
}

export function importOpenApi(text: string): ScenarioSet {
  let rawDocument: unknown;
  const trimmed = text.trimStart();
  try {
    rawDocument = trimmed.startsWith('{') || trimmed.startsWith('[') ? JSON.parse(text) as unknown : parseYamlSubset(text);
  } catch (error) {
    throw new TypeError(`invalid OpenAPI document: ${error instanceof Error ? error.message : String(error)}`);
  }
  const document = object(rawDocument, 'OpenAPI document');
  if (typeof document.openapi !== 'string' || !document.openapi.startsWith('3.')) {
    throw new TypeError('only OpenAPI 3 documents are supported');
  }
  const resolveRef = (value: unknown, seen: Set<string> = new Set()): unknown => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
    const ref = (value as Record<string, unknown>).$ref;
    if (typeof ref !== 'string') return value;
    if (!ref.startsWith('#/')) throw new TypeError(`unsupported external $ref: ${ref}`);
    if (seen.has(ref)) throw new TypeError(`cyclic $ref: ${ref}`);
    let current: unknown = document;
    for (const rawPart of ref.slice(2).split('/')) {
      const part = rawPart.replaceAll('~1', '/').replaceAll('~0', '~');
      if (typeof current !== 'object' || current === null || Array.isArray(current) || !Object.hasOwn(current, part)) {
        throw new TypeError(`unresolvable $ref: ${ref}`);
      }
      current = (current as Record<string, unknown>)[part];
    }
    const nextSeen = new Set(seen);
    nextSeen.add(ref);
    return resolveRef(current, nextSeen);
  };

  const resolveValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(resolveValue);
    if (typeof value !== 'object' || value === null) return value;
    const record = value as Record<string, unknown>;
    if (typeof record.$ref === 'string') return resolveValue(resolveRef(record));
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, resolveValue(item)]));
  };

  const schemaExample = (schemaInput: unknown): { found: boolean; value: unknown } => {
    const schema = object(resolveRef(schemaInput), 'OpenAPI schema');
    for (const key of ['example', 'default'] as const) {
      if (schema[key] !== undefined) return { found: true, value: schema[key] };
    }
    if (Array.isArray(schema.enum) && schema.enum.length > 0) return { found: true, value: schema.enum[0] };
    return { found: false, value: undefined };
  };

  const parameterExample = (parameter: Record<string, unknown>): { found: boolean; value: unknown } => {
    if (parameter.example !== undefined) return { found: true, value: parameter.example };
    if (parameter.schema !== undefined && typeof parameter.schema === 'object' && parameter.schema !== null) {
      return schemaExample(parameter.schema);
    }
    return { found: false, value: undefined };
  };

  const resolveParameters = (pathItem: Record<string, unknown>, operation: Record<string, unknown>): Record<string, unknown>[] => {
    const raw: unknown[] = [];
    if (Array.isArray(pathItem.parameters)) raw.push(...pathItem.parameters);
    if (Array.isArray(operation.parameters)) raw.push(...operation.parameters);
    const byKey = new Map<string, Record<string, unknown>>();
    for (const item of raw) {
      const parameter = object(resolveRef(item), 'OpenAPI parameter');
      if (typeof parameter.name !== 'string' || typeof parameter.in !== 'string') throw new TypeError('OpenAPI parameter requires name and in');
      byKey.set(`${parameter.in}:${parameter.name}`, parameter);
    }
    return [...byKey.values()];
  };

  const bodyExample = (requestBodyInput: unknown): { found: boolean; value: unknown } => {
    const requestBody = object(resolveRef(requestBodyInput), 'OpenAPI requestBody');
    const content = object(requestBody.content, 'OpenAPI requestBody.content');
    const mediaTypes = Object.keys(content);
    const mediaType = mediaTypes.includes('application/json') ? 'application/json' : mediaTypes[0];
    if (!mediaType) return { found: false, value: undefined };
    const media = object(content[mediaType], `OpenAPI content ${mediaType}`);
    if (media.example !== undefined) return { found: true, value: media.example };
    if (media.examples && typeof media.examples === 'object' && !Array.isArray(media.examples)) {
      const examples = object(media.examples, 'OpenAPI media examples');
      const firstKey = Object.keys(examples)[0];
      if (firstKey !== undefined) {
        const example = object(resolveRef(examples[firstKey]), 'OpenAPI example');
        if (example.value !== undefined) return { found: true, value: example.value };
      }
    }
    if (media.schema !== undefined) {
      const schema = schemaExample(media.schema);
      if (schema.found) return schema;
    }
    return { found: false, value: undefined };
  };

  const paths = object(document.paths, 'OpenAPI paths');
  const entries: HttpScenarioInput[] = [];
  for (const [path, pathValue] of Object.entries(paths)) {
    const pathItem = object(pathValue, `OpenAPI path ${path}`);
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      if (!(method in pathItem)) continue;
      const operation = object(pathItem[method], `${method} ${path}`);
      const custom = operation['x-diffledger-input'];
      if (custom !== undefined) {
        const input = object(custom, `${method} ${path} x-diffledger-input`) as unknown as HttpScenarioInput;
        entries.push({ ...input, method: input.method.toUpperCase() });
        continue;
      }
      const parameters = resolveParameters(pathItem, operation);
      let resolvedPath = path;
      const query: string[] = [];
      const headers: Record<string, string> = {};
      for (const parameter of parameters) {
        const name = parameter.name as string;
        const location = parameter.in as string;
        const example = parameterExample(parameter);
        if (location === 'path') {
          const value = example.found ? example.value : 'example';
          resolvedPath = resolvedPath.replaceAll(`{${name}}`, encodeURIComponent(String(value)));
        } else if (location === 'query') {
          if (!example.found && parameter.required !== true) continue;
          query.push(`${encodeURIComponent(name)}=${encodeURIComponent(String(example.found ? example.value : ''))}`);
        } else if (location === 'header') {
          if (!example.found && parameter.required !== true) continue;
          headers[name] = String(example.found ? example.value : '');
        }
      }
      if (resolvedPath.includes('{') && resolvedPath.includes('}')) {
        throw new TypeError(`${method.toUpperCase()} ${path} has unresolved path parameters`);
      }
      const entry: HttpScenarioInput = {
        method: method.toUpperCase(),
        path: query.length > 0 ? `${resolvedPath}?${query.join('&')}` : resolvedPath,
      };
      if (Object.keys(headers).length > 0) entry.headers = headers;
      if (operation.requestBody !== undefined) {
        const body = bodyExample(operation.requestBody);
        if (body.found) entry.body = body.value;
      }
      entries.push(entry);
    }
  }
  if (entries.length === 0) throw new TypeError('OpenAPI document has no supported operations');
  return scenarioSet(entries.map((entry) => resolveValue(entry) as HttpScenarioInput));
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
          return typeof item.name === 'string' && typeof item.value === 'string' && !['host', 'content-length', 'content-type', 'connection', 'accept-encoding'].includes(item.name.toLowerCase())
            ? [[item.name, item.value] as [string, string]]
            : [];
        }))
      : {};
    const contentHeader = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1] ?? '';
    const postData = typeof request.postData === 'object' && request.postData !== null
      ? object(request.postData, `HAR entry ${index} postData`)
      : undefined;
    let body: unknown;
    if (postData && typeof postData.text === 'string') {
      const mimeType = typeof postData.mimeType === 'string' ? postData.mimeType : contentHeader;
      if (/json/i.test(mimeType)) {
        try { body = JSON.parse(postData.text) as unknown; } catch { body = postData.text; }
      } else {
        body = postData.text;
      }
    }
    return {
      method: request.method.toUpperCase(),
      path: `${url.pathname}${url.search}`,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(body !== undefined ? { body } : {}),
    };
  });
  return scenarioSet(entries);
}
