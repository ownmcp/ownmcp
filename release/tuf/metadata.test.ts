import { describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { canonical, type Json, sha256, signerOf } from "./metadata.ts";

type Key = { readonly [field: string]: Json } & { readonly keytype: string; readonly keyval: { readonly public: string } };
type Signed = {
  readonly signed: { readonly [field: string]: Json } & { readonly keys?: Readonly<Record<string, Key>>; readonly delegations?: { readonly keys: Readonly<Record<string, Key>> } };
  readonly signatures: readonly { readonly keyid: string; readonly sig: string }[];
};

const fixtures = path.join(import.meta.dir, "fixtures");

const publicKeyOf = ({ keytype, keyval }: Key) =>
  keytype === "ed25519" ? createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(keyval.public, "hex").toString("base64url") }, format: "jwk" }) : createPublicKey(keyval.public);

const scenarios = readdirSync(fixtures, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map(({ name }) => {
    const metadata = path.join(fixtures, name, "metadata");
    const files = readdirSync(metadata).map((file) => ({ file: `${name}/${file}`, document: JSON.parse(readFileSync(path.join(metadata, file), "utf8")) as Signed }));
    const keys = new Map(files.flatMap(({ document: { signed } }) => Object.entries({ ...signed.keys, ...signed.delegations?.keys })));
    return { files, keys };
  });

describe("the canonical text", () => {
  test("is the text that every fixture was signed over", () => {
    const refused = scenarios.flatMap(({ files, keys }) =>
      files.flatMap(({ file, document: { signed, signatures } }) =>
        signatures.flatMap(({ keyid, sig }) => {
          const key = keys.get(keyid);
          const matches = key !== undefined && verify(key.keytype === "ed25519" ? null : "sha256", Buffer.from(canonical(signed)), publicKeyOf(key), Buffer.from(sig, "hex"));
          return matches ? [] : [file];
        }),
      ),
    );
    expect(refused).toEqual(["wrong-key/targets.json"]);
  });

  test("names every key of the fixtures by its hash", () => {
    const named = scenarios.flatMap(({ keys }) => [...keys]);
    expect(new Set(named.map(([, { keytype }]) => keytype))).toEqual(new Set(["ed25519", "ecdsa"]));
    expect(named.filter(([keyid, key]) => sha256(canonical(key)) !== keyid)).toEqual([]);
  });
});

test.each([
  ["P-384", () => generateKeyPairSync("ec", { namedCurve: "P-384" })],
  ["RSA", () => generateKeyPairSync("rsa", { modulusLength: 2048 })],
])("a %s key makes no signer", (_, made) => {
  expect(() => signerOf(made().privateKey)).toThrow("A signer needs an Ed25519 or a P-256 key.");
});
