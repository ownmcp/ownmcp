import { describe, expect, test } from "bun:test";
import { createPublicKey, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { canonical, type Json, signed } from "../tuf/metadata.ts";
import { offlineKey, type Ring, ringOf, rootBody, rootOf, writeRoots } from "./keys.fixture.ts";
import { checkChain, join } from "./root.ts";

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

  test("is refused with a key in another form than the app accepts, such as the short form of its point", () => {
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
    const long = rootBody(1, ring, now);
    const { keys } = long as unknown as { keys: Record<string, { keyval: { public: string } }> };
    expect(ring.root[0].pem).toBe(pemOf(point(4, x, y)));
    const [keyid = ""] = Object.keys(keys).filter((name) => keys[name]?.keyval.public === ring.root[0].pem);
    const odd = { ...(long as object), keys: { ...keys, [keyid]: { ...keys[keyid], keyval: { public: short } } } } as Json;
    const signatures = ring.root.slice(1).map((pair) => new Uint8Array(sign("sha256", Buffer.from(canonical(odd)), pair.private)));
    expect(messageOf(() => join(odd, signatures))).toBe(`The root 1 holds the key ${keyid} in another form than the app accepts.`);
  });

  test("is refused with an expiry date that no device can read, also when two of its keys signed it", () => {
    const ring = ringOf();
    const body = rootBody(1, ring, now);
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
});

test("a reviewed chain has roots that need two of three keys, and one key or the same three for each other role", () => {
  const ring = ringOf();
  const body = rootBody(1, ring, now);
  const { root, timestamp } = body["roles"] as Readonly<Record<string, { readonly keyids: readonly string[]; readonly threshold: number }>>;
  const checked = (roles: Readonly<Record<string, Json>>) => messageOf(() => checkChain([signed({ ...body, roles: { ...(body["roles"] as object), ...roles } }, [ring.root[0].signer, ring.root[1].signer])]));
  const [keyids, online] = [root?.keyids ?? [], timestamp?.keyids ?? []];
  expect([{}, { targets: { keyids, threshold: 2 } }].map(checked)).toEqual(["", ""]);
  expect([{ keyids, threshold: 1 }, { keyids: keyids.slice(0, 2), threshold: 2 }, { keyids: [...keyids.slice(0, 2), ...keyids.slice(0, 1)], threshold: 2 }].map((weak) => checked({ root: weak }))).toEqual(Array.from({ length: 3 }, () => "The root 1 does not need two of three keys."));
  expect([checked({ timestamp: { keyids: online, threshold: 2 } }), checked({ targets: { keyids, threshold: 1 } })]).toEqual(["The root 1 needs 2 of 1 keys for timestamp.", "The root 1 needs 1 of 3 keys for targets."]);
});

test("the command accepts a chain that starts with the root inside the app, and refuses another first root", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "ownmcp-root-"));
  try {
    const [ring, other] = [ringOf(), ringOf()];
    const first = rootOf(1, ring, [ring.root[0], ring.root[1]], now);
    await writeRoots(path.join(folder, "roots"), [first, rootOf(2, ring, [ring.root[1], ring.root[2]], now, first)]);
    await writeRoots(path.join(folder, "other"), [rootOf(1, other, [other.root[0], other.root[1]], now)]);
    const check = (inside: string) => Bun.spawn([process.execPath, path.join(import.meta.dir, "root.ts"), "check", path.join(folder, "roots"), path.join(folder, inside, "1.root.json")], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
    expect([await check("roots"), await check("other")]).toEqual([0, 1]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
