import fs from "node:fs";
import path from "node:path";
import type { Launch, System } from "@ownmcp.dev/actions/clients";
import type { StorageFull } from "@ownmcp.dev/mirror/storage-authority";
import { Effect, Option, Schema } from "effect";
import { version } from "../version.ts";
import { failureAt, stage } from "./files.ts";
import icon from "./icon.json" with { type: "json" };

export const extensionId = "local.mcpb.ownmcp.ownmcp";

export const bundleIn = (directory: string) => path.join(directory, "claude", "OwnMCP.mcpb");

const iconName = "icon.png";

const manifestOf = ({ command, args }: Launch, system: System) => ({
  manifest_version: "0.3",
  name: "ownmcp",
  display_name: "OwnMCP",
  version,
  description: "Lets Claude use the accounts that you allow in OwnMCP on this device.",
  long_description: "Choose in OwnMCP under Assistants which accounts Claude can use. You can end its access there at any time.",
  author: { name: "OwnMCP" },
  icon: iconName,
  server: { type: "binary", entry_point: command, mcp_config: { command, args } },
  tools_generated: true,
  compatibility: { platforms: [system] },
});

const zipVersion = 20;

const firstZipDay = 0x21;

type Member = { readonly name: string; readonly content: Buffer };

const packed = ({ name, content }: Member) => {
  const title = Buffer.from(name);
  const shared = Buffer.alloc(26);
  shared.writeUInt16LE(zipVersion, 0);
  shared.writeUInt16LE(firstZipDay, 8);
  shared.writeUInt32LE(Bun.hash.crc32(content), 10);
  shared.writeUInt32LE(content.length, 14);
  shared.writeUInt32LE(content.length, 18);
  shared.writeUInt16LE(title.length, 22);
  return { title, shared, file: Buffer.concat([Buffer.from("PK\u0003\u0004"), shared, title, content]) };
};

const listedAt = ({ title, shared }: ReturnType<typeof packed>, start: number) => {
  const place = Buffer.alloc(14);
  place.writeUInt32LE(start, 10);
  return Buffer.concat([Buffer.from("PK\u0001\u0002"), Buffer.from([zipVersion, 0]), shared, place, title]);
};

const archiveOf = (members: ReadonlyArray<Member>) => {
  const all = members.map(packed);
  const files = Buffer.concat(all.map(({ file }) => file));
  const listed = Buffer.concat(all.map((member, index) => listedAt(member, all.slice(0, index).reduce((sum, { file }) => sum + file.length, 0))));
  const end = Buffer.alloc(18);
  end.writeUInt16LE(all.length, 4);
  end.writeUInt16LE(all.length, 6);
  end.writeUInt32LE(listed.length, 8);
  end.writeUInt32LE(files.length, 12);
  return Buffer.concat([files, listed, Buffer.from("PK\u0005\u0006"), end]);
};

export const bundleOf = (launch: Launch, system: System) =>
  archiveOf([
    { name: "manifest.json", content: Buffer.from(JSON.stringify(manifestOf(launch, system), null, 2)) },
    { name: iconName, content: Buffer.from(icon.png, "base64") },
  ]);

const Manifest = Schema.fromJsonString(Schema.Struct({ server: Schema.Struct({ mcp_config: Schema.Struct({ command: Schema.String, args: Schema.optionalKey(Schema.Array(Schema.String)) }) }) }));

const decodeManifest = Schema.decodeUnknownOption(Manifest);

export const launchIn = (text: string) => Option.getOrUndefined(Option.map(decodeManifest(text), ({ server }) => server.mcp_config));

const manifestStart = 30 + "manifest.json".length;

export const bundledIn = (file: string) =>
  Effect.sync(() => {
    try {
      const bytes = fs.readFileSync(file);
      return launchIn(bytes.toString("utf8", manifestStart, manifestStart + bytes.readUInt32LE(18)));
    } catch {
      return undefined;
    }
  });

export type Written = { readonly _tag: "Written" } | { readonly _tag: "Failed" } | StorageFull;

const nextOf = (file: string) => `${file}.new`;

export const writeBundle = (file: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const next = nextOf(file);
    const prepared = yield* Effect.sync((): Written => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.rmSync(next, { force: true });
        return { _tag: "Written" };
      } catch (error) {
        return failureAt(file, error);
      }
    });
    if (prepared._tag !== "Written") return prepared;
    const staged = yield* stage(next, bytes);
    return yield* Effect.sync((): Written => {
      try {
        if (staged._tag === "Staged") {
          fs.renameSync(next, file);
          return { _tag: "Written" };
        }
        fs.rmSync(next, { force: true });
      } catch (error) {
        return failureAt(file, error);
      }
      return staged._tag === "Refused" ? { _tag: "Failed" } : staged;
    });
  });

export const dropBundle = (file: string) => Effect.forEach([file, nextOf(file)], (each) => Effect.ignore(Effect.try(() => fs.rmSync(each, { force: true }))), { discard: true });
