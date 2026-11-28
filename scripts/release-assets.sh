#!/usr/bin/env bash
set -euo pipefail
mode=$1 tag=$2
[[ $tag =~ ^image-[A-Za-z0-9._-]+$ ]] || { echo 'Invalid image tag.' >&2; exit 1; }

# Listing includes drafts for the publishing job. Propagate network and permission failures.
release=$(gh api --paginate 'repos/{owner}/{repo}/releases?per_page=100' |
  jq -sc --arg tag "$tag" '[.[][] | select(.tag_name == $tag)] | first // null')
if [[ $mode == status ]]; then
  jq -c 'if . then {draft, assets: [.assets[] | select(.state == "uploaded" and .size > 0) | .name]} else null end' <<<"$release"
  exit
fi
if [[ $mode == complete ]]; then
  marker=$3
  if ! jq -e --arg m "$marker" '.draft == false and any(.assets[]?; .name == $m and .state == "uploaded")' <<<"$release" >/dev/null; then
    echo false; exit
  fi
  checksums=$(gh release download "$tag" -p "$marker" -O -)
  [[ -n $checksums ]] || { echo "Empty $marker." >&2; exit 1; }
  pattern='^([0-9a-f]{64}) [ *](\./)?([A-Za-z0-9._-]+)$'
  manifest_seen=false part_seen=false demo_seen=false
  while IFS= read -r line; do
    [[ $line =~ $pattern ]] || { echo "Invalid $marker entry." >&2; exit 1; }
    expected=sha256:${BASH_REMATCH[1]} name=${BASH_REMATCH[3]}
    case $name in
      image-manifest.json) manifest_seen=true ;;
      omarchy.erofs.part-*) part_seen=true ;;
      demo.erofs) demo_seen=true ;;
    esac
    actual=$(jq -r --arg n "$name" 'first(.assets[] | select(.name == $n and .state == "uploaded") | .digest) // ""' <<<"$release")
    if [[ -z $actual ]]; then echo false; exit; fi
    [[ $actual == "$expected" ]] || { echo "The published checksum for $name does not match the release asset." >&2; exit 1; }
  done <<<"$checksums"
  if [[ $marker == SHA256SUMS && $manifest_seen == true && $part_seen == true ]] || [[ $marker == demo.sha256 && $demo_seen == true ]]; then
    echo true
  else
    echo "Incomplete $marker." >&2; exit 1
  fi
  exit
fi
[[ $mode == publish ]] || exit 2
directory=$3 marker=$4
[[ -s $directory/$marker ]]
if [[ $release == null ]]; then
  [[ $marker == SHA256SUMS ]] || { echo 'The full image release must exist first.' >&2; exit 1; }
  gh release create "$tag" --verify-tag --draft --title "Omarchy Canvas · ${tag#image-}" \
    --notes 'ARM64 Omarchy guest for Omarchy Canvas. SHA256SUMS covers the complete image parts and manifest. demo.sha256 covers the compact desktop.'
  draft=true
else
  draft=$(jq '.draft' <<<"$release")
  if [[ $marker == demo.sha256 ]] &&
     ! jq -e '.draft == false and any(.assets[]; .name == "SHA256SUMS" and .state == "uploaded")' <<<"$release" >/dev/null; then
    echo 'The full image must finish publishing first.' >&2; exit 1
  fi
fi

# Check every collision before adding any data. A release checksum is uploaded last.
files=()
for file in "$directory"/*; do
  [[ -f $file && ${file##*/} != "$marker" ]] && files+=("$file")
done
files+=("$directory/$marker")
pending=() placeholders=()
for file in "${files[@]}"; do
  name=${file##*/}
  asset=$(jq -c --arg name "$name" 'first(.assets[]? | select(.name == $name)) // null' <<<"$release")
  if [[ $asset == null ]]; then
    pending+=("$file")
  elif jq -e '.state == "starter" and .size == 0 and (.digest == null or .digest == "")' <<<"$asset" >/dev/null; then
    # GitHub can leave an empty starter after an interrupted upload.
    placeholders+=("$(jq -r .id <<<"$asset")")
    pending+=("$file")
  else
    [[ $(jq -r .state <<<"$asset") == uploaded ]] || { echo "Unexpected upload state for $name." >&2; exit 1; }
    digest=$(jq -r '.digest // ""' <<<"$asset")
    if [[ -z $digest ]]; then
      id=$(jq -r .id <<<"$asset")
      digest=sha256:$(gh api -H 'Accept: application/octet-stream' "repos/{owner}/{repo}/releases/assets/$id" | sha256sum | cut -d' ' -f1)
    fi
    local_hash=$(sha256sum "$file" | cut -d' ' -f1)
    [[ $digest == "sha256:$local_hash" ]] || { echo "Release asset $name has a different digest. Use a new image tag." >&2; exit 1; }
  fi
done
if (( ${#placeholders[@]} )); then
  for id in "${placeholders[@]}"; do gh api --method DELETE "repos/{owner}/{repo}/releases/assets/$id"; done
fi
if (( ${#pending[@]} )); then
  for file in "${pending[@]}"; do gh release upload "$tag" "$file"; done
fi
if [[ $marker == SHA256SUMS && $draft == true ]]; then gh release edit "$tag" --draft=false; fi
