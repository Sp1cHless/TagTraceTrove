import { onBeforeUnmount, onMounted, ref, watch, type InjectionKey, type Ref } from 'vue';
import type { MessageKey } from '../i18n.js';

const TRANSPARENCY_KEY = 't3.wallpaper-transparency';
const DEFAULT_TRANSPARENCY = 6;
const IMAGE_STORE = 'images';
const WALLPAPER_KEY = 'wallpaper';

export const wallpaperViewportKey: InjectionKey<Ref<HTMLElement | null>> = Symbol('wallpaper viewport');

function restoreTransparency(): number {
  try {
    const stored = window.localStorage.getItem(TRANSPARENCY_KEY);
    if (stored !== null && stored !== '') {
      const value = Number(stored);
      if (Number.isInteger(value) && value >= 0 && value <= 100) return value;
    }
  } catch {
    // Use the theme's default when browser storage is unavailable.
  }
  return DEFAULT_TRANSPARENCY;
}

// Keep the image with browser preferences, outside the library and offline snapshot.
async function wallpaperTransaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('t3-appearance', 1);
    request.onupgradeneeded = () => { request.result.createObjectStore(IMAGE_STORE); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(IMAGE_STORE, mode);
      const request = operation(transaction.objectStore(IMAGE_STORE));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  } finally {
    database.close();
  }
}

async function decodeWallpaper(blob: Blob): Promise<string> {
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return url;
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

export function useWallpaper() {
  const wallpaperUrl = ref<string | null>(null);
  const wallpaperTransparency = ref(restoreTransparency());
  const wallpaperBusy = ref(true);
  const wallpaperError = ref<MessageKey | null>(null);
  let disposed = false;

  watch(wallpaperTransparency, (value) => {
    try {
      window.localStorage.setItem(TRANSPARENCY_KEY, String(value));
    } catch {
      // The slider still applies to the current page.
    }
  });

  function setWallpaperUrl(url: string | null): void {
    if (wallpaperUrl.value) URL.revokeObjectURL(wallpaperUrl.value);
    wallpaperUrl.value = url;
  }

  onMounted(async () => {
    try {
      if (typeof indexedDB === 'undefined') return;
      const stored: unknown = await wallpaperTransaction('readonly', store => store.get(WALLPAPER_KEY));
      if (!(stored instanceof Blob) || disposed) return;
      const url = await decodeWallpaper(stored);
      if (disposed) URL.revokeObjectURL(url);
      else setWallpaperUrl(url);
    } catch {
      wallpaperError.value = 'settings.wallpaperLoadFailed';
    } finally {
      wallpaperBusy.value = false;
    }
  });

  async function chooseWallpaper(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file || wallpaperBusy.value) return;
    wallpaperError.value = null;
    wallpaperBusy.value = true;

    let url: string | null = null;
    try {
      url = await decodeWallpaper(file);
      if (disposed) return;
      await wallpaperTransaction('readwrite', store => store.put(file, WALLPAPER_KEY));
      if (disposed) return;
      setWallpaperUrl(url);
      url = null;
    } catch {
      wallpaperError.value = url === null ? 'settings.wallpaperInvalid' : 'settings.wallpaperSaveFailed';
    } finally {
      if (url) URL.revokeObjectURL(url);
      wallpaperBusy.value = false;
    }
  }

  async function removeWallpaper(): Promise<void> {
    if (wallpaperBusy.value) return;
    wallpaperError.value = null;
    wallpaperBusy.value = true;
    try {
      await wallpaperTransaction('readwrite', store => store.delete(WALLPAPER_KEY));
      setWallpaperUrl(null);
    } catch {
      wallpaperError.value = 'settings.wallpaperSaveFailed';
    } finally {
      wallpaperBusy.value = false;
    }
  }

  onBeforeUnmount(() => {
    disposed = true;
    setWallpaperUrl(null);
  });

  return { wallpaperUrl, wallpaperTransparency, wallpaperBusy, wallpaperError, chooseWallpaper, removeWallpaper };
}
