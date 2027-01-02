import { type Bridge, SiteAnswer } from "@ownmcp.dev/bridge-sdk";
import { ChosenWay, type OfferedStep, type StepPlace } from "@ownmcp.dev/bridge-sdk/attempt";
import { Duration, Effect, Fiber, Option, Redacted, Schema } from "effect";
import { ChatError } from "effect/chat";
import { appendFileSync } from "node:fs";
import { probeBridge } from "./probe-bridge.ts";

export const canaries = { code: "canary-code", link: "https://pages.invented.example/canary-link", value: "canary-value", key: "canary-key", detail: "canary-detail" } as const;

const place: StepPlace = { device: "this_device", destination: "d", action: "a", outcome: "o" };
const code = { _tag: "Display", place, code: { qr: canaries.code }, open: canaries.link } satisfies OfferedStep;
const identity = { authority: "space-1", subject: "person-1" };
const failed = (reason: ChatError.ChatErrorReason) => Effect.fail(new ChatError.ChatError({ platform: "probe", op: "sign_in", reason }));

const failures = {
  limited: () => failed(new ChatError.RateLimited({ retryAfter: Duration.seconds(90), detail: canaries.detail })),
  "limited-without-time": () => failed(new ChatError.RateLimited({})),
  "limited-for-ever": () => failed(new ChatError.RateLimited({ retryAfter: Duration.infinity })),
  transport: () => failed(new ChatError.Transport({ retry: "retry", detail: canaries.detail, cause: new Error(canaries.detail) })),
  unauthenticated: () => failed(new ChatError.Unauthenticated({ detail: canaries.detail })),
  defect: () => Effect.sync(() => { throw new Error(canaries.detail); }),
} as const;

const isFailure = (name: string): name is keyof typeof failures => Object.hasOwn(failures, name);

export const signingBridge = (mark: string): Bridge => {
  const noted = (line: string) => {
    if (mark !== "") appendFileSync(mark, `${line}\n`);
  };
  return {
    ...probeBridge(mark),
    signIn: ({ store }, { attempt: script, offer }) =>
      Effect.gen(function* () {
        const attempt: string = script;
        const save = (text: string) => store.transact(["session"], () => ({ set: new Map([["session", new TextEncoder().encode(text)]]), result: null }));
        noted(`signs in ${attempt}`);
        if (isFailure(attempt)) return yield* failures[attempt]();
        switch (attempt) {
          case "unread-key":
            yield* store.transact([], () => ({ set: new Map([["other", new Uint8Array(1)]]), result: null }));
            return identity;
          case "asks": {
            const values = yield* offer({ _tag: "Input", place, fields: [{ name: "user", label: "User", secret: false }, { name: "password", label: "Password", secret: true }] });
            yield* save(Object.values(values).map(Redacted.value).join(" "));
            return identity;
          }
          case "two-ways": {
            for (;;) {
              noted((yield* offer({ ...code, ways: [{ id: "number", label: "Use a phone number instead" }] })).id);
              const answer = yield* offer({ _tag: "Input", place, fields: [{ name: "number", label: "Phone number", secret: false }], ways: [{ id: "code", label: "Scan a code instead" }] });
              if (Schema.is(ChosenWay)(answer)) {
                noted(answer.id);
                continue;
              }
              yield* save(Object.values(answer).map(Redacted.value).join(" "));
              return identity;
            }
          }
          case "opens": {
            const key = yield* offer({ _tag: "Browser", place, address: canaries.link, scheme: "site" }, (address) => {
              const { searchParams } = new URL(Redacted.value(address));
              return searchParams.get("state") === "mine" ? Option.fromNullishOr(searchParams.get("key")) : Option.none();
            });
            yield* save(key);
            return identity;
          }
          case "renews": {
            const first = yield* Effect.forkChild(offer(code), { startImmediately: true });
            yield* Effect.sleep("50 millis");
            const second = yield* Effect.forkChild(offer(code), { startImmediately: true });
            const replaced = yield* Effect.flip(Fiber.join(first));
            noted(`first ended ${replaced.cause}`);
            return yield* Fiber.join(second);
          }
          case "used": {
            const shown = yield* Effect.forkChild(offer(code), { startImmediately: true });
            yield* Effect.sleep("200 millis");
            yield* Fiber.interrupt(shown);
            yield* Effect.sleep("200 millis");
            return identity;
          }
          case "never-closes":
          case "fails-and-never-closes":
            yield* Effect.addFinalizer(() => Effect.andThen(Effect.ignore(save("closing")), Effect.never));
            return attempt === "never-closes" ? identity : yield* failures.unauthenticated();
          case "saves-beside":
            yield* Effect.forkDetach(save("beside"), { startImmediately: true });
            yield* Effect.sleep("300 millis");
            return identity;
          case "loops":
            yield* Effect.forkChild(offer(code), { startImmediately: true });
            yield* Effect.sleep("50 millis");
            noted("loops");
            for (;;);
          default:
            return yield* offer(code);
        }
      }),
    checkSite: (site) =>
      Effect.gen(function* () {
        noted(`asks ${site}`);
        const { hostname } = new URL(site);
        if (hostname.startsWith("limited.")) return yield* failures.limited();
        if (hostname.startsWith("defect.")) return yield* failures.defect();
        if (hostname.startsWith("slow.")) return yield* Effect.never;
        if (hostname.startsWith("moved.")) return SiteAnswer.cases.Moved.make({ address: "https://found.invented.example" as typeof site });
        return hostname.startsWith("found.") ? SiteAnswer.cases.Found.make({ address: site, name: "A school" }) : SiteAnswer.cases.OtherSoftware.make({});
      }),
  };
};
