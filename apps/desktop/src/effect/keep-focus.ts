import { Effect, Schema } from "effect";
import { Command, Mount } from "effect/ui";
import { HtmlSubscription } from "effect/ui/html";

export const focusUnlessHeld = (heading: HTMLElement | null) => {
  if (document.activeElement === null || document.activeElement === document.body) heading?.focus();
};

const nextFrame = Effect.flatMap(HtmlSubscription.AnimationFrames, (frames) =>
  Effect.callback<void>((resume) => {
    const stop = frames.listen(() => {
      stop();
      resume(Effect.void);
    });
    return Effect.sync(stop);
  }),
);

export class KeepFocus extends Command.Service<KeepFocus>()("ownmcp/KeepFocus", { args: {}, success: Schema.Boolean }) {
  static readonly layer = this.toLayer(() => Effect.andThen(nextFrame, Effect.sync(() => (focusUnlessHeld(document.querySelector("h1")), true))));
}

export const HandOnFocus = Mount.make("ownmcp/HandOnFocus", {}, (part: HTMLElement) =>
  Effect.callback<never>(() =>
    Effect.sync(() => {
      if (document.activeElement === part) (part.closest<HTMLElement>("[role=dialog]") ?? document.querySelector("h1"))?.focus();
    }),
  ),
);
