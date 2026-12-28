#!/bin/bash
umask 022
export PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=C
die() { printf '\n%s\nNothing was signed.\n' "$*" >&2; exit 1; }
void=
trap '[ -z "$void" ] || printf "\nTear up the new paper of today:%s\n" "$void" >&2' EXIT
slots=(folder "$2" "$3")
for slot in "$2" "$3"; do case $slot in new|typed|absent) ;; *) die "usage: paper.sh <folder> <new|typed|absent> <new|typed|absent>" ;; esac; done
folder=$(cd "$1" 2>/dev/null && pwd -P) && [ -f "$folder/order" ] || die "The folder has no order."
cd / || die "No start folder."
signed=$folder/signed
[ ! -e "$signed" ] && [ ! -L "$signed" ] || die "This folder was used before. Take a fresh one."

tool=
for file in /usr/bin/openssl /Volumes/*/usr/bin/openssl; do
  [ -x "$file" ] || continue
  case $OSTYPE in darwin*) codesign --verify --strict -R='anchor apple and identifier "com.apple.openssl"' "$file" 2>/dev/null || continue ;; esac
  tool=$file
  break
done
[ -n "$tool" ] || die "No openssl from Apple was found. No paper was made."
openssl() { OPENSSL_CONF=/dev/null "$tool" "$@"; }

nl=$'\n'
digest() { local out; out=$(openssl dgst -sha256) && out=${out##* } && [[ $out =~ ^[0-9a-f]{64}$ ]] && printf %s "$out"; }
random() { local out; out=$(openssl rand -hex "$1") && [[ $out =~ ^[0-9a-f]+$ ]] && [ ${#out} = $((2 * $1)) ] && printf %s "$out"; }
sum() { local out; out=$(printf 'ownmcp paper %s %s' "$1" "$2" | digest) && printf %s "${out:0:4}"; }
in_groups() { local out= at; for ((at = 0; at < ${#1}; at += 4)); do out="$out ${1:at:4}"; done; printf %s "${out# }"; }
plain() { printf %s "${1//[^0-9a-fA-F]/}" | tr A-F a-f; }
wipe() { printf '\033[2J\033[3J\033[H'; }
write_down() {
  printf '\n%s, write this down by hand:\n\n    %s\n\nPress Enter when it is on the paper. ' "$1" "$(in_groups "$2")"
  IFS= read -r _ || die "Stopped."
  wipe
}

private() {
  local scalar hex der= at inner
  scalar=$(printf 'ownmcp root key 1 %s %s' "$1" "$2" | digest) || return 1
  hex="30310201010420${scalar}a00a06082a8648ce3d030107"
  for ((at = 0; at < ${#hex}; at += 2)); do der="$der\\x${hex:at:2}"; done
  inner=$(printf "$der" | openssl base64) && [ -n "$inner" ] || return 1
  printf '%s\n%s\n%s\n' '-----BEGIN EC PRIVATE KEY-----' "$inner" '-----END EC PRIVATE KEY-----'
}
public() { local pem; pem=$(private "$1" "$2" | openssl ec -pubout 2>/dev/null) && [[ $pem == -----BEGIN\ PUBLIC\ KEY-----* ]] && printf %s "$pem"; }
signs() { openssl dgst -sha256 -verify <(printf '%s\n' "$1") -signature "$2" "$3" >/dev/null 2>&1; }

entry_root() { printf '{"keytype":"ecdsa","keyval":{"public":"%s\n"},"scheme":"ecdsa-sha2-nistp256"}' "$1"; }
entry_online() { printf '{"keytype":"ed25519","keyval":{"public":"%s"},"scheme":"ed25519"}' "$1"; }
code_of() { local out; out=$(printf 'ownmcp code %s\n%s\n%s' "$1" "$2" "$3" | digest) && printf '%s%s' "$1" "${out:0:20}"; }

trial() {
  local place=$folder/trial pem code=1
  rm -rf "$place" && mkdir "$place" || return 1
  printf trial > "$place/body" && pem=$(public trial 00000000000000000000000000000000) &&
    openssl dgst -sha256 -sign <(private trial 00000000000000000000000000000000) -out "$place/sig" "$place/body" &&
    signs "$pem" "$place/sig" "$place/body" && [ "$(plain 'A b')" = ab ] && code=0
  rm -r "$place"
  return $code
}
trial || die "This system lacks a tool that the papers need. No paper was made."

names=() dates=() targets_of=() snapshots=() timestamps=() lists=() lasts=() roots=() policies=() macs=()
while read -r name expires targets snapshot timestamp releases length hash keyid rest || [ -n "$name" ]; do
  [[ $name == registry || $name == updates ]] && [[ " ${names[*]} " != *" $name "* ]] || die "The order names an unknown root."
  [[ $expires =~ ^20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|1[0-9]|2[0-8])T00:00:00Z$ && $snapshot =~ ^[0-9a-f]{64}$ && $timestamp =~ ^[0-9a-f]{64}$ && -z $rest ]] || die "The order for $name is not whole."
  if [ "$name" = updates ]; then
    [[ $targets == offline && $releases =~ ^[0-9a-f]{64}$ && $length =~ ^[1-9][0-9]{0,3}$ && $hash =~ ^[0-9a-f]{64}$ && $keyid =~ ^[0-9A-F]{16}$ ]] || die "The order for updates has a wrong list of targets."
    [[ $releases != "$snapshot" && $releases != "$timestamp" ]] || die "The key for the releases has another task already."
    lists=("$releases" "$length" "$hash" "$keyid")
  else
    [[ $targets =~ ^[0-9a-f]{64}$ && -z $releases ]] || die "The order for registry has a wrong targets key."
  fi
  here=$folder/$name last=0 root= policy= mac=
  while [ -f "$here/$((last + 1)).root.body" ]; do last=$((last + 1)); done
  if [ $last = 0 ]; then
    [[ $2 != absent && $3 != absent ]] || die "The first root of $name needs both papers. The folder holds no earlier root."
  else
    [[ $2 = typed || $3 = typed ]] || die "Root $((last + 1)) of $name needs a paper that exists."
    root=$(cat "$here/$last.root.body") || die "Root $last of $name cannot be read."
    [[ $root == *",\"version\":$last}" ]] || die "Root $last of $name cannot be read."
    [ "$name" = registry ] || policy=$(cat "$here/targets.before") || die "The list of targets before cannot be read."
    for try in 1 2 3 none; do
      [ $try != none ] || die "Root $last of $name in the folder is not the one on the sheet."
      printf 'Type the code of %s root %s from the sheet, or press Enter without a sheet: ' "$name" "$last"
      IFS= read -r typed <&3 || die "No code was typed."
      if [ -z "$typed" ]; then
        [[ $2 != absent && $3 != absent ]] || die "Without the sheet root $((last + 1)) of $name needs both papers."
        root= policy=
        break
      fi
      typed=$(plain "$typed")
      [ ${#typed} = 28 ] && code=$(code_of "${typed:0:8}" "$root" "$policy") && [ "$code" = "$typed" ] && break
      printf 'This code does not fit the folder. Look at each group again.\n'
    done
  fi
  if [ -f "$here/key-1.pem" ]; then
    mac=$(cat "$here/key-1.pem")
    form="^-----BEGIN PUBLIC KEY-----${nl}MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE[A-Za-z0-9+/]{28}$nl[A-Za-z0-9+/]{58}==$nl-----END PUBLIC KEY-----\$"
    [[ $mac =~ $form ]] && [ "$(printf '%s\n' "$mac" | openssl ec -pubin -pubout 2>/dev/null)" = "$mac" ] || die "The key of the Mac for $name is no P-256 key."
  elif [ -z "$root" ]; then die "The key of the Mac is missing for $name."; fi
  at=${#names[@]}
  names[at]=$name dates[at]=$expires targets_of[at]=$targets snapshots[at]=$snapshot timestamps[at]=$timestamp lasts[at]=$last roots[at]=$root policies[at]=$policy macs[at]=$mac
done 3<&0 < "$folder/order"
[ ${#names[@]} = 2 ] || die "The order needs both roots."

ask() {
  local typed check
  printf 'Type paper %s: ' "$1"
  IFS= read -r typed || die "No paper was typed."
  wipe
  typed=$(plain "$typed")
  secret=${typed:0:32}
  [ ${#typed} = 36 ] && check=$(sum "$1" "$secret") && [ "$check" = "${typed:32}" ] && return 0
  printf 'This is not what stands on paper %s. Look at each group again.\n' "$1"
  return 1
}
secrets=(none none "" "")
for number in 2 3; do
  slot=${slots[number - 1]}
  [ "$slot" != absent ] || continue
  if [ "$slot" = new ]; then
    made=$(random 16) && check=$(sum "$number" "$made") || die "No random numbers."
    [[ ${lasts[*]} =~ ^0(\ 0)?$ ]] || void="$void $number"
    while :; do
      write_down "Paper $number" "$made$check"
      if ask "$number"; then [ "$secret" != "$made" ] || break; printf 'This is another paper.\n'; fi
    done
  else
    until ask "$number"; do :; done
  fi
  secrets[number]=$secret
done

state_of() { if [[ $1 == *"$2"* ]]; then state=stays; else state=NEW; fi; printf '  %-22s %s\n' "$3" "$state"; }
add() {
  local id at
  id=$(printf %s "$1" | digest) || die "No digest."
  answer=$id
  for at in "${ids[@]}"; do [ "$at" != "$id" ] || return 0; done
  ids[${#ids[@]}]=$id entries[${#entries[@]}]=$1
}
role() {
  if [ "$2" = offline ]; then answer=$offline; return; fi
  add "$(entry_online "$2")"
  answer="{\"keyids\":[\"$answer\"],\"threshold\":1}"
  state_of "$before" "\"$1\":$answer" "online key $1"
}
bodies=() used=
wipe
for ((root = 0; root < ${#names[@]}; root++)); do
  name=${names[root]} last=${lasts[root]} before=${roots[root]} expires=${dates[root]}
  held=(none none none none) pems=(none "${macs[root]}" "" "")
  if [ -n "$before" ]; then
    pattern='"roles":\{"root":\{"keyids":\["([0-9a-f]{64})","([0-9a-f]{64})","([0-9a-f]{64})"\],"threshold":2\}'
    [[ $before =~ $pattern ]] || die "Root $last of $name cannot be read."
    held=(none "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}")
  fi
  printf '%s: root %s, ' "$name" $((last + 1))
  [ $last = 0 ] && printf 'the first one' || printf 'follows root %s' "$last"
  printf ', good until %s\n' "${expires:0:10}"
  ids=() entries=() offline=
  for number in 1 2 3; do
    label="paper $number"
    [ $number != 1 ] || label="the Mac"
    [ $number = 1 ] || [ -z "${secrets[number]}" ] || pems[number]=$(public "$name" "${secrets[number]}") || die "No key from paper $number."
    if [ -z "${pems[number]}" ]; then
      pattern="\"${held[number]}\":\\{\"keytype\":\"ecdsa\",\"keyval\":\\{\"public\":\"([^\"]+)$nl\"\\}"
      [[ $before =~ $pattern ]] && pems[number]=${BASH_REMATCH[1]} || die "The key of $label is missing for $name."
    fi
    add "$(entry_root "${pems[number]}")"
    [ -z "$before" ] || [ "${slots[number - 1]}" != typed ] || [ "$answer" = "${held[number]}" ] || die "Paper $number belongs to another key."
    [[ $used != *$answer* ]] || die "One key stands twice in the two roots."
    used="$used $answer"
    state_of "${held[number]}" "$answer" "$label"
    offline="$offline,\"$answer\""
  done
  offline="{\"keyids\":[${offline#,}],\"threshold\":2}"
  role targets "${targets_of[root]}"; targets=$answer
  role snapshot "${snapshots[root]}"; snapshot=$answer
  role timestamp "${timestamps[root]}"; timestamp=$answer
  if [ "$name" = updates ]; then
    entry=$(entry_online "${lists[0]}") && id=$(printf %s "$entry" | digest) || die "No digest."
    delegations="\"delegations\":{\"keys\":{\"$id\":$entry},\"roles\":[{\"keyids\":[\"$id\"],\"name\":\"releases\",\"paths\":[\"releases/*\"],\"terminating\":true,\"threshold\":1}]}"
    updater="\"targets\":{\"updater/minisign.pub\":{\"custom\":{\"keyId\":\"${lists[3]}\"},\"hashes\":{\"sha256\":\"${lists[2]}\"},\"length\":${lists[1]}}}"
    state_of "${policies[root]}" ",$delegations," "online key releases"
    state_of "${policies[root]}" ",$updater," "key of the updater"
    policy="{\"_type\":\"targets\",$delegations,\"expires\":\"$expires\",\"spec_version\":\"1.0.0\",$updater,\"version\":$((last + 1))}"
  fi
  count=${#ids[@]}
  for ((a = 0; a < count; a++)); do for ((b = a + 1; b < count; b++)); do
    if [[ ${ids[b]} < ${ids[a]} ]]; then x=${ids[a]} y=${entries[a]}; ids[a]=${ids[b]} entries[a]=${entries[b]}; ids[b]=$x entries[b]=$y; fi
  done; done
  keys=
  for ((a = 0; a < count; a++)); do keys="$keys,\"${ids[a]}\":${entries[a]}"; done
  bodies[root]="{\"_type\":\"root\",\"consistent_snapshot\":true,\"expires\":\"$expires\",\"keys\":{${keys#,}},\"roles\":{\"root\":$offline,\"snapshot\":$snapshot,\"targets\":$targets,\"timestamp\":$timestamp},\"spec_version\":\"1.0.0\",\"version\":$((last + 1))}"
done

printf '\nAre number and date right, and is each NEW one of today? Type yes to sign: '
IFS= read -r said && [ "$said" = yes ] || die "Stopped."

seal() {
  openssl dgst -sha256 -sign <(private "$1" "${secrets[$2]}") -out "$3.sig-$2" "$3" && signs "$(public "$1" "${secrets[$2]}")" "$3.sig-$2" "$3" || { printf '\nPaper %s did not sign for %s. Start again with a fresh folder.\n' "$2" "$1" >&2; exit 1; }
}
for ((root = 0; root < ${#names[@]}; root++)); do
  name=${names[root]} next=$((lasts[root] + 1)) list=
  [ "$name" = registry ] || list=$policy
  nonce=$(random 4) && code=$(code_of "$nonce" "${bodies[root]}" "$list") || die "No code."
  write_down "The code of $name root $next" "$code"
done
mkdir "$signed" || die "The results have no place."
for ((root = 0; root < ${#names[@]}; root++)); do
  name=${names[root]} next=$((lasts[root] + 1)) out=$signed/${names[root]} list=
  [ "$name" = registry ] || list=$policy
  mkdir "$out" && printf %s "${bodies[root]}" > "$out/$next.root.body" || exit 1
  [ -z "$list" ] || printf %s "$list" > "$out/targets.body" || exit 1
  for file in "$out"/*.body; do for number in 2 3; do [ -z "${secrets[number]}" ] || seal "$name" "$number" "$file"; done; done
done
[ -z "$void" ] || printf '\nIf this root is dropped, tear up the new paper. Keep the old one until this root is public.\n'
void=
printf '\nSigned. Put the papers and the sheet away, then restart the Mac.\n'
