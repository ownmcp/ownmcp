import { createHash, createPublicKey, type KeyObject, sign } from "node:crypto";

export type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };

export const canonical = (value: Json): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as { readonly [key: string]: Json }).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`).join(",")}}`;
};

export const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

export type Signer = { readonly keyid: string; readonly key: Json; readonly private: KeyObject };

export const keyObject = (publicKey: KeyObject, extra: Readonly<Record<string, Json>> = {}): Json => ({
  keytype: "ed25519",
  scheme: "ed25519",
  keyval: { public: Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString("hex") },
  ...extra,
});

export const signerOf = (privateKey: KeyObject, extra: Readonly<Record<string, Json>> = {}): Signer => {
  const key = keyObject(createPublicKey(privateKey), extra);
  return { keyid: sha256(canonical(key)), key, private: privateKey };
};

export type Role = { readonly signers: readonly Signer[]; readonly threshold: number };

export const signed = (body: Json, signers: readonly Signer[]) => {
  const bytes = Buffer.from(canonical(body));
  return `${JSON.stringify({ signed: body, signatures: signers.map((signer) => ({ keyid: signer.keyid, sig: sign(null, bytes, signer.private).toString("hex") })) }, null, 2)}\n`;
};

export const future = "2100-01-01T00:00:00Z";
export const past = "2001-01-01T00:00:00Z";

export const root = (version: number, roles: Readonly<Record<"root" | "targets" | "snapshot" | "timestamp", Role>>, expires = future): Json => {
  const all = Object.values(roles).flatMap((role) => role.signers);
  return {
    _type: "root",
    spec_version: "1.0.0",
    consistent_snapshot: false,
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
  custom: target.custom,
});
