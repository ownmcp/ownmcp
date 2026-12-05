import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { signIn, startSite } from "./harness.ts";
import type { Reply } from "./site.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const send = (headers: Readonly<Record<string, string>>, text: string, key?: string) =>
  fetch(`${fixture.site.origin}/api/conversations/a-1/messages`, {
    method: "POST",
    headers: key === undefined ? headers : { ...headers, "idempotency-key": key },
    body: JSON.stringify({ text }),
  });

const texts = async () => (await fixture.run(fixture.site.messages("a-1"))).map((message) => message.text);

describe("fixture site write", () => {
  test("applies a write once and counts its request, effect and handoff", async () => {
    const ada = await signIn(fixture.site.origin, "a");

    const response = await send(ada.headers, "hello", "k-1");

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ account: "a", conversationId: "a-1", messageId: "a-1-m4" });
    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3", "hello"]);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 1, effects: 1, handoffs: 1, misdirected: 0 });
  });

  test("refuses a write without the session's CSRF token and applies nothing", async () => {
    const ada = await signIn(fixture.site.origin, "a");

    const response = await send({ cookie: ada.cookie }, "hello", "k-1");

    expect(response.status).toBe(403);
    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3"]);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 1, effects: 0, handoffs: 1, misdirected: 0 });
  });

  test("counts requests that repeat an idempotency key as one handoff", async () => {
    const ada = await signIn(fixture.site.origin, "a");

    await send(ada.headers, "first", "k-1");
    await send(ada.headers, "again", "k-1");
    await send(ada.headers, "other", "k-2");

    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 3, effects: 3, handoffs: 2, misdirected: 0 });
  });

  test("holds a write at the barrier before its effect until released", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const hold = await fixture.run(fixture.site.hold("send", "before"));

    const pending = send(ada.headers, "held");
    await fixture.run(hold.reached);

    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3"]);
    expect((await fixture.run(fixture.site.count("send"))).effects).toBe(0);
    await fixture.run(hold.release);
    expect((await pending).status).toBe(201);
    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3", "held"]);
  });

  test("holds a write at the barrier after its effect and before its reply", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const hold = await fixture.run(fixture.site.hold("send", "after"));
    let replied = false;

    const pending = send(ada.headers, "held").then((response) => {
      replied = true;
      return response;
    });
    await fixture.run(hold.reached);

    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3", "held"]);
    expect((await fixture.run(fixture.site.count("send"))).effects).toBe(1);
    expect(replied).toBe(false);
    await fixture.run(hold.release);
    expect((await pending).status).toBe(201);
  });

  test("answers each scripted receipt variant with its own status, body and effect", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const variants: readonly { readonly reply: Reply; readonly status: number; readonly body: unknown; readonly applied: boolean }[] = [
      { reply: "receipt", status: 201, body: { account: "a", conversationId: "a-1", messageId: "a-1-m4" }, applied: true },
      { reply: "bare-error", status: 500, body: "", applied: true },
      { reply: "refusal", status: 409, body: { error: "refused", applied: false }, applied: false },
      { reply: "partial", status: 200, body: { conversationId: "a-1" }, applied: true },
      { reply: "duplicate", status: 200, body: { account: "a", conversationId: "a-1", messageId: "a-1-m6" }, applied: false },
      { reply: "other-account", status: 201, body: { account: "b", conversationId: "a-1", messageId: "a-1-m7" }, applied: true },
    ];
    await fixture.run(fixture.site.reply("send", variants.map((variant) => variant.reply)));

    for (const variant of variants) {
      const before = await texts();
      const response = await send(ada.headers, variant.reply);
      const text = await response.text();

      expect({ reply: variant.reply, status: response.status, body: text === "" ? "" : JSON.parse(text) }).toEqual({ reply: variant.reply, status: variant.status, body: variant.body });
      expect(await texts()).toEqual(variant.applied ? [...before, variant.reply] : before);
    }
    expect((await fixture.run(fixture.site.count("send"))).effects).toBe(4);
  });

  test("answers an accepted write with 202 and a receipt at its location", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    await fixture.run(fixture.site.reply("send", ["accepted"]));

    const response = await send(ada.headers, "later");
    const location = response.headers.get("location") ?? "";

    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "accepted", receipt: location });
    expect(location).toBe(`${fixture.site.origin}/api/receipts/a-1-m4`);
    expect(await (await fetch(location)).json()).toEqual({ account: "a", conversationId: "a-1", messageId: "a-1-m4" });
    expect(await texts()).toEqual(["Message 1", "Message 2", "Message 3", "later"]);
  });
});
