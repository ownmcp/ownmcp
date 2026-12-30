import type { Refused } from "@ownmcp.dev/browser/errors";
import { type Binding, bindAppChromeTab } from "@ownmcp.dev/browser/executor";
import type { Generation } from "@ownmcp.dev/browser/supervisor";
import { type ReplyLost, SessionUnavailable } from "@ownmcp.dev/core/executor";
import { Duration, Effect } from "effect";
import { noPause } from "./dispatch.ts";
import { reported } from "./identity.ts";
import type { CheckAnswer } from "./sign-in-arrival.ts";

const answersWithin = Duration.seconds(1);

const timeLimit = Duration.toMillis(Duration.seconds(15));

const answersAtAll = (chrome: Generation) =>
  Effect.match(chrome.call("Browser.getVersion", undefined, undefined, answersWithin), { onFailure: ({ _tag }) => _tag === "Refused", onSuccess: () => true });

type Beside = Pick<Binding, "generation" | "account" | "targetType">;

export type HiddenTab = { readonly open: Effect.Effect<{ readonly targetId: string }, SessionUnavailable | ReplyLost | Refused>; readonly close: Effect.Effect<void> };

export const askedBeside = (binding: Pick<Binding, "origin" | "proof">, beside: Beside, { open, close }: HiddenTab, pause = noPause): Effect.Effect<CheckAnswer> => {
  const { origin, proof } = binding;
  const { generation } = beside;
  const unavailable = new SessionUnavailable({ account: beside.account });
  const ready = Effect.flatMap(Effect.andThen(pause.over, open), ({ targetId }) => bindAppChromeTab({ ...beside, origin, proof, target: targetId, timeLimit, keepsDownloads: true, current: Effect.succeedSome(generation) }));
  const failed = (probed: boolean) => ({ _tag }: { readonly _tag: string }) =>
    Effect.map(answersAtAll(generation), (answers): CheckAnswer => (answers ? { _tag: _tag === "Refused" || _tag === "SignInPaused" ? "Unopened" : "Unanswered" } : { _tag: "Silent", probed }));
  const asked = Effect.matchEffect(ready, { onFailure: failed(false), onSuccess: ({ identify }) => Effect.catch(reported(identify(pause.at(origin)), unavailable), failed(true)) });
  return Effect.onInterrupt(
    Effect.tap(asked, () => close),
    () => Effect.asVoid(Effect.forkDetach(close, { startImmediately: true })),
  );
};
