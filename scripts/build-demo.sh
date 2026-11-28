#!/usr/bin/env bash
# Build the compact Omarchy desktop from the verified Linux root produced by build-image.sh.
set -euo pipefail
stage_only=false
if [[ ${1:-} == --stage-only ]]; then stage_only=true; shift; fi
if (( $# != 2 || EUID != 0 )); then
  echo "Run as root on Linux: $0 [--stage-only] RESTORED_ROOT OUTPUT" >&2
  exit 2
fi
root=$(realpath -- "$1")
output=$(realpath -m -- "$2")
repo=$(cd -- "$(dirname -- "$0")/.." && pwd)
[[ -d "$root/var/lib/pacman/local" && -f "$root/usr/share/omarchy/shell/shell.qml" ]]
case "$output/" in "$root/"*) echo 'Choose an output outside the source tree.' >&2; exit 2 ;; esac
scratch=$(mktemp -d)
partial=
trap 'rm -rf -- "$scratch"; if [[ -n "$partial" ]]; then rm -f -- "$partial"; fi' EXIT
if "$stage_only"; then
  target=$output
  mkdir -p -- "$target"
  if [[ -n $(find "$target" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
    echo 'Use an empty staging directory.' >&2; exit 2
  fi
else
  target=$scratch/tree
  mkdir -p -- "$target" "$(dirname -- "$output")"
fi

python3 - "$root" "$scratch/files" <<'PY'
"""Select installed Arch packages from the verified image. Include generated cache and configuration files."""
import os
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
database = root / "var/lib/pacman/local"
packages = {}
providers = {}
for desc in sorted(database.glob("*/desc")):
    fields = {}
    for field in desc.read_text().strip().split("\n\n"):
        key, _, values = field.partition("\n")
        fields[key.strip("%")] = values.splitlines()
    name = fields["NAME"][0]
    packages[name] = (desc.parent, fields)
    for virtual in fields.get("PROVIDES", []):
        providers.setdefault(re.split(r"[<>=]", virtual)[0], name)

# Include the actual Omarchy desktop programs, their libraries and common session helpers.
# The two Omarchy packages also depend on the full hardware image and its install tools.
# Keep their files without pulling in that complete system.
seeds = """
filesystem bash coreutils util-linux shadow grep sed gawk findutils diffutils
file curl jq fd ripgrep gum perl pacman sudo dbus systemd seatd hyprland
socat inotify-tools imagemagick rsync wl-clipboard libnotify
quickshell qt6-imageformats qt6-wayland qt6-svg foot xdg-terminal-exec uwsm
nautilus gtk4 python python-gobject python-cairo ttf-jetbrains-mono-nerd-basic
ttf-liberation noto-fonts-emoji adwaita-cursors adwaita-icon-theme
networkmanager bluez-utils brightnessctl upower pipewire pipewire-audio
pipewire-pulse wireplumber xdg-utils xdg-user-dirs xdg-desktop-portal-hyprland
omarchy-keyring omarchy-hyprland-titlebars
""".split()
chosen = set()
pending = seeds[:]
while pending:
    dependency = re.split(r"[<>=]", pending.pop())[0]
    name = dependency if dependency in packages else providers.get(dependency)
    if not name:
        raise SystemExit(f"No installed provider for {dependency}")
    if name not in chosen:
        chosen.add(name)
        pending.extend(packages[name][1].get("DEPENDS", []))
chosen.update(["omarchy", "omarchy-settings"])

files = set()
def add(item):
    rel = item.relative_to(root)
    if ".." in rel.parts:
        raise SystemExit(f"Invalid package path {rel}")
    if item.exists() or item.is_symlink():
        files.add(str(rel))
def add_tree(item):
    add(item)
    if item.is_dir() and not item.is_symlink():
        for base, dirs, names in os.walk(item):
            for name in dirs + names:
                add(Path(base) / name)

for name in sorted(chosen):
    folder, _ = packages[name]
    add_tree(folder)
    paths = (folder / "files").read_text().partition("%FILES%\n")[2].partition("\n\n")[0]
    for path in paths.splitlines():
        if path.startswith(("usr/include/", "usr/share/man/", "usr/share/doc/", "usr/share/gtk-doc/")):
            continue
        add(root / path.rstrip("/"))

# Package hooks generate these outside the package file lists. Imported installer
# defaults in /etc/skel set up Hyprland and Omarchy's theme for the new desktop user.
for path in ["etc", "usr/share/mime", "usr/local/lib/omarchy-canvas"]:
    add_tree(root / path)
for path in ["root", "dev", "proc", "sys", "run", "tmp", "home", "mnt", "srv", "opt",
             "var/lib/pacman/local/ALPM_DB_VERSION", "usr/lib/kw-distro", "usr/lib/kw-image",
             "usr/lib/locale/locale-archive", "usr/share/glib-2.0/schemas/gschemas.compiled",
             "usr/share/applications/mimeinfo.cache", "usr/lib/gio/modules/giomodule.cache"]:
    add(root / path)
for pattern in ["usr/lib/gdk-pixbuf-2.0/*/loaders.cache", "usr/share/icons/*/icon-theme.cache"]:
    for item in root.glob(pattern):
        if str(item.parent.relative_to(root)) in files:
            add(item)
with open(sys.argv[2], "wb") as stream:
    for path in sorted(files):
        stream.write(os.fsencode(path) + b"\0")
print(f"Staging {len(chosen)} packages and Omarchy configuration", file=sys.stderr)
PY

tar -C "$root" --xattrs --no-recursion --null -T "$scratch/files" -cf - |
  tar -C "$target" --xattrs --numeric-owner -xpf -
install -Dm755 "$repo/guest/kw-init" "$target/usr/local/sbin/kw-init"
for script in start-desktop.sh desktop-session.sh; do
  install -Dm755 "$repo/guest/$script" "$target/usr/local/lib/omarchy-canvas/$script"
done
install -Dm755 "$repo/guest/omarchy-click-test.py" "$target/usr/local/bin/omarchy-click-test"
install -Dm644 "$repo/guest/omarchy-click-test.desktop" "$target/usr/share/applications/omarchy-click-test.desktop"
printf 'omarchy-4.5.0-aarch64-canvas-demo\n' > "$target/usr/lib/kw-image"
# Use the terminal included in this edition.
install -d "$target/etc/skel/.config"
printf 'foot.desktop\n' > "$target/etc/skel/.config/xdg-terminals.list"
for path in usr/bin/{Hyprland,quickshell,foot,nautilus,python3} usr/share/omarchy/shell/shell.qml; do
  [[ -e "$target/$path" ]]
done
if "$stage_only"; then exit 0; fi
partial=$(mktemp --tmpdir="$(dirname -- "$output")" .omarchy-demo-XXXXXXXX)
mkfs.erofs --quiet -L kwroot -U 06ec072d-a090-4e68-9769-92200cf06759 -T 1793836800 \
  -zzstd,level=9 -C131072 -Efragments "$partial" "$target"
fsck.erofs "$partial"
chmod 0644 "$partial"
mv -f -- "$partial" "$output"
partial=
(cd -- "$(dirname -- "$output")" && sha256sum "$(basename -- "$output")")
