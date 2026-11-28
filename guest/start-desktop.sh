#!/bin/bash
set -eu
user=omarchy-test
id "$user" >/dev/null 2>&1 || useradd -m -G video,input "$user"
runtime=/run/user/$(id -u "$user")
install -d -m 0700 -o "$user" -g "$user" "$runtime"
guest_bin=/run/omarchy-test-launchers
install -d -m 0750 -o root -g "$user" "$guest_bin"
# This guest session has no systemd user manager to create application scopes.
cat >"$guest_bin/uwsm-app" <<'SH'
#!/bin/sh
if [ "$#" -ge 2 ] && [ "$1" = -- ]; then
  shift
  exec "$@"
fi
exec /usr/bin/uwsm-app "$@"
SH
chmod 0755 "$guest_bin/uwsm-app"
cat >"$guest_bin/resize-display" <<'SH'
#!/bin/bash
set -eu
export LC_ALL=C
if (( $# != 2 )) || ! [[ $1 =~ ^[1-9][0-9]{1,3}$ && $2 =~ ^[1-9][0-9]{1,3}$ ]]; then
  echo 'Expected a width and height in decimal pixels.' >&2
  exit 2
fi
width=$1 height=$2
if (( width < 64 || height < 64 || width > 4095 || height > 4095 )); then exit 2; fi
export XDG_RUNTIME_DIR="/run/user/$(id -u)"
read -r HYPRLAND_INSTANCE_SIGNATURE <"$XDG_RUNTIME_DIR/omarchy-display-instance"
export HYPRLAND_INSTANCE_SIGNATURE
size="${width}x${height}"
matches() {
  jq -e --argjson w "$width" --argjson h "$height" \
    'any(.[]; .name == "Virtual-1" and .width == $w and .height == $h and .scale == 1)' >/dev/null
}
apply_mode() {
  hyprctl eval "hl.monitor({output='Virtual-1', mode='$1', position='auto', scale=1})" >/dev/null
  for ((i=0; i<6; i++)); do
    if hyprctl -j monitors | matches; then return 0; fi
    sleep .15
  done
  return 1
}
monitor=$(hyprctl -j monitors)
if matches <<<"$monitor"; then exit 0; fi
if jq -e --arg prefix "$size@" 'any(.[] | select(.name == "Virtual-1") | .availableModes[]; startswith($prefix))' \
    <<<"$monitor" >/dev/null && apply_mode "$size@60"; then exit 0; fi
# The compositor can retain the old mode list after virtio hotplug. Recreate
# Unkernel's 60 Hz EDID detailed timing, including its exact width and height.
vblank=$(( (69 * (height + 3) + 2430) / 2431 ))
if (( vblank < 15 )); then vblank=15; fi
h_total=$((width + 160)) v_total=$((height + vblank))
clock=$(( (h_total * v_total * 60 + 5000) / 10000 ))
if (( clock > 65535 )); then exit 2; fi
printf -v mhz '%d.%02d' "$((clock / 100))" "$((clock % 100))"
mode="modeline $mhz $width $((width + 48)) $((width + 80)) $h_total $height $((height + 3)) $((height + 9)) $v_total +hsync -vsync"
if apply_mode "$mode"; then exit 0; fi
printf 'Virtual-1 did not switch to %s.\n' "$size" >&2
exit 1
SH
chmod 0755 "$guest_bin/resize-display"
test -s /etc/machine-id || tr -d '-' </proc/sys/kernel/random/uuid >/etc/machine-id
install -d /run/dbus
test -S /run/dbus/system_bus_socket || dbus-daemon --system --fork --nopidfile
/usr/lib/systemd/systemd-udevd --daemon || true
udevadm trigger --action=add --subsystem-match=input || true
udevadm trigger --action=add --subsystem-match=drm || true
udevadm settle --timeout=8 || true
test -S /run/seatd.sock || setsid -f env SEATD_VTBOUND=0 seatd -g video </dev/null >/tmp/seatd.log 2>&1
session_script=/tmp/desktop-session.sh
if [[ ! -f $session_script ]]; then session_script=/usr/local/lib/omarchy-canvas/desktop-session.sh; fi
rm -f /tmp/omarchy-desktop-ended
# Report process exits once over the root console. The desktop user only writes a
# program name and exit code to a file and never receives a root console descriptor.
# shellcheck disable=SC2016 # The detached supervisor expands its own positional arguments.
setsid -f /bin/bash -c '
  "$@" </dev/null >/tmp/desktop-session.log 2>&1
  if [[ -s /tmp/omarchy-desktop-ended ]] && read -r name status </tmp/omarchy-desktop-ended &&
     [[ $name =~ ^(Hyprland|quickshell)$ && $status =~ ^[0-9]+$ ]]; then
    printf "OMARCHY_CANVAS: desktop ended %s %s\n" "$name" "$status" >/dev/hvc0
  fi
' omarchy-supervisor setpriv --reuid "$user" --regid "$user" --init-groups env HOME="/home/$user" USER="$user" LOGNAME="$user" PATH="$guest_bin:/usr/share/omarchy/bin:/usr/local/bin:/usr/bin" LC_ALL=C.UTF-8 OMARCHY_PATH=/usr/share/omarchy XDG_RUNTIME_DIR="$runtime" XDG_SESSION_TYPE=wayland XDG_CURRENT_DESKTOP=Hyprland XDG_SESSION_DESKTOP=Hyprland LIBSEAT_BACKEND=seatd dbus-run-session -- /bin/bash "$session_script"
