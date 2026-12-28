import { createPublicKey, verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonical, checkExpiry, type Json, keyObject, sha256 } from "../tuf/metadata.ts";
import { bodyOf, ed25519Of, type Reader, type Root, rootsIn, rootText } from "./site.ts";

type Role = { readonly keyids: readonly string[]; readonly threshold: number };
export type Body = { readonly version: number; readonly expires: string; readonly keys: Readonly<Record<string, { readonly keytype: string; readonly keyval: { readonly public: string } }>>; readonly roles: Readonly<Record<string, Role>> & { readonly root: Role } };
type Signed = { readonly signed: Body; readonly signatures: readonly { readonly keyid: string; readonly sig: string }[] };

const checkForms = ({ version, expires, keys }: Body) => {
  checkExpiry(expires);
  for (const [keyid, key] of Object.entries(keys)) {
    const held = key.keytype === "ed25519" ? ed25519Of(key.keyval.public) : createPublicKey(key.keyval.public);
    const plain = canonical(keyObject(held));
    if (plain !== canonical(key) || sha256(plain) !== keyid) throw new Error(`The root ${version} holds the key ${keyid} in another form than the app accepts.`);
  }
};

export const checkThresholds = ({ version, roles: { root, ...others } }: Body) => {
  if (root.threshold !== 2 || root.keyids.length !== 3 || new Set(root.keyids).size !== 3) throw new Error(`The root ${version} does not need two of three keys.`);
  for (const [name, role] of Object.entries(others)) if ((role.threshold !== 1 || role.keyids.length !== 1) && canonical(role) !== canonical(root)) throw new Error(`The root ${version} needs ${role.threshold} of ${role.keyids.length} keys for ${name}.`);
};

export const signersIn = ({ keys, roles }: Body, bytes: Buffer, signatures: readonly Uint8Array[]) =>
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
    checkThresholds(signed);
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

export const reviewedRoots = async (directory: string, first?: string) => {
  const [roots, inside] = await Promise.all([rootsIn(directory), first === undefined ? undefined : readFile(first, "utf8")]);
  if (roots.length === 0) throw new Error(`${directory} has no root.`);
  if (inside !== undefined && roots[0]?.text !== inside) throw new Error(`The first root in ${directory} is not ${first}, the one inside the app.`);
  checkChain(roots.map(({ text }) => text));
  return roots;
};

export const unreviewedRoot = async (read: Reader, reviewed: readonly Root[]) => {
  for (let version = 2; ; version += 1) {
    const text = await rootText(read, version);
    if (text === undefined) return undefined;
    const [held, previous] = [reviewed[version - 1], reviewed[version - 2]];
    if (held !== undefined && bodyOf(text) === bodyOf(held.text)) continue;
    return previous !== undefined && follows(text, previous.text) ? version : undefined;
  }
};

if (import.meta.main) {
  const [command, directory, first] = process.argv.slice(2);
  if (command === "check" && directory !== undefined) {
    const roots = await reviewedRoots(directory, first);
    console.error(`The ${roots.length} roots follow each other.`);
  } else {
    console.error("Usage: bun release/registry/root.ts check <directory> [<first root inside the app>]");
    process.exitCode = 2;
  }
}
