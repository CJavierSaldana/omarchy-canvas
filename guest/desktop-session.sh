#!/bin/bash
set -eu
trap 'touch /tmp/omarchy-desktop-failed' EXIT
cd "$HOME"
state_dir="$HOME/.local/state/omarchy"
current="$state_dir/current"
crash_dir="${XDG_CACHE_HOME:-$HOME/.cache}/hyprland"
mkdir -p "$current" "$crash_dir"
select_display_card() {
  local card connector status has_connector unknown fallback=''
  for card in /dev/dri/card[0-9]*; do
    [[ -c $card && -r $card && -w $card ]] || continue
    has_connector=false
    unknown=false
    for connector in /sys/class/drm/"${card##*/}"-*/status; do
      [[ -r $connector ]] || continue
      has_connector=true
      if read -r status <"$connector"; then
        case $status in
          connected) printf '%s\n' "$card"; return 0 ;;
          unknown) unknown=true ;;
        esac
      fi
    done
    if [[ -z $fallback && ( $has_connector == false || $unknown == true ) ]]; then fallback=$card; fi
  done
  if [[ $1 == final && -n $fallback ]]; then printf '%s\n' "$fallback"; return 0; fi
  return 1
}
# Run the permissions check as the desktop user. Device names can change on a fresh boot.
card=''
for ((attempt=0; attempt<24; attempt++)); do
  policy='wait'
  # Linux can report "unknown" for a working virtio Virtual-1 connector.
  if (( attempt >= 2 )); then policy=final; fi
  if [[ -S /run/seatd.sock && -w /run/seatd.sock ]] && card=$(select_display_card "$policy"); then break; fi
  sleep .5
done
if [[ -z $card ]]; then card=$(select_display_card final) || true; fi
if [[ -z $card || ! -S /run/seatd.sock || ! -w /run/seatd.sock ]]; then
  printf '%s\n' 'Hyprland could not access a guest display device or its seat. Open the guest console for the device report.' >/tmp/omarchy-desktop-reason
  {
    id
    ls -l /dev/dri /run/seatd.sock
    for connector in /sys/class/drm/card*-*/status; do
      if [[ -r $connector ]]; then printf '%s: ' "$connector"; cat "$connector"; fi
    done
  } >/tmp/omarchy-compositor-failure.log 2>&1 || true
  exit 1
fi
export AQ_DRM_DEVICES="$card"
printf 'Hyprland display device: %s\n' "$AQ_DRM_DEVICES"
if ! test -s "$current/theme.name"; then
  OMARCHY_THEME_HEADLESS=1 omarchy-theme-set tokyo-night >/tmp/omarchy-theme.log 2>&1 || true
fi
if ! test -f "$current/background"; then
  wallpaper=$(find /usr/share/omarchy/themes/tokyo-night/backgrounds -type f 2>/dev/null | sort | head -n1)
  if test -n "$wallpaper"; then ln -sfn "$wallpaper" "$current/background"; fi
fi
OMARCHY_STARTUP_BACKGROUND=$(readlink -f "$current/background" || true)
export OMARCHY_STARTUP_BACKGROUND
# On a 1 GiB guest, parallel agent usage collectors can exhaust memory and kill Quickshell.
if awk '/^MemTotal:/ { exit !($2 <= 1048576) }' /proc/meminfo; then
  config_dir="$HOME/.config/omarchy"
  mkdir -p "$config_dir"
  config="$config_dir/shell.json"
  source_config=$config
  if [[ ! -s $source_config ]]; then source_config="$OMARCHY_PATH/config/omarchy/shell.json"; fi
  temp_config=$(mktemp "$config_dir/.shell.XXXXXX")
  jq --arg widget omarchy.agents '
    .disabledPlugins = ((.disabledPlugins // []) + [$widget] | unique)
    | .bar.layout |= with_entries(.value |= map(select(
        (if type == "object" then .id else . end) != $widget)))
  ' "$source_config" >"$temp_config"
  mv -f "$temp_config" "$config"
fi
export QS_DISABLE_FILE_WATCHER=1 QS_NO_RELOAD_POPUP=1 QS_DISABLE_CRASH_HANDLER=1
export QT_QUICK_BACKEND=software QT_QPA_PLATFORM=wayland OMARCHY_SHELL_IPC_TIMEOUT=20s
export GSK_RENDERER=cairo GDK_BACKEND=wayland GDK_SCALE=1
monitors="$HOME/.config/hypr/monitors.lua"
virtual_monitor='hl.monitor({ output = "Virtual-1", mode = "preferred", position = "auto", scale = 1 })'
if ! grep -Fxq "$virtual_monitor" "$monitors"; then
  printf '\n%s\n' "$virtual_monitor" >>"$monitors"
fi
# Read the Lua files before Hyprland starts its config timer.
lua_dirs=("$OMARCHY_PATH/default/hypr" "$HOME/.config/hypr")
if test -d "$current/theme"; then lua_dirs+=("$current/theme"); fi
find -L "${lua_dirs[@]}" -type f -name '*.lua' -exec cat {} + >/dev/null

session_config="$XDG_RUNTIME_DIR/omarchy-hyprland.lua"
cat >"$session_config" <<'LUA'
-- Omarchy clears its module cache on reload. Keep the custom init in charge
-- of session services each time the user config loads.
package.preload["default.hypr.autostart"] = function()
  package.loaded["default.hypr.autostart"] = true
  return true
end
dofile(os.getenv("HOME") .. "/.config/hypr/hyprland.lua")
-- Unkernel's browser display presents the primary plane only.
omarchy_canvas_log_setting = hl.get_config("debug.disable_logs")
hl.config({ cursor = { no_hardware_cursors = 1 }, debug = { disable_logs = false } })
LUA
Hyprland --config "$session_config" >/tmp/hyprland.log 2>&1 &
compositor=$!
latest_instance() {
  local newest='' dir
  for dir in "$XDG_RUNTIME_DIR"/hypr/*; do
    if [[ -d $dir && ( -z $newest || $dir -nt $newest ) ]]; then newest=$dir; fi
  done
  printf '%s\n' "${newest##*/}"
}
check_compositor() {
  if kill -0 "$compositor" 2>/dev/null; then return; fi
  status=0
  wait "$compositor" || status=$?
  crash="$crash_dir/hyprlandCrashReport$compositor.txt"
  instance=$(latest_instance)
  runtime_log="$XDG_RUNTIME_DIR/hypr/$instance/hyprland.log"
  files=(/tmp/hyprland.log)
  for source in "$runtime_log" "$crash"; do
    if [[ -f $source ]]; then files+=("$source"); fi
  done
  reason="Hyprland stopped during startup (status $status). See the guest console for the failure details."
  if grep -Eiq 'pthread_create.*failed|what\(\):[[:space:]]*(Resource temporarily unavailable|Cannot allocate memory)|std::bad_alloc' "${files[@]}"; then
    reason='Hyprland could not allocate a thread or memory. Try single-core mode or open the guest console.'
  elif grep -Eiq 'CBackend::create\(\) failed|EGL_NOT_INITIALIZED|failed to initialize EGL|no suitable EGL config|failed to start (the )?backend|no backend.*start' "${files[@]}"; then
    reason='Hyprland could not initialize the guest graphics device. Open the guest console for the graphics log.'
  fi
  printf '%s\n' "$reason" >/tmp/omarchy-desktop-reason
  {
    printf 'Hyprland exited with status %s.\n' "$status"
    for file in "${files[@]}"; do
      printf '\n%s\n' "$file"
      if [[ $file == "$crash" ]]; then head -c 2500 "$file"; fi
      tail -c 2600 "$file"
    done
  } >/tmp/omarchy-compositor-failure.log
  exit 1
}
while :; do
  check_compositor
  for socket in "$XDG_RUNTIME_DIR"/wayland-*; do
    test -S "$socket" || continue
    export WAYLAND_DISPLAY="${socket##*/}"
    break
  done
  sig=$(latest_instance)
  if test -n "$sig" && test -n "${WAYLAND_DISPLAY:-}"; then
    export HYPRLAND_INSTANCE_SIGNATURE="$sig"
    if hyprctl monitors 2>/dev/null | grep -q 'Monitor '; then break; fi
  fi
  sleep .3
done
printf '%s\n' "$HYPRLAND_INSTANCE_SIGNATURE" >"$XDG_RUNTIME_DIR/omarchy-display-instance"
if hyprctl configerrors | grep -Eiq 'timed out|timeout'; then
  echo 'The compositor timed out while reading its config. Reloading it once.'
  hyprctl reload
fi
dbus-update-activation-environment WAYLAND_DISPLAY XDG_RUNTIME_DIR HYPRLAND_INSTANCE_SIGNATURE XDG_CURRENT_DESKTOP GSK_RENDERER GDK_BACKEND GDK_SCALE
# BackgroundIntro.qml uses this marker to show the current wallpaper directly.
printf '%s\n' "${OMARCHY_SESSION_ID:-$HYPRLAND_INSTANCE_SIGNATURE}" >"$state_dir/background-intro.session-id"
quickshell -n -p "$OMARCHY_PATH/shell" >/tmp/omarchy-shell.log 2>&1 &
shellpid=$!
# The guest can draw its desktop before the menu's IPC client answers.
while :; do
  check_compositor
  if ! kill -0 "$shellpid" 2>/dev/null; then
    echo 'The desktop shell exited.'; tail -n12 /tmp/omarchy-shell.log; exit 1
  fi
  layers=$(hyprctl layers 2>/dev/null || true)
  if [[ $layers == *'namespace: omarchy-background,'* && $layers == *'namespace: omarchy-bar,'* && $layers == *'namespace: omarchy-dock,'* ]]; then break; fi
  sleep 1
done
check_compositor
hyprctl eval 'hl.config({ debug = { disable_logs = omarchy_canvas_log_setting } })' >/dev/null 2>&1 || true
touch /tmp/omarchy-desktop-ready
trap - EXIT
status=0
wait -n -p ended "$compositor" "$shellpid" || status=$?
if [[ ${ended:-} == "$compositor" ]]; then program=Hyprland; else program=quickshell; fi
printf '%s %s\n' "$program" "$status" >/tmp/omarchy-desktop-ended
