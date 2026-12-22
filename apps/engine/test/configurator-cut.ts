import { localClients } from "@ownmcp/actions/clients";
import { Effect, Schema } from "effect";
import type { Point } from "../src/clients/configurator.ts";
import { connectIn, rootAt, undoIn } from "./configurator-fixture.ts";

const Order = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.String,
    moved: Schema.Struct({ CODEX_HOME: Schema.optionalKey(Schema.String), GROK_HOME: Schema.optionalKey(Schema.String), CLAUDE_CONFIG_DIR: Schema.optionalKey(Schema.String) }),
    client: Schema.Literals(localClients.map(({ id }) => id)),
    kind: Schema.Literals(["connect", "undo"]),
    point: Schema.String,
  }),
);

const order = Schema.decodeUnknownSync(Order)(process.argv[2] ?? "");

const where = rootAt(order.root, order.moved);

const reached = (point: Point) => (point === order.point ? Effect.sync(() => process.kill(process.pid, "SIGKILL")) : Effect.void);

console.log(JSON.stringify(order.kind === "connect" ? await connectIn(where, order.client, { reached }) : await undoIn(where, order.client, { reached })));
