import { Effect, Schema } from "effect";
import { Command } from "effect/ui";
import { openPlace } from "$lib/shell.ts";
import { copyText } from "./copy.ts";

export const Reached = Schema.NullOr(Schema.Literals(["unopened", "copied", "uncopied"]));

export type Reached = typeof Reached.Type;

export const PlaceName = Schema.Literals(["newestVersion", "freshStartGuide"]);

export const ReachPlace = Command.make(
  "ownmcp/ReachPlace",
  { args: { place: PlaceName, address: Schema.String, reached: Reached } },
  ({ place, address, reached }): Effect.Effect<Reached> =>
    reached === null ? Effect.map(openPlace(place), (opened) => (opened ? null : "unopened")) : Effect.map(copyText(address), (done) => (done ? "copied" : "uncopied")),
);
