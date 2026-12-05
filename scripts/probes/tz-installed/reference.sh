#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

export LC_ALL=C TZ=UTC
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p dist/reference
destination="$PWD/dist/reference"
fingerprint=7E3792A9D8ACF7D633BC1588ED97E90E62AA7E34
export GNUPGHOME="$work/gnupg"
mkdir -m 700 "$GNUPGHOME"
curl -fsSL --retry 3 "https://keys.openpgp.org/vks/v1/by-fingerprint/$fingerprint" | gpg --batch --import
for release in 2026a 2026f; do
  (
    mkdir "$work/$release"
    cd "$work/$release"
    for kind in code data; do
      archive="tz${kind}${release}.tar.gz"
      for file in "$archive" "$archive.asc"; do
        curl -fsSL --retry 3 "https://data.iana.org/time-zones/releases/$file" -o "$file"
      done
      status=$(gpg --batch --status-fd 1 --verify "$archive.asc" "$archive")
      awk -v key="$fingerprint" '$2 == "VALIDSIG" && $3 == key { good = 1 } END { exit !good }' <<< "$status"
      sha512sum "$archive"
      tar -xzf "$archive"
    done
    if [[ "$release" == 2026f ]]; then
      sha512sum -c <<'SUMS'
eefcea60c37857214e1eba768d1bbd096de2a8f5afc9a776555552922cc174b32892d7442097b699b77efcba4d85649ed7d13e752ffdbcaad1050749c6c7b5aa  tzcode2026f.tar.gz
26189803c8b3e903dcc467404e2feefb7d190cb1870249a23577ce31e9dcbf187e4704e0b45c8d1366d1c501bb5b53a2e80f8e2828b2163be15e532f6acab52d  tzdata2026f.tar.gz
SUMS
    fi
    test "$(cat version)" = "$release"
    make -s zic main.zi rearguard.zi
    ./zic --version
    ./zic -b slim -d stock main.zi
    ./zic -b slim -d rearguard rearguard.zi
    if [[ "$release" == 2026f ]]; then
      end_year=2902
    else
      end_year=2028
    fi
    end_epoch=$(date -u -d "$end_year-01-01" +%s)
    ./zic -b slim -R "@$end_epoch" -d expanded main.zi
  )
done
python3 reference.py "$work" "$destination"
sha256sum "$destination/"*.json
