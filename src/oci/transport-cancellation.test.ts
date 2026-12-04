import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { DirectRegistryTransport, parseImageRef } from './transport.js';
import type { Digest } from './digest.js';

describe('OCI registry cancellation', () => {
  it.each(['challenge headers', 'token body', 'authenticated manifest body', 'authenticated blob body'])(
    'interrupts a stalled %s',
    async stage => {
      const controller = new AbortController();
      const server = createServer((req, res) => {
        if (stage === 'challenge headers') {
          controller.abort();
          return;
        }
        if (req.url === '/token' && stage !== 'token body') {
          res.end(JSON.stringify({ token: 'fixture' }));
          return;
        }
        if (req.url !== '/token' && !req.headers.authorization) {
          res.writeHead(401, { 'www-authenticate': `Bearer realm="http://${req.headers.host}/token"` });
          res.end();
          return;
        }
        // Supply headers and some bytes, then leave the body open. The client
        // will already be inside response.json() or response.arrayBuffer().
        res.writeHead(200, { 'x-fixture-stall': 'body' });
        res.write('{');
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const ref = parseImageRef(`127.0.0.1:${(server.address() as AddressInfo).port}/testing/image:latest`);
      const transport = new DirectRegistryTransport({
        fetchFn: async (input, init) => {
          const response = await fetch(input, init);
          if (response.headers.has('x-fixture-stall')) setImmediate(() => controller.abort());
          return response;
        },
      });
      // A regression must fail and release its open sockets rather than hang the suite.
      const timeout = setTimeout(() => server.closeAllConnections(), 2000);
      try {
        const result = stage === 'authenticated blob body'
          ? transport.fetchBlob(ref, ('sha256:' + 'f'.repeat(64)) as Digest, controller.signal)
          : transport.resolve(ref, { signal: controller.signal });
        await expect(result).rejects.toMatchObject({ name: 'AbortError' });
      } finally {
        clearTimeout(timeout);
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    },
  );
});
