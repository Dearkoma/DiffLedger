import { pathToFileURL } from 'node:url';

type SidecarRequest = {
  module: string;
  exportName: string;
  args: unknown[];
};

const chunks: Buffer[] = [];
for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SidecarRequest;

const sideEffects: Array<{ kind: string; value: unknown }> = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  sideEffects.push({ kind: 'fetch', value: { url, method: init?.method ?? (input instanceof Request ? input.method : 'GET') } });
  return await originalFetch(input, init);
}) as typeof fetch;

try {
  const loaded = await import(pathToFileURL(request.module).href) as Record<string, unknown>;
  const fn = loaded[request.exportName];
  if (typeof fn !== 'function') throw new TypeError(`export ${request.exportName} is not a function`);
  const value = await (fn as (...args: unknown[]) => unknown)(...request.args);
  process.stdout.write(`${JSON.stringify({ ok: true, value: value === undefined ? null : value, sideEffects })}\n`);
} catch (error) {
  const typed = error instanceof Error ? error : new Error(String(error));
  process.stdout.write(`${JSON.stringify({
    ok: false,
    error: { name: typed.name, message: typed.message },
    sideEffects,
  })}\n`);
}
