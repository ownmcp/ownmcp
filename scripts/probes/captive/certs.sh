#!/usr/bin/env bash
set -euo pipefail
work=$1
host=$2
export MSYS_NO_PATHCONV=1
cd "$work"
printf 'subjectAltName=IP:%s\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n' "$host" > server.ext
for name in trusted rogue; do
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=captive probe $name CA" -keyout "$name-ca.key" -out "$name-ca.pem" 2> /dev/null
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$host" -keyout "$name.key" -out "$name.csr" 2> /dev/null
  openssl x509 -req -in "$name.csr" -CA "$name-ca.pem" -CAkey "$name-ca.key" -CAcreateserial -days 2 -extfile server.ext -out "$name.pem" 2> /dev/null
done
rm -f ./*-ca.key ./*.csr ./*.srl
echo "certificates for $host in $work"
