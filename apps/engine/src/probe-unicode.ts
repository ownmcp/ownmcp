import { conformance, loadFixtures } from "@ownmcp.dev/icu/conformance";
import { layerInstalled, Unicode, UnicodeUnavailable } from "@ownmcp.dev/mirror/unicode";
import { Console, Effect } from "effect";
import { Argument, Command } from "effect/cli";

const emit = (value: object) => Console.log(JSON.stringify(value));

export const probeUnicode = Command.make("unicode", { fixtures: Argument.String("fixtures") }, ({ fixtures }) =>
  Effect.gen(function* () {
    const unicode = yield* Unicode;
    yield* emit({ name: "unicode", info: unicode.info, environment: { icuData: process.env["ICU_DATA"] ?? null, cwd: process.cwd() } });
    for (const check of conformance(unicode, loadFixtures(fixtures))) yield* emit({ name: "conformance", ...check });
  }).pipe(
    Effect.provide(layerInstalled),
    Effect.tapError((error) => (error instanceof UnicodeUnavailable ? emit({ name: "unicode", unavailable: { reason: error.reason, path: error.path } }) : Effect.void)),
  ),
);
