import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

type SidecarRequest = { exportName: string; args: unknown[] };

const modulePath = process.argv[2];
if (!modulePath) {
  process.stderr.write('module path is required\n');
  process.exit(1);
}

let loaded: Record<string, unknown> | undefined;
let loadError: unknown;
try {
  loaded = await import(pathToFileURL(modulePath).href) as Record<string, unknown>;
} catch (error) {
  loadError = error;
}

let sideEffects: Array<{ kind: string; value: unknown }> = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  sideEffects.push({ kind: 'external-request', value: { url, method: init?.method ?? (input instanceof Request ? input.method : 'GET') } });
  return await originalFetch(input, init);
}) as typeof fetch;

function write(payload: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of lines) {
  if (line.trim().length === 0) continue;
  let request: SidecarRequest;
  try {
    const parsed = JSON.parse(line) as Partial<SidecarRequest>;
    if (typeof parsed.exportName !== 'string' || !Array.isArray(parsed.args)) throw new TypeError('invalid request');
    request = { exportName: parsed.exportName, args: parsed.args };
  } catch {
    write({ ok: false, error: { name: 'TypeError', message: 'invalid sidecar request' }, sideEffects: [], durationMs: 0 });
    continue;
  }
  sideEffects = [];
  const started = performance.now();
  try {
    if (loadError) throw loadError;
    const fn = loaded?.[request.exportName];
    if (typeof fn !== 'function') throw new TypeError(`export ${request.exportName} is not a function`);
    const value = await (fn as (...args: unknown[]) => unknown)(...request.args);
    write({ ok: true, value: value === undefined ? null : value, sideEffects, durationMs: performance.now() - started });
  } catch (error) {
    const typed = error instanceof Error ? error : new Error(String(error));
    write({
      ok: false,
      error: { name: typed.name, message: typed.message },
      sideEffects,
      durationMs: performance.now() - started,
    });
  }
}
