#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export async function packageImage(input, out, manifestPath, {
  tag = 'omarchy-4.5.0-image-v1',
  repository = 'CJavierSaldana/omarchy-canvas',
  partSize = 256 * 1024 * 1024,
  blockSize = 256 * 1024,
  assetBase
} = {}) {
  if (!Number.isSafeInteger(blockSize) || blockSize <= 0 ||
      !Number.isSafeInteger(partSize) || partSize < blockSize || partSize % blockSize !== 0) {
    throw new Error('partSize must be a positive multiple of blockSize.');
  }
  if (assetBase && !/^https:\/\//i.test(assetBase)) throw new Error('assetBase must use HTTPS.');
  const size = (await stat(input)).size;
  if (!size) throw new Error('The image is empty.');
  await mkdir(out, { recursive: true });
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const parts = [];
  const blockHashes = [];
  const fullHash = createHash('sha256');
  const file = await open(input, 'r');
  const buffer = Buffer.allocUnsafe(blockSize);
  try {
    for (let start = 0; start < size; start += partSize) {
      const name = 'omarchy.erofs.part-' + String(parts.length + 1).padStart(3, '0');
      const length = Math.min(partSize, size - start);
      const hash = createHash('sha256');
      const outputPath = path.join(out, name);
      const tmp = outputPath + '.' + process.pid + '.partial';
      const part = await open(tmp, 'wx');
      try {
        for (let offset = 0; offset < length; offset += blockSize) {
          const bytes = buffer.subarray(0, Math.min(blockSize, length - offset));
          let done = 0;
          while (done < bytes.length) {
            const result = await file.read(bytes, done, bytes.length - done, start + offset + done);
            if (!result.bytesRead) throw new Error('The image changed during packaging.');
            done += result.bytesRead;
          }
          fullHash.update(bytes);
          hash.update(bytes);
          blockHashes.push(createHash('sha256').update(bytes).digest('hex'));
          await part.writeFile(bytes);
        }
      } catch (error) {
        await rm(tmp, { force: true });
        throw error;
      } finally {
        await part.close();
      }
      await rename(tmp, outputPath);
      parts.push({ name, size: length, sha256: hash.digest('hex') });
    }
  } finally {
    await file.close();
  }
  const manifest = {
    version: 1, name: 'omarchy.erofs', size, sha256: fullHash.digest('hex'),
    releaseUrl: 'https://github.com/' + repository + '/releases/tag/' + encodeURIComponent(tag),
    ...(assetBase ? { assetBase } : {}), partSize, blockSize, parts, blockHashes
  };
  const tmp = manifestPath + '.' + process.pid + '.partial';
  await writeFile(tmp, JSON.stringify(manifest, null, 2) + '\n');
  await rename(tmp, manifestPath);
  return manifest;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      manifest: { type: 'string', default: 'image-manifest.json' },
      tag: { type: 'string' }, repository: { type: 'string' }, 'asset-base': { type: 'string' }
    }
  });
  if (positionals.length !== 2) {
    throw new Error('Usage: node scripts/package-image.mjs IMAGE PART_DIRECTORY [--manifest FILE] [--tag TAG] [--asset-base HTTPS_DIRECTORY]');
  }
  const result = await packageImage(positionals[0], positionals[1], values.manifest, {
    tag: values.tag, repository: values.repository, assetBase: values['asset-base']
  });
  console.log('Packaged ' + result.size + ' bytes in ' + result.parts.length + ' parts. SHA-256 ' + result.sha256);
}
