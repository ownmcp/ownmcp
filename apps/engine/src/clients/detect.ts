import path from "node:path";
import * as BunServices from "@effect/platform-bun/BunServices";
import { type LocalClient, localClients, type Signal, type SignalKind, signalText, type System } from "@ownmcp.dev/actions/clients";
import { checkedSignals } from "@ownmcp.dev/actions/signals";
import { Effect, FileSystem, Option } from "effect";
import { system } from "../system.ts";
import { type Surroundings, surroundingsOf } from "./places.ts";
import { Reached, silentAmong } from "./reach.ts";

export const placesOf = (on: System, surroundings: Surroundings, signal: Signal): ReadonlyArray<string> => {
  const paths = on === "win32" ? path.win32 : path.posix;
  if (signal.kind === "loginPath") return surroundings.loginPath.filter((directory) => paths.isAbsolute(directory)).map((directory) => paths.join(directory, signal.name));
  const [base, ...segments] = signal.at;
  const root = surroundings.roots[base];
  return root !== undefined && paths.isAbsolute(root) ? [paths.join(root, ...segments)] : [];
};

export const isExecutable = (on: System, mode: number) => on === "win32" || (mode & 0o111) !== 0;

const holds = (on: System, kind: SignalKind, info: FileSystem.File.Info) =>
  kind === "bundle" || kind === "package" ? info.type === "Directory" : info.type === "File" && isExecutable(on, info.mode);

export type Checks = ReadonlyArray<{ readonly client: string; readonly system: System; readonly signal: string }>;

export const detect = <Id extends string>(definitions: ReadonlyArray<LocalClient & { readonly id: Id }>, on: System, surroundings: Surroundings, checked: Checks = checkedSignals) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const checkedPlaces = (client: LocalClient, signal: Signal) => {
      const text = signalText(on, signal);
      return checked.some((each) => each.client === client.id && each.system === on && each.signal === text) ? placesOf(on, surroundings, signal) : [];
    };
    const silent = yield* silentAmong(
      yield* Reached,
      definitions.flatMap((client) => client.systems[on].signals.flatMap((signal: Signal) => checkedPlaces(client, signal))),
    );
    return yield* Effect.forEach(definitions, (client) =>
      Effect.gen(function* () {
        const signals: ReadonlyArray<Signal> = client.systems[on].signals;
        let complete = signals.length > 0;
        for (const signal of signals) {
          const places = checkedPlaces(client, signal);
          if (places.length === 0 || signal.kind === "loginPath") complete = false;
          for (const place of places) {
            if (silent.has(place)) {
              complete = false;
              continue;
            }
            const info = yield* Effect.option(fs.stat(place));
            if (Option.isSome(info) && holds(on, signal.kind, info.value)) return { client: client.id, status: "found", signal: signal.kind } as const;
          }
        }
        return { client: client.id, status: complete ? "not found" : "unknown" } as const;
      }),
    );
  });

export const installedClients = Effect.suspend(() => Effect.map(detect(localClients, system, surroundingsOf(system, process.env)), (clients) => ({ clients }))).pipe(Effect.provide(BunServices.layer));
