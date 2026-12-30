import * as BunServices from "@effect/platform-bun/BunServices";
import { actionCommands } from "@ownmcp.dev/actions/cli";
import { action, group, toolCall } from "@ownmcp.dev/actions/registry";
import { AttemptRequest } from "@ownmcp.dev/contracts/attempt";
import type { Controls } from "@ownmcp.dev/contracts/controls";
import { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Console, DateTime, Effect, Runtime, Schema } from "effect";
import { Command } from "effect/cli";

const Shift = Schema.Struct({ at: Schema.DateTimeUtcFromString, note: Schema.optionalKey(Schema.String) });

const Nested = Schema.Struct({ filter: Schema.Struct({ kinds: Schema.Array(Schema.String) }), labels: Schema.Record(Schema.String, Schema.String) });

const Wind = Schema.Struct({ cause: Schema.Literals(["keyring", "file"]) });

const synthetic = group(
  action("clock shift", { description: "Moves the clock by one hour.", effect: "write", mcp: "none", payload: Shift, success: Shift, error: CatalogError }),
  action("clock stop", { description: "Stops the clock.", effect: "write", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError }),
  action("note keep", {
    description: "Returns the note and the intent id it gets.",
    effect: "write",
    mcp: "none",
    payload: Schema.Struct({ text: Schema.String }),
    success: Schema.Struct({ text: Schema.String, intentId: Schema.optionalKey(Schema.String) }),
    error: CatalogError,
    journaled: true,
  }),
  action("clock face", {
    description: "Sets the face of the clock.",
    effect: "write",
    mcp: "none",
    payload: Schema.Struct({ face: Schema.Literals(["round", "square", "none"]).annotate({ description: "The shape of the clock." }) }),
    success: Schema.Struct({ face: Schema.String }),
    error: CatalogError,
    report: ({ face }, request) => `The face is ${face}, you asked for ${request.face}.`,
  }),
  action("clock alarm", { description: "Fails with a text of the site.", effect: "read", mcp: "none", payload: Schema.Struct({}), success: Schema.Struct({}), error: CatalogError }),
  action("clock wind", { description: "Fails with a locked store.", effect: "read", mcp: "none", payload: Wind, success: Schema.Struct({}), error: CatalogError }),
  action("clock drift", { description: "Returns the drift of the clock.", effect: "read", mcp: "none", payload: Schema.Struct({}), success: Shift, error: CatalogError }),
  action("attempt echo", { description: "Returns the attempt request it gets.", effect: "read", mcp: "none", payload: AttemptRequest, success: AttemptRequest, error: CatalogError }),
  action("app records export", { description: "Returns the records it gets.", effect: "read", mcp: "none", payload: Nested, success: Nested, error: CatalogError }),
  action("app records count", {
    description: "Returns the limit it gets.",
    effect: "read",
    mcp: "none",
    payload: Schema.Struct({ limit: Schema.optionalKey(Schema.Int) }),
    success: Schema.Struct({ limit: Schema.optionalKey(Schema.NumberFromString) }),
    error: CatalogError,
  }),
  toolCall,
);

const refused: CatalogError = { _tag: "SettingRefused", setting: "autostart" };

const answer = (name: string, input: unknown, controls: Controls): Effect.Effect<unknown, CatalogError> => {
  if (name === "tool call") return Effect.succeed({ result: input });
  if (name === "clock stop") return Effect.fail(refused);
  if (name === "note keep") return Effect.succeed(typeof input === "object" && input !== null ? { ...input, ...controls } : controls);
  if (name === "clock alarm") return Effect.fail({ _tag: "InputInvalid", details: [{ origin: "provider", text: "\u001b[2Jcleared" }] });
  if (name === "clock wind") {
    const { cause } = input as typeof Wind.Type;
    return Effect.fail<CatalogError>(cause === "keyring" ? { _tag: "StoreLocked", keyringLocked: true } : { _tag: "StoreLocked" });
  }
  if (name === "clock drift") return Effect.succeed({ at: "not a date" });
  if (name === "clock shift") {
    const shift = input as typeof Shift.Type;
    return Effect.succeed({ ...shift, at: DateTime.add(shift.at, { hours: 1 }) });
  }
  return Effect.succeed(input);
};

const call = (name: string, input: unknown, controls: Controls) => Effect.andThen(Console.error(`called ${name}`), answer(name, input, controls));

const program = Command.runWith(Command.make("synthetic").pipe(Command.withSubcommands(actionCommands(synthetic, call, { clock: "Reads and moves the clock." }))), { version: "0.0.0" })(process.argv.slice(2));

Runtime.defaultTeardown(await Effect.runPromiseExit(program.pipe(Effect.provide(BunServices.layer))), (code) => process.exit(code));
