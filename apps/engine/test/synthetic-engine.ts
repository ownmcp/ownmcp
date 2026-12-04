import fs from "node:fs";
import { actionCommands } from "@ownmcp/actions/cli";
import type { CatalogError } from "@ownmcp/contracts/errors";
import { Effect, Layer } from "effect";
import type { Rpc } from "effect/rpc";
import { toolOf } from "../src/actions.ts";
import { callEngine } from "../src/cli.ts";
import { runEngine } from "../src/engine.ts";
import { RpcSurface, serveGroup } from "../src/rpc.ts";
import { writeGrace } from "../src/session.ts";
import { makeToolbox } from "../src/tools.ts";
import { notes, notesAdd, notesCount } from "./notes.ts";

const log = process.env.OWNMCP_SYNTHETIC_LOG ?? "synthetic.log";

const record = (line: string) => Effect.sync(() => fs.appendFileSync(log, `${line}\n`));

const writes = () => fs.readFileSync(log, "utf8").split("\n").filter((line) => line === "write notes add").length;

const refused: CatalogError = { _tag: "SettingRefused", setting: "autostart" };

const count = ({ archived }: Rpc.Payload<typeof notesCount>): Effect.Effect<Rpc.Success<typeof notesCount>, CatalogError> =>
  Effect.as(record("dispatch notes count"), { count: archived === true ? 1 : 3, archived: archived ?? false });

const add = ({ text, at, pinned }: Rpc.Payload<typeof notesAdd>): Effect.Effect<Rpc.Success<typeof notesAdd>, CatalogError> =>
  Effect.gen(function* () {
    yield* record("dispatch notes add");
    if (text === "refused") return yield* Effect.fail(refused);
    yield* record("write notes add");
    return { number: writes(), at, pinned: pinned ?? false };
  });

const handlers = notes.toLayer(notes.of({ "notes count": count, "notes add": add }));

const surface = Layer.succeed(RpcSurface)((duplex) => serveGroup(notes)(duplex).pipe(Effect.provide(handlers)));

await runEngine(makeToolbox({ tools: [toolOf(notesCount, count), toolOf(notesAdd, add)], resources: [] }), writeGrace, surface, actionCommands(notes, callEngine(notes)));
