import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const site = path.join(root, 'build/site');
const sdk = path.join(root, 'node_modules/unkernel');
const imageDir = path.join(root, 'build/images');
await rm(site, { recursive: true, force: true });
await mkdir(path.join(site, 'images'), { recursive: true });
for (const item of ['index.html', 'sw.js', 'src', 'assets', 'guest/start-desktop.sh', 'guest/desktop-session.sh', 'LICENSE', 'NOTICE.md']) {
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
// A returning tab must use compatible versions of the launcher, renderer, and guest scripts.
const sources = (await readdir(path.join(site, 'src'))).filter(name => name.endsWith('.mjs')).sort();
const revisionHash = createHash('sha256');
for (const name of [...sources.map(name => 'src/' + name), 'src/launcher.css', 'guest/desktop-session.sh', 'guest/start-desktop.sh']) {
  revisionHash.update(await readFile(path.join(site, name)));
}
const revision = revisionHash.digest('hex').slice(0, 16);
for (const name of sources) {
  const source = path.join(site, 'src', name);
  const code = await readFile(source, 'utf8');
  await writeFile(source, code.replace(/(['"])(\.\/[^'"]+\.mjs)\1/g, '$1$2?v=' + revision + '$1'));
}
const pagePath = path.join(site, 'index.html');
const page = await readFile(pagePath, 'utf8');
await writeFile(pagePath, page.replace(/(\.\/src\/(?:start\.mjs|launcher\.css))"/g, '$1?v=' + revision + '"'));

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
let demoFileName;
if (demo) {
  if (demo.size > 850 * 1024 * 1024) throw new Error('Demo exceeds the Pages image budget.');
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(demoFile)) digest.update(bytes);
  const hash = digest.digest('hex');
  const checksum = path.join(imageDir, 'demo.sha256');
  if (await ifPresent(checksum)) {
    const expected = (await readFile(checksum, 'utf8')).split(/\s+/)[0];
    if (expected !== hash) throw new Error('Compact image checksum mismatch.');
  }
  demoFileName = 'images/demo-' + hash + '.erofs';
  await cp(demoFile, path.join(site, demoFileName));
}
await writeFile(path.join(site, 'site.json'), JSON.stringify({ demo: Boolean(demo), demoFile: demoFileName }) + '\n');
await writeFile(path.join(site, '.nojekyll'), '');
