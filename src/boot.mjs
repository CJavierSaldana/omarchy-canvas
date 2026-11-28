import { checkSupport, createKernel } from '../vendor/unkernel/web.mjs';
import { attachDisplay, measureDisplay } from './display.mjs';
import { followDesktopSize, openClickTest, startDesktop } from './desktop.mjs';

export async function boot(imageURL = new URL('../images/omarchy.erofs', import.meta.url)) {
  const status = document.querySelector('#status');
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

  function setStatus(message) {
    status.textContent = message;
    status.hidden = !message;
  }

  let log = '';
  function showLog() {
    output.textContent = log.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r/g, '');
    output.scrollTop = output.scrollHeight;
  }

  diagnostics.addEventListener('toggle', () => {
    if (diagnostics.open) showLog();
    else if (useGraphics) screen.focus({ preventScroll: true });
  });

  try {
    const support = await checkSupport();
    if (!support.ok) throw new Error(support.problems.join(', '));
    const initialSize = useGraphics ? (measureDisplay(screen) ?? { width: 1024, height: 576, dpi: 96 }) : null;
    const vm = await createKernel({
      distro: imageURL,
      cmdline: `console=hvc0 rdinit=/init${useSystemd ? ' probe.systemd=1 systemd.log_target=console' : ''}`,
      ...(useGraphics && { display: initialSize, gl: true, gpu: true }),
      ...(launchDesktop && !options.has('single') && crossOriginIsolated && { worker: true, cpus: 4 }),
    });
    setStatus(useSystemd ? 'Starting systemd…' : 'Starting the Omarchy guest…');
    const resize = launchDesktop && followDesktopSize(vm, initialSize, (message) => {
      log = (log + '\n' + message + '\n').slice(-26000);
      if (diagnostics.open) showLog();
    });
    const display = useGraphics && attachDisplay(screen, vm, {
      initialSize, onResize: resize ? resize.request : undefined,
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!command.disabled) vm.write(`${command.value}\n`);
      command.value = '';
    });
    let ready = false;
    for await (const chunk of vm.output.pipeThrough(new TextDecoderStream())) {
      log = (log + chunk).slice(-26000);
      if (diagnostics.open) showLog();
      if (!ready && log.includes('OMARCHY_WASM_PROBE: custom init ready')) {
        ready = true;
        command.disabled = false;
        form.querySelector('button').disabled = false;
        if (launchDesktop) {
          setStatus('Starting the desktop…');
          startDesktop(vm, setStatus).then(() => {
            resize.desktopReady();
            setStatus('');
            diagnostics.hidden = !diagnostics.open && !options.has('diagnostics');
            if (!diagnostics.open) display.focus();
            if (options.get('app') === 'click-test') {
              openClickTest(vm).catch(error => setStatus(error.message));
            }
          }).catch((error) => setStatus(`Desktop startup failed. ${error.message}`));
        } else setStatus('Guest console ready.');
      }
    }
    const result = await vm.exited;
    diagnostics.hidden = false;
    command.disabled = true;
    form.querySelector('button').disabled = true;
    setStatus(`Guest stopped (${result.kind}, code ${result.code}).`);
  } catch (error) {
    diagnostics.hidden = false;
    setStatus(`Boot failed. ${error.message}`);
  }
}
