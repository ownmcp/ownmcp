import fs from "node:fs";
import { actionCommands } from "@ownmcp.dev/actions/cli";
import { Effect, Layer } from "effect";
import { toolOf } from "../src/actions.ts";
import { callEngine } from "../src/cli.ts";
import { runEngine } from "../src/engine.ts";
import { RpcSurface, serveGroup } from "../src/rpc.ts";
import { writeGrace } from "../src/session.ts";
import { makeToolbox } from "../src/tools.ts";
import { held, heldChange, heldRead, heldWait } from "./held.ts";

const log = process.env["OWNMCP_HELD_LOG"] ?? "held.log";

type Input = { readonly held: boolean };

const answer = (name: string) => (input: Input) => Effect.andThen(Effect.sync(() => fs.appendFileSync(log, `${name}\n`)), input.held ? Effect.never : Effect.succeed(input));

const read = answer("read");

const change = answer("change");

const wait = (input: Input) => Effect.interruptible(answer("wait")(input));

const handlers = held.toLayer(held.of({ "held read": read, "held change": change, "held wait": wait }));

const surface = Layer.succeed(RpcSurface)((duplex) => serveGroup(held)(duplex).pipe(Effect.provide(handlers)));

await runEngine(makeToolbox({ tools: [toolOf(heldRead, read), toolOf(heldChange, change), toolOf(heldWait, wait)] }), writeGrace, surface, actionCommands(held, callEngine(held)));
