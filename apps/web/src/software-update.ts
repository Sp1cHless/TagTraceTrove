import { shallowRef } from 'vue';
import { T3_UPDATE_FEED, verifyT3UpdateFeed } from '@t3/shared';

type Phase = 'idle' | 'checking' | 'downloading' | 'ready' | 'installing' | 'failed';
type UpdateStatus = {
  current: string;
  available: string | null;
  bytes: number;
  received: number;
  package: 'small' | 'full';
  phase: Phase;
  checkedAt: number;
  message?: string;
  csrf?: string;
};
type Bridge = {
  getPlatform?: () => string;
  nativePromise?: (plugin: string, method: string, args: Record<string, unknown>) => Promise<unknown>;
};

const bridge = (globalThis as typeof globalThis & { Capacitor?: Bridge }).Capacitor;
export const isAndroidUpdate = bridge?.getPlatform?.() === 'android' && Boolean(bridge.nativePromise);
const desktopOrigin = typeof location !== 'undefined' && location.hostname === '127.0.0.1';
export const softwareUpdate = shallowRef<UpdateStatus>();
let polling: ReturnType<typeof setTimeout> | undefined;
let initialCheck: Promise<void> | undefined;
let restartDeadline = 0;

async function desktopRequest(action: string): Promise<UpdateStatus | undefined> {
  if (!desktopOrigin) return;
  const headers = { 'x-t3-desktop': '1' };
  const response = await fetch('/api/desktop-update/' + action, {
    cache: 'no-store',
    signal: AbortSignal.timeout(5000),
    ...(action === 'status' ? { headers } : {
      method: 'POST',
      headers: { ...headers, 'x-t3-csrf': softwareUpdate.value?.csrf ?? '' },
    }),
  });
  if (!response.ok && response.status !== 409) return;
  return response.json() as Promise<UpdateStatus>;
}

function watchDesktop(status: UpdateStatus | undefined) {
  if (!status) return;
  const busy = ['checking', 'downloading', 'installing'].includes(status.phase);
  const previous = softwareUpdate.value?.phase;
  if (status.phase === 'installing' && previous !== 'installing') restartDeadline = Date.now() + 10 * 60_000;
  softwareUpdate.value = status;
  if (previous === 'installing' && status.phase === 'idle' && !status.available) {
    location.reload();
  } else if (busy && polling === undefined) {
    polling = setTimeout(() => {
      polling = undefined;
      void desktopRequest('status').then(next => {
        if (!next) throw new Error('Desktop update status unavailable.');
        watchDesktop(next);
      }).catch(() => {
        if (softwareUpdate.value?.phase === 'installing' && Date.now() < restartDeadline) watchDesktop(softwareUpdate.value);
        else markError();
      });
    }, 1200);
  }
}

function markError() {
  if (softwareUpdate.value) softwareUpdate.value = { ...softwareUpdate.value, phase: 'failed' };
}

async function checkAndroid(force: boolean) {
  const current = await bridge!.nativePromise!('T3PairedTransport', 'updateVersion', {}) as { version: string; versionCode: number };
  const now = Date.now();
  const memory = softwareUpdate.value;
  if (!force && memory && now - memory.checkedAt < 6 * 60 * 60_000) return;
  softwareUpdate.value = { current: current.version, available: null, bytes: 0, received: 0, package: 'full',
    phase: 'checking', checkedAt: now };
  try {
    const response = await bridge!.nativePromise!('CapacitorHttp', 'request', {
      url: T3_UPDATE_FEED, method: 'GET', responseType: 'text', connectTimeout: 5000, readTimeout: 7000,
    }) as { status: number; data: unknown };
    if (response.status === 404) {
      softwareUpdate.value = { ...softwareUpdate.value, phase: 'idle' };
      return;
    }
    if (response.status !== 200) throw new Error('Android update manifest unavailable.');
    const release = await verifyT3UpdateFeed(typeof response.data === 'string' ? response.data : JSON.stringify(response.data));
    const newer = release.android.versionCode > current.versionCode;
    softwareUpdate.value = { ...softwareUpdate.value, phase: 'idle', available: newer ? release.version : null,
      bytes: newer ? release.android.apk.bytes : 0 };
  } catch { markError(); }
}

export async function openAndroidUpdate() {
  if (!softwareUpdate.value?.available) return;
  try {
    await bridge!.nativePromise!('T3PairedTransport', 'openUpdateApk', { version: softwareUpdate.value.available });
  } catch { markError(); }
}

export async function runDesktopUpdate(action: 'check' | 'download' | 'apply') {
  try { watchDesktop(await desktopRequest(action)); } catch { markError(); }
}

export function checkSoftwareUpdate(force = false) {
  if (initialCheck) return initialCheck;
  initialCheck = (async () => {
    try {
      if (isAndroidUpdate) { await checkAndroid(force); return; }
      const status = await desktopRequest('status');
      watchDesktop(status);
      if (status && (force || Date.now() - status.checkedAt > 6 * 60 * 60_000)) await runDesktopUpdate('check');
    } catch { markError(); }
  })().finally(() => { initialCheck = undefined; });
  return initialCheck;
}
