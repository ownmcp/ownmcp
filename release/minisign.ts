import { createPublicKey, verify as verifyEd25519 } from "node:crypto";

const spki = Buffer.from("302a300506032b6570032100", "hex");
const ed25519 = (key: Uint8Array, message: Uint8Array, signature: Uint8Array) =>
  signature.length === 64 && verifyEd25519(null, message, createPublicKey({ key: Buffer.concat([spki, key]), format: "der", type: "spki" }), signature);
const keyIdOf = (bytes: Uint8Array) => Buffer.from(bytes).reverse().toString("hex").toUpperCase();

export type PublicKey = { readonly keyId: string; readonly key: Uint8Array };

export const publicKeyOf = (line: string): PublicKey | undefined => {
  const raw = Buffer.from(line, "base64");
  return raw.length === 42 && raw.toString("latin1", 0, 2) === "Ed" ? { keyId: keyIdOf(raw.subarray(2, 10)), key: raw.subarray(10) } : undefined;
};

export const minisignProblem = (encoded: string, signed: Uint8Array, key: PublicKey): string | undefined => {
  const [, signatureLine, trustedLine, globalLine] = Buffer.from(encoded.trim(), "base64").toString("utf8").split("\n");
  const signature = Buffer.from(signatureLine ?? "", "base64");
  const trusted = trustedLine?.startsWith("trusted comment: ") ? trustedLine.slice("trusted comment: ".length) : undefined;
  if (signature.length !== 74 || trusted === undefined || globalLine === undefined) return "is no minisign signature";
  const algorithm = signature.toString("latin1", 0, 2);
  if (algorithm !== "Ed" && algorithm !== "ED") return `uses the unknown algorithm ${algorithm}`;
  const keyId = keyIdOf(signature.subarray(2, 10));
  if (keyId !== key.keyId) return `names the key ${keyId}, and the authorized key is ${key.keyId}`;
  const message = algorithm === "ED" ? new Bun.CryptoHasher("blake2b512").update(signed).digest() : signed;
  if (!ed25519(key.key, message, signature.subarray(10))) return "does not verify the staged bytes";
  if (!ed25519(key.key, Buffer.concat([signature.subarray(10), Buffer.from(trusted, "utf8")]), Buffer.from(globalLine, "base64"))) {
    return "does not verify its trusted comment";
  }
  return undefined;
};
