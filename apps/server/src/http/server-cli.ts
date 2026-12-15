import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveServerBinding } from './server-launch-config.js';
import { startApiServer } from './server.js';
import { createDesktopUpdates } from './desktop-updates.js';
import { applyStagedRestore, readSystemSettings } from './system-routes.js';

function parsePort(value: string | undefined): number {
  const port = Number(value ?? '8765');
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error('T3_PORT must be an integer between 0 and 65535');
  }
  return port;
}

const { hostname } = resolveServerBinding(process.env);

const databasePath = resolve(
  process.env.T3_DATA_DIR ?? '.data',
  process.env.T3_DB_NAME ?? 'library.db',
);
// Built web app, one directory up from this package (`apps/web/dist`). Served
// from the API origin so a production run is a single process on one port.
// Override with T3_STATIC_ROOT; pass an empty value to disable hosting.
const defaultStaticRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../web/dist');
const staticRoot = process.env.T3_STATIC_ROOT === undefined && existsSync(defaultStaticRoot)
  ? defaultStaticRoot
  : (process.env.T3_STATIC_ROOT || undefined);
// A restore uploaded through the System page waits here: the live database is only replaced
// while nothing has it open, which is exactly this moment.
const restored = applyStagedRestore(dirname(databasePath), databasePath);
if (restored) {
  console.log(`Restored the library from a staged backup (${restored.entryCount ?? '?'} entries, `
    + `${restored.producerCount ?? '?'} authors); the replaced library was copied to `
    + `${restored.preRestoreBackup ?? 'nowhere (there was no database)'}.`);
}
const settings = readSystemSettings(dirname(databasePath)).settings;
const installRoot = process.platform === 'win32' ? process.env.T3_MANAGED_INSTALL_ROOT : undefined;
const program = process.env.T3_MANAGED_PROGRAM;
const installedVersion = process.env.T3_MANAGED_VERSION;

const runtime = await startApiServer({
  databasePath,
  hostname,
  port: parsePort(process.env.T3_PORT),
  ...(staticRoot ? { staticRoot } : {}),
  ...(installRoot && program && installedVersion
    ? { desktopUpdate: createDesktopUpdates({ root: installRoot, program, version: installedVersion }) } : {}),
  ...(process.env.T3_PAIRED_HOST && settings.autoAllowMobileConnection ? { securePairing: { advertisedHost: process.env.T3_PAIRED_HOST,
    configDirectory: resolve(process.env.T3_PAIRING_CONFIG_DIR ?? resolve(dirname(databasePath), 'private-authorization')),
    port: parsePort(process.env.T3_TLS_PORT ?? '8766'), } } : {}),
});

console.log(`T3 API listening at ${runtime.origin}`);
if (process.env.T3_OPEN_BROWSER === '1' && process.platform === 'win32') {
  // One-shot: open the default browser at the running app (used by T3.bat).
  spawn('cmd', ['/c', 'start', '', runtime.origin], { detached: true, stdio: 'ignore' }).unref();
}

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  await runtime.close();
}

process.once('SIGINT', () => {
  void shutdown().then(() => process.exit(0));
});
process.once('SIGTERM', () => {
  void shutdown().then(() => process.exit(0));
});
if (process.env.T3_LAUNCHER_CONTROL === '1') {
  process.stdin.once('data', () => {
    void shutdown().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
  });
}
