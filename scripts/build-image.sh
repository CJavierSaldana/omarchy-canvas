#!/usr/bin/env bash
# Build the browser guest on Linux. The input image remains ARM64 on either host.
set -euo pipefail
umask 022
export LC_ALL=C TZ=UTC SOURCE_DATE_EPOCH=1793836800

repo=$(cd "$(dirname "$0")/.." && pwd)
case ${OMARCHY_DEMO_ONLY:-0} in
  0) image_name=omarchy.erofs; compression_level=1 ;;
  1) image_name=demo.erofs; compression_level=9 ;;
  *) echo 'OMARCHY_DEMO_ONLY must be 0 or 1.' >&2; exit 2 ;;
esac
output=$(realpath -m "${1:-$repo/build/images/$image_name}")
iso_input=
if [[ -n ${OMARCHY_ISO:-} ]]; then iso_input=$(realpath "$OMARCHY_ISO"); fi
iso_name=omarchy-4.5.0-aarch64.iso
iso_url="https://iso.omarchy.org/$iso_name"
iso_sha=c9a9dd1107c10924eeb1e885226f9884080b1ffbf227d1f7f9ad255e4cebfb17
root_sha=64c292886b3b4e381106b782e9d575b3d52aeb059ff8e6318786a02aec2138b0
erofs_commit=51b5939b5f783221310d25146e6a2019ba8129b6
erofs_sha=b420c42eb27dd4834efb6bffc33656e4249ea3772b9b416d1515a41ed9de2d77
zstd_sha=eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3
volume_uuid=0ac45000-0000-4500-8000-000000000001

if [[ $(uname -s) != Linux ]]; then echo 'Run this builder on Linux.' >&2; exit 1; fi
case $(uname -m) in
  x86_64) btrfs_asset=btrfs.static; btrfs_sha=1d76c669c3f450031bae98e493fc25e4082c1ee79effdd3be2b46574bf5dad6c ;;
  aarch64|arm64) btrfs_asset=btrfs.static-arm; btrfs_sha=2bb4f448c05510ab034e7d89c12f904eb8e33424f303e628dc0648c5d06040a1 ;;
  *) echo 'Use an x86-64 or ARM64 build host.' >&2; exit 1 ;;
esac
as_root=()
if (( EUID != 0 )); then as_root=(sudo); fi
mkdir -p "$(dirname "$output")"
stage=$(mktemp -d "${TMPDIR:-/tmp}/omarchy-image.XXXXXXXX")
partial=
cleanup() {
  "${as_root[@]}" rm -rf -- "$stage"
  if [[ -n $partial ]]; then rm -f -- "$partial"; fi
}
trap cleanup EXIT
chmod 0700 "$stage"
stage=$(realpath "$stage")
jobs=$(nproc)
if (( jobs > 8 )); then jobs=8; fi
download() {
  curl --fail --show-error --location --retry 4 --retry-all-errors --silent \
    --output "$2" "$1"
}
verify() {
  printf '%s  %s\n' "$1" "$2" | sha256sum --check --strict
}

echo 'Preparing the pinned filesystem tools.'
cd "$stage"
download "https://github.com/kdave/btrfs-progs/releases/download/v7.3/$btrfs_asset" "$stage/btrfs"
verify "$btrfs_sha" "$stage/btrfs"
chmod 0755 "$stage/btrfs"
download "https://codeload.github.com/erofs/erofs-utils/tar.gz/$erofs_commit" erofs.tgz
verify "$erofs_sha" erofs.tgz
download https://github.com/facebook/zstd/releases/download/v1.5.7/zstd-1.5.7.tar.gz zstd.tgz
verify "$zstd_sha" zstd.tgz
mkdir zstd-src erofs-src
tar -xzf zstd.tgz --strip-components=1 -C zstd-src
tar -xzf erofs.tgz --strip-components=1 -C erofs-src
make -s -C zstd-src/lib -j"$jobs" libzstd.a
make -s -C zstd-src/lib PREFIX="$stage/tools" install-static install-includes install-pc
(
  cd erofs-src
  ./autogen.sh
  PKG_CONFIG_PATH="$stage/tools/lib/pkgconfig" CPPFLAGS="-I$stage/tools/include" \
    LDFLAGS="-L$stage/tools/lib" ./configure --prefix="$stage/tools" --with-libzstd \
      --disable-lz4 --disable-lzma --without-zlib --without-xxhash
  make -s -j"$jobs"
  make -s install
)
bin="$stage/tools/bin"
# A source build gives the same Zstd encoder on both host architectures.
if ldd "$bin/mkfs.erofs" | grep -q libzstd; then
  echo 'mkfs.erofs linked against a system Zstd library.' >&2; exit 1
fi

iso="${iso_input:-$stage/$iso_name}"
if [[ -z $iso_input ]]; then
  echo "Downloading $iso_url"
  download "$iso_url" "$iso"
fi
verify "$iso_sha" "$iso"
root_archive="$stage/omarchy-root.img.zst"
xorriso -abort_on FAILURE -report_about WARNING -osirrox on -indev "$iso" \
  -extract /arch/aarch64/omarchy-root.img.zst "$root_archive" \
  -extract /arch/aarch64/omarchy-root.img.zst.sha256 "$stage/root.sha256"
if [[ $(awk 'NF == 2 && $2 == "omarchy-root.img.zst" {print $1}' root.sha256) != "$root_sha" ]]; then
  echo 'The root archive digest in the ISO differs from the release pin.' >&2; exit 1
fi
verify "$root_sha" "$root_archive"
if [[ -z $iso_input ]]; then rm -- "$iso"; fi

echo 'Restoring the Btrfs filesystem with its owners, permissions, xattrs and links.'
zstd -q -d --sparse "$root_archive" -o "$stage/root.img"
rm -- "$root_archive"
mkdir rootfs
"${as_root[@]}" "$stage/btrfs" restore -m -x -S "$stage/root.img" "$stage/rootfs"
rm -- "$stage/root.img"
root="$stage/rootfs/omarchy-root"
for path in usr/bin usr/share/omarchy/shell etc/skel/.config/hypr usr/lib/systemd; do
  [[ -d $root/$path && $(realpath "$root/$path") == "$root/$path" ]] || {
    echo "Missing or unexpected directory: $path" >&2; exit 1;
  }
done
[[ $(stat -c '%u:%g:%a' "$root/usr/bin/Hyprland") == '0:0:755' ]]
[[ $(stat -c '%u:%g:%a' "$root/usr/bin/sudo") == '0:0:4755' ]]
[[ $(readlink "$root/bin") == usr/bin ]]
file "$root/usr/bin/Hyprland" | grep -q 'ELF 64-bit.*ARM aarch64'
[[ -x $root/usr/bin/quickshell && -s $root/usr/share/omarchy/shell/shell.qml ]]
[[ -s $root/etc/skel/.config/hypr/hyprland.lua && -x $root/usr/lib/systemd/systemd ]]
[[ -f $root/var/lib/pacman/local/omarchy-4.5.0-3/desc ]]
install_guest() { "${as_root[@]}" install -D -o 0 -g 0 -m "$1" "$2" "$root/$3"; }
install_guest 0755 "$repo/guest/kw-init" usr/local/sbin/kw-init
for script in start-desktop.sh desktop-session.sh; do
  install_guest 0755 "$repo/guest/$script" "usr/local/lib/omarchy-canvas/$script"
done
install_guest 0755 "$repo/guest/omarchy-click-test.py" usr/local/bin/omarchy-click-test
install_guest 0644 "$repo/guest/omarchy-click-test.desktop" usr/share/applications/omarchy-click-test.desktop
printf 'omarchy\n' >distro-id
printf 'omarchy-4.5.0-aarch64-canvas\n' >image-id
install_guest 0644 distro-id usr/lib/kw-distro
install_guest 0644 image-id usr/lib/kw-image

if [[ ${OMARCHY_DEMO_ONLY:-0} == 1 ]]; then
  echo 'Selecting the compact desktop from the verified release tree.'
  mkdir "$stage/demo-root"
  "${as_root[@]}" "$repo/scripts/build-demo.sh" --stage-only "$root" "$stage/demo-root"
  root="$stage/demo-root"
  volume_uuid=0ac45000-0000-4500-8000-000000000002
  printf 'omarchy-4.5.0-aarch64-canvas-demo\n' >image-id
  install_guest 0644 image-id usr/lib/kw-image
fi

echo 'Packing and verifying the EROFS image.'
partial=$(mktemp "$output.partial.XXXXXXXX")
"${as_root[@]}" "$bin/mkfs.erofs" --quiet -b4096 -L kwroot -U "$volume_uuid" \
  -T "$SOURCE_DATE_EPOCH" --all-time "-zzstd,level=$compression_level" -C131072 -Efragments \
  "$partial" "$root"
"$bin/fsck.erofs" --extract "$partial"
"$bin/dump.erofs" --cat --path=/usr/local/sbin/kw-init "$partial" | cmp - "$repo/guest/kw-init"
"$bin/dump.erofs" --cat --path=/usr/local/bin/omarchy-click-test "$partial" | cmp - "$repo/guest/omarchy-click-test.py"
"$bin/dump.erofs" --cat --path=/usr/share/applications/omarchy-click-test.desktop "$partial" | cmp - "$repo/guest/omarchy-click-test.desktop"
for script in start-desktop.sh desktop-session.sh; do
  "$bin/dump.erofs" --cat --path="/usr/local/lib/omarchy-canvas/$script" "$partial" | cmp - "$repo/guest/$script"
done
"$bin/dump.erofs" --cat --path=/usr/lib/kw-image "$partial" | cmp - image-id
for path in /usr/bin/Hyprland /usr/bin/quickshell /usr/share/omarchy/shell/shell.qml; do
  "$bin/dump.erofs" --path="$path" "$partial" >/dev/null
done
chmod 0644 "$partial"
mv -f -- "$partial" "$output"
partial=
(cd "$(dirname "$output")" && sha256sum "$(basename "$output")")
