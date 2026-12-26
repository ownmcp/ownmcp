import fs from "node:fs";
import path from "node:path";
import type { Launch, System } from "@ownmcp/actions/clients";
import type { StorageFull } from "@ownmcp/mirror/storage-authority";
import { Effect, Option, Schema } from "effect";
import { version } from "../version.ts";
import { failureAt, stage } from "./files.ts";

export const extensionId = "local.mcpb.ownmcp.ownmcp";

export const bundleIn = (directory: string) => path.join(directory, "claude", "OwnMCP.mcpb");

const manifestOf = ({ command, args }: Launch, system: System) => ({
  manifest_version: "0.3",
  name: "ownmcp",
  display_name: "OwnMCP",
  version,
  description: "Lets Claude use the accounts that you allow in OwnMCP on this device.",
  author: { name: "OwnMCP" },
  server: { type: "binary", entry_point: command, mcp_config: { command, args } },
  tools_generated: true,
  compatibility: { platforms: [system] },
});

const zipVersion = 20;

const firstZipDay = 0x21;

const archiveOf = (name: string, content: Buffer) => {
  const title = Buffer.from(name);
  const shared = Buffer.alloc(26);
  shared.writeUInt16LE(zipVersion, 0);
  shared.writeUInt16LE(firstZipDay, 8);
  shared.writeUInt32LE(Bun.hash.crc32(content), 10);
  shared.writeUInt32LE(content.length, 14);
  shared.writeUInt32LE(content.length, 18);
  shared.writeUInt16LE(title.length, 22);
  const file = Buffer.concat([Buffer.from("PK\u0003\u0004"), shared, title, content]);
  const listed = Buffer.concat([Buffer.from("PK\u0001\u0002"), Buffer.from([zipVersion, 0]), shared, Buffer.alloc(14), title]);
  const end = Buffer.alloc(18);
  end.writeUInt16LE(1, 4);
  end.writeUInt16LE(1, 6);
  end.writeUInt32LE(listed.length, 8);
  end.writeUInt32LE(file.length, 12);
  return Buffer.concat([file, listed, Buffer.from("PK\u0005\u0006"), end]);
};

export const bundleOf = (launch: Launch, system: System) => archiveOf("manifest.json", Buffer.from(JSON.stringify(manifestOf(launch, system), null, 2)));

const Manifest = Schema.fromJsonString(Schema.Struct({ server: Schema.Struct({ mcp_config: Schema.Struct({ command: Schema.String, args: Schema.optionalKey(Schema.Array(Schema.String)) }) }) }));

const decodeManifest = Schema.decodeUnknownOption(Manifest);

export const launchIn = (text: string) => Option.getOrUndefined(Option.map(decodeManifest(text), ({ server }) => server.mcp_config));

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
