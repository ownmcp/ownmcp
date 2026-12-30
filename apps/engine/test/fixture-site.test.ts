import { describe, expect, test } from "bun:test";
import type { SessionRequest } from "@ownmcp.dev/core/executor";
import { Effect } from "effect";
import { fixtureSite, json } from "./platform-engine.ts";

const origin = "http://127.0.0.1:8787";

const bare: SessionRequest = { account: "a", operation: "getConversation", method: "GET", url: `${origin}/api/conversations/c-1` };

const checked: SessionRequest = { ...bare, subject: { reply: ["account"] } };

const send: SessionRequest = { account: "a", operation: "sendMessage", method: "POST", url: `${origin}/api/conversations/c-1/messages`, body: '{"text":"hello"}', subject: { provider: "x-account", mismatch: 409 } };

const siteWhere = (people: ReadonlyArray<string>, shown = "a") => {
  const signedIn = [...people];
  return fixtureSite(({ operation }) => {
    if (operation === "session") return json(200, { account: { id: signedIn.shift(), name: "Pat" } });
    return operation === "getConversation" ? json(200, { account: shown, conversation: { id: "c-1", title: "Pat", messages: [] } }) : undefined;
  });
};

const outcomeOf = <A, E extends { readonly _tag: string }>(call: Effect.Effect<A, E>) => Effect.runPromise(Effect.match(call, { onFailure: ({ _tag }) => _tag, onSuccess: () => "answered" }));

describe("the stand-in of a site proves the person as Chrome does", () => {
  test("before a read, so that another person gets no request", async () => {
    const site = siteWhere(["b"]);
    expect({ outcome: await outcomeOf(site.executor.read(checked)), requests: site.requests() }).toEqual({ outcome: "SessionChanged", requests: [] });
  });

  test("again after a read whose reply names no person", async () => {
    const [same, other] = [siteWhere(["a", "a"]), siteWhere(["a", "b"])];
    expect([await outcomeOf(same.executor.read(bare)), await outcomeOf(other.executor.read(bare)), other.requests()]).toEqual(["answered", "SessionChanged", ["getConversation"]]);
  });

  test("by the reply when the reply names a person", async () => {
    const [same, other] = [siteWhere(["a"]), siteWhere(["a"], "b")];
    expect([await outcomeOf(same.executor.read(checked)), await outcomeOf(other.executor.read(checked))]).toEqual(["answered", "SessionChanged"]);
  });

  test("before a write is prepared and before it is sent", async () => {
    const [unprepared, unsent] = [siteWhere(["b"]), siteWhere(["a", "b"])];
    expect(await outcomeOf(unprepared.executor.prepare(send))).toBe("SessionChanged");
    expect([await outcomeOf(unsent.executor.prepare(send)), unsent.requests(), unsent.mutations()]).toEqual(["answered", [], 0]);
  });
});
