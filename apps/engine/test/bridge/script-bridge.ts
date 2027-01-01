import { appendFileSync } from "node:fs";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import type { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import { DateTime, Effect, Redacted } from "effect";
import { ChatError } from "effect/chat";
import { probeBridge } from "./probe-bridge.ts";

const place = { device: "other_device", destination: "Sign-in", action: "Type it.", outcome: "You are signed in." } as const;

const name = { name: "name", label: "Name", secret: false };
const pin = { name: "pin", label: "PIN", secret: true };
const address = { name: "address", label: "Address", secret: false };
const password = { name: "password", label: "Password", secret: true };

const asked = {
  name: () => ({ _tag: "Input", place, fields: [name] }),
  pin: () => ({ _tag: "Input", place, fields: [pin] }),
  unlock: () => ({ _tag: "Unlock", place, fields: [pin] }),
  both: () => ({ _tag: "Input", place, fields: [address, password] }),
} satisfies Record<string, () => Extract<OfferedStep, { readonly _tag: "Input" | "Unlock" }>>;

const shown = {
  code: () => ({ _tag: "Display", place, code: { qr: "code" } }),
  short: () => ({ _tag: "Display", place, code: { qr: "code" }, expiresAt: DateTime.addDuration(DateTime.nowUnsafe(), "1 second") }),
} satisfies Record<string, () => Extract<OfferedStep, { readonly _tag: "Display" }>>;

export type ScriptStep = keyof typeof asked | keyof typeof shown;

const isAsked = (word: string): word is keyof typeof asked => Object.hasOwn(asked, word);

const isShown = (word: string): word is keyof typeof shown => Object.hasOwn(shown, word);

const asksScript: Extract<OfferedStep, { readonly _tag: "Input" }> = { _tag: "Input", place, fields: [{ name: "script", label: "Script", secret: false }] };

export const scriptBridge = (mark: string): Bridge => ({
  ...probeBridge(mark),
  signIn: ({ store }, { offer }) =>
    Effect.gen(function* () {
      const { script } = yield* offer(asksScript);
      const [words = "", authority = "", subject = ""] = (script === undefined ? "" : Redacted.value(script)).split("/");
      for (const word of words.split("+")) {
        if (word === "refuse") return yield* new ChatError.ChatError({ platform: "probe", op: "sign_in", reason: new ChatError.Unauthenticated({}) });
        if (isShown(word)) return yield* offer(shown[word]());
        if (!isAsked(word)) continue;
        const answer = yield* offer(asked[word]());
        appendFileSync(mark, `got ${JSON.stringify(Object.fromEntries(Object.entries(answer).map(([field, value]) => [field, Redacted.value(value)])))}\n`);
      }
      yield* store.transact(["token"], () => ({ set: new Map([["token", new TextEncoder().encode(subject)]]), result: null }));
      return { authority, subject };
    }),
});
