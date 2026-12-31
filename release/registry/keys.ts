import { createPrivateKey, generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { type Body, descriptor, type Json, root, signed, type Signer, signerOf } from "../tuf/metadata.ts";
import { checkChain, reviewedRoots } from "./root.ts";
import type { Root } from "./site.ts";

const lines = {
  registry: { folder: path.join("release", "registry"), repository: "ownmcp-integrations/registry", release: "registry-publish", daily: "registry-refresh" },
  updates: { folder: path.join("release", "tuf"), repository: "ownmcp/ownmcp", release: "app-release", daily: "app-refresh" },
} as const;
type Line = keyof typeof lines;
const names = ["registry", "updates"] as const;
const years = 2;
const lastDayOfEd25519 = "2027-12-01";
const checkout = path.join(import.meta.dir, "..", "..");
const vaultFolder = "MacBook only";
const keychain = path.join(homedir(), "Library", "Keychains", "login.keychain-db");
const exits = { noVaultItem: 13, noKeychainItem: 44, keychainItemExists: 45 } as const;

const run = (step: string, command: readonly string[], { input, allowed }: { readonly input?: string; readonly allowed?: number } = {}) => {
  const { exitCode, stdout } = Bun.spawnSync([...command], { stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "ignore" });
  if (exitCode !== 0 && exitCode !== allowed) throw new Error(`${step} failed: ${command[0]} ended with ${exitCode}.`);
  return exitCode === 0 ? stdout.toString() : undefined;
};

const ed25519 = () => signerOf(generateKeyPairSync("ed25519").privateKey);
const nameOf = (line: Line, keyid: string) => `OwnMCP root key (${line}, ${keyid.slice(0, 8)})`;
const accountOf = (line: Line) => `ownmcp-root-${line}`;

const keyIn = (place: string, hex: string) => {
  try {
    return signerOf(createPrivateKey({ key: Buffer.from(hex.trim(), "hex"), format: "der", type: "pkcs8" }));
  } catch {
    throw new Error(`${place} holds no key.`);
  }
};

const syncVault = () => run("The sync of the vault", ["vault-run", "sync"]);

const vaultEntries = (line: Line) => {
  const found = run("The search in the vault", ["vault-run", "find", `OwnMCP root key (${line},`], { allowed: exits.noVaultItem }) ?? "";
  return [...found.matchAll(new RegExp(`^"(OwnMCP root key \\(${line}, [0-9a-f]{8}\\))" type=login folder="(.*?)".*(?:\\n {2}.*)*?\\n {2}(bw://[^/\\s]+/password)$`, "gmu"))].map(([, name = "", folder, reference = ""]) => ({ name, folder, reference }));
};

const vaultKey = ({ name, reference }: { readonly name: string; readonly reference: string }) => keyIn(`The vault entry ${name}, ${reference},`, run(`Reading ${name} from the vault`, ["vault-run", "read", reference]) ?? "");

const keychainKey = (line: Line, name?: string) => {
  const found = run("Reading the keychain", ["security", "find-generic-password", "-a", accountOf(line), ...(name === undefined ? [] : ["-s", name]), "-w", keychain], { allowed: exits.noKeychainItem });
  return found === undefined ? undefined : keyIn(`The keychain entry ${name ?? accountOf(line)}`, found);
};

const heldKey = (line: Line, keyid: string) => {
  const name = nameOf(line, keyid);
  const reasons = [];
  for (const read of [() => vaultEntries(line).filter((entry) => entry.name === name).map(vaultKey)[0], () => keychainKey(line, name)]) {
    try {
      const key = read();
      if (key?.keyid === keyid) return key;
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : "");
    }
  }
  throw new Error([`Neither the vault nor the keychain gives ${name}.`, ...reasons].join("\n"));
};

const store = (line: Line, key: Signer) => {
  const name = nameOf(line, key.keyid);
  const secret = key.private.export({ format: "der", type: "pkcs8" }).toString("hex");
  const entry = vaultEntries(line).find((held) => held.name === name);
  const reference = entry?.reference ?? (run(`Storing ${name} in the vault`, ["vault-run", "create", "--name", name], { input: secret }) ?? "").trim();
  if (entry?.folder !== vaultFolder) run(`Moving ${name}, ${reference}, to ${vaultFolder}`, ["vault-run", "edit", reference, "--folder", vaultFolder]);
  const isAdded = run(`Storing ${name} in the keychain`, ["security", "-i"], { input: `add-generic-password -a ${accountOf(line)} -s "${name}" -w ${secret} "${keychain}"\n`, allowed: exits.keychainItemExists }) !== undefined;
  for (const [place, read] of [["vault", () => vaultKey({ name, reference })], ["keychain", () => keychainKey(line, name)]] as const) {
    if (read()?.keyid !== key.keyid) throw new Error(`The copy in the ${place} does not read back as ${name}. Its entry in the vault is ${reference}.`);
  }
  console.log(`${name} is in the vault as ${reference}${entry === undefined ? " (new)" : ""} and in the keychain${isAdded ? " (new)" : ""}.`);
};

const nextKey = (line: Line, known: readonly string[]) => {
  const held = [...vaultEntries(line).map(vaultKey), keychainKey(line)].filter((key) => key !== undefined);
  const waiting = [...new Map(held.filter(({ keyid }) => !known.includes(keyid)).map((key) => [key.keyid, key])).values()];
  if (waiting.length > 1) throw new Error(`More than one key waits for the next root of ${line}: ${waiting.map(({ keyid }) => nameOf(line, keyid)).join(", ")}.`);
  return waiting[0] ?? ed25519();
};

type Environment = {
  readonly protection_rules?: readonly { readonly type: string }[];
  readonly deployment_branch_policy?: { readonly custom_branch_policies: boolean } | null;
};
type Branches = { readonly branch_policies: readonly { readonly name: string; readonly type?: string }[] };

const checkEnvironments = (line: Line) => {
  const { repository, release, daily } = lines[line];
  for (const name of [release, daily]) {
    const read = (end = "") => JSON.parse(run(`Reading the environment ${name} of ${repository}`, ["gh", "api", `repos/${repository}/environments/${name}${end}`]) ?? "") as unknown;
    const { protection_rules: rules = [], deployment_branch_policy: policy } = read() as Environment;
    const branches = policy?.custom_branch_policies === true ? (read("/deployment-branch-policies") as Branches).branch_policies : [];
    if (branches.length !== 1 || branches[0]?.name !== "main" || branches[0].type !== "branch") throw new Error(`The environment ${name} of ${repository} must take the branch main alone.`);
    if (rules.some(({ type }) => type === "required_reviewers")) throw new Error(`The environment ${name} of ${repository} must wait for no approval.`);
  }
};

type Public = Pick<Signer, "keyid" | "key">;
type List = { readonly delegations: Json; readonly targets: Json };
type Online = { readonly snapshot: Public; readonly timestamp: Public; readonly targets?: Public; readonly list?: List; readonly updater?: string };

const updaterPair = () => {
  const made = run("Making the key of the updater", [process.execPath, "run", "--cwd", path.join(checkout, "apps", "desktop"), "tauri", "signer", "generate", "--ci", "-p", ""]) ?? "";
  const [secret, encoded = "", ...more] = made.match(/^[A-Za-z0-9+/=]{60,}$/gmu) ?? [];
  const open = Buffer.from(encoded, "base64").toString("utf8");
  const key = Buffer.from(open.split("\n")[1] ?? "", "base64");
  if (secret === undefined || more.length > 0 || key.length !== 42 || key.toString("latin1", 0, 2) !== "Ed") throw new Error("The tool of Tauri printed no pair of keys for the updater.");
  return { secret, open, keyId: key.subarray(2, 10).reverse().toString("hex").toUpperCase() };
};

const listOf = (releases: Public, updater: string, keyId: string): List => ({
  delegations: { keys: { [releases.keyid]: releases.key }, roles: [{ name: "releases", keyids: [releases.keyid], threshold: 1, paths: ["releases/*"], terminating: true }] },
  targets: { "updater/minisign.pub": descriptor({ name: "updater/minisign.pub", bytes: Buffer.from(updater), custom: { keyId } }) },
});

const newOnline = (line: Line): Online => {
  const { repository, release, daily } = lines[line];
  const give = (name: string, secret: string, isDaily = false) => {
    for (const environment of isDaily ? [release, daily] : [release]) run(`Handing ${name} to ${environment}`, ["gh", "secret", "set", name, "--env", environment, "--repo", repository], { input: secret });
  };
  const made = (name: string, isDaily = false) => {
    const key = ed25519();
    give(name, key.private.export({ format: "pem", type: "pkcs8" }).toString(), isDaily);
    return key;
  };
  if (line === "registry") {
    const recipes = made("REGISTRY_RECIPES_KEY");
    return { targets: recipes, snapshot: recipes, timestamp: made("REGISTRY_FRESHNESS_KEY", true) };
  }
  const { secret, open, keyId } = updaterPair();
  give("UPDATES_MINISIGN_KEY", secret);
  return { snapshot: made("UPDATES_SNAPSHOT_KEY"), timestamp: made("UPDATES_TIMESTAMP_KEY", true), list: listOf(made("UPDATES_RELEASES_KEY"), open, keyId), updater: open };
};

const at = (line: Line, ...file: readonly string[]) => path.join(checkout, lines[line].folder, ...file);
const rootsOf = (line: Line) => reviewedRoots(at(line, "roots"), at(line, "root.json"));

const rootKeyOf = ({ signed: { roles } }: Root) => roles?.["root"]?.keyids[0] ?? "";

const heldOnline = async (line: Line, { signed: { version, keys, roles } }: Root, old: Signer): Promise<Online> => {
  const held = (role: string): Public => {
    const [keyid = ""] = roles?.[role]?.keyids ?? [];
    return { keyid, key: keys?.[keyid] as Json };
  };
  const online = { snapshot: held("snapshot"), timestamp: held("timestamp") };
  if (line === "registry") return { ...online, targets: held("targets") };
  const file = at(line, "roots", `${version}.targets.json`);
  const text = await readFile(file, "utf8");
  const { signed: list } = JSON.parse(text) as { readonly signed: Body & List };
  if (signed(list, [old]) !== text) throw new Error(`${path.relative(checkout, file)} is not the list that root ${version} signed.`);
  return { ...online, list: { delegations: list.delegations, targets: list.targets } };
};

const expiry = () => {
  const date = new Date(Date.now());
  if (date.toISOString() >= lastDayOfEd25519) throw new Error(`A root of Ed25519 keys ends on ${lastDayOfEd25519} at the latest, and that day has come. Nothing changed.`);
  date.setUTCDate(Math.min(date.getUTCDate(), 28));
  date.setUTCFullYear(date.getUTCFullYear() + years);
  const day = date.toISOString().slice(0, 10);
  return `${day < lastDayOfEd25519 ? day : lastDayOfEd25519}T00:00:00Z`;
};

const documentsOf = (line: Line, expires: string, before: readonly Root[], signers: readonly [Signer, ...Signer[]], { targets, snapshot, timestamp, list, updater }: Online) => {
  const version = before.length + 1;
  const one = (signer: Public) => ({ signers: [signer], threshold: 1 });
  const text = signed(root(version, { root: one(signers[0]), targets: one(targets ?? signers[0]), snapshot: one(snapshot), timestamp: one(timestamp) }, expires, true), signers);
  checkChain([...before.map((held) => held.text), text]);
  const body: Body | undefined = list === undefined ? undefined : { _type: "targets", spec_version: "1.0.0", version, expires, ...list };
  return [
    ...(updater === undefined ? [] : [{ file: at(line, "minisign.pub"), text: updater }]),
    ...(body === undefined ? [] : [{ file: at(line, "roots", `${version}.targets.json`), text: signed(body, [signers[0]]) }]),
    { file: at(line, "roots", `${version}.root.json`), text },
  ];
};

const write = async (documents: readonly { readonly file: string; readonly text: string }[]) => {
  for (const { file, text } of documents) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    console.log(`Wrote ${path.relative(checkout, file)}`);
  }
};

const make = async () => {
  const expires = expiry();
  const held = await Promise.all(names.map(async (line) => ({ line, text: await readFile(at(line, "root.json"), "utf8") })));
  const open = held.flatMap(({ line, text }) => (text.startsWith('{"placeholder"') ? [line] : []));
  if (open.length === 0) throw new Error("Both root.json files are real roots, so make changed nothing. Use renew.");
  open.forEach(checkEnvironments);
  syncVault();
  const keys = open.map((line) => ({ line, key: nextKey(line, []) }));
  for (const { line, key } of keys) store(line, key);
  const made = keys.map(({ line, key }) => ({ line, documents: documentsOf(line, expires, [], [key], newOnline(line)) }));
  await write(made.flatMap(({ documents }) => documents));
  await write(made.map(({ line, documents }) => ({ file: at(line, "root.json"), text: documents.at(-1)?.text ?? "" })));
};

const check = async () => {
  const held = await Promise.all(names.map(async (line) => [line, (await rootsOf(line)).at(-1)] as const));
  syncVault();
  for (const [line, last] of held) if (last !== undefined) store(line, heldKey(line, rootKeyOf(last)));
};

const renew = async (line: Line, options: readonly string[]) => {
  const expires = expiry();
  const roots = await rootsOf(line);
  const last = roots.at(-1);
  if (last === undefined) return;
  const isOnline = options.includes("--online");
  if (isOnline) checkEnvironments(line);
  const old = heldKey(line, rootKeyOf(last));
  const signers: [Signer, ...Signer[]] = [old];
  if (options.includes("--root")) {
    syncVault();
    const key = nextKey(line, roots.map(rootKeyOf));
    store(line, key);
    signers.unshift(key);
  }
  await write(documentsOf(line, expires, roots, signers, isOnline ? newOnline(line) : await heldOnline(line, last, old)));
};

const [command, line, ...options] = process.argv.slice(2);
try {
  if (command === "make" && line === undefined) await make();
  else if (command === "check" && line === undefined) await check();
  else if (command === "renew" && (line === "registry" || line === "updates") && options.every((option) => option === "--root" || option === "--online")) await renew(line, options);
  else {
    console.error("Usage: bun release/registry/keys.ts make\n       bun release/registry/keys.ts check\n       bun release/registry/keys.ts renew <registry|updates> [--root] [--online]");
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "keys.ts stopped.");
  process.exitCode = 1;
}
