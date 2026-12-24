import { Effect, Schema } from "effect";
import type { AccountId } from "../../../../fixtures/site/state.ts";
import type { Watched } from "../platform-engine.ts";

const Attached = Schema.Struct({ sessionId: Schema.String });

const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

export const evaluateIn = async ({ generation: { chrome }, page }: { readonly generation: Watched; readonly page: string }, expression: string) => {
  const { sessionId } = Schema.decodeUnknownSync(Attached)(await Effect.runPromise(chrome.call("Target.attachToTarget", { targetId: page, flatten: true })));
  return Schema.decodeUnknownSync(Evaluated)(await Effect.runPromise(chrome.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId))).result.value;
};

export const settles = async (holds: () => Promise<boolean>, what: string) => {
  const deadline = Date.now() + 15_000;
  while (!(await holds().catch(() => false))) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen within 15 s.`);
    await Bun.sleep(50);
  }
};

export const signedInAs = (account: AccountId) => `fetch("/session", { method: "POST", body: JSON.stringify({ account: "${account}" }) }).then(({ status }) => status)`;

export const closeByPerson = async ({ chrome, pid }: Watched, targetId: string) => {
  if (process.platform === "darwin") return Effect.runPromise(Effect.ignore(chrome.call("Target.closeTarget", { targetId })));
  const { closeWindowsOf, shownWindows } = await (process.platform === "win32" ? import("../../../../packages/browser/test/user-windows-win32.ts") : import("../../../../packages/browser/test/user-windows-linux.ts"));
  if (shownWindows().some(({ owner }) => owner === pid)) await closeWindowsOf(pid);
};
