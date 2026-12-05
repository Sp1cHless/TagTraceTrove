import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createMigratedMemoryDatabase } from '../../src/database/testing.js';
import { startPairedApiServers } from '../../src/http/paired-server.js';

it('exposes real QR only to same-origin loopback desktop and keeps LAN issuance closed', async () => {
 const directory = await mkdtemp(join(tmpdir(), 't3-paired-desktop-'));
 const database = createMigratedMemoryDatabase();
 let runtime: Awaited<ReturnType<typeof startPairedApiServers>> | undefined;
 try {
  runtime = await startPairedApiServers({ database, assetRoot: join(directory, 'assets'), configDirectory: join(directory, 'auth'), advertisedHost: '192.168.1.2', secureHostname: '127.0.0.1',
    localAddresses: () => [
      { address: '192.168.1.50', interface: 'WLAN', virtual: false },
      { address: '172.26.0.1', interface: 'vEthernet (WSL)', virtual: true },
    ] });
  const origin = runtime.origin;
  expect((await fetch(`${origin}/api/pairing/offer`, { method: 'POST', headers: { origin: 'https://evil.test' } })).status).toBe(403);
  const status = await fetch(`${origin}/api/pairing/status`, { headers: { origin } });
  const { csrf, addresses, advertisedAddress } = await status.json() as { csrf: string; addresses: { address: string; interface: string; virtual: boolean }[]; advertisedAddress: string };
  expect(addresses).toEqual([
    { address: '192.168.1.50', interface: 'WLAN', virtual: false },
    { address: '172.26.0.1', interface: 'vEthernet (WSL)', virtual: true },
  ]);
  expect(advertisedAddress).toBe('192.168.1.2');
  expect((await fetch(`${origin}/api/pairing/offer`, { method: 'POST', headers: { origin } })).status).toBe(403);
  const issued = await fetch(`${origin}/api/pairing/offer`, { method: 'POST', headers: { origin, 'x-t3-csrf': csrf } });
  expect(issued.status).toBe(200);
  const offer = await issued.json() as { payload: { endpoint: string; certificateSha256: string }; svg: string };
  expect(offer.payload.endpoint).toMatch(/^https:\/\/192\.168\.1\.2:/);
  expect(offer.svg).toContain('<svg');
  // A chosen address only changes the QR endpoint; the certificate/pin and authorizations stay.
  const chosen = await fetch(`${origin}/api/pairing/offer`, { method: 'POST', headers: { origin, 'x-t3-csrf': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ address: '192.168.1.50' }) });
  expect(chosen.status).toBe(200);
  const chosenOffer = await chosen.json() as { payload: { endpoint: string; certificateSha256: string } };
  expect(chosenOffer.payload.endpoint).toMatch(/^https:\/\/192\.168\.1\.50:/);
  expect(chosenOffer.payload.certificateSha256).toBe(offer.payload.certificateSha256);
  expect((await fetch(`${origin}/api/pairing/offer`, { method: 'POST', headers: { origin, 'x-t3-csrf': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ address: '10.9.9.9' }) })).status).toBe(403);
  expect((await fetch(`${origin}/api/pairing/offer`, { method: 'POST', headers: { origin, 'x-t3-csrf': csrf, 'content-type': 'application/json' }, body: JSON.stringify({ address: '192.168.1.50', extra: true }) })).status).toBe(403);
  expect((await fetch(`${origin}/api/sync/capabilities`)).status).toBe(200);
 } finally { await runtime?.close(); database.close(); await rm(directory, { recursive: true, force: true }); }
});
