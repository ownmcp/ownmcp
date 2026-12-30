import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { addedBy, digestOf, fileOf, type Inventory, inventoryOf, releases, textOf } from "./bridge-inventory.ts";

const files = {
  "package/package.json": JSON.stringify({ name: "invented", version: "1.0.0", types: "lib/index.d.ts" }),
  "package/lib/index.d.ts": `
    import { Base } from "./base";
    export declare class Client extends Base { stop(): void; ask(question: string): Promise<string>; private hidden(): void; readonly name: string; }
    export type Happened = { type: "zebra"; data: Zebra } | { type: "apple"; data: number };
    export interface Zebra { stripes: number; }
    export declare enum Colour { Red = 0, Green = 1 }
  `,
  "package/lib/base.d.ts": `export declare class Base { stop(): void; start(at?: number): void; }`,
  "package/lib/index.js": `throw new Error("the code of an archive ran");`,
};

const packed = async (content: Readonly<Record<string, string>>) => {
  const archive = await new Bun.Archive(content, { compress: "gzip" }).bytes();
  return { archive, release: { name: "invented", version: "1.0.0", client: "Client", events: "Happened", sha512: createHash("sha512").update(archive).digest("base64") } };
};

const committed = (name: string, version: string): Inventory => JSON.parse(readFileSync(fileOf({ name, version }), "utf8"));

const whatsapp = "@oxidezap/whatsapp-rust-bridge";

const sizeOf = ({ callables, events }: Inventory) => ({ callables: Object.keys(callables).length, events: Object.keys(events).length });

const common = (first: Readonly<Record<string, string>>, second: Readonly<Record<string, string>>) => Object.keys(first).filter((name) => Object.hasOwn(second, name)).length;

describe("the inventory of an archive", () => {
  test("holds each public member once, in order, with its signature", async () => {
    const { archive, release } = await packed(files);
    const { callables, events, exports } = await inventoryOf(release, archive);
    expect(Object.entries(callables)).toEqual([
      ["ask", "ask(question: string): Promise<string>"],
      ["start", "start(at?: number): void"],
      ["stop", "stop(): void"],
    ]);
    expect(Object.entries(events)).toEqual([
      ["apple", "data: number"],
      ["zebra", "data: Zebra"],
    ]);
    expect(Object.entries(exports)).toEqual([
      ["Client.name", "readonly name: string"],
      ["Colour.Green", "Green = 1"],
      ["Colour.Red", "Red = 0"],
      ["Zebra", "interface"],
      ["Zebra.stripes", "stripes: number"],
    ]);
  });

  test("is the same text when it is written again", async () => {
    const { archive, release } = await packed(files);
    expect(textOf(await inventoryOf(release, archive))).toBe(textOf(await inventoryOf(release, archive)));
  });

  test("refuses another archive under the same name and version", async () => {
    const { release } = await packed(files);
    const { archive, release: other } = await packed({ ...files, "package/lib/base.d.ts": "export declare class Base {}" });
    await expect(inventoryOf(release, archive)).rejects.toThrow(`The archive of invented 1.0.0 has the SHA-512 ${other.sha512}, and the list names ${release.sha512}.`);
  });
});

describe("the committed inventories", () => {
  test.each(releases)("$name $version names the archive of the list", (release) => {
    const { name, version, sha512 } = committed(release.name, release.version);
    expect({ name, version, sha512 }).toEqual({ name: release.name, version: release.version, sha512: release.sha512 });
  });

  test.each(releases)("$name $version has the SHA-256 of the list, and a missing line changes it", (release) => {
    const text = readFileSync(fileOf(release), "utf8");
    const lines = text.split("\n");
    expect(digestOf(text)).toBe(release.inventorySha256);
    expect(digestOf(lines.toSpliced(Math.floor(lines.length / 2), 1).join("\n"))).not.toBe(release.inventorySha256);
  });

  test("have 134 calls and 29 events for Baileys 6.7.24, 153 and 34 for 7.0.0-rc14, and 133 and 28 in common", () => {
    const [old, next] = [committed("baileys", "6.7.24"), committed("baileys", "7.0.0-rc14")];
    expect([sizeOf(old), sizeOf(next), { callables: common(old.callables, next.callables), events: common(old.events, next.events) }]).toEqual([
      { callables: 134, events: 29 },
      { callables: 153, events: 34 },
      { callables: 133, events: 28 },
    ]);
  });

  test("show what WhatsApp 0.28.3 has and 0.26.9 lacks", () => {
    const { events = [], exports = [] } = addedBy(committed(whatsapp, "0.28.3"), committed(whatsapp, "0.26.9"));
    expect(events).toEqual(expect.arrayContaining(["full_history_sync_on_demand_response", "scheduled_message_posted", "scheduled_message_revealed"]));
    expect(events).toEqual(expect.arrayContaining(["chat_assignment_update", "chat_theme_update", "device_agent_update", "note_edit_update", "own_username_update", "username_delete", "username_set"]));
    expect(exports.filter((name) => /\.(?:presencePolicy|commitSnapshot)$/u.test(name)).map((name) => name.slice(name.indexOf(".") + 1)).toSorted()).toEqual(["commitSnapshot", "presencePolicy"]);
  });
});
