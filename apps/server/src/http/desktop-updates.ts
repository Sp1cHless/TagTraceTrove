import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  compareT3Versions, T3_UPDATE_FEED, t3UpdateAssetUrl, verifyT3UpdateFeed,
  type T3UpdateAsset, type T3UpdateFeed,
} from '@t3/shared';

type Download = {
  asset: T3UpdateAsset;
  baseVersion: string | undefined;
  version: string;
  directory: string;
  file: string;
  etag?: string | undefined;
};
type Phase = 'idle' | 'checking' | 'downloading' | 'ready' | 'installing' | 'failed';

async function releaseRequest(url: string, signal: AbortSignal, headers?: HeadersInit): Promise<Response> {
  for (let hop = 0; hop < 4; hop++) {
    const destination = new URL(url);
    if (destination.protocol !== 'https:' || destination.port || destination.username || destination.password
      || !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(destination.hostname)) {
      throw new Error('Unexpected T3 download host.');
    }
    const response = await fetch(destination, { redirect: 'manual', signal, ...(headers ? { headers } : {}) });
    const location = response.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(response.status) || !location) return response;
    await response.body?.cancel();
    url = new URL(location, destination).href;
  }
  throw new Error('Too many T3 release redirects.');
}

async function readFeed(): Promise<T3UpdateFeed | undefined> {
  const response = await releaseRequest(T3_UPDATE_FEED, AbortSignal.timeout(10_000));
  if (response.status === 404) {
    await response.body?.cancel();
    return;
  }
  if (!response.ok || !response.body) throw new Error('GitHub could not provide the T3 update manifest.');
  let text = '';
  const decoder = new TextDecoder();
  await pipeline(response.body, new Writable({
    write(chunk: Buffer, _encoding, done) {
      text += decoder.decode(chunk, { stream: true });
      done(text.length > 32_768 ? new Error('Update manifest is too large.') : undefined);
    },
  }));
  return verifyT3UpdateFeed(text + decoder.decode());
}

async function downloadPackage(release: T3UpdateFeed, item: Download, reportBytes: (received: number) => void): Promise<void> {
  const existing = await stat(item.file).then(result => result.size, () => 0);
  const canResume = item.etag && existing > 0 && existing < item.asset.bytes;
  const response = await releaseRequest(t3UpdateAssetUrl(release, item.asset), AbortSignal.timeout(30 * 60_000),
    canResume ? { Range: 'bytes=' + existing + '-', 'If-Range': item.etag! } : undefined);
  const partial = response.status === 206 && canResume
    && response.headers.get('content-range') === 'bytes ' + existing + '-' + (item.asset.bytes - 1) + '/' + item.asset.bytes
    && response.headers.get('etag') === item.etag;
  if (!response.body || (!partial && response.status !== 200)) {
    await response.body?.cancel();
    throw new Error('GitHub could not provide the T3 update package.');
  }
  item.etag = response.headers.get('etag') ?? undefined;
  let received = partial ? existing : 0;
  const file = await open(item.file, partial ? 'a' : 'w');
  try {
    await pipeline(response.body, new Writable({
      write(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        if (received > item.asset.bytes) { done(new Error('Unexpected update package size.')); return; }
        file.writeFile(chunk).then(() => { reportBytes(received); done(); }, done);
      },
    }));
  } finally {
    await file.close();
  }
  if (received !== item.asset.bytes) throw new Error('T3 update download is incomplete.');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(item.file)) hash.update(chunk);
  if (hash.digest('hex') !== item.asset.sha256) {
    await rm(item.file, { force: true });
    throw new Error('T3 update download failed integrity verification.');
  }
}

export function createDesktopUpdates(options: { root: string; program: string; version: string }) {
  const csrf = randomBytes(32).toString('base64url');
  let phase: Phase = 'idle';
  let message: string | undefined;
  let release: T3UpdateFeed | undefined;
  let download: Download | undefined;
  let received = 0;
  let checkedAt = 0;
  let forceFull = false;

  function state() {
    const patch = forceFull ? undefined : release?.windows.patch;
    const usePatch = patch?.baseVersion === options.version;
    const asset = usePatch ? patch : release?.windows.zip;
    return { current: options.version, available: release?.version ?? null, bytes: asset?.bytes ?? 0,
      received, package: usePatch ? 'small' : 'full', phase, checkedAt, message, csrf };
  }
  function failed(cause: unknown) {
    phase = 'failed';
    message = cause instanceof Error ? cause.message : String(cause);
  }
  async function check() {
    phase = 'checking';
    try {
      const next = await readFeed();
      if (next?.version !== release?.version) forceFull = false;
      release = next && compareT3Versions(next.version, options.version) > 0 ? next : undefined;
      checkedAt = Date.now();
      phase = 'idle';
    } catch (cause) { failed(cause); }
  }
  async function prepare(target: T3UpdateFeed) {
    phase = 'downloading';
    try {
      const patch = forceFull ? undefined : target.windows.patch;
      const base = patch?.baseVersion === options.version ? patch : undefined;
      const asset = base ?? target.windows.zip;
      if (download?.asset.sha256 !== asset.sha256) {
        if (download) await rm(download.directory, { recursive: true, force: true });
        const directory = await mkdtemp(join(tmpdir(), 'T3-update-'));
        download = { asset, baseVersion: base?.baseVersion, version: target.version, directory, file: join(directory, asset.name) };
        received = 0;
      }
      await downloadPackage(target, download, bytes => { received = bytes; });
      phase = 'ready';
    } catch (cause) { failed(cause); }
  }
  function apply(item: Download) {
    phase = 'installing';
    const windows = process.env.SystemRoot ?? 'C:\\Windows';
    const log = join(options.root, 't3-update.log');
    const result = join(item.directory, 'result-' + randomBytes(8).toString('hex') + '.json');
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
      join(options.program, 'Apply-WindowsPackage.ps1'), '-Package', item.file, '-InstallRoot', options.root,
      '-Version', item.version, '-Sha256', item.asset.sha256, '-StopRunning', '-Start',
      '-ExistingShortcutsOnly', '-RemovePackage', '-NoBrowser', '-LogPath', log, '-Background', '-ResultPath', result];
    if (item.baseVersion) args.push('-BaseVersion', item.baseVersion);
    function failedInstall() {
      if (item.baseVersion) forceFull = true;
      failed(new Error('Installation could not finish. See t3-update.log in the T3 installation.'));
    }
    const deadline = Date.now() + 10 * 60_000;
    async function awaitWorker() {
      try {
        const outcome = JSON.parse(await readFile(result, 'utf8')) as { installed?: boolean };
        if (outcome.installed) {
          const installed = JSON.parse(await readFile(join(options.root, 'installation.json'), 'utf8')) as { version?: string };
          if (installed.version === item.version) { phase = 'idle'; return; }
        }
        failedInstall();
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT' || Date.now() >= deadline) failedInstall();
        else setTimeout(() => { void awaitWorker(); }, 1000).unref();
      }
    }
    const worker = spawn(join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), args,
      { windowsHide: true, cwd: item.directory, stdio: 'ignore' });
    worker.once('error', failed);
    worker.once('exit', code => {
      if (code === 0) void awaitWorker();
      else failedInstall();
    });
    worker.unref();
  }
  return async (request: Request, origin: string): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/desktop-update/')) return;
    const reply = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
    if (url.origin !== origin || request.headers.get('sec-fetch-site') !== 'same-origin'
      || request.headers.get('x-t3-desktop') !== '1') return reply({}, 403);
    if (request.method === 'GET' && url.pathname === '/api/desktop-update/status') return reply(state());
    if (request.method !== 'POST' || request.headers.get('origin') !== origin
      || request.headers.get('x-t3-csrf') !== csrf) return reply({}, 403);
    message = undefined;
    const busy = ['checking', 'downloading', 'installing'].includes(phase);
    if (!busy && phase !== 'ready' && url.pathname === '/api/desktop-update/check') void check();
    else if (!busy && phase !== 'ready' && release && url.pathname === '/api/desktop-update/download') void prepare(release);
    else if (phase === 'ready' && download && url.pathname === '/api/desktop-update/apply') apply(download);
    else return reply(state(), 409);
    return reply(state(), 202);
  };
}
