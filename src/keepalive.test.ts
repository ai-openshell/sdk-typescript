// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer as createHttp2Server } from 'node:http2';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { Code } from '@connectrpc/connect';
import { connectNodeAdapter, type createGrpcTransport } from '@connectrpc/connect-node';
import { expect, it, onTestFinished, vi } from 'vitest';
import { OpenShellClient } from './client.js';
import { OpenShell, SandboxPhase } from './gen/openshell_pb.js';

vi.mock(import('@connectrpc/connect-node'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    // Exercise the configured keepalive behavior without waiting 40 seconds.
    createGrpcTransport: (options: Parameters<typeof createGrpcTransport>[0]) =>
      actual.createGrpcTransport({
        ...options,
        pingIntervalMs: options.pingIntervalMs === undefined ? undefined : options.pingIntervalMs / 50,
        pingTimeoutMs: options.pingTimeoutMs === undefined ? undefined : options.pingTimeoutMs / 50,
      }),
  };
});

async function gateway() {
  const execRoutes: Array<string | null> = [];
  const server = createHttp2Server(
    connectNodeAdapter({
      routes: (router) =>
        router.service(OpenShell, {
          health: () => ({ version: 'test-gateway' }),
          getSandbox: (_req, ctx) => {
            ctx.responseHeader.set('x-openshell-owner', 'gateway-0');
            return { sandbox: { metadata: { id: 'sb-id', name: 'sb' }, status: { phase: SandboxPhase.READY } } };
          },
          async *execSandbox(req, ctx) {
            execRoutes.push(ctx.requestHeader.get('x-openshell-replica'));
            if (req.command[0] === 'print') {
              yield { payload: { case: 'stdout', value: { data: Buffer.from('started') } } };
            }
            if (!ctx.signal.aborted) {
              await new Promise<void>((resolve) =>
                ctx.signal.addEventListener('abort', () => resolve(), { once: true }),
              );
            }
          },
        }),
    }),
  );
  server.listen(0, '127.0.0.1');
  onTestFinished(() => {
    server.close();
  });
  await once(server, 'listening');
  const backendPort = (server.address() as AddressInfo).port;

  // Drop bytes in both directions on the original connection. New connections pass through.
  let original: Socket | undefined;
  let drop = false;
  const sockets = new Set<Socket>();
  const proxy = createServer((client) => {
    original ??= client;
    const backend = connect(backendPort, '127.0.0.1');
    for (const [source, destination] of [
      [client, backend],
      [backend, client],
    ] as const) {
      sockets.add(source);
      source.on('data', (data) => {
        if (!drop || client !== original) destination.write(data);
      });
      source.on('error', () => source.destroy());
      source.on('close', () => {
        sockets.delete(source);
        destination.destroy();
      });
    }
  });
  proxy.listen(0, '127.0.0.1');
  onTestFinished(() => {
    proxy.close();
    for (const socket of sockets) socket.destroy();
  });
  await once(proxy, 'listening');

  const port = (proxy.address() as AddressInfo).port;
  const client = await OpenShellClient.connect({ gateway: `http://127.0.0.1:${port}` });
  await expect(client.health()).resolves.toMatchObject({ version: 'test-gateway' });
  assert(original);
  return {
    client,
    execRoutes,
    dropConnection: () => {
      drop = true;
    },
    originalConnection: original,
  };
}

it('fails an open exec stream when the connection stops responding', async () => {
  const { client, dropConnection } = await gateway();
  const stream = client.sandbox.execStream('sb', ['print'], { signal: AbortSignal.timeout(3000) });
  await expect(stream.next()).resolves.toMatchObject({ value: { stream: 'stdout', data: Buffer.from('started') } });

  dropConnection();

  await expect(stream.next()).rejects.toMatchObject({ connectCode: Code.Unavailable });
});

it('reconnects after a call fails on an unresponsive connection', async () => {
  const { client, dropConnection } = await gateway();
  dropConnection();

  await expect(client.raw.health({}, { timeoutMs: 3000 })).rejects.toMatchObject({ code: Code.Unavailable });
  await expect(client.health()).resolves.toMatchObject({ version: 'test-gateway' });
});

it('discards an unresponsive idle connection before the next call', async () => {
  const { client, dropConnection, originalConnection } = await gateway();
  const disconnected = once(originalConnection, 'close', { signal: AbortSignal.timeout(3000) });
  dropConnection();

  await disconnected;
  await expect(client.health()).resolves.toMatchObject({ version: 'test-gateway' });
});

it('does not replay a routed exec when the connection dies before the first output', async () => {
  const { client, dropConnection, execRoutes } = await gateway();
  const stream = client.sandbox.execStream('sb', ['silent'], { signal: AbortSignal.timeout(3000) });
  const failed = expect(stream.next()).rejects.toMatchObject({ connectCode: Code.Unavailable });
  await expect.poll(() => execRoutes).toEqual(['gateway-0']);

  dropConnection();

  await failed;
  expect(execRoutes).toEqual(['gateway-0']);
});
