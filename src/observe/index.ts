import { createServer, type Server } from 'node:http';

export type ObservationEvent = { kind: string; value: unknown };

export type Collector = {
  url: string;
  events: ObservationEvent[];
  close: () => Promise<void>;
};

export async function startCollector(): Promise<Collector> {
  const events: ObservationEvent[] = [];
  const server: Server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/events') {
      response.writeHead(404).end();
      return;
    }
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      try {
        const event = JSON.parse(body) as ObservationEvent;
        if (typeof event.kind !== 'string' || !('value' in event)) throw new TypeError('invalid event');
        events.push(event);
        response.writeHead(204).end();
      } catch {
        response.writeHead(400).end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new TypeError('collector address unavailable');
  return {
    url: `http://127.0.0.1:${address.port}`,
    events,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export async function emitObservation(baseUrl: string, event: ObservationEvent): Promise<void> {
  const response = await fetch(`${baseUrl}/events`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(event),
  });
  if (!response.ok) throw new TypeError(`observation collector returned ${response.status}`);
}
