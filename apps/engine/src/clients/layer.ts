import fs from "node:fs";
import path from "node:path";
import { Evidence, fileOperationPassed, type FileOperation, type LocalClient, type System } from "@ownmcp/actions/clients";
import { Effect, Layer, Option, Schema } from "effect";
import evidenceDocument from "../../../../docs/clients/evidence.json" with { type: "json" };
import { dataDirectory } from "../endpoint.ts";
import { commandBeside } from "../status.ts";
import { system } from "../system.ts";
import { currentUserSid } from "../windows/pipe.ts";
import { ClientConfigurator, makeConfigurator } from "./configurator.ts";
import { installationIn } from "./installation.ts";
import { openJournal } from "./journal.ts";
import { surroundingsOf } from "./places.ts";

const linuxFilesystems: { readonly [magic: number]: string } = { 0xef53: "ext4", 0x01021994: "tmpfs", 0x9123683e: "btrfs", 0x58465342: "xfs", 0x794c7630: "overlayfs" };

export const filesystemOf = (on: System, directory: string) => (on === "linux" ? (linuxFilesystems[fs.statfsSync(directory).type] ?? "unknown") : "unknown");

const rows = Schema.decodeUnknownSync(Evidence)(evidenceDocument).rows;

export const qualifiedByEvidence = (client: LocalClient, operation: FileOperation, destination: string) => fileOperationPassed(rows, client.id, operation, system, filesystemOf(system, path.dirname(destination)));

export const osUserOf = (on: System) => (on === "win32" ? currentUserSid() : `uid:${process.getuid?.() ?? -1}`);

export const journalIn = (directory: string) => path.join(directory, "clients.sqlite");

export const layerClientConfigurator = Layer.effect(ClientConfigurator)(
  Effect.gen(function* () {
    const directory = yield* dataDirectory;
    const installation = yield* installationIn(directory);
    const osUser = osUserOf(system);
    const journal = yield* openJournal(journalIn(directory), osUser);
    return Option.some(
      makeConfigurator({ journal, system, surroundings: surroundingsOf(system, process.env), osUser, installation, command: commandBeside(process.execPath).command, qualifies: qualifiedByEvidence }),
    );
  }).pipe(Effect.catch((error) => Effect.as(Effect.logWarning(`client configurator unavailable: ${error._tag}`), Option.none()))),
);
