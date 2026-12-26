import { describe, expect, test } from "bun:test";
import { createHash, createPublicKey, sign } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonical, type Json } from "../tuf/metadata.ts";
import { offlineKey, onlineKey, type Ring, ringOf, rootOf } from "./keys.fixture.ts";
import { checkChain, join, prepare } from "./root.ts";

const now = Date.parse("2027-01-10T00:00:00Z");
const messageOf = (work: () => unknown) => {
  try {
    work();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : "";
  }
};
const signersOf = (text: string) => (JSON.parse(text) as { signatures: { keyid: string }[] }).signatures.map(({ keyid }) => keyid);

describe("a root", () => {
  test("needs two of its three keys and holds for two years", () => {
    const ring = ringOf();
    const [one, two] = ring.root;
    const text = rootOf(1, ring, [one, two], now);
    const { signed } = JSON.parse(text) as { signed: { expires: string; consistent_snapshot: boolean } };
    expect({ signers: signersOf(text).toSorted(), expires: signed.expires, consistent: signed.consistent_snapshot }).toEqual({ signers: [one.signer.keyid, two.signer.keyid].toSorted(), expires: "2029-01-10T00:00:00Z", consistent: true });
    expect([messageOf(() => rootOf(1, ring, [one], now)), messageOf(() => rootOf(1, ring, [one, one], now)), messageOf(() => rootOf(1, ring, [one, offlineKey()], now))]).toEqual(Array(3).fill("1 of its own keys signed the root 1, and it needs 2."));
  });

  test("follows the root before it and has two signatures of that root too", () => {
    const ring = ringOf();
    const [one, two, three] = ring.root;
    const first = rootOf(1, ring, [one, two], now);
    const next: Ring = { ...ring, root: [three, offlineKey(), offlineKey()] };
    const [, fresh] = next.root;
    expect(signersOf(rootOf(2, next, [three, fresh, one], now, first))).toHaveLength(3);
    expect([messageOf(() => rootOf(2, next, [three, fresh], now, first)), messageOf(() => rootOf(3, next, [three, fresh, one], now, first)), messageOf(() => rootOf(2, next, [three, fresh], now))]).toEqual([
      "1 keys of the root 1 signed the root 2, and it needs 2.",
      "The root 3 does not follow the root 1.",
      "The root 2 does not follow the root 0.",
    ]);
  });

  test("is refused in a chain that starts with another root or has a changed one", () => {
    const ring = ringOf();
    const [one, two] = ring.root;
    const first = rootOf(1, ring, [one, two], now);
    const second = rootOf(2, ring, [one, two], now, first);
    expect([[first, second], [second], [first, second.replace("2029", "2039")]].map((roots) => messageOf(() => checkChain(roots)) === "")).toEqual([true, false, false]);
  });

  test("is refused when a signature stands beside another key than its own, as a device refuses it", () => {
    const ring = ringOf();
    const text = rootOf(1, ring, [ring.root[0], ring.root[1]], now);
    const { signed, signatures } = JSON.parse(text) as { signed: Json; signatures: readonly { keyid: string; sig: string }[] };
    const swapped = signatures.map(({ sig }, index) => ({ keyid: signatures[1 - index]?.keyid, sig }));
    expect(messageOf(() => checkChain([`${JSON.stringify({ signed, signatures: swapped }, null, 2)}\n`]))).toBe("The root 1 is not the text that root.ts join writes.");
  });

  test("holds each key in the one form that the app accepts, also when a file has the short form of its point", () => {
    const ring = ringOf();
    const { x = "", y = "" } = createPublicKey(ring.root[0].pem).export({ format: "jwk" });
    const point = (start: number, ...parts: readonly string[]) => Buffer.concat([Buffer.from([start]), ...parts.map((part) => Buffer.from(part, "base64url"))]);
    const pemOf = (bytes: Buffer) => {
      const algorithm = Buffer.from("301306072a8648ce3d020106082a8648ce3d030107", "hex");
      const body = Buffer.concat([algorithm, Buffer.from([3, bytes.length + 1, 0]), bytes]);
      const der = Buffer.concat([Buffer.from([0x30, body.length]), body]);
      return `-----BEGIN PUBLIC KEY-----\n${(der.toString("base64").match(/.{1,64}/gu) ?? []).join("\n")}\n-----END PUBLIC KEY-----\n`;
    };
    const short = pemOf(point(((Buffer.from(y, "base64url").at(-1) ?? 0) % 2) + 2, x));
    const pems = ring.root.map(({ pem }) => pem);
    const long = prepare(1, { root: pems, recipes: ring.recipes.pem, freshness: ring.freshness.pem }, now);
    const { keys } = long as unknown as { keys: Record<string, { keyval: { public: string } }> };
    expect({ long: pems[0] === pemOf(point(4, x, y)), same: canonical(prepare(1, { root: [short, ...pems.slice(1)], recipes: ring.recipes.pem, freshness: ring.freshness.pem }, now)) === canonical(long) }).toEqual({ long: true, same: true });
    const [keyid = ""] = Object.keys(keys).filter((name) => keys[name]?.keyval.public === pems[0]);
    const odd = { ...(long as object), keys: { ...keys, [keyid]: { ...keys[keyid], keyval: { public: short } } } } as Json;
    const signatures = ring.root.slice(1).map((pair) => new Uint8Array(sign("sha256", Buffer.from(canonical(odd)), pair.private)));
    expect(messageOf(() => join(odd, signatures))).toBe(`The root 1 holds the key ${keyid} in another form than the app accepts.`);
  });

  test("is refused with an expiry date that no device can read, also when two of its keys signed it", () => {
    const ring = ringOf();
    const body = prepare(1, { root: ring.root.map(({ pem }) => pem), recipes: ring.recipes.pem, freshness: ring.freshness.pem }, now);
    const joinedUntil = (expires: string) => {
      const dated = { ...(body as object), expires } as Json;
      return messageOf(() =>
        join(
          dated,
          ring.root.slice(1).map((pair) => new Uint8Array(sign("sha256", Buffer.from(canonical(dated)), pair.private))),
        ),
      );
    };
    const refusal = (expires: string) => `An expiry date is a real date before the year 9999 in whole seconds, as 2100-01-01T00:00:00Z, and ${expires} is none.`;
    const odd = ["9999-12-31T23:59:59Z", "2029-02-30T00:00:00Z", "2029-01-10T00:00:00.000Z"];
    expect(["2029-01-10T00:00:00Z", ...odd].map(joinedUntil)).toEqual(["", ...odd.map(refusal)]);
  });

  test("refuses a key twice and a key of another kind", () => {
    const { root, recipes, freshness } = ringOf();
    const pems = root.map(({ pem }) => pem);
    const [first = "", second = ""] = pems;
    const attempt = (keys: Parameters<typeof prepare>[1]) => messageOf(() => prepare(1, keys, now));
    const different = "A root needs three root keys and two online keys, each of them another one.";
    expect([
      attempt({ root: [first, second, second], recipes: recipes.pem, freshness: freshness.pem }),
      attempt({ root: pems, recipes: recipes.pem, freshness: recipes.pem }),
      attempt({ root: [first, second, onlineKey().pem], recipes: recipes.pem, freshness: freshness.pem }),
    ]).toEqual([different, different, "A key of the root role is of the kind ed25519."]);
  });
});

test("the command writes the bytes to sign, joins the signature files and prints the SHA-256 of the DER form of each root key both times", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-root-"));
  try {
    const { root, recipes, freshness } = ringOf();
    const file = (name: string) => path.join(folder, name);
    await Promise.all([...root, recipes, freshness].map(({ pem }, index) => writeFile(file(`${index}.pem`), pem)));
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "root.ts"), ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
      return { keys: stdout.split("\n").filter((line) => line.startsWith("Root key ")), stderr, exitCode };
    };
    const prepared = await run("prepare", folder, "1", ...[0, 1, 2, 3, 4].map((index) => file(`${index}.pem`)));
    const body = await readFile(file("1.root.body"));
    await Promise.all([root[0], root[2]].map((pair, index) => writeFile(file(`${index}.sig`), sign("sha256", body, pair.private))));
    const joined = await run("join", folder, "1", file("0.sig"), file("1.sig"));
    const keys = root.map(({ pem }, index) => `Root key ${index + 1}: ${createHash("sha256").update(Buffer.from(pem.replace(/-----[A-Z ]+-----|\n/gu, ""), "base64")).digest("hex")}`);
    await mkdir(file("roots"));
    await copyFile(file("1.root.json"), file("roots/1.root.json"));
    const other = ringOf();
    await writeFile(file("other.json"), rootOf(1, other, [other.root[0], other.root[1]], now));
    expect([(await run("check", file("roots"), file("1.root.json"))).exitCode, (await run("check", file("roots"), file("other.json"))).exitCode]).toEqual([0, 1]);
    expect({ prepared, joined, signers: signersOf(await readFile(file("1.root.json"), "utf8")) }).toEqual({ prepared: { keys, stderr: "", exitCode: 0 }, joined: { keys, stderr: "", exitCode: 0 }, signers: [root[0].signer.keyid, root[2].signer.keyid] });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
