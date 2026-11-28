import { appendFile, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = path.join(root, 'build/site');
const sdk = path.join(root, 'node_modules/unkernel');
const imageDir = path.join(root, 'build/images');
await rm(site, { recursive: true, force: true });
await mkdir(path.join(site, 'images'), { recursive: true });
for (const item of ['index.html', 'sw.js', 'src', 'guest/start-desktop.sh', 'guest/desktop-session.sh', 'LICENSE', 'NOTICE.md']) {
  await cp(path.join(root, item), path.join(site, item), { recursive: true });
}
for (const item of ['_chunks', 'web.mjs', 'unkernel.wasm', 'kwvk-naga.wasm', 'virgl.wasm', 'virgl.mjs']) {
  await cp(path.join(sdk, 'dist', item), path.join(site, 'vendor/unkernel', item), { recursive: true });
}
for (const item of ['LICENSE', 'LICENSE-MIT', 'THIRD-PARTY.md']) {
  await cp(path.join(sdk, item), path.join(site, 'vendor/unkernel', item));
}
async function ifPresent(file) {
  try { return await stat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
const manifest = path.join(root, 'build/release/image-manifest.json');
if (await ifPresent(manifest)) {
  const { sha256 } = JSON.parse(await readFile(manifest, 'utf8'));
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid image manifest digest.');
  await cp(manifest, path.join(site, 'image-manifest.json'));
  // A new release also needs a worker with an empty block cache.
  await appendFile(path.join(site, 'sw.js'), '\n// Release image ' + sha256 + '\n');
}
const demoFile = path.join(imageDir, 'demo.erofs');
const demo = await ifPresent(demoFile);
let demoVersion;
if (demo) {
  if (demo.size > 850 * 1024 * 1024) throw new Error('Demo exceeds the Pages image budget.');
  const checksum = path.join(imageDir, 'demo.sha256');
  if (await ifPresent(checksum)) {
    demoVersion = (await readFile(checksum, 'utf8')).split(/\s+/)[0];
    if (!/^[0-9a-f]{64}$/.test(demoVersion)) throw new Error('Invalid compact image checksum.');
  } else {
    demoVersion = String(demo.size) + '-' + String(Math.trunc(demo.mtimeMs));
  }
  await cp(demoFile, path.join(site, 'images/demo.erofs'));
}
await writeFile(path.join(site, 'site.json'), JSON.stringify({ demo: Boolean(demo), demoVersion }) + '\n');
await writeFile(path.join(site, '.nojekyll'), '');
