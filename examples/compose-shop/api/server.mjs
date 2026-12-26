import { createServer } from 'node:http';

const variant = process.env.VARIANT === 'changed' ? 'changed' : 'baseline';
createServer((request, response) => {
  if (request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    return;
  }
  if (request.url === '/price') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ price: variant === 'changed' ? 120 : 100 }));
    return;
  }
  response.writeHead(404).end('{"error":"not found"}');
}).listen(3000, '0.0.0.0');
