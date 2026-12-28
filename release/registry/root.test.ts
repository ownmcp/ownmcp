import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Body, type Json, signed, signerOf } from "../tuf/metadata.ts";
import { newKey, type Ring, ringOf, rootBody, rootOf, writeRoots } from "./keys.fixture.ts";
import { checkChain, unreviewedRoot } from "./root.ts";
import { rootsIn } from "./site.ts";

const now = Date.parse("2027-01-10T00:00:00Z");
const messageOf = (...roots: readonly string[]) => {
  try {
    checkChain(roots);
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
};
const temporary = async <Value>(work: (folder: string) => Promise<Value>) => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-root-"));
  try {
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
};

describe("a reviewed root", () => {
  const ring = ringOf();
  const next: Ring = { ...ring, root: newKey() };
  const first = rootOf(1, ring, now);

  test("has the signature of its own key, and of the key before it when that key was replaced", () => {
    const unsigned = signed(rootBody(1, ring, now), []);
    const [own, old] = [next.root.signer, ring.root.signer].map((signer) => signed(rootBody(2, next, now), [signer]));
    expect([messageOf(first, rootOf(2, ring, now)), messageOf(first, rootOf(2, next, now, ring.root)), messageOf(unsigned), messageOf(first, own ?? ""), messageOf(first, old ?? "")]).toEqual([
      "",
      "",
      "The key of the root 1 did not sign the root 1.",
      "The key of the root 1 did not sign the root 2.",
      "The key of the root 2 did not sign the root 2.",
    ]);
  });

  test("follows the root before it", () => {
    expect([messageOf(rootOf(2, ring, now)), messageOf(first, rootOf(3, ring, now)), messageOf(first, first)]).toEqual(["The root 2 does not follow the root 0.", "The root 3 does not follow the root 1.", "The root 1 does not follow the root 1."]);
  });

  test("is no longer good when its date or its signature was changed", () => {
    const foreign = JSON.parse(rootOf(1, { ...ring, recipes: newKey() }, now)) as { signatures: Json };
    const swapped = `${JSON.stringify({ ...(JSON.parse(first) as object), signatures: foreign.signatures }, null, 2)}\n`;
    expect([messageOf(first.replace("2029", "2039")), messageOf(swapped)]).toEqual(Array(2).fill("The key of the root 1 did not sign the root 1."));
  });

  test("is the exact text of keys.ts, without a second signature, another field or characters after a signature", () => {
    const twice = signed(rootBody(1, ring, now), [ring.root.signer, newKey().signer]);
    expect([messageOf(twice), messageOf(JSON.stringify(JSON.parse(first))), messageOf(first.replace("{", '{\n  "foreign": 1,')), messageOf(first.replace(/(?<="sig": "[0-9a-f]{128})/u, "zz"))]).toEqual(Array(4).fill("The root 1 is not the text that keys.ts writes."));
  });

  test("names one Ed25519 key for each role, under the id of that key", () => {
    const body = rootBody(1, ring, now);
    const { roles, keys } = body as unknown as { readonly roles: Readonly<Record<string, { readonly keyids: readonly string[] }>>; readonly keys: Readonly<Record<string, Json>> };
    const changed = (change: Readonly<Record<string, Json>>) => messageOf(signed({ ...body, ...change } as Body, [ring.root.signer]));
    const [keyids, other] = [roles["root"]?.keyids ?? [], roles["timestamp"]?.keyids ?? []];
    const curve = signerOf(generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey);
    const [mine = ""] = keyids;
    expect([
      changed({ roles: { ...roles, root: { keyids, threshold: 2 } } }),
      changed({ roles: { ...roles, root: { keyids: [...keyids, ...other], threshold: 1 } } }),
      changed({ roles: { ...roles, timestamp: { keyids: [], threshold: 1 } } }),
      changed({ keys: { ...keys, [curve.keyid]: curve.key } }),
      changed({ keys: { ...keys, ["a".repeat(64)]: ring.root.signer.key } }),
      changed({ keys: { ...keys, [mine]: { ...(keys[mine] as object), note: "odd" } } }),
    ]).toEqual([
      "The root 1 needs 2 of 1 keys for root, and keys.ts names one key.",
      "The root 1 needs 1 of 2 keys for root, and keys.ts names one key.",
      "The root 1 needs 1 of 0 keys for timestamp, and keys.ts names one key.",
      `The root 1 holds the key ${curve.keyid} in another form than keys.ts writes.`,
      `The root 1 holds the key ${"a".repeat(64)} in another form than keys.ts writes.`,
      `The root 1 holds the key ${mine} in another form than keys.ts writes.`,
    ]);
  });
});

test("a served root that the key before it signed is found, whatever its form, and any other one is not", async () => {
  await temporary(async (folder) => {
    const [ring, thief] = [ringOf(), ringOf()];
    await writeRoots(folder, [rootOf(1, ring, now)]);
    const reviewed = await rootsIn(folder);
    const found = (text: string) => unreviewedRoot((name) => Promise.resolve(name === "metadata/2.root.json" ? new Uint8Array(Buffer.from(text)) : undefined), reviewed);
    const stolen = rootOf(2, thief, now, ring.root);
    const upperCase = stolen.replaceAll(/(?<="keyid": ")[0-9a-f]{64}/gu, (keyid) => keyid.toUpperCase());
    expect(upperCase).not.toBe(stolen);
    expect([await found(stolen), await found(JSON.stringify(JSON.parse(stolen))), await found(upperCase), await found(rootOf(2, thief, now)), await found(rootOf(3, ring, now)), await found("{")]).toEqual([2, 2, 2, undefined, undefined, undefined]);
  });
});

test("the command accepts a chain that starts with the root inside the app, and refuses another first root", async () => {
  await temporary(async (folder) => {
    const ring = ringOf();
    await writeRoots(path.join(folder, "roots"), [rootOf(1, ring, now), rootOf(2, ring, now)]);
    await writeRoots(path.join(folder, "other"), [rootOf(1, ringOf(), now)]);
    const check = (inside: string) => Bun.spawn([process.execPath, path.join(import.meta.dir, "root.ts"), "check", path.join(folder, "roots"), path.join(folder, inside, "1.root.json")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
    expect([await check("roots"), await check("other")]).toEqual([0, 1]);
  });
});
