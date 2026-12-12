import fs from "node:fs";
import path from "node:path";
import { Evidence, type EvidenceRow, fileOperationPassed, type FileOperation, type LocalClient, type Signal, type System } from "@ownmcp/actions/clients";
import { Duration, Effect, Layer, Option, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import evidenceDocument from "../../../../docs/clients/evidence.json" with { type: "json" };
import { dataDirectory } from "../endpoint.ts";
import { commandBeside } from "../status.ts";
import { system } from "../system.ts";
import { currentUserSid } from "../windows/pipe.ts";
import { ClientConfigurator, makeConfigurator, type Settings } from "./configurator.ts";
import { placesOf } from "./detect.ts";
import { installationIn } from "./installation.ts";
import { openJournal } from "./journal.ts";
import { type Surroundings, surroundingsOf } from "./places.ts";

const linuxFilesystems: { readonly [magic: number]: string } = { 0xef53: "ext4", 0x01021994: "tmpfs", 0x9123683e: "btrfs", 0x58465342: "xfs", 0x794c7630: "overlayfs" };

export const filesystemOf = (on: System, directory: string) => (on === "linux" ? (linuxFilesystems[fs.statfsSync(directory).type] ?? "unknown") : "unknown");

const rows = Schema.decodeUnknownSync(Evidence)(evidenceDocument).rows;

const versionWait = Duration.seconds(5);

const isProgram = (place: string) => fs.statSync(place, { throwIfNoEntry: false })?.isFile() === true;

export const buildOf =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"], on: System, surroundings: Surroundings) =>
  (client: LocalClient): Effect.Effect<Option.Option<string>> => {
    const { version } = client;
    const signals: ReadonlyArray<Signal> = client.systems[on].signals;
    const program = signals.filter((signal) => signal.kind === "executable" || signal.kind === "loginPath").flatMap((signal) => placesOf(on, surroundings, signal)).find(isProgram);
    if (version === undefined || program === undefined) return Effect.succeed(Option.none());
    return spawner.string(ChildProcess.make(program, [...version.args], { stdin: "ignore" })).pipe(
      Effect.timeout(versionWait),
      Effect.map((output) => Option.fromUndefinedOr(version.build.exec(output)?.[1])),
      Effect.orElseSucceed(() => Option.none()),
    );
  };

export const qualifiedBy =
  (evidence: ReadonlyArray<EvidenceRow>, on: System, builds: (client: LocalClient) => Effect.Effect<Option.Option<string>>): Settings["qualifies"] =>
  (client: LocalClient, operation: FileOperation, destination: string) =>
    Effect.map(
      builds(client),
      Option.match({ onNone: () => false, onSome: (build) => fileOperationPassed(evidence, operation, { client: client.id, build, system: on, filesystem: filesystemOf(on, path.dirname(destination)) }) }),
    );

export const osUserOf = (on: System) => (on === "win32" ? currentUserSid() : `uid:${process.getuid?.() ?? -1}`);

export const journalIn = (directory: string) => path.join(directory, "clients.sqlite");

export const layerClientConfigurator = Layer.effect(ClientConfigurator)(
  Effect.gen(function* () {
    const directory = yield* dataDirectory;
    const installation = yield* installationIn(directory);
    const osUser = osUserOf(system);
    const journal = yield* openJournal(journalIn(directory), osUser);
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const surroundings = surroundingsOf(system, process.env);
    return Option.some(
      makeConfigurator({ journal, system, surroundings, osUser, installation, command: commandBeside(process.execPath).command, qualifies: qualifiedBy(rows, system, buildOf(spawner, system, surroundings)) }),
    );
  }).pipe(Effect.catch((error) => Effect.as(Effect.logWarning(`client configurator unavailable: ${error._tag}`), Option.none()))),
);
