import { createHash, createPublicKey, type KeyObject, sign } from "node:crypto";

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

const text = (value: string) => `"${value.normalize("NFC").replace(/["\\]/gu, "\\$&")}"`;

export const canonical = (value: Json): string => {
  if (typeof value === "string") return text(value);
  if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error(`Canonical JSON has whole numbers only, and ${value} is none.`);
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as { readonly [key: string]: Json }).map(([key, entry]) => [text(key), canonical(entry)] as const);
  return `{${entries.toSorted(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right))).map((entry) => entry.join(":")).join(",")}}`;
};

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export type Signer = { readonly keyid: string; readonly key: Json; readonly private: KeyObject };

const publicPart = (publicKey: KeyObject): Readonly<Record<string, Json>> => {
  if (publicKey.asymmetricKeyType === "ed25519") return { keytype: "ed25519", scheme: "ed25519", keyval: { public: Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("hex") } };
  if (publicKey.asymmetricKeyDetails?.namedCurve === "prime256v1") return { keytype: "ecdsa", scheme: "ecdsa-sha2-nistp256", keyval: { public: publicKey.export({ format: "pem", type: "spki" }).toString() } };
  throw new Error("A signer needs an Ed25519 or a P-256 key.");
};

export const keyObject = (publicKey: KeyObject, extra: Readonly<Record<string, Json>> = {}): Json => ({ ...publicPart(publicKey), ...extra });

export const signerOf = (privateKey: KeyObject, extra: Readonly<Record<string, Json>> = {}): Signer => {
  const key = keyObject(createPublicKey(privateKey), extra);
  return { keyid: sha256(canonical(key)), key, private: privateKey };
};

export type Role = { readonly signers: readonly Pick<Signer, "keyid" | "key">[]; readonly threshold: number };

export const checkExpiry = (text: string) => {
  const date = new Date(text);
  if (text < "9999" && !Number.isNaN(date.getTime()) && date.toISOString() === `${text.slice(0, -1)}.000Z`) return;
  throw new Error(`An expiry date is a real date before the year 9999 in whole seconds, as ${future}, and ${text} is none.`);
};

export type Body = { readonly [field: string]: Json; readonly expires: string };

export const signed = (body: Body, signers: readonly Signer[]) => {
  checkExpiry(body.expires);
  const bytes = Buffer.from(canonical(body));
  return `${JSON.stringify({ signed: body, signatures: signers.map((signer) => ({ keyid: signer.keyid, sig: sign(signer.private.asymmetricKeyType === "ed25519" ? null : "sha256", bytes, signer.private).toString("hex") })) }, null, 2)}\n`;
};

export const future = "2100-01-01T00:00:00Z";
export const past = "2001-01-01T00:00:00Z";

export const root = (version: number, roles: Readonly<Record<"root" | "targets" | "snapshot" | "timestamp", Role>>, expires = future, consistent = false): Body => {
  const all = Object.values(roles).flatMap((role) => role.signers);
  return {
    _type: "root",
    spec_version: "1.0.0",
    consistent_snapshot: consistent,
    version,
    expires,
    keys: Object.fromEntries(all.map((signer) => [signer.keyid, signer.key])),
    roles: Object.fromEntries(Object.entries(roles).map(([name, role]) => [name, { keyids: [...new Set(role.signers.map((signer) => signer.keyid))], threshold: role.threshold }])),
  };
};

export type Target = { readonly name: string; readonly bytes: Uint8Array; readonly custom: Readonly<Record<string, Json>> };

export const descriptor = (target: Target, lengthDelta = 0): Json => ({
  length: target.bytes.length + lengthDelta,
  hashes: { sha256: sha256(target.bytes) },
  ...(Object.keys(target.custom).length === 0 ? {} : { custom: target.custom }),
});
