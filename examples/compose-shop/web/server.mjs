import { createServer } from 'node:http';

const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
const api = process.env.API_URL ?? 'http://api:3000';
createServer(async (request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (request.url === '/order') {
    try {
      const upstream = await fetch(`${api}/price`);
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
