import { verify } from "node:crypto";
import { readFile } from "node:fs/promises";
import { canonical, checkExpiry, type Json, sha256 } from "../tuf/metadata.ts";
import { bodyOf, ed25519Of, type Reader, type Root, rootsIn, rootText } from "./site.ts";

type Role = { readonly keyids: readonly string[]; readonly threshold: number };
type Body = { readonly version: number; readonly expires: string; readonly keys: Readonly<Record<string, { readonly keyval: { readonly public: string } }>>; readonly roles: Readonly<Record<string, Role>> & { readonly root: Role } };
type Signed = { readonly signed: Body; readonly signatures: readonly { readonly keyid: string; readonly sig: string }[] };

const checkForms = ({ version, keys }: Body) => {
  for (const [keyid, key] of Object.entries(keys)) {
    const plain = canonical({ keytype: "ed25519", scheme: "ed25519", keyval: { public: key.keyval.public } });
    if (!/^[0-9a-f]{64}$/u.test(key.keyval.public) || canonical(key as unknown as Json) !== plain || sha256(plain) !== keyid) throw new Error(`The root ${version} holds the key ${keyid} in another form than keys.ts writes.`);
  }
};

const checkRoles = ({ version, roles }: Body) => {
  for (const [name, { keyids, threshold }] of Object.entries(roles)) if (threshold !== 1 || keyids.length !== 1) throw new Error(`The root ${version} needs ${threshold} of ${keyids.length} keys for ${name}, and keys.ts names one key.`);
};

const signatureOf = ({ keys, roles }: Body, { signed, signatures }: Signed) => {
  const [keyid = ""] = roles.root.keyids;
  const key = keys[keyid]?.keyval.public;
  const found = key === undefined ? undefined : signatures.find(({ sig }) => verify(null, Buffer.from(canonical(signed as unknown as Json)), ed25519Of(key), Buffer.from(sig, "hex")));
  return found === undefined ? undefined : { keyid, sig: Buffer.from(found.sig, "hex").toString("hex") };
};

const checkRoot = (text: string, previous?: Body) => {
  const document = JSON.parse(text) as Signed;
  const { signed } = document;
  if (signed.version !== (previous?.version ?? 0) + 1) throw new Error(`The root ${signed.version} does not follow the root ${previous?.version ?? 0}.`);
  checkExpiry(signed.expires);
  checkForms(signed);
  checkRoles(signed);
  const signers = [signed, ...(previous === undefined || previous.roles.root.keyids[0] === signed.roles.root.keyids[0] ? [] : [previous])];
  const signatures = signers.map((signer) => {
    const signature = signatureOf(signer, document);
    if (signature === undefined) throw new Error(`The key of the root ${signer.version} did not sign the root ${signed.version}.`);
    return signature;
  });
  if (text !== `${JSON.stringify({ signed, signatures }, null, 2)}\n`) throw new Error(`The root ${signed.version} is not the text that keys.ts writes.`);
  return signed;
};

export const checkChain = (roots: readonly string[]) => void roots.reduce<Body | undefined>((previous, text) => checkRoot(text, previous), undefined);

const follows = (text: string, previous: string) => {
  try {
    const [document, before] = [text, previous].map((held) => JSON.parse(held) as Signed);
    return document !== undefined && before !== undefined && document.signed.version === before.signed.version + 1 && signatureOf(before.signed, document) !== undefined;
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
