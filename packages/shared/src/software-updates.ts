import { z } from 'zod';
import { T3_UPDATE_PUBLIC_KEY } from './update-key.js';

const repository = 'https://github.com/Sp1cHless/TagTraceTrove';
export const T3_UPDATE_FEED = repository + '/releases/latest/download/t3-update.json';
export const T3_RELEASES_PAGE = repository + '/releases';

const version = z.string().regex(/^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const asset = z.object({ name: z.string().max(128), bytes: z.number().int().positive().max(2_147_483_647), sha256 });
const feed = z.object({
  format: z.literal(1),
  product: z.literal('T3'),
  version,
  windows: z.object({ zip: asset, setup: asset, patch: asset.extend({ baseVersion: version }).optional() }),
  android: z.object({
    apk: asset,
    versionCode: z.number().int().positive(),
    applicationId: z.literal('com.speechless666.t3.spike'),
    signerSha256: z.literal('62916b230436fdff08764004af8acbaf47b225b6f961b137c2479f714acfbb13'),
  }),
});

export type T3UpdateFeed = z.infer<typeof feed>;
export type T3UpdateAsset = z.infer<typeof asset>;

export function compareT3Versions(left: string, right: string): number {
  const a = version.parse(left).split('.').map(Number);
  const b = version.parse(right).split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = a[index]! - b[index]!;
    if (difference) return difference;
  }
  return 0;
}

export function t3UpdateAssetUrl(release: T3UpdateFeed, file: T3UpdateAsset): string {
  return repository + '/releases/download/v' + release.version + '/' + encodeURIComponent(file.name);
}

function decode(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

export async function verifyT3UpdateFeed(envelopeText: string): Promise<T3UpdateFeed> {
  if (envelopeText.length > 32_768) throw new Error('T3 update manifest is too large.');
  const envelope = z.object({ payload: z.string().max(24_576), signature: z.string().max(100) })
    .parse(JSON.parse(envelopeText));
  const payload = decode(envelope.payload);
  const key = await crypto.subtle.importKey('spki', decode(T3_UPDATE_PUBLIC_KEY),
    { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, decode(envelope.signature), payload)) {
    throw new Error('T3 update signature is invalid.');
  }
  const release = feed.parse(JSON.parse(new TextDecoder().decode(payload)));
  const prefix = 'T3-' + release.version;
  const { zip, setup, patch } = release.windows;
  if (zip.name !== prefix + '-windows-x64.zip' || setup.name !== prefix + '-windows-x64-Setup.exe'
    || release.android.apk.name !== prefix + '.apk'
    || (patch && (patch.name !== prefix + '-windows-x64-from-' + patch.baseVersion + '.zip'
      || compareT3Versions(patch.baseVersion, release.version) >= 0 || patch.bytes >= zip.bytes))) {
    throw new Error('T3 update asset names do not match the signed release.');
  }
  return release;
}
