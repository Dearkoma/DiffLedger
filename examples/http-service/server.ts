import { createServer } from 'node:http';
import { emitObservation } from '../../src/observe/index.ts';

const port = Number(process.env.PORT);
if (!Number.isInteger(port) || port <= 0) throw new TypeError('PORT must be a positive integer');
const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
const observationUrl = process.env.IMPACTDIFF_OBSERVATION_URL;

function json(response: import('node:http').ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  response.writeHead(status, { 'content-type': 'application/json', ...headers });
  response.end(JSON.stringify(body));
}

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? '/', 'http://localhost').pathname;
  if (path === '/health') return json(response, 200, { ok: true });
  if (path === '/status') return json(response, variant === 'changed' ? 503 : 200, { ok: variant !== 'changed' });
  if (path === '/header') return json(response, 200, { ok: true }, { 'x-example': variant });
  if (path === '/body') return json(response, 200, { id: variant === 'changed' ? 2 : 1 });
  if (path === '/external') {
    const dependencyUrl = `http://127.0.0.1:${port}/dependency?variant=${variant}`;
    if (observationUrl) await emitObservation(observationUrl, { kind: 'external-request', value: { method: 'GET', url: dependencyUrl } });
    const dependency = await fetch(dependencyUrl).then((result) => result.json()) as { value: string };
    return json(response, 200, { dependency: dependency.value });
  }
  if (path === '/evidence') {
    if (observationUrl) {
      await emitObservation(observationUrl, {
        kind: 'call-chain',
        value: {
          traceId: `trace-${variant}`,
          spans: [{ spanId: 'root', service: 'http-example', operation: 'GET /evidence', durationMs: variant === 'changed' ? 2.5 : 1.5, status: 'ok' }],
        },
      });
      await emitObservation(observationUrl, {
        kind: 'sql',
        value: { statement: `SELECT value FROM evidence WHERE variant = '${variant}'`, operation: 'SELECT', table: 'evidence', durationMs: 1, rows: 1 },
      });
    }
    return json(response, 200, { variant });
  }
  if (path === '/dependency') return json(response, 200, { value: variant });
  return json(response, 404, { error: 'not found' });
});

server.listen(port, '127.0.0.1');
