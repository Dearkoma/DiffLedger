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
    const dependencyPath = `/dependency?variant=${variant}`;
    if (observationUrl) await emitObservation(observationUrl, { kind: 'external-http', value: { method: 'GET', path: dependencyPath } });
    const dependency = await fetch(`http://127.0.0.1:${port}${dependencyPath}`).then((result) => result.json()) as { value: string };
    return json(response, 200, { dependency: dependency.value });
  }
  if (path === '/dependency') return json(response, 200, { value: variant });
  return json(response, 404, { error: 'not found' });
});

server.listen(port, '127.0.0.1');
