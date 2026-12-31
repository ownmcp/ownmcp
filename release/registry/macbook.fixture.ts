import { createPrivateKey, randomBytes } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { signerOf } from "../tuf/metadata.ts";

export type Line = "registry" | "updates";
export const lines = ["registry", "updates"] as const;
const repository = path.join(import.meta.dir, "..", "..");

const step = `
input() { cat > "$STATE/input"; cat "$STATE/input" >> "$STATE/inputs"; }
done_step() { n=$(($(cat "$STATE/steps") + 1)); echo "$n" > "$STATE/steps"; [ "$n" != "$STOP_AFTER" ] || kill -9 "$PPID"; }
kept() { if [ "$CHANGED" = "$1" ]; then sed 's/0$/x/; s/[1-9a-f]$/0/; s/x$/1/'; else cat; fi; }
call="$(basename "$0") $*"
case "$call " in "\${FAULT_CALL:-none} "*)
  echo >> "$STATE/matches"
  if [ -z "$FAULT_NTH" ] || [ "$(wc -l < "$STATE/matches")" -eq "$FAULT_NTH" ]; then
    echo >> "$STATE/faults"
    if [ -n "$FAULT_ACTS" ]; then FAULT_CALL= "$0" "$@" > "$STATE/unheard"; else echo "$call" >> "$STATE/calls"; input; fi
    case "$FAULT_END" in
    killed) kill -9 $$ ;;
    says) printf %s "$FAULT_SAYS"; exit 0 ;;
    *) [ -n "$FAULT_ACTS" ] || cat "$STATE/input" >&2; exit "$FAULT_END" ;;
    esac
  fi ;;
esac
echo "$call" >> "$STATE/calls"
`;

const standIns = {
  "vault-run": `
absent() { echo "vault-run: not_found (no active item matches) $1" >&2; exit 13; }
item() { id=\${1#bw://}; id=\${id%/password}; [ -d "$STATE/vault/$id" ] || absent "ref=\\"$1\\""; }
case "$1" in
sync) echo "synced 2026-12-28T00:00:00.000Z" ;;
find)
  found=
  for id in $(ls "$STATE/vault"); do
    name=$(cat "$STATE/vault/$id/name")
    case "$name" in *"$2"*) found=yes; printf '"%s" type=login folder="%s"\\n' "$name" "$(cat "$STATE/vault/$id/folder")"; for part in username password notes uri; do [ ! -f "$STATE/vault/$id/$part" ] || echo "  bw://$id/$part"; done ;; esac
  done
  [ -n "$found" ] || absent "query=\\"$2\\"" ;;
read) item "$2"; cat "$STATE/vault/$id/password" ;;
create)
  [ "$2" = --name ] && [ $# = 3 ] || exit 2
  input
  id=$(printf 'a1b2c3d4-0000-4000-8000-%012d' "$(wc -l < "$STATE/calls")")
  mkdir "$STATE/vault/$id"
  printf %s "$3" > "$STATE/vault/$id/name"
  printf none > "$STATE/vault/$id/folder"
  kept vault < "$STATE/input" > "$STATE/vault/$id/password"
  echo "bw://$id/password"
  done_step ;;
edit)
  item "$2"
  case "$3 $#" in
  "--folder 4") printf %s "$4" > "$STATE/vault/$id/folder" ;;
  "--password-stdin 3") input; [ -s "$STATE/input" ] || exit 1; tr -d '\\n' < "$STATE/input" > "$STATE/vault/$id/password" ;;
  *) exit 2 ;;
  esac
  printf 'bw://%s/password\\n"%s" folder="%s"\\n' "$id" "$(cat "$STATE/vault/$id/name")" "$(cat "$STATE/vault/$id/folder")"
  done_step ;;
*) exit 2 ;;
esac
`,
  security: `
read_words() { account= service= secret=
  while [ $# -gt 0 ]; do case "$1" in -a) account=$2; shift 2 ;; -s) service=$2; shift 2 ;; -w) shift; [ $# -le 1 ] || { secret=$1; shift; } ;; *) shift ;; esac; done; }
search() { for item in "$STATE"/keychain/*/; do
  [ -d "$item" ] && { [ -z "$account" ] || [ "$(cat "$item/account")" = "$account" ]; } && { [ -z "$service" ] || [ "$(cat "$item/name")" = "$service" ]; } && return 0
done; return 1; }
case "$1" in
find-generic-password) read_words "$@"; search || exit 44; cat "$item/password" ;;
-i)
  input
  eval "read_words $(cat "$STATE/input")"
  ! search || exit 45
  item="$STATE/keychain/$(wc -l < "$STATE/calls" | tr -d ' ')"
  mkdir "$item"
  printf %s "$account" > "$item/account"
  printf %s "$service" > "$item/name"
  echo "$secret" | kept keychain > "$item/password"
  done_step ;;
*) exit 2 ;;
esac
`,
  gh: `
case "$1 $2" in
"api "*) cat "$STATE/github/$2.json" ;;
"secret set") input; cat "$STATE/input" > "$STATE/secrets/$5 $3"; done_step ;;
*) exit 2 ;;
esac
`,
} as const;

export const updaterPair = () => {
  const id = randomBytes(8);
  const file = (comment: string, bytes: Buffer) => Buffer.from(`untrusted comment: ${comment}\n${bytes.toString("base64")}\n`).toString("base64");
  const secret = file("rsign encrypted secret key", Buffer.concat([Buffer.from("EdScB2"), randomBytes(152)]));
  return `Private: (Keep it secret!)\n${secret}\n\nPublic:\n${file("minisign public key", Buffer.concat([Buffer.from("Ed"), id, randomBytes(32)]))}\n`;
};

type Held = { readonly name: string; readonly folder?: string; readonly text: string; readonly place: string };
export type Fault = { readonly call: string; readonly nth?: number; readonly actsFirst?: boolean; readonly end: number | "killed" | { readonly says: string } };
type Options = { readonly stopAfter?: number; readonly changed?: "vault" | "keychain"; readonly fault?: Fault; readonly now?: number };

const faultWords = ({ call, nth, actsFirst = false, end }: Fault) => ({
  FAULT_CALL: call,
  FAULT_NTH: nth === undefined ? "" : String(nth),
  FAULT_ACTS: actsFirst ? "yes" : "",
  FAULT_END: typeof end === "object" ? "says" : String(end),
  FAULT_SAYS: typeof end === "object" ? end.says : "",
});

const environments = { registry: { repository: "ownmcp-integrations/registry", names: ["registry-publish", "registry-refresh"] }, updates: { repository: "ownmcp/ownmcp", names: ["app-release", "app-refresh"] } } as const;

export const macbookIn = (folder: string) => {
  const [checkout, state] = [path.join(folder, "checkout"), path.join(folder, "state")];
  const release = { registry: path.join(checkout, "release", "registry"), updates: path.join(checkout, "release", "tuf") };
  const setEnvironment = async (name: string, { branches = ["main"], type = "branch", reviewers = 0 }: { readonly branches?: readonly string[]; readonly type?: string; readonly reviewers?: number } = {}) => {
    const file = path.join(state, "github", "repos", name);
    await mkdir(file, { recursive: true });
    const rules = [...(reviewers === 0 ? [] : [{ type: "required_reviewers", reviewers: Array(reviewers).fill({ type: "User", reviewer: { login: "octocat" } }) }]), { type: "branch_policy" }];
    await writeFile(`${file}.json`, JSON.stringify({ protection_rules: rules, deployment_branch_policy: branches.length === 0 ? null : { protected_branches: false, custom_branch_policies: true } }));
    await writeFile(path.join(file, "deployment-branch-policies.json"), JSON.stringify({ total_count: branches.length, branch_policies: branches.map((branch) => ({ name: branch, type })) }));
  };
  const standIn = { ...process.env, STATE: state, PATH: `${path.join(state, "bin")}:${process.env["PATH"]}` };
  const shell = (command: string) => Bun.spawn(["sh", "-c", command], { env: standIn, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
  const keys = async (words: string, { stopAfter = 0, changed, fault, now = Date.parse("2027-01-10T00:00:00Z") }: Options = {}) => {
    await writeFile(path.join(state, "steps"), "0\n");
    for (const file of ["matches", "faults"]) await writeFile(path.join(state, file), "");
    await writeFile(path.join(state, "updater"), updaterPair());
    const env = { ...standIn, STOP_AFTER: String(stopAfter), CHANGED: changed ?? "", CLOCK: String(now), ...(fault === undefined ? {} : faultWords(fault)) };
    const child = Bun.spawn([process.execPath, "--no-install", "--preload", path.join(state, "clock.ts"), path.join(release.registry, "keys.ts"), ...words.split(" ")], { cwd: checkout, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
    if (fault !== undefined && (await readFile(path.join(state, "faults"), "utf8")) === "") throw new Error(`keys.ts ${words} never reached the fault of ${fault.call}.`);
    return { exitCode, stdout, stderr: stderr.trim(), steps: Number(await readFile(path.join(state, "steps"), "utf8")) };
  };
  const heldIn = async (place: "vault" | "keychain", line: Line): Promise<readonly Held[]> => {
    const items = await Promise.all(
      (await readdir(path.join(state, place))).toSorted().map(async (id) => {
        const file = (name: string) => readFile(path.join(state, place, id, name), "utf8");
        return { name: await file("name"), ...(place === "vault" ? { folder: await file("folder") } : {}), text: (await file("password")).trim(), place: path.join(state, place, id) };
      }),
    );
    return items.filter(({ name }) => name.includes(`(${line}, `));
  };
  const secret = async (environment: string, name: string) => signerOf(createPrivateKey(await readFile(path.join(state, "secrets", `${environment} ${name}`), "utf8")));
  return { folder, checkout, state, release, setEnvironment, shell, keys, heldIn, secret, calls: () => readFile(path.join(state, "calls"), "utf8") };
};
export type Macbook = ReturnType<typeof macbookIn>;

const clearRoot = ({ release }: Macbook, line: Line) => writeFile(path.join(release[line], "root.json"), '{"placeholder": ""}\n');

export const lose = async ({ heldIn }: Macbook, line: Line, places: readonly ("vault" | "keychain")[]) => {
  for (const place of places) for (const { place: item } of await heldIn(place, line)) await rm(item, { recursive: true });
};

export const startAgain = async (macbook: Macbook, line: Line) => {
  const { release, setEnvironment } = macbook;
  const script = path.join(release.registry, "keys.ts");
  await lose(macbook, line, ["vault", "keychain"]);
  await rm(path.join(release[line], "roots"), { recursive: true });
  await clearRoot(macbook, line);
  for (const name of environments[line].names) {
    await setEnvironment(`${environments[line].repository}/environments/${name}-2`);
    await writeFile(script, (await readFile(script, "utf8")).replace(`"${name}"`, `"${name}-2"`));
  }
};

export const newMacbook = async (folder: string) => {
  const macbook = macbookIn(folder);
  const { checkout, state, release, setEnvironment } = macbook;
  for (const place of ["bin", "vault", "keychain", "secrets"]) await mkdir(path.join(state, place), { recursive: true });
  for (const file of ["calls", "inputs"]) await writeFile(path.join(state, file), "");
  await writeFile(path.join(state, "clock.ts"), "const now = Number(process.env.CLOCK);\nDate.now = () => now;\n");
  for (const [name, text] of Object.entries(standIns)) await writeFile(path.join(state, "bin", name), `#!/bin/sh${step}${text}`, { mode: 0o755 });
  await mkdir(path.join(checkout, "apps", "desktop"), { recursive: true });
  await writeFile(path.join(checkout, "apps", "desktop", "package.json"), JSON.stringify({ scripts: { tauri: "sh ../../../state/tauri" } }));
  await writeFile(path.join(state, "tauri"), `[ "$*" = "signer generate --ci -p " ] && cat "$STATE/updater"\n`);
  for (const line of lines) await mkdir(release[line], { recursive: true });
  for (const file of ["registry/keys.ts", "registry/root.ts", "registry/site.ts", "tuf/metadata.ts"]) await cp(path.join(repository, "release", file), path.join(checkout, "release", file));
  for (const line of lines) await clearRoot(macbook, line);
  for (const { repository: owner, names } of Object.values(environments)) for (const name of names) await setEnvironment(`${owner}/environments/${name}`);
  return macbook;
};

export const copyMacbook = async ({ folder }: Macbook, to: string) => {
  await cp(folder, to, { recursive: true });
  return macbookIn(to);
};
