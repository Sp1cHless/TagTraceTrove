import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { T3_UPDATE_PUBLIC_KEY } from '../../packages/shared/src/update-key.ts';

const [keyPath, inputPath, outputPath] = process.argv.slice(2);
const key = createPrivateKey(readFileSync(keyPath));
const embedded = createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64');
if (embedded !== T3_UPDATE_PUBLIC_KEY) throw new Error('Update signing key does not match the public key bundled in T3.');
if (inputPath) {
  const payload = readFileSync(inputPath);
  const signature = sign('sha256', payload, { key, dsaEncoding: 'ieee-p1363' });
  writeFileSync(outputPath, JSON.stringify({ payload: payload.toString('base64'), signature: signature.toString('base64') }) + '\n', { flag: 'wx' });
}
