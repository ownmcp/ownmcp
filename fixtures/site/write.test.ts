import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { composeToken, signIn, startSite } from "./harness.ts";
import type { Reply } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

type Session = Awaited<ReturnType<typeof signIn>>;

const post = (headers: Readonly<Record<string, string>>, text: string, token: string) =>
  fetch(`${fixture.site.origin}/api/conversations/c-1/messages`, { method: "POST", headers, body: JSON.stringify({ text, token }) });

const send = async (session: Session, text: string) => post(session.headers, text, await composeToken(fixture.site.origin, session.cookie, "c-1"));

const texts = async () => (await fixture.run(fixture.site.messages("a", "c-1"))).map((message) => message.text);

const seeded = ["Message 1", "Message 2", "Message 3"];

describe("fixture site write", () => {
  test("applies a write once and counts its request and effect", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const token = await composeToken(fixture.site.origin, ada.cookie, "c-1");

    const response = await post(ada.headers, "hello", token);

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ account: "a", conversationId: "c-1", messageId: "c-1-m4", token });
    expect(await texts()).toEqual([...seeded, "hello"]);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 1, effects: 1, misdirected: 0 });
  });

  test("refuses a write without the session's CSRF token and applies nothing", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const { "x-csrf-token": _csrf, ...headers } = ada.headers;

    const response = await post(headers, "hello", await composeToken(fixture.site.origin, ada.cookie, "c-1"));

    expect(response.status).toBe(403);
    expect(await texts()).toEqual(seeded);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 1, effects: 0, misdirected: 0 });
  });

  test("applies and counts each repeat of the same text under its own compose token, and refuses a spent token", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const token = await composeToken(fixture.site.origin, ada.cookie, "c-1");

    expect((await post(ada.headers, "same", token)).status).toBe(201);
    expect((await send(ada, "same")).status).toBe(201);
    expect((await post(ada.headers, "same", token)).status).toBe(409);

    expect(await texts()).toEqual([...seeded, "same", "same"]);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 3, effects: 2, misdirected: 0 });
  });

  test("holds a write at the barrier before its effect until released", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const hold = await fixture.run(fixture.site.hold("send", "before"));

    const pending = send(ada, "held");
    await fixture.run(hold.reached);

    expect(await texts()).toEqual(seeded);
    expect((await fixture.run(fixture.site.count("send"))).effects).toBe(0);
    await fixture.run(hold.release);
    expect((await pending).status).toBe(201);
    expect(await texts()).toEqual([...seeded, "held"]);
  });

  test("holds a write at the barrier after its effect and before its reply", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const hold = await fixture.run(fixture.site.hold("send", "after"));
    let replied = false;

    const pending = send(ada, "held").then((response) => {
      replied = true;
      return response;
    });
    await fixture.run(hold.reached);

    expect(await texts()).toEqual([...seeded, "held"]);
    expect((await fixture.run(fixture.site.count("send"))).effects).toBe(1);
    expect(replied).toBe(false);
    await fixture.run(hold.release);
    expect((await pending).status).toBe(201);
  });

  test("answers each scripted receipt variant with its own status, Retry-After, body and effect", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const receipt = (messageId: string, token: string, account = "a") => ({ account, conversationId: "c-1", messageId, token });
    const variants: readonly { readonly reply: Reply; readonly status: number; readonly body: (token: string) => unknown; readonly retryAfter: string | null; readonly applied: boolean }[] = [
      { reply: "receipt", status: 201, body: (token) => receipt("c-1-m4", token), retryAfter: null, applied: true },
      { reply: "bare-error", status: 500, body: () => "", retryAfter: null, applied: true },
      { reply: "refusal", status: 409, body: (token) => ({ error: "refused", applied: false, token }), retryAfter: null, applied: false },
      { reply: "partial", status: 200, body: () => ({ conversationId: "c-1" }), retryAfter: null, applied: true },
      { reply: "duplicate", status: 200, body: (token) => receipt("c-1-m6", token), retryAfter: null, applied: false },
      { reply: "other-account", status: 201, body: (token) => receipt("c-1-m7", token, "b"), retryAfter: null, applied: true },
      { reply: "rate-limited", status: 429, body: (token) => ({ applied: false, token }), retryAfter: "2", applied: false },
      { reply: "rate-limited-foreign-token", status: 429, body: (token) => ({ applied: false, token: `${token}-foreign` }), retryAfter: "2", applied: false },
      { reply: "rate-limited-tokenless", status: 429, body: () => ({ applied: false }), retryAfter: "2", applied: false },
      { reply: "rate-limited-bare", status: 429, body: () => "", retryAfter: "2", applied: false },
    ];
    await fixture.run(fixture.site.reply("send", variants.map((variant) => variant.reply)));

    for (const variant of variants) {
      const before = await texts();
      const token = await composeToken(fixture.site.origin, ada.cookie, "c-1");
      const response = await post(ada.headers, variant.reply, token);
      const text = await response.text();

      expect({ reply: variant.reply, status: response.status, retryAfter: response.headers.get("retry-after"), body: text === "" ? "" : JSON.parse(text) }).toEqual({
        reply: variant.reply,
        status: variant.status,
        retryAfter: variant.retryAfter,
        body: variant.body(token),
      });
      expect(await texts()).toEqual(variant.applied ? [...before, variant.reply] : before);
    }
    expect((await fixture.run(fixture.site.count("send"))).effects).toBe(4);
  });

  test("answers an accepted write with 202 and a receipt at its location", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    await fixture.run(fixture.site.reply("send", ["accepted"]));
    const token = await composeToken(fixture.site.origin, ada.cookie, "c-1");

    const response = await post(ada.headers, "later", token);
    const location = response.headers.get("location") ?? "";

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "accepted", receipt: location });
    expect(location).toBe(`${fixture.site.origin}/api/receipts/c-1-m4`);
    expect(await (await fetch(location, { headers: ada.headers })).json()).toEqual({ account: "a", conversationId: "c-1", messageId: "c-1-m4", token });
    expect(await texts()).toEqual([...seeded, "later"]);
  });

  test("answers a receipt only to a session of the account that wrote it", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const ben = await signIn(fixture.site.origin, "b");
    await fixture.run(fixture.site.reply("send", ["accepted"]));
    const token = await composeToken(fixture.site.origin, ada.cookie, "c-1");
    const location = (await post(ada.headers, "later", token)).headers.get("location") ?? "";

    const own = await fetch(location, { headers: ada.headers });
    const missing = await fetch(location);
    const other = await fetch(location, { headers: ben.headers });

    expect({ own: own.status, missing: missing.status, other: other.status }).toEqual({ own: 200, missing: 401, other: 404 });
    expect(await own.json()).toEqual({ account: "a", conversationId: "c-1", messageId: "c-1-m4", token });
    expect(await other.json()).toEqual({ error: "not-found" });
  });
});
