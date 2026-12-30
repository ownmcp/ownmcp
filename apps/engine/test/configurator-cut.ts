import { localClients } from "@ownmcp.dev/actions/clients";
import { Effect, Schema } from "effect";
import type { Point } from "../src/clients/configurator.ts";
import { connectIn, reconcileIn, rootAt, undoIn } from "./configurator-fixture.ts";

const Order = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.String,
    moved: Schema.Struct({ CODEX_HOME: Schema.optionalKey(Schema.String), GROK_HOME: Schema.optionalKey(Schema.String), CLAUDE_CONFIG_DIR: Schema.optionalKey(Schema.String) }),
    client: Schema.Literals(localClients.map(({ id }) => id)),
    kind: Schema.Literals(["connect", "undo", "start"]),
    point: Schema.String,
  }),
);

const order = Schema.decodeUnknownSync(Order)(process.argv[2] ?? "");

const where = rootAt(order.root, order.moved);

const reached = (point: Point) => (point === order.point ? Effect.sync(() => process.kill(process.pid, "SIGKILL")) : Effect.void);

const run = { connect: () => connectIn(where, order.client, { reached }), undo: () => undoIn(where, order.client, { reached }), start: () => reconcileIn(where, { reached }) };

console.log(JSON.stringify(await run[order.kind]()));
