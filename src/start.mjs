import { setLocalImageFiles } from './image-source.mjs';

const status = document.querySelector('#status');
const picker = document.querySelector('#picker');
const errorText = document.querySelector('#image-error');
const fileInput = document.querySelector('#image-files');
const base = new URL('../', import.meta.url);
const full = new URL('images/omarchy.erofs', base);
const repository = 'https://github.com/CJavierSaldana/omarchy-canvas';
const params = new URLSearchParams(location.search);

async function activateWorker() {
  if (!navigator.serviceWorker) throw new Error('Open the site directly in a browser that supports service workers.');
  const control = new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
  await navigator.serviceWorker.register(new URL('sw.js', base), { scope: base.pathname });
  await navigator.serviceWorker.ready;
  if (!navigator.serviceWorker.controller) await control;
  if (!crossOriginIsolated && !params.has('single')) {
    const key = 'omarchy-isolation:' + base.pathname;
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1');
      location.reload();
      return false;
    }
    throw new Error('This browser could not enable shared memory. Open the page in its own tab or use single-core mode.');
  }
  return true;
}

async function canRead(url) {
  const response = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
  const ok = response.status === 206 && /^bytes 0-0\/\d+$/.test(response.headers.get('Content-Range') || '');
  await response.body?.cancel();
  return ok;
}

async function start(image) {
  picker.hidden = true;
  status.hidden = false;
  status.textContent = 'Starting Linux in this browser…';
  const { boot } = await import('./boot.mjs');
  await boot(image);
}

async function main() {
  if (!await activateWorker()) return;
  const config = await (await fetch(new URL('site.json', base), { cache: 'no-cache' })).json();
  if (config.demo && !params.has('full')) {
    const url = new URL('images/demo.erofs', base);
    if (config.demoVersion) url.searchParams.set('v', config.demoVersion);
    if (await canRead(url)) return start(url);
  }
  if (await canRead(full)) return start(full);
  const response = await fetch(new URL('image-manifest.json', base), { cache: 'no-cache' });
  picker.hidden = false;
  document.querySelector('#diagnostics').hidden = true;
  status.hidden = true;
  if (!response.ok) {
    document.querySelector('#pick-instructions').textContent = 'The desktop image is being prepared. Check the build, then reload this page.';
    const link = document.querySelector('#release');
    link.href = repository + '/actions/workflows/image.yml';
    link.textContent = 'View image builds';
    fileInput.parentElement.hidden = true;
    return;
  }
  const manifest = await response.json();
  document.querySelector('#release').href = manifest.releaseUrl;
  document.querySelector('#pick-instructions').textContent = 'Download all ' + manifest.parts.length +
    ' image parts from the release. Select them together to start the desktop. The files stay on your device.';
  fileInput.addEventListener('change', async () => {
    if (!fileInput.files.length) return;
    fileInput.disabled = true;
    try {
      await setLocalImageFiles(fileInput.files);
      if (!await canRead(full)) throw new Error('These files do not match the image. Check the release and try again.');
      document.querySelector('#diagnostics').hidden = false;
      await start(full);
    } catch (error) { errorText.textContent = error.message; }
    finally { fileInput.disabled = false; fileInput.value = ''; }
  });
}
main().catch((error) => { status.hidden = false; status.textContent = error.message; });
