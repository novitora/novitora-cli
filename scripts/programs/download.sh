#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Uptraff Ltd (Novitora). Licensed under the MIT License (see LICENSE).
# MIT applies to this client software and its associated documentation only; the Novitora service, API, and brand remain proprietary to Uptraff Ltd (https://novitora.com/terms).
# Usage: scripts/programs/download.sh <version> <folder> <file>...
# Downloads files of a release and stops unless our signature holds and each file is the one that we signed. It needs
# curl and OpenSSL 3. On macOS OPENSSL names one, because the system's own is another program.
set -euo pipefail
version=$1 folder=$2
shift 2
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] || { echo "download: \"$version\" is not a version" >&2; exit 2; }
key=$(cd "$(dirname "$0")" && pwd)/release-key.pem
mkdir -p "$folder"
cd "$folder"
for file in SHA256SUMS SHA256SUMS.sig "$@"; do
  curl -fsSL --retry 3 --proto '=https' -O "https://github.com/novitora/novitora-cli/releases/download/v$version/$file"
done
"${OPENSSL:-openssl}" pkeyutl -verify -rawin -pubin -inkey "$key" -in SHA256SUMS -sigfile SHA256SUMS.sig
# The signature of an older release is as true as this one's.
[ "$(head -n 1 SHA256SUMS)" = "# novitora $version" ] || { echo "download: this is not the list of $version" >&2; exit 1; }
for file in "$@"; do
  # In this order a name that is not in the list stops it too.
  want=$(awk -v file="$file" '$2 == file { print $1 }' SHA256SUMS)
  is=$("${OPENSSL:-openssl}" dgst -sha256 -r "$file" | cut -d' ' -f1)
  [ -n "$want" ] && [ "$want" = "$is" ] || { echo "download: $file is not the file that we signed" >&2; exit 1; }
  echo "$file: ours"
done
