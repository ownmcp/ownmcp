import { createPublicKey, verify } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { canonical, type Json, keyObject, root, sha256 } from "../tuf/metadata.ts";
import { bodyOf, ed25519Of, metadataLimit, type Reader, rootsIn, webReader } from "./site.ts";

const threshold = 2;
const years = 2;

type Key = { readonly keyid: string; readonly key: Json };
type Body = { readonly version: number; readonly keys: Readonly<Record<string, { readonly keytype: string; readonly keyval: { readonly public: string } }>>; readonly roles: { readonly root: { readonly keyids: readonly string[]; readonly threshold: number } } };
type Signed = { readonly signed: Body; readonly signatures: readonly { readonly keyid: string; readonly sig: string }[] };

const kinds = { root: "ec", online: "ed25519" } as const;

const keyOf = (pem: string, kind: keyof typeof kinds): Key => {
  const publicKey = createPublicKey(pem);
  if (publicKey.asymmetricKeyType !== kinds[kind]) throw new Error(`A key of the ${kind} role is of the kind ${publicKey.asymmetricKeyType}.`);
  const key = keyObject(publicKey);
  return { keyid: sha256(canonical(key)), key };
};

export type RootKeys = { readonly root: readonly string[]; readonly recipes: string; readonly freshness: string };

export const prepare = (version: number, keys: RootKeys, now: number): Json => {
  const offline = keys.root.map((pem) => keyOf(pem, "root"));
  const [recipes, freshness] = [keyOf(keys.recipes, "online"), keyOf(keys.freshness, "online")];
  const all = [...offline, recipes, freshness];
  if (offline.length !== 3 || new Set(all.map(({ keyid }) => keyid)).size !== all.length) throw new Error("A root needs three root keys and two online keys, each of them another one.");
  const expires = new Date(now);
  expires.setUTCFullYear(expires.getUTCFullYear() + years);
  const one = (key: Key) => ({ signers: [key], threshold: 1 });
  return root(version, { root: { signers: offline, threshold }, targets: one(recipes), snapshot: one(recipes), timestamp: one(freshness) }, `${expires.toISOString().slice(0, 19)}Z`, true);
};

const fingerprintOf = (pem: string) => sha256(createPublicKey(pem).export({ format: "der", type: "spki" }));

const fingerprints = (body: Json) => {
  const { keys, roles } = body as unknown as Body;
  return roles.root.keyids.map((keyid) => fingerprintOf(keys[keyid]?.keyval.public ?? ""));
};

const checkForms = ({ version, keys }: Body) => {
  for (const [keyid, key] of Object.entries(keys)) {
    const held = key.keytype === "ed25519" ? ed25519Of(key.keyval.public) : createPublicKey(key.keyval.public);
    const plain = canonical(keyObject(held));
    if (plain !== canonical(key) || sha256(plain) !== keyid) throw new Error(`The root ${version} holds the key ${keyid} in another form than the app accepts.`);
  }
};

const signersIn = ({ keys, roles }: Body, bytes: Buffer, signatures: readonly Uint8Array[]) =>
  roles.root.keyids.flatMap((keyid) => {
    const pem = keys[keyid]?.keyval.public;
    const sig = pem === undefined ? undefined : signatures.find((signature) => verify("sha256", bytes, pem, signature));
    return sig === undefined ? [] : [{ keyid, sig: Buffer.from(sig).toString("hex") }];
  });

export const join = (body: Json, signatures: readonly Uint8Array[], previous?: string) => {
  const bytes = Buffer.from(canonical(body));
  const next = body as unknown as Body;
  const before = previous === undefined ? undefined : (JSON.parse(previous) as Signed).signed;
  if (next.version !== (before?.version ?? 0) + 1) throw new Error(`The root ${next.version} does not follow the root ${before?.version ?? 0}.`);
  checkForms(next);
  const own = signersIn(next, bytes, signatures);
  if (own.length < next.roles.root.threshold) throw new Error(`${own.length} of its own keys signed the root ${next.version}, and it needs ${next.roles.root.threshold}.`);
  const earlier = before === undefined ? [] : signersIn(before, bytes, signatures);
  if (before !== undefined && earlier.length < before.roles.root.threshold) throw new Error(`${earlier.length} keys of the root ${before.version} signed the root ${next.version}, and it needs ${before.roles.root.threshold}.`);
  const all = [...own, ...earlier.filter(({ keyid }) => !own.some((signature) => signature.keyid === keyid))];
  return `${JSON.stringify({ signed: body, signatures: all }, null, 2)}\n`;
};

export const checkChain = (roots: readonly string[]) => {
  roots.reduce<string | undefined>((previous, text) => {
    const { signed, signatures } = JSON.parse(text) as Signed;
    const joined = join(
      signed as unknown as Json,
      signatures.map(({ sig }) => new Uint8Array(Buffer.from(sig, "hex"))),
      previous,
    );
    if (joined !== text) throw new Error(`The root ${signed.version} is not the text that root.ts join writes.`);
    return text;
  }, undefined);
};

const follows = (text: string, previous: string) => {
  try {
    const { signed, signatures } = JSON.parse(text) as Signed;
    join(
      signed as unknown as Json,
      signatures.map(({ sig }) => new Uint8Array(Buffer.from(sig, "hex"))),
      previous,
    );
    return true;
  } catch {
    return false;
  }
};

export const unreviewedRoot = async (read: Reader, reviewed: readonly string[]) => {
  for (let version = 2; ; version += 1) {
    const bytes = await read(`metadata/${version}.root.json`, metadataLimit);
    if (bytes === undefined) return undefined;
    const text = Buffer.from(bytes).toString("utf8");
    const [held, previous] = [reviewed[version - 1], reviewed[version - 2]];
    if (held !== undefined && bodyOf(text) === bodyOf(held)) continue;
    return previous !== undefined && follows(text, previous) ? version : undefined;
  }
};

const showKeys = (body: Json) => {
  fingerprints(body).forEach((fingerprint, index) => {
    console.log(`Root key ${index + 1}: ${fingerprint}`);
  });
};

if (import.meta.main) {
  const [command, directory, versionText, ...rest] = process.argv.slice(2);
  const version = Number(versionText);
  const file = (name: string) => path.join(directory ?? "", `${version}.root.${name}`);
  const [first, second, third, recipes, freshness] = rest;
  if (command === "prepare" && directory !== undefined && Number.isSafeInteger(version) && first !== undefined && second !== undefined && third !== undefined && recipes !== undefined && freshness !== undefined) {
    const [one, two, three, targets, timestamp] = await Promise.all([first, second, third, recipes, freshness].map((name) => readFile(name, "utf8")));
    const body = prepare(version, { root: [one ?? "", two ?? "", three ?? ""], recipes: targets ?? "", freshness: timestamp ?? "" }, Date.now());
    await writeFile(file("body"), canonical(body));
    await writeFile(file("unsigned.json"), `${JSON.stringify(body, null, 2)}\n`);
    showKeys(body);
    console.log(`Two root keys sign ${file("body")} with SHA-256 and P-256.`);
  } else if (command === "join" && directory !== undefined && Number.isSafeInteger(version) && rest.length > 0) {
    const [body, signatures, previous] = await Promise.all([
      readFile(file("unsigned.json"), "utf8"),
      Promise.all(rest.map((name) => readFile(name))),
      version === 1 ? undefined : readFile(path.join(directory, `${version - 1}.root.json`), "utf8"),
    ]);
    const unsigned = JSON.parse(body) as Json;
    await writeFile(file("json"), join(unsigned, signatures, previous));
    showKeys(unsigned);
    console.log(`Wrote ${file("json")}`);
  } else if (command === "check" && directory !== undefined) {
    const [roots, first] = await Promise.all([rootsIn(directory), versionText === undefined ? undefined : readFile(versionText, "utf8")]);
    if (roots.length === 0) throw new Error(`${directory} has no root.`);
    if (first !== undefined && roots[0]?.text !== first) throw new Error(`The first root in ${directory} is not ${versionText}, the one inside the app.`);
    const texts = roots.map(({ text }) => text);
    checkChain(texts);
    const [address] = rest;
    const unreviewed = address === undefined ? undefined : await unreviewedRoot(webReader(address), texts);
    if (unreviewed !== undefined) throw new Error(`The host serves a valid root ${unreviewed} that ${directory} does not hold. A device keeps it, so put its file back.`);
    console.error(`The ${roots.length} roots follow each other.`);
  } else {
    console.error("Usage: bun release/registry/root.ts prepare <directory> <version> <root key 1> <root key 2> <root key 3> <recipes key> <freshness key>\n       bun release/registry/root.ts join <directory> <version> <signature>...\n       bun release/registry/root.ts check <directory> [<first root inside the app> [<address that ends with />]]");
    process.exitCode = 2;
  }
}
