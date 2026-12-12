import { type LocalClient, localClients, qualifiedOnly, type Signal, type SignalKind, type System } from "@ownmcp/actions/clients";
import { Effect, FileSystem, Option } from "effect";
import { system } from "../system.ts";
import { joinIn, resolve, type Surroundings, surroundingsOf } from "./places.ts";

export const placesOf = (on: System, surroundings: Surroundings, signal: Signal): ReadonlyArray<string> => {
  if (signal.kind === "loginPath") return surroundings.loginPath.map((directory) => joinIn(on)(directory, signal.name));
  const place = resolve(on, surroundings, signal.at);
  return place === undefined ? [] : [place];
};

const holds = (on: System, kind: SignalKind, info: FileSystem.File.Info) =>
  kind === "bundle" || kind === "package" ? info.type === "Directory" : info.type === "File" && (on === "win32" || (info.mode & 0o111) !== 0);

export const detect = <Id extends string>(definitions: ReadonlyArray<LocalClient & { readonly id: Id }>, on: System, surroundings: Surroundings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.forEach(definitions, (client) =>
      Effect.gen(function* () {
        for (const signal of client.systems[on].signals) {
          for (const place of placesOf(on, surroundings, signal)) {
            const info = yield* Effect.option(fs.stat(place));
            if (Option.isSome(info) && holds(on, signal.kind, info.value)) return { client: client.id, status: "found", signal: signal.kind } as const;
          }
        }
        return { client: client.id, status: "not found" } as const;
      }),
    );
  });

export const detectQualified = (on: System, surroundings: Surroundings) => Effect.map(detect(localClients.map((client) => qualifiedOnly(client)), on, surroundings), (clients) => ({ clients }));

export const installedClients = Effect.suspend(() => detectQualified(system, surroundingsOf(system, process.env)));
