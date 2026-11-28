async function readScript(name) {
  const response = await fetch(new URL(`../guest/${name}`, import.meta.url), { cache: 'no-cache' });
  if (!response.ok) throw new Error(`Could not load ${name} (HTTP ${response.status}).`);
  return response.text();
}

/** Start the guest's desktop, then wait for its own readiness check. */
export async function startDesktop(vm, onStatus) {
  const [root, session] = await Promise.all([readScript('start-desktop.sh'), readScript('desktop-session.sh')]);
  const exec = (shell, args = [], timeout = 120000) =>
    vm.exec('/bin/bash', ['-c', shell, 'omarchy', ...args], { user: 'root', cwd: '/', timeout });
  onStatus('Starting the Omarchy display.');
  const setup = await exec('rm -f /tmp/omarchy-desktop-{ready,failed,reason} /tmp/omarchy-compositor-failure.log && printf "%s" "$1" >/tmp/desktop-session.sh && /bin/bash -c "$2"', [session, root]);
  if (setup.exitCode !== 0) throw new Error(setup.stderr || setup.stdout || 'Could not start the desktop.');
  onStatus('Loading the wallpaper, bar, and menu.');
  const check = await exec(`
    for ((i=0; i<210; i++)); do
      test -f /tmp/omarchy-desktop-ready && exit 0
      test -f /tmp/omarchy-desktop-failed && break
      sleep 1
    done
    if test -s /tmp/omarchy-desktop-reason; then cat /tmp/omarchy-desktop-reason; fi
    if test -s /tmp/omarchy-compositor-failure.log; then cat /tmp/omarchy-compositor-failure.log; fi
    tail -c 1600 /tmp/desktop-session.log /tmp/omarchy-shell.log 2>/dev/null
    exit 1
  `, [], 240000);
  if (check.exitCode !== 0) throw new Error(check.stdout || check.stderr || 'The desktop did not start.');
}

/** Ask Hyprland to start the GTK test in its existing desktop session. */
export async function openClickTest(vm) {
  const result = await vm.exec('/bin/bash', ['-ec', `
    export XDG_RUNTIME_DIR="/run/user/$(id -u)"
    read -r HYPRLAND_INSTANCE_SIGNATURE <"$XDG_RUNTIME_DIR/omarchy-display-instance"
    export HYPRLAND_INSTANCE_SIGNATURE
    test -x /usr/local/bin/omarchy-click-test
    hyprctl dispatch 'hl.dsp.exec_cmd("/usr/local/bin/omarchy-click-test")'
  `], { user: 'omarchy-test', cwd: '/', timeout: 15000 });
  if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || 'Could not launch Omarchy Click Test.');
}

/** Hyprland can keep its old mode after a virtio hotplug. Switch it if necessary. */
export function followDesktopSize(vm, initialSize, report) {
  let requested = initialSize;
  let attempts = 0;
  let ready = false;
  let busy = false;
  let stopped = false;
  let timer;
  const matches = (target) => {
    const mode = vm.gl?.gpu?.scanout ?? vm.display?.mode;
    return mode && mode.width === target.width && mode.height === target.height;
  };
  function schedule(delay) {
    clearTimeout(timer);
    if (ready && !stopped) timer = setTimeout(checkMode, delay);
  }
  async function checkMode() {
    if (stopped || busy || !requested || matches(requested)) return;
    const target = requested;
    attempts++;
    busy = true;
    let detail;
    try {
      const result = await vm.exec('/run/omarchy-test-launchers/resize-display',
        [String(target.width), String(target.height)], { user: 'omarchy-test', cwd: '/', timeout: 10000 });
      detail = result.stderr?.trim() || result.stdout?.trim();
    } catch (error) {
      detail = error.message;
    } finally {
      busy = false;
    }
    if (stopped) return;
    if (target !== requested || attempts < 3) schedule(500);
    else if (!matches(target)) report(`Display resize to ${target.width}×${target.height} is pending. ${detail || ''}`);
  }
  const stop = () => { stopped = true; clearTimeout(timer); };
  vm.exited.then(stop, stop);
  return {
    request(size) { requested = size; attempts = 0; schedule(450); },
    desktopReady() { ready = true; schedule(450); },
  };
}
