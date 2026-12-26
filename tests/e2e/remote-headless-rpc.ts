// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type ServerOptions } from 'node:https';
import { openRemoteTestDatabase } from '../../packages/sync/test/remote-database';
import { invokeRemoteTestRpc } from './remote-hosted-backend';

const hostRpcs = new Set(['remote_host_receiver', 'remote_receiver_publish', 'remote_receiver_revoke',
  'remote_receiver_take_offers', 'remote_receiver_claim_active', 'remote_receiver_finish']);
const guestRpcs = new Set(['remote_receiver_open_attempt', 'remote_receiver_submit_offer', 'remote_receiver_read_answer', 'remote_receiver_cancel']);
/** Real migrated SQL with anonymous RPC calls. Serve only the fixture's ephemeral loopback endpoint. */
export async function localHeadlessRpc(tls: ServerOptions, port: number, guest: string, publishable: string, owner: string) {
  const db = await openRemoteTestDatabase();
  await db.exec('set role anon');
  let leak = false;
  let relay = false;
  let deniedOpen = 0;
  let deniedAnswer = 0;
  let lostPublish = false;
  let revokesUnavailable = false;
  let revokeFailures = 0;
  const calls = new Map<string, number>();
  const published = new Set<string>();
  const revoked = new Set<string>();
  const server = createServer(tls, async (req, res) => {
    const respond = (status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)); };
    try {
      const browser = req.headers.origin === guest;
      if (req.headers.origin && !browser) { respond(403, null); return; }
      if (browser) {
        res.setHeader('Access-Control-Allow-Origin', guest);
        res.setHeader('Access-Control-Allow-Headers', 'authorization, apikey, content-type, x-client-info');
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      }
      if (browser && req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
      const rpc = /^\/rest\/v1\/rpc\/(remote_[a-z_]+)$/.exec(req.url ?? '')?.[1];
      if (rpc?.includes('relay')) relay = true;
      if (browser && JSON.stringify(req.headers).includes(owner)) leak = true;
      if (req.method !== 'POST' || req.headers.apikey !== publishable || !rpc || !(browser ? guestRpcs : hostRpcs).has(rpc)) {
        respond(403, null); return;
      }
      let data = '';
      for await (const chunk of req) {
        data += chunk;
        if (data.length > 32_768) { respond(413, null); return; }
      }
      if (browser && data.includes(owner)) leak = true;
      const params = JSON.parse(data);
      if (params.use_relay === true) relay = true;
      if (leak || relay || (!browser && params.owner_credential !== owner)) { respond(403, null); return; }
      calls.set(rpc, (calls.get(rpc) ?? 0) + 1);
      if (rpc === 'remote_receiver_revoke' && revokesUnavailable) { revokeFailures++; respond(503, null); return; }
      const result = await invokeRemoteTestRpc(db, rpc, params);
      if (rpc === 'remote_receiver_open_attempt' && result === null) deniedOpen++;
      if (rpc === 'remote_receiver_finish' && result === true && params.description === null) deniedAnswer++;
      if (rpc === 'remote_receiver_revoke') revoked.add(params.invite_digest);
      if (rpc === 'remote_receiver_publish' && result === true) {
        published.add(params.invite_digest);
        if (lostPublish) { lostPublish = false; respond(503, null); return; }
      }
      respond(200, result);
    } catch { respond(400, { message: 'Fixture RPC failed' }); }
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  } catch (error) { await db.close(); throw error; }
  return {
    async register(host: string) {
      return await invokeRemoteTestRpc(db, 'remote_host_register', { owner_credential: owner, public_key: host, receiver_name: 'Headless fixture' }) as { id: string };
    },
    totals: () => ({ leak, relay, deniedOpen, deniedAnswer, published: published.size, revokeFailures,
      revoked: [...published].filter((digest) => revoked.has(digest)).length }),
    calls: (rpc: string) => calls.get(rpc) ?? 0,
    loseNextPublish() { lostPublish = true; },
    setRevokesUnavailable(value: boolean) { revokesUnavailable = value; },
    async close() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      await closed;
      await db.close();
    },
  };
}
