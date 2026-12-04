import * as BunServices from "@effect/platform-bun/BunServices";
import { actionCommands } from "@ownmcp/actions/cli";
import { ActionEffect, CommandPath, group } from "@ownmcp/actions/registry";
import { CatalogError } from "@ownmcp/contracts/errors";
import { DateTime, Effect, Runtime, Schema } from "effect";
import { Command } from "effect/cli";
import { Rpc } from "effect/rpc";

const declared = <const Name extends string, Payload extends Schema.Top, Success extends Schema.Top>(name: Name, effect: "read" | "write", payload: Payload, success: Success) =>
  Rpc.make(name, { payload, success, error: CatalogError }).annotate(ActionEffect, effect).annotate(CommandPath, name.split(" ")).annotate(Rpc.ParseOptions, { onExcessProperty: "error" });

const Shift = Schema.Struct({ at: Schema.DateTimeUtcFromString, note: Schema.optionalKey(Schema.String) });

const Nested = Schema.Struct({ filter: Schema.Struct({ kinds: Schema.Array(Schema.String) }), labels: Schema.Record(Schema.String, Schema.String) });

const synthetic = group(
  declared("clock shift", "write", Shift, Shift),
  declared("clock stop", "write", Schema.Struct({}), Schema.Struct({})),
  declared("clock drift", "read", Schema.Struct({}), Shift),
  declared("app records export", "read", Nested, Nested),
  declared("app records count", "read", Schema.Struct({ limit: Schema.optionalKey(Schema.Int) }), Schema.Struct({ limit: Schema.optionalKey(Schema.NumberFromString) })),
);

const refused: CatalogError = { _tag: "SettingRefused", setting: "autostart" };

const call = (name: string, input: unknown): Effect.Effect<unknown, CatalogError> => {
  if (name === "clock stop") return Effect.fail(refused);
  if (name === "clock drift") return Effect.succeed({ at: "not a date" });
  if (name === "clock shift") {
    const shift = input as typeof Shift.Type;
    return Effect.succeed({ ...shift, at: DateTime.add(shift.at, { hours: 1 }) });
  }
  return Effect.succeed(input);
};

const program = Command.runWith(Command.make("synthetic").pipe(Command.withSubcommands(actionCommands(synthetic, call))), { version: "0.0.0" })(process.argv.slice(2));

Runtime.defaultTeardown(await Effect.runPromiseExit(program.pipe(Effect.provide(BunServices.layer))), (code) => process.exit(code));
