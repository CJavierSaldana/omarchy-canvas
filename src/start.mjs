import { buildIssueURL } from './issue-report.mjs';
import { isPhone, rememberReload, resumeAfterReload } from './launch-policy.mjs';

const $ = (id) => document.getElementById(id);
const panel = $('launch-panel');
const picker = $('picker');
const diagnostics = $('diagnostics');
const startButton = $('start-live');
const fileInput = $('image-files');
const base = new URL('../', import.meta.url);
const full = new URL('images/omarchy.erofs', base);
const repository = 'https://github.com/CJavierSaldana/omarchy-canvas';
const params = new URLSearchParams(location.search);
const phone = isPhone(navigator);
const resumeKey = 'omarchy-launch:' + location.pathname + location.search;
let storage;
try { storage = window.sessionStorage; } catch { /* Private storage may be disabled. */ }
const resumed = resumeAfterReload(storage, resumeKey, performance.getEntriesByType('navigation')[0]?.type, Date.now());
let timer;
let launched = false;
let startedAt;
let lastStage = 'Loading the launcher';
let diskMode = params.has('full') ? 'full image' : 'default image';

function elapsedTime() {
  if (startedAt === undefined) return '';
  const seconds = Math.floor((performance.now() - startedAt) / 1000);
  return Math.floor(seconds / 60) + 'm ' + String(seconds % 60).padStart(2, '0') + 's';
}

function reportLink(id, message, snapshot, stage = lastStage) {
  const modes = [diskMode, ...['software', 'single', 'shell', 'systemd', 'graphics', 'diagnostics'].filter(flag => params.has(flag))];
  if (params.get('app') === 'click-test') modes.push('click test');
  $(id).href = buildIssueURL({
    ...snapshot, message, stage, elapsed: elapsedTime(), modes, userAgent: navigator.userAgent,
    build: new URL(import.meta.url).searchParams.get('v'),
  }).href;
  $(id).hidden = false;
}

function stage(message) {
  lastStage = message;
  panel.hidden = false;
  panel.dataset.state = 'loading';
  $('launch-title').textContent = 'Starting Omarchy';
  $('status').textContent = message;
  startButton.hidden = true;
  $('retry-boot').hidden = true;
  if (timer === undefined) {
    startedAt = performance.now();
    function tick() {
      $('elapsed').textContent = elapsedTime() + ' elapsed'
        + (performance.now() - startedAt >= 15000 ? ' · Keep this tab open during startup.' : '');
    }
    tick();
    timer = setInterval(tick, 1000);
  }
}
function stopTimer() {
  clearInterval(timer);
  timer = undefined;
}
function ready() {
  stopTimer();
  panel.hidden = true;
}
function fail(error, snapshot) {
  stopTimer();
  panel.hidden = false;
  panel.dataset.state = 'error';
  picker.hidden = true;
  $('launch-title').textContent = 'Desktop could not start';
  $('elapsed').textContent = startedAt === undefined ? '' : elapsedTime() + ' elapsed';
  $('status').setAttribute('role', 'alert');
  $('status').setAttribute('aria-live', 'assertive');
  const message = error?.message || String(error);
  $('status').textContent = message;
  reportLink('report-issue', message, snapshot);
  if (!params.has('software') && /Hyprland|draw the guest display|visible desktop|wallpaper/i.test(message)) {
    const softwareURL = new URL(location.href);
    softwareURL.searchParams.set('software', '1');
    $('graphics-recovery').querySelector('a').href = softwareURL;
    $('graphics-recovery').hidden = false;
  }
  $('retry-boot').hidden = false;
  startButton.hidden = true;
}

async function prepareWorker() {
  let worker;
  let timerId;
  let onControl;
  try {
    worker = navigator.serviceWorker;
    if (!worker) return false;
    const control = new Promise((resolve) => {
      onControl = resolve;
      worker.addEventListener('controllerchange', resolve, { once: true });
    });
    const prepare = async () => {
      await worker.register(new URL('sw.js', base), { scope: base.pathname });
      if (!worker.controller) await control;
      return Boolean(worker.controller);
    };
    return await Promise.race([
      prepare(),
      new Promise((resolve) => { timerId = setTimeout(() => resolve(false), 15000); }),
    ]);
  } catch { return false; }
  finally {
    clearTimeout(timerId);
    if (onControl) worker.removeEventListener('controllerchange', onControl);
  }
}

async function request(url, options) {
  try { return await fetch(url, { ...options, signal: AbortSignal.timeout(45000) }); }
  catch { throw new Error('Could not read ' + url.pathname.split('/').pop() + '. Check your connection and retry.'); }
}
async function canRead(url) {
  const response = await request(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
  const ok = response.status === 206 && /^bytes 0-0\/\d+$/.test(response.headers.get('Content-Range') || '');
  await response.body?.cancel();
  return ok;
}
async function start(image) {
  picker.hidden = true;
  diagnostics.hidden = false;
  if (!params.has('shell')) {
    const shellURL = new URL(location.href);
    shellURL.searchParams.set('shell', '1');
    shellURL.searchParams.delete('systemd');
    $('shell-link').href = shellURL;
    $('shell-recovery').hidden = false;
  }
  stage('Loading the Linux runtime…');
  const { boot } = await import('./boot.mjs');
  await boot(image, {
    stage, fail, isPhone: phone,
    ready() { lastStage = 'Guest running'; ready(); },
  });
}

async function main() {
  if (launched) return;
  launched = true;
  stage('Checking browser support…');
  if (typeof globalThis.WebAssembly?.Suspending !== 'function' || typeof globalThis.WebAssembly?.promising !== 'function') {
    throw new Error('This browser needs WebAssembly JSPI to run Linux. Update your browser or open this page in another browser with JSPI support.');
  }
  const { checkSupport } = await import('unkernel/web');
  const support = await checkSupport();
  if (!support.ok) throw new Error('This browser could not run the Linux compatibility test. ' + support.problems.join('. '));
  stage('Preparing the browser for Linux…');
  const controlled = await prepareWorker();
  if (controlled && !globalThis.crossOriginIsolated && !params.has('single') && !resumed &&
      rememberReload(storage, resumeKey, Date.now())) {
    stage('Reloading the page to enable shared memory…');
    location.reload();
    return;
  }
  stage('Finding the Linux disk image…');
  const configResponse = await request(new URL('site.json', base), { cache: 'no-cache' });
  if (!configResponse.ok) throw new Error('Could not load the site configuration. Check your connection and retry.');
  const config = await configResponse.json();
  if (config.demo && !params.has('full')) {
    diskMode = 'compact image';
    // The SDK validates the first disk range when it opens the image.
    return start(new URL(config.demoFile || 'images/demo.erofs', base));
  }
  diskMode = 'full image';
  let source;
  if (controlled) source = await import('./image-source.mjs');
  if (await canRead(full)) return start(full);
  if (!controlled) throw new Error('To select a full disk image, open this page in its own tab and allow service workers.');
  const response = await request(new URL('image-manifest.json', base), { cache: 'no-cache' });
  ready();
  picker.hidden = false;
  diagnostics.hidden = true;
  if (!response.ok) {
    $('pick-instructions').textContent = 'The desktop image is being prepared. Check the build, then reload this page.';
    $('release').href = repository + '/actions/workflows/image.yml';
    $('release').textContent = 'View image builds';
    fileInput.parentElement.hidden = true;
    return;
  }
  const manifest = await response.json();
  $('release').href = manifest.releaseUrl;
  $('pick-instructions').textContent = 'Download all ' + manifest.parts.length +
    ' image parts from the release. Select them together to start the desktop. The files stay on your device.';
  fileInput.addEventListener('change', async () => {
    if (!fileInput.files.length) return;
    $('image-error').textContent = '';
    $('image-report').hidden = true;
    fileInput.disabled = true;
    try {
      await source.setLocalImageFiles(fileInput.files);
      if (!await canRead(full)) throw new Error('These files do not match the image. Check the release and try again.');
      await start(full);
    } catch (error) {
      if (picker.hidden) fail(error);
      else {
        $('image-error').textContent = error.message;
        reportLink('image-report', error.message, undefined, 'Selecting the full image');
      }
    } finally {
      fileInput.disabled = false;
      fileInput.value = '';
    }
  });
}
const launch = () => main().catch(fail);
if (phone && !resumed) {
  panel.dataset.state = 'preview';
  $('preview-image').src = $('preview-image').dataset.src;
  $('status').textContent = 'Start a real Linux desktop on this phone. The first boot can take a few minutes.';
  diagnostics.hidden = true;
  startButton.hidden = false;
  startButton.addEventListener('click', launch, { once: true });
} else {
  launch();
}
$('retry-boot').addEventListener('click', (event) => {
  event.preventDefault();
  if (phone) rememberReload(storage, resumeKey, Date.now());
  location.reload();
});
