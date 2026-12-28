import { createServer } from 'node:http';

const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
const observationUrl = process.env.IMPACTDIFF_OBSERVATION_URL;

process.on('SIGTERM', () => process.exit(0));

async function observe(event) {
  if (!observationUrl) return;
  try {
    await fetch(`${observationUrl}/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(event),
    });
  } catch {
    // Observation is best-effort and never changes the workload response.
  }
}

createServer(async (request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (request.url === '/price') {
    await observe({
      kind: 'sql',
      value: { statement: 'SELECT price FROM products WHERE id = 1', operation: 'SELECT', table: 'products', rows: 1 },
    });
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ price: variant === 'changed' ? 120 : 100 }));
    return;
  }
  response.writeHead(404).end('{"error":"not found"}');
}).listen(3000, '0.0.0.0');
