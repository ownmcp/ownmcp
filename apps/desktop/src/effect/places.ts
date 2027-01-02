import { Effect, Schema } from "effect";
import { Command, Mount } from "effect/ui";
import { openPlace } from "$lib/shell.ts";
import { copyText } from "./copy.ts";

export const Reached = Schema.NullOr(Schema.Literals(["unopened", "copied", "uncopied"]));

export type Reached = typeof Reached.Type;

export const PlaceName = Schema.Literals(["newestVersion", "freshStartGuide"]);

export const Reach = Schema.Struct({ round: Schema.Number, waits: Schema.Boolean, reached: Reached });

export type Reach = typeof Reach.Type;

export const Reply = Schema.Struct({ round: Schema.Number, reached: Reached });

export const untried: Reach = { round: 0, waits: false, reached: null };

export const anew = ({ round }: Reach): Reach => ({ ...untried, round: round + 1 });

export const begun = (reach: Reach): Reach => ({ ...reach, waits: true });

export const replied = (reach: Reach, { round, reached }: typeof Reply.Type): Reach => (round === reach.round ? { round, waits: false, reached } : reach);

export const ReachPlace = Command.make(
  "ownmcp/ReachPlace",
  { args: { place: PlaceName, address: Schema.String, reach: Reach } },
  ({ place, address, reach: { round, reached } }): Effect.Effect<typeof Reply.Type> =>
    Effect.map(
      reached === null ? Effect.map(openPlace(place), (opened): Reached => (opened ? null : "unopened")) : Effect.map(copyText(address), (done): Reached => (done ? "copied" : "uncopied")),
      (reached) => ({ round, reached }),
    ),
);

export const PressOnce = Mount.make("ownmcp/PressOnce", {}, (button: HTMLElement) =>
  Effect.callback<never>(() => {
    const ignore = (event: Event, again: boolean) => {
      if (!again || !(event.target instanceof Node && button.contains(event.target))) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const onClick = (event: MouseEvent) => ignore(event, event.detail > 1);
    const onKey = (event: KeyboardEvent) => ignore(event, event.repeat && event.key === "Enter");
    window.addEventListener("click", onClick, true);
    window.addEventListener("keydown", onKey, true);
    return Effect.sync(() => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("keydown", onKey, true);
    });
  }),
);
