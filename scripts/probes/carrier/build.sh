#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="${CARRIER_WORK:-$here/.work}"
mkdir -p "$work"
cd "$work"
cc="${CC:-cc}"
pic=-fPIC
case "$(uname)" in MINGW*|MSYS*) pic= ;; esac
digest() { if command -v sha256sum > /dev/null; then sha256sum "$@"; else shasum -a 256 "$@"; fi; }
[ -n "${CARRIER_AMALGAMATION:-}" ] || [ -d sqlcipher ] || git clone -q --depth 1 --branch v4.20.0 https://github.com/sqlcipher/sqlcipher.git
[ -d libtomcrypt ] || git clone -q --depth 1 --branch v1.18.2 https://github.com/libtom/libtomcrypt.git
[ -d node-api-headers ] || { npm pack -s node-api-headers@1.5.0 > /dev/null && mkdir node-api-headers && tar -xzf node-api-headers-1.5.0.tgz -C node-api-headers --strip-components 1; }
if [ -n "${CARRIER_AMALGAMATION:-}" ]; then
  mkdir -p sqlcipher && cp "$CARRIER_AMALGAMATION"/sqlite3.c "$CARRIER_AMALGAMATION"/sqlite3.h sqlcipher/
elif [ ! -f sqlcipher/sqlite3.c ]; then
  (cd sqlcipher && ./configure --with-tempstore=yes --fts5 > configure.log 2>&1 && make sqlite3.c > amalgamation.log 2>&1)
fi
digest sqlcipher/sqlite3.c sqlcipher/sqlite3.h > amalgamation.sha256
defines=(-DSQLITE_HAS_CODEC -DSQLCIPHER_CRYPTO_LIBTOMCRYPT -DSQLITE_EXTRA_INIT=sqlcipher_extra_init -DSQLITE_EXTRA_SHUTDOWN=sqlcipher_extra_shutdown -DSQLITE_ENABLE_FTS5 -DSQLITE_TEMP_STORE=2 -DSQLITE_THREADSAFE=1 -DSQLITE_DQS=0 -DSQLITE_OMIT_LOAD_EXTENSION -DSQLITE_OMIT_DEPRECATED -DSQLITE_SECURE_DELETE -DNDEBUG)
ltc=(-DLTC_SOURCE -DLTC_NO_TEST -DLTC_NO_FILE -Ilibtomcrypt/src/headers)
objects=()
mkdir -p obj
for source in $(find libtomcrypt/src -name '*.c' -not -path '*/pk/*' -not -path '*/math/*' -not -name rng_get_bytes.c | LC_ALL=C sort); do
  object="obj/$(echo "$source" | tr '/' '_' ).o"
  [ -f "$object" ] || "$cc" -O2 $pic "${ltc[@]}" -c "$source" -o "$object"
  objects+=("$object")
done
[ -f obj/sqlite3.o ] || "$cc" -O2 $pic "${defines[@]}" -Ilibtomcrypt/src/headers -c sqlcipher/sqlite3.c -o obj/sqlite3.o
"$cc" -O2 $pic "${defines[@]}" -Isqlcipher -Inode-api-headers/include -DNODE_GYP_MODULE_NAME=carrier -c "$here/carrier.c" -o obj/carrier.o
link() {
  local output="$1"; shift
  case "$(uname)" in
    Darwin) "$cc" -shared -undefined dynamic_lookup -o "$output" obj/carrier.o obj/sqlite3.o "$@" "${objects[@]}" ;;
    MINGW*|MSYS*) [ -f node.lib ] || llvm-dlltool -d node-api-headers/def/node_api.def -l node.lib -m i386:x86-64
      "$cc" -shared -o "$output" obj/carrier.o obj/sqlite3.o "$@" "${objects[@]}" node.lib -ldelayimp -lbcrypt -Wl,/DELAYLOAD:node.exe ;;
    *) "$cc" -shared -o "$output" obj/carrier.o obj/sqlite3.o "$@" "${objects[@]}" -lpthread -lm ;;
  esac
}
"$cc" -O2 $pic -c "$here/entropy.c" -o obj/entropy.o
"$cc" -O2 $pic -DCARRIER_ENTROPY_FAULT_SWITCH -c "$here/entropy.c" -o obj/entropy-fault.o
link carrier.node obj/entropy.o
link carrier-fault.node obj/entropy-fault.o
digest carrier.node carrier-fault.node > carrier.sha256
cat carrier.sha256
