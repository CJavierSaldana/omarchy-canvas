import { autoMemoryMiB, createKernel, webCpuBlocker } from 'unkernel/web';
import { attachDisplay, measureDisplay } from './display.mjs';
import { followDesktopSize, openClickTest, startDesktop } from './desktop.mjs';

export function kernelCPUOptions({ single, isPhone, threads, hasWorker, smpBlocker }) {
  if (!hasWorker) return {};
  const budget = isPhone ? 2 : 4;
  return { worker: true, cpus: single || smpBlocker ? 1 : Math.max(1, Math.min(threads || budget, budget)) };
}

export function desktopMemoryOptions(suggestedMiB) {
  // The compact guest can lose Quickshell to the Linux OOM killer at 512 MiB.
  return { memoryMiB: Math.max(1024, suggestedMiB), memoryFallbackMiB: [1024] };
}

export function guestMemoryFailure(consoleText, desktopVisible = false) {
  for (const killed of consoleText.matchAll(/Out of memory: Killed process \d+ \(([^)]+)\)/gi)) {
    const name = killed[1];
    if (!desktopVisible || /^(quickshell|hyprland)$/i.test(name)) {
      return 'Linux ran out of memory and stopped ' + name + '. Close other tabs and retry, or open the guest shell.';
    }
  }
}

function progressText(event) {
  switch (event.stage) {
    case 'download': {
      const amount = (event.loaded / 1048576).toFixed(1);
      const total = event.total ? ' of ' + (event.total / 1048576).toFixed(1) : '';
      return 'Reading ' + event.what + ' (' + amount + total + ' MiB)…';
    }
    case 'worker': return 'Linux worker started.';
    case 'compile': return 'Compiling the Linux kernel…';
    case 'compiled': return 'Linux kernel compiled.';
    case 'memory': return 'Allocating ' + event.mib + ' MiB for Linux…';
    case 'instantiate': return 'Preparing the Linux kernel…';
    case 'start': return 'Starting Linux…';
  }
}

/** Stage and failure messages belong to the caller. Keep the guest console available for diagnosis. */
export async function boot(imageURL, { stage, ready, fail, isPhone = false }) {
  const output = document.querySelector('#console');
  const form = document.querySelector('#shell');
  const command = document.querySelector('#command');
  const screen = document.querySelector('#screen');
  const diagnostics = document.querySelector('#diagnostics');
  const options = new URLSearchParams(location.search);
  const useSystemd = options.has('systemd');
  const useGraphics = !options.has('shell') && (!useSystemd || options.has('graphics'));
  const launchDesktop = useGraphics && !useSystemd;
  if (!launchDesktop) {
    document.body.classList.add('shell');
    diagnostics.open = true;
  }
  screen.hidden = !useGraphics;

  const downloads = new AbortController();
  const listeners = new AbortController();
  let vm, display, resize;
  let failed = false, presented = false, userspace = false, initReady = false;
  let phaseTimer, overallTimer, logFrame;
  let lastDownloadUpdate = -Infinity;
  let log = '', guestTail = '', previousStage = '';
  const guestInfo = {};

  function showLog() {
    logFrame = undefined;
    output.textContent = log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
    output.scrollTop = output.scrollHeight;
  }
  function append(text) {
    log = (log + text).slice(-32000);
    if (diagnostics.open && logFrame === undefined) logFrame = requestAnimationFrame(showLog);
  }
  function report(message) {
    if (failed || presented || !message || message === previousStage) return;
    previousStage = message;
    stage(message);
  }
  function clearTimers() {
    clearTimeout(phaseTimer);
    clearTimeout(overallTimer);
  }
  function failure(error, message, details) {
    if (failed) return;
    failed = true;
    clearTimers();
    append('\n' + (error?.message || String(error)) + '\n');
    diagnostics.hidden = false;
    showLog();
    // Once userspace is available its console can still inspect compositor errors.
    const snapshot = { ...guestInfo };
    try {
      const stats = vm?.stats?.();
      if (stats?.uptimeMs > 0 && stats.cpus > 0) snapshot.cpus = stats.cpus;
    } catch { /* A stopped guest can no longer supply statistics. */ }
    if (!vm || !userspace) downloads.abort();
    // Only explicitly supplied diagnostics from automatic operations belong in the report.
    // The guest console can also contain commands and output from the person using it.
    if (details) snapshot.details = String(details);
    fail(new Error(message || error?.message || String(error)), snapshot);
  }
  function deadline(ms, description) {
    clearTimeout(phaseTimer);
    phaseTimer = setTimeout(() => failure(new Error(description)), ms);
  }
  function showGuest() {
    if (failed || presented) return;
    clearTimers();
    presented = true;
    ready();
    diagnostics.hidden = launchDesktop && !diagnostics.open && !options.has('diagnostics');
    if (display && !diagnostics.open) display.focus();
  }
  async function launch() {
    try {
      await startDesktop(vm, report);
      if (failed) return;
      resize.desktopReady();
      report('Waiting for the desktop wallpaper…');
      deadline(isPhone ? 90000 : 60000, 'Omarchy started, but its wallpaper did not appear. Open the console for details, or retry.');
      await display.confirmFrame();
      if (failed) return;
      showGuest();
      if (options.get('app') === 'click-test') await openClickTest(vm);
    } catch (error) {
      failure(error, error.message.startsWith('Hyprland') ? error.message.split('\n')[0] :
        'The desktop could not start. Open the console for details.', presented ? undefined : error.message);
    }
  }
  diagnostics.addEventListener('toggle', () => {
    if (diagnostics.open) showLog();
    else if (useGraphics) screen.focus({ preventScroll: true });
  }, { signal: listeners.signal });
  try {
    overallTimer = setTimeout(() => failure(new Error('Linux did not finish starting within 15 minutes. Open the console for details.')), 15 * 60000);
    deadline(4 * 60000, 'The browser stopped reporting progress while loading Linux. Check the console and try again.');
    const initialSize = useGraphics ? (measureDisplay(screen) ?? { width: 1024, height: 576, dpi: 96 }) : null;
    const cpu = kernelCPUOptions({
      single: options.has('single'), isPhone, threads: navigator.hardwareConcurrency,
      hasWorker: typeof Worker === 'function', smpBlocker: webCpuBlocker({ worker: true }),
    });
    const memory = useGraphics ? desktopMemoryOptions(autoMemoryMiB().mib) : {};
    guestInfo.cpus = launchDesktop ? cpu.cpus || 1 : 1;
    append('\nRequested ' + guestInfo.cpus + ' Linux CPU(s)' +
      (memory.memoryMiB ? ', ' + memory.memoryMiB + ' MiB of RAM' : ', automatic RAM allocation') + '.\n');
    report('Opening the desktop image and preparing the Linux kernel…');
    vm = await createKernel({
      distro: imageURL, signal: downloads.signal,
      cmdline: `console=hvc0 rdinit=/init${useSystemd ? ' probe.systemd=1 systemd.log_target=console' : ''}`,
      ...(launchDesktop && cpu),
      ...memory,
      ...(useGraphics && { display: initialSize, gl: !options.has('software'), gpu: true }),
      onProgress(event) {
        if (failed || userspace) return;
        if (event.stage === 'memory') {
          guestInfo.memoryMiB = event.mib;
          append('\nLinux allocated ' + event.mib + ' MiB of RAM.\n');
        }
        deadline(4 * 60000, 'Linux startup stopped making progress. Open the console for details.');
        if (event.stage === 'download') {
          const now = performance.now();
          if (!event.done && now - lastDownloadUpdate < 1200) return;
          lastDownloadUpdate = now;
        }
        report(progressText(event));
      },
      log: message => append('\n' + message + '\n'),
      onDiskError(index, error) {
        failure(error, 'Linux could not read the desktop image. Check the network connection or select the image files again.',
          presented ? undefined : error?.message);
      },
    });
    if (failed) { await vm.stop(); return; }
    report('Waiting for Linux userspace…');
    deadline(isPhone ? 6 * 60000 : 4 * 60000, 'Linux did not reach userspace. Open the console for details.');
    resize = launchDesktop && followDesktopSize(vm, initialSize, message => append('\n' + message + '\n'));
    display = useGraphics && attachDisplay(screen, vm, {
      initialSize, onResize: resize ? resize.request : undefined,
      onError(error) {
        failure(error, 'The browser could not draw the guest display. Open the console for details.',
          presented ? undefined : error.message);
      },
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!command.disabled) vm.write(command.value + '\n');
      command.value = '';
    }, { signal: listeners.signal });
    for await (const chunk of vm.output.pipeThrough(new TextDecoderStream())) {
      append(chunk);
      guestTail = (guestTail + chunk).slice(-16000);
      if (!userspace && !guestInfo.graphics) {
        const earlyLog = guestTail.split('OMARCHY_WASM_PROBE:', 1)[0];
        const flag = /(?:^|\n)\[\s*[\d.]+\]\s+\[drm\] features:\s+([+-]virgl)\s/.exec(earlyLog);
        if (flag) guestInfo.graphics = flag[1];
      }
      if (!failed && useGraphics) {
        const memoryError = guestMemoryFailure(guestTail, presented);
        if (memoryError) failure(new Error(memoryError));
        const ended = /OMARCHY_CANVAS: desktop ended (Hyprland|quickshell) (\d+)\r?\n/.exec(guestTail);
        if (ended) failure(new Error(ended[1] + ' ended (status ' + ended[2] + '). Retry the desktop or open the guest shell.'));
      }
      if (!userspace && guestTail.includes('OMARCHY_WASM_PROBE: entered ARM64 userspace')) {
        userspace = true;
        report('Linux started. Preparing the Omarchy session…');
      }
      const marker = useSystemd ? 'starting upstream systemd as PID 1' : 'custom init ready';
      if (!initReady && guestTail.includes('OMARCHY_WASM_PROBE: ' + marker)) {
        initReady = true;
        userspace = true;
        command.disabled = false;
        form.querySelector('button').disabled = false;
        if (!launchDesktop) showGuest();
        else if (!failed) {
          deadline(isPhone ? 7 * 60000 : 6 * 60000, 'The guest did not finish starting the desktop. Open the console for details.');
          void launch();
        }
      }
    }
    const result = await vm.exited;
    failure(new Error('Linux stopped (' + result.kind + ', code ' + result.code + ').'));
  } catch (error) {
    if (useGraphics && /cannot allocate the kernel.s memory|WebAssembly\.Memory.*(?:allocat|memory limit)/i.test(error.message)) {
      failure(error, 'The browser could not allocate enough memory for the desktop. Close other tabs and retry, or open the guest shell.', error.message);
    } else failure(error, undefined, userspace ? undefined : error.message);
  } finally {
    clearTimers();
    listeners.abort();
    display?.dispose();
    command.disabled = true;
    form.querySelector('button').disabled = true;
  }
}
