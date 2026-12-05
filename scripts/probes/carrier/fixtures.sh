#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="${CARRIER_WORK:-$here/.work}"
out="$work/fixtures"
mkdir -p "$out"
key="$(bun -e 'import { keyOf, hexOf } from "'"$here"'/load-key.ts"; console.log(hexOf(keyOf(9)))')"
cd "$work/sqlcipher"
[ -x sqlcipher-openssl ] || {
  cc -O2 -DSQLITE_HAS_CODEC -DSQLCIPHER_CRYPTO_OPENSSL -DSQLITE_EXTRA_INIT=sqlcipher_extra_init -DSQLITE_EXTRA_SHUTDOWN=sqlcipher_extra_shutdown -DSQLITE_TEMP_STORE=2 -DSQLITE_ENABLE_FTS5 -I. shell.c sqlite3.c -o sqlcipher-openssl -lcrypto -lpthread -lm -ldl
}
rm -f "$out/openssl.db"
printf "PRAGMA key = \"x'%s'\";\nCREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL);\nINSERT INTO t(v) VALUES ('one'), ('two');\n" "$key" | ./sqlcipher-openssl "$out/openssl.db" > /dev/null
signal="$work/signal"
mkdir -p "$signal"
cd "$signal"
[ -d node_modules/@signalapp/sqlcipher ] || { echo '{"private":true}' > package.json && bun add @signalapp/sqlcipher@4.1.0 > install.log 2>&1; }
rm -f "$out/signal.db"
SIGNAL_DB="$out/signal.db" KEY="$key" bun "$here/signal-fixture.ts"
ls -la "$out"
