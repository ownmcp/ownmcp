import { createPublicKey } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { canonical, type Json, keyObject, sha256 } from "../tuf/metadata.ts";
import { makeOnlineKeys } from "./online.ts";
import { type Body, checkChain, checkThresholds, join, signersIn } from "./root.ts";
import { type OnlineRole, type Root, rootsIn } from "./site.ts";

const names = ["registry", "updates"] as const;
type Name = (typeof names)[number];
const years = 2;

export type Enclave = {
  readonly create: (key: string, pem: string) => Promise<void>;
  readonly sign: (key: string, body: string, signature: string) => Promise<void>;
};
type Place = { readonly folder: string; readonly keys: string; readonly enclave: Enclave };
type Start = Place & { readonly newMac?: boolean; readonly newOnline?: boolean; readonly gh?: string; readonly now?: number };

type List = {
  readonly delegations: { readonly keys: Readonly<Record<string, { readonly keyval: { readonly public: string } }>> };
  readonly targets: Readonly<Record<string, { readonly length: number; readonly hashes: { readonly sha256: string }; readonly custom: { readonly keyId: string } }>>;
};

const read = async (file: string) => {
  const text = await readFile(file, "utf8");
  const body = JSON.parse(text.replaceAll("\n", "\\n")) as Json;
  if (canonical(body) !== text) throw new Error(`${file} is not in the form that the app accepts.`);
  return { body, bytes: Buffer.from(text) };
};

const expiry = (now: number) => {
  const date = new Date(now);
  date.setUTCDate(Math.min(date.getUTCDate(), 28));
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return `${date.toISOString().slice(0, 10)}T00:00:00Z`;
};

const onlineKey = async (file: string) => {
  const key = keyObject(createPublicKey(await readFile(file, "utf8"))) as { readonly keytype: string; readonly keyval: { readonly public: string } };
  if (key.keytype !== "ed25519") throw new Error(`${file} is no Ed25519 key.`);
  return key.keyval.public;
};

const heldKey = ({ signed }: Root, role: OnlineRole | "root") => signed.keys?.[signed.roles?.[role]?.keyids[0] ?? ""]?.keyval.public ?? "";

const updaterKey = async (file: string) => {
  const bytes = await readFile(file);
  const key = Buffer.from(bytes.toString("utf8").split("\n")[1] ?? "", "base64");
  if (key.length !== 42 || key.toString("latin1", 0, 2) !== "Ed") throw new Error(`${file} is no public key of Minisign.`);
  return [bytes.length, sha256(bytes), key.subarray(2, 10).reverse().toString("hex").toUpperCase()].join(" ");
};

const heldList = async (file: string) => {
  const { signed } = JSON.parse(await readFile(file, "utf8")) as { readonly signed: Json };
  const { delegations, targets } = signed as unknown as List;
  const updater = targets["updater/minisign.pub"];
  if (updater === undefined) throw new Error(`${file} names no key of the updater.`);
  return { text: canonical(signed), releases: Object.values(delegations.keys)[0]?.keyval.public ?? "", updater: [updater.length, updater.hashes.sha256, updater.custom.keyId].join(" ") };
};

const orderFor = async (name: Name, folder: string, last: Root | undefined, expires: string) => {
  const at = (file: string) => path.join(folder, name, file);
  const given = async <Value>(file: string, make: (file: string) => Promise<Value>, held: Value | undefined) => {
    if (existsSync(at(file))) return make(at(file));
    if (held === undefined) throw new Error(`${at(file)} is missing.`);
    return held;
  };
  const role = (file: string, held: OnlineRole) => given(file, onlineKey, last === undefined ? undefined : heldKey(last, held));
  if (name === "registry") {
    const recipes = await role("recipes.pem", "targets");
    return [name, expires, recipes, recipes, await role("freshness.pem", "timestamp")].join(" ");
  }
  const list = last === undefined ? undefined : await heldList(at(`${last.signed.version}.targets.json`));
  if (list !== undefined) await writeFile(at("targets.before"), list.text);
  return [name, expires, "offline", await role("snapshot.pem", "snapshot"), await role("timestamp.pem", "timestamp"), await given("releases.pem", onlineKey, list?.releases), await given("minisign.pub", updaterKey, list?.updater)].join(" ");
};

const keyFor = async (keys: string, pem: string) => {
  for (const name of await readdir(keys)) if (name.endsWith(".pem") && (await readFile(path.join(keys, name), "utf8")) === pem) return path.join(keys, `${name.slice(0, -4)}.key`);
  return undefined;
};

export const start = async ({ folder, keys, enclave, newMac = false, newOnline = false, gh = "gh", now = Date.now() }: Start) => {
  for (const name of names) if (!existsSync(path.join(folder, name))) throw new Error(`${folder} has no folder ${name}.`);
  if (existsSync(path.join(folder, "order"))) throw new Error(`${folder} was used before. Take a fresh one.`);
  const lines = await Promise.all(
    names.map(async (name) => {
      const roots = await rootsIn(path.join(folder, name));
      checkChain(roots.map(({ text }) => text));
      return { name, roots, last: roots.at(-1) };
    }),
  );
  const expires = expiry(now);
  for (const { name, last } of lines) if (name === "updates") await orderFor(name, folder, last, expires);
  await mkdir(keys, { recursive: true, mode: 0o700 });
  for (const { name, last } of lines) if (last !== undefined && !newMac && (await keyFor(keys, heldKey(last, "root"))) === undefined) throw new Error(`The key of the Mac in root ${last.signed.version} of ${name} is not in ${keys}. Start with new-mac.`);
  for (const { name, roots, last } of lines) {
    const at = (file: string) => path.join(folder, name, file);
    if (last === undefined || newMac) {
      const key = path.join(keys, `${name}-${Date.now()}`);
      await enclave.create(`${key}.key`, `${key}.pem`);
      await copyFile(`${key}.pem`, at("key-1.pem"));
    } else await writeFile(at("key-1.pem"), heldKey(last, "root"));
    for (const { signed } of roots) await writeFile(at(`${signed.version}.root.body`), canonical(signed as unknown as Json));
  }
  if (lines.some(({ name, last }) => name === "registry" && (last === undefined || newOnline))) await makeOnlineKeys(path.join(folder, "registry"), gh);
  const order = await Promise.all(lines.map(({ name, last }) => orderFor(name, folder, last, expires)));
  await copyFile(path.join(import.meta.dir, "paper.sh"), path.join(folder, "paper.sh"));
  await writeFile(path.join(folder, "order"), `${order.join("\n")}\n`);
};

const signedRoot = async (name: Name, { folder, keys }: Place) => {
  const from = path.join(folder, "signed", name);
  const files = await readdir(from);
  const rootFile = files.find((file) => /^[1-9]\d*\.root\.body$/u.test(file));
  if (rootFile === undefined) throw new Error(`${from} has no root.`);
  const root = (await read(path.join(from, rootFile))).body as unknown as Body;
  checkThresholds(root);
  const mac = root.roles.root.keyids[0] ?? "";
  const key = await keyFor(keys, root.keys[mac]?.keyval.public ?? "");
  if (key === undefined) throw new Error(`Root ${root.version} of ${name} names a key of the Mac that is not in ${keys}. Throw both roots away.`);
  return { name, from, files, rootFile, root, mac, key };
};

const finish = async ({ name, from, files, rootFile, root, mac, key }: Awaited<ReturnType<typeof signedRoot>>, { folder, enclave }: Place) => {
  const signed = async (file: string) => {
    const at = path.join(from, file);
    const touched = path.join(folder, name, `${file}.sig-1`);
    await enclave.sign(key, at, touched);
    const { body, bytes } = await read(at);
    const signatures = await Promise.all([touched, ...["2", "3"].flatMap((number) => (files.includes(`${file}.sig-${number}`) ? [`${at}.sig-${number}`] : []))].map((name) => readFile(name)));
    const signers = signersIn(root, bytes, signatures);
    if (!signers.some(({ keyid }) => keyid === mac)) throw new Error(`The Mac did not sign ${file} of ${name}.`);
    if (signers.length < root.roles.root.threshold) throw new Error(`${signers.length} keys signed ${file} of ${name}, and it needs ${root.roles.root.threshold}.`);
    return { body, signatures, signers };
  };
  const at = (file: string) => path.join(folder, name, file);
  const { body, signatures } = await signed(rootFile);
  const previous = root.version === 1 ? undefined : await readFile(at(`${root.version - 1}.root.json`), "utf8");
  const documents = [{ file: at(`${root.version}.root.json`), text: join(body, signatures, previous) }];
  if (name === "updates") {
    const list = await signed("targets.body");
    documents.push({ file: at(`${root.version}.targets.json`), text: `${JSON.stringify({ signed: list.body, signatures: list.signers }, null, 2)}\n` });
  }
  return documents;
};

export const end = async (place: Place) => {
  if (!existsSync(path.join(place.folder, "signed"))) throw new Error(`${place.folder} has nothing that a paper signed.`);
  const roots = await Promise.all(names.map((name) => signedRoot(name, place)));
  const keyids = roots.flatMap(({ root }) => root.roles.root.keyids);
  if (new Set(keyids).size !== keyids.length) throw new Error("One key stands in both roots. Throw both roots away.");
  const documents = [];
  for (const root of roots) documents.push(...(await finish(root, place)));
  await Promise.all(documents.map(({ file, text }) => writeFile(file, text)));
  return documents.map(({ file }) => file);
};

const run = async (...command: string[]) => {
  const { exitCode, stderr } = Bun.spawnSync(command, { stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  if (exitCode !== 0) throw new Error(stderr.toString().trim() || `${command[0]} ended with ${exitCode}.`);
};

export const secureEnclave = async (folder: string, ...flags: string[]): Promise<Enclave> => {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const tool = path.join(folder, "touch-key");
  await run("swiftc", "-O", ...flags, path.join(import.meta.dir, "touch-key.swift"), "-o", tool);
  return { create: (key, pem) => run(tool, "create", key, pem), sign: (key, body, signature) => run(tool, "sign", key, body, signature) };
};

const optionsOf = (words: readonly string[]) => (words.every((word) => word === "new-mac" || word === "new-online") ? { newMac: words.includes("new-mac"), newOnline: words.includes("new-online") } : undefined);

if (import.meta.main) {
  const [command, folder, keys, ...words] = process.argv.slice(2);
  const options = optionsOf(words);
  if ((command === "start" || (command === "end" && words.length === 0)) && folder !== undefined && keys !== undefined && options !== undefined) {
    const place = { folder: path.resolve(folder), keys: path.resolve(keys), enclave: await secureEnclave(path.resolve(keys)) };
    if (command === "start") {
      await start({ ...place, ...options });
      console.log(`${place.folder} is ready. Shut down the Mac and start macOS Recovery.`);
    } else for (const file of await end(place)) console.log(`Wrote ${file}`);
  } else {
    console.error("Usage: bun release/registry/ceremony.ts start <session folder> <folder of the Mac keys> [new-mac] [new-online]\n       bun release/registry/ceremony.ts end <session folder> <folder of the Mac keys>");
    process.exitCode = 2;
  }
}
