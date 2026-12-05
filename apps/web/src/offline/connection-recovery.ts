interface EventTargetLike {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
}

export class ServerProbeTimeout extends Error {
  constructor() {
    super('The desktop server did not respond to the health check');
    this.name = 'ServerProbeTimeout';
  }
}

/**
 * How soon a failed probe is retried, doubling to the cap. The desktop is restarted from the
 * tray while a page may still be open (or reloading from its cached copy): during that window
 * every probe fails, and the page used to sit on the saved offline copy until the slow offline
 * poll came round — measured at up to fifteen seconds after the server was already answering.
 */
export const RECOVERY_RETRY_BASE_MS = 500;
export const RECOVERY_RETRY_MAX_MS = 4_000;

export interface ConnectionRecoveryOptions {
  probe(onResponse: () => void): Promise<unknown>;
  isOffline(): boolean;
  isVisible(): boolean;
  onProbeFailure?(error: unknown): void;
  onProbeSuccess?(wasOffline: boolean): void;
  intervalMs?: number;
  /** Optional lightweight heartbeat while online, to detect desktop shutdown. */
  onlineIntervalMs?: number;
  /** Deadline for the warning only; the native request remains in flight. */
  probeTimeoutMs?: number;
  reportProbeTimeout?(): boolean;
  windowTarget: EventTargetLike;
  documentTarget: EventTargetLike;
}

/** A successful capability response is the only authority for coming back online.
 * A stalled native request may take much longer to reject: warn promptly but do
 * not stack more native probes until the original request settles. */
export function startConnectionRecovery(options: ConnectionRecoveryOptions): () => void {
  let inFlight = false;
  let stopped = false;
  let failures = 0;
  let retryTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  const clearRetry = (): void => {
    if (retryTimer !== undefined) {
      globalThis.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  };
  /** Come back fast after a failure, then settle into the slow poll. */
  const scheduleRetry = (): void => {
    if (stopped || retryTimer !== undefined) return;
    // failures counts the attempt that just failed, so the first retry uses the base delay.
    const delay = Math.min(RECOVERY_RETRY_MAX_MS, RECOVERY_RETRY_BASE_MS * 2 ** Math.min(Math.max(failures - 1, 0), 3));
    retryTimer = globalThis.setTimeout(() => {
      retryTimer = undefined;
      if (stopped) return;
      if (!options.isOffline() || !options.isVisible()) {
        failures = 0;
        return;
      }
      // The probe that failed may still be settling; try again once it has.
      if (inFlight) {
        scheduleRetry();
        return;
      }
      probe();
    }, delay);
  };
  const probe = (): void => {
    if (stopped || inFlight) return;
    inFlight = true;
    const wasOffline = options.isOffline();
    let notified = false;
    const deadline = options.probeTimeoutMs === undefined ? undefined : globalThis.setTimeout(() => {
      if (options.reportProbeTimeout?.() === false) return;
      notified = true;
      if (!stopped) {
        failures += 1;
        scheduleRetry();
        options.onProbeFailure?.(new ServerProbeTimeout());
      }
    }, options.probeTimeoutMs);
    try {
      void options.probe(() => {
        if (deadline !== undefined) globalThis.clearTimeout(deadline);
      }).then(() => {
        failures = 0;
        clearRetry();
        if (!stopped) options.onProbeSuccess?.(wasOffline || options.isOffline());
      }).catch((error: unknown) => {
        if (!notified && !stopped) {
          failures += 1;
          scheduleRetry();
          options.onProbeFailure?.(error);
        }
      }).finally(() => {
        if (deadline !== undefined) globalThis.clearTimeout(deadline);
        inFlight = false;
      });
    } catch (error) {
      if (deadline !== undefined) globalThis.clearTimeout(deadline);
      inFlight = false;
      if (!stopped) {
        failures += 1;
        scheduleRetry();
        options.onProbeFailure?.(error);
      }
    }
  };
  const onResume = (): void => probe();
  const onVisibilityChange = (): void => {
    if (options.isVisible()) probe();
  };

  probe();
  options.windowTarget.addEventListener('online', onResume);
  options.windowTarget.addEventListener('focus', onResume);
  options.documentTarget.addEventListener('visibilitychange', onVisibilityChange);
  const offlineInterval = globalThis.setInterval(() => {
    if (options.isOffline() && options.isVisible()) probe();
  }, options.intervalMs ?? 15_000);
  const onlineInterval = options.onlineIntervalMs === undefined ? undefined : globalThis.setInterval(() => {
    if (!options.isOffline() && options.isVisible()) probe();
  }, options.onlineIntervalMs);

  return () => {
    stopped = true;
    clearRetry();
    globalThis.clearInterval(offlineInterval);
    if (onlineInterval !== undefined) globalThis.clearInterval(onlineInterval);
    options.windowTarget.removeEventListener('online', onResume);
    options.windowTarget.removeEventListener('focus', onResume);
    options.documentTarget.removeEventListener('visibilitychange', onVisibilityChange);
  };
}
