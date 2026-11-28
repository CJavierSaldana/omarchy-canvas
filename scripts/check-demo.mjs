import { resolve } from 'node:path';
import { createKernel } from 'unkernel/node';

const path = process.argv[2];
if (!path) throw new Error('Usage: node scripts/check-demo.mjs IMAGE.erofs');
const vm = await createKernel({
  distro: resolve(path), cmdline: 'console=hvc0 rdinit=/init', worker: true, cpus: 4,
});
const deadline = setTimeout(() => void vm.stop(), 120000);
const reader = vm.output.pipeThrough(new TextDecoderStream()).getReader();
let recent = '';
async function run(command, user = 'root') {
  const result = await vm.exec('/bin/bash', ['-euo', 'pipefail', '-c', command], { user, cwd: '/', timeout: 60000 });
  process.stdout.write(result.stdout || '');
  if (result.exitCode) throw new Error(`Guest command failed (${result.exitCode}). ${result.stderr}`);
}
try {
  while (!recent.includes('OMARCHY_WASM_PROBE: custom init ready')) {
    const { done, value } = await reader.read();
    if (done) throw new Error('Guest stopped before shell startup.\n' + recent);
    recent = (recent + value).slice(-4096);
  }
  await run(`
    cat /usr/lib/kw-image
    pacman -Q omarchy hyprland quickshell gtk4 nautilus foot
    for binary in socat inotifywait magick rsync wl-copy notify-send omarchy-menu omarchy-shell jq md5sum timeout setsid uwsm-app gtk-launch xdg-terminal-exec; do
      command -v "$binary" >/dev/null
    done
    omarchy-menu help >/dev/null
    test -s /usr/share/omarchy/shell/shell.qml
    test -s /usr/share/omarchy/themes/tokyo-night/backgrounds/1-winding-road.webp
    test -x /usr/local/bin/omarchy-click-test
    test -s /usr/share/applications/omarchy-click-test.desktop
    test -x /usr/local/lib/omarchy-canvas/desktop-session.sh
    useradd -m -G input,video omarchy-test
    install -d -m 0700 -o omarchy-test -g omarchy-test /run/demo-smoke
  `);
  await run(`
    export HOME=/home/omarchy-test XDG_RUNTIME_DIR=/run/demo-smoke
    test -s "$HOME/.config/hypr/hyprland.lua"
    grep -Fxq foot.desktop "$HOME/.config/xdg-terminals.list"
    foot --version
    Hyprland --version
    quickshell --version
    # Nautilus opens a display even to print its version. Verify the loader here.
    /lib/ld-linux-aarch64.so.1 --list /usr/bin/nautilus >/dev/null
    python3 -c 'import gi; gi.require_version("Gtk","4.0"); from gi.repository import Gtk; print("GTK", Gtk.get_major_version())'
    python3 -c 'import runpy; runpy.run_path("/usr/local/bin/omarchy-click-test")'
  `, 'omarchy-test');
  console.log('Guest shell, Omarchy packages, GUI libraries, and application launchers passed.');
} finally {
  clearTimeout(deadline);
  reader.releaseLock();
  await vm.stop();
}
