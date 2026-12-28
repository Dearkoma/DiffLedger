import { createServer } from 'node:http';

const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
const api = process.env.API_URL ?? 'http://api:3000';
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
  if (request.url === '/order') {
    try {
      const priceUrl = `${api}/price`;
      await observe({ kind: 'external-request', value: { method: 'GET', url: priceUrl } });
      const upstream = await fetch(priceUrl);
      if (!upstream.ok) throw new Error(`api returned ${upstream.status}`);
      const data = await upstream.json();
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ web: variant, price: data.price }));
    } catch (error) {
      response.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(error) }));
    }
    return;
  }
  response.writeHead(404).end('{"error":"not found"}');
}).listen(3000, '0.0.0.0');
