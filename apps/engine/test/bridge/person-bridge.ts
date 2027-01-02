import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import type { OfferedStep } from "@ownmcp.dev/bridge-sdk/attempt";
import { Effect, Redacted } from "effect";
import { ChatError } from "effect/chat";
import { probeBridge } from "./probe-bridge.ts";

const place = { device: "this_device", destination: "d", action: "a", outcome: "o" } as const;

const asks = { _tag: "Input", place, fields: [{ name: "person", label: "Person", secret: false }, { name: "token", label: "Token", secret: true }] } satisfies OfferedStep;

export const ownFile = "own";

export const personBridge = (mark: string): Bridge => ({
  ...probeBridge(mark),
  signIn: ({ store, directory }, { offer }) =>
    Effect.gen(function* () {
      const held = yield* store.transact(yield* store.keys(""), (values) => ({ result: [...values].map(([key, value]) => `${key}=${new TextDecoder().decode(value)}`) }));
      if (mark !== "") appendFileSync(mark, `signs in with ${held.toSorted().join(" ")} ${existsSync(path.join(directory, ownFile)) ? "and its file" : ""}\n`);
      const answer = yield* offer(asks);
      const [person = "", token = ""] = ["person", "token"].map((name) => Redacted.value(answer[name] ?? Redacted.make("")));
      const [authority = "", subject = ""] = person.split("/");
      writeFileSync(path.join(directory, ownFile), subject);
      yield* store.transact(["token"], () => ({ set: new Map([["token", new TextEncoder().encode(token)]]), result: null }));
      if (subject === "nobody") return yield* new ChatError.ChatError({ platform: "probe", op: "sign_in", reason: new ChatError.Unauthenticated({ detail: token }) });
      return { authority, subject };
    }),
});
