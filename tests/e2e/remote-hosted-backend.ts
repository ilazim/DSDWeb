// SPDX-License-Identifier: GPL-3.0-or-later
import type { BrowserContext } from '@playwright/test';
import { openRemoteTestDatabase } from '../../packages/sync/test/remote-database';

type RemoteTestDatabase = Awaited<ReturnType<typeof openRemoteTestDatabase>>;

export async function invokeRemoteTestRpc(db: RemoteTestDatabase, rpc: string, body: Record<string, unknown>) {
  const args = Object.keys(body);
  if (!/^remote_[a-z_]+$/.test(rpc) || args.some((name) => !/^[a-z_]+$/.test(name))) throw new Error('Invalid test RPC argument');
  const call = `public.${rpc}(${args.map((name, index) => `"${name}" => $${index + 1}`).join(', ')})`;
  const params = args.map((name) => name === 'invite_hash' && typeof body[name] === 'string'
    ? Buffer.from(body[name].slice(2), 'hex') : body[name]);
  const offers = rpc === 'remote_host_take_offers';
  const result = await db.query<{ value: unknown }>(offers ? `select * from ${call}` : `select ${call} as value`, params);
  return offers ? result.rows : result.rows[0].value ?? null;
}

/** Run browser RPCs as anon on real migrated PostgreSQL without contacting Supabase. */
export async function hostedTestBackend() {
  const db = await openRemoteTestDatabase();
  await db.exec('set role anon');
  return {
    close: () => db.close(),
    async approveRelay(receiverName: string) {
      await db.transaction(async (tx) => {
        await tx.exec('set local role none');
        await tx.query('insert into remote_relay_private.config (hostname, auth_secret) values ($1, $2)', ['relay.example.test', 't'.repeat(43)]);
        await tx.query('insert into remote_relay_private.receivers (server_id) select id from public.remote_servers where name = $1', [receiverName]);
      });
    },
    intercept: async (context: BrowserContext) => {
      await context.route('https://dsdweb-rpc.test/**', async (route) => {
        const path = new URL(route.request().url()).pathname;
        const rpc = /^\/rest\/v1\/rpc\/(remote_[a-z_]+)$/.exec(path)?.[1];
        if (!rpc || route.request().method() !== 'POST') {
          await route.fulfill({ status: 403, json: { message: 'The hosted flow can use only the anonymous RPC transport.' } });
          return;
        }
        const body: Record<string, unknown> = route.request().postDataJSON();
        try {
          await route.fulfill({ json: await invokeRemoteTestRpc(db, rpc, body) });
        } catch (error) {
          const code = (error as { code?: string })?.code;
          const message = rpc.startsWith('remote_receiver_') ? 'Receiver mailbox RPC failed'
            : error instanceof Error ? error.message : 'Test RPC failed';
          await route.fulfill({ status: code === '42501' ? 401 : 400, json: { code, message } });
        }
      });
    },
  };
}
