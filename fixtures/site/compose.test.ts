import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { composeToken, signIn, startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const get = (path: string, headers: Readonly<Record<string, string>> = {}) => fetch(`${fixture.site.origin}${path}`, { headers });

const tokenFor = (conversation: string, headers: Readonly<Record<string, string>>) => composeToken(fixture.site.origin, conversation, headers);

const send = async (headers: Readonly<Record<string, string>>, text: string, token?: string) => {
  const response = await fetch(`${fixture.site.origin}/api/conversations/a-1/messages`, { method: "POST", headers, body: JSON.stringify(token === undefined ? { text } : { text, token }) });
  const body: unknown = await response.json();
  return { status: response.status, body };
};

describe("fixture site compose tokens", () => {
  test("applies a write with its compose token once and refuses a missing or spent token or one of another conversation or account", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const ben = await signIn(fixture.site.origin, "b");
    const token = await tokenFor("a-1", ada.headers);
    const other = await tokenFor("a-2", ada.headers);
    const bens = await tokenFor("b-1", ben.headers);

    const answers = [await send(ada.headers, "one", token), await send(ada.headers, "again", token), await send(ada.headers, "elsewhere", other), await send(ada.headers, "borrowed", bens), await send(ada.headers, "plain")];

    expect(answers).toEqual([
      { status: 201, body: { account: "a", conversationId: "a-1", messageId: "a-1-m4" } },
      { status: 403, body: { error: "token" } },
      { status: 403, body: { error: "token" } },
      { status: 403, body: { error: "token" } },
      { status: 403, body: { error: "token" } },
    ]);
    expect((await fixture.run(fixture.site.messages("a-1"))).map((message) => message.text)).toEqual(["Message 1", "Message 2", "Message 3", "one"]);
    expect(await fixture.run(fixture.site.count("send"))).toEqual({ requests: 5, effects: 1, misdirected: 0 });
    expect(await fixture.run(fixture.site.count("compose"))).toEqual({ requests: 3, effects: 0, misdirected: 0 });
  });

  test("serves a conversation and its compose token to the owner alone, uncached", async () => {
    const ada = await signIn(fixture.site.origin, "a");
    const ben = await signIn(fixture.site.origin, "b");
    const owner = await get("/api/conversations/a-1", ada.headers);

    expect({
      owner: { status: owner.status, cache: owner.headers.get("cache-control"), body: await owner.json() },
      other: (await get("/api/conversations/a-1", ben.headers)).status,
      signedOut: (await get("/api/conversations/a-1")).status,
      otherCompose: (await get("/api/conversations/a-1/compose", ben.headers)).status,
      signedOutCompose: (await get("/api/conversations/a-1/compose")).status,
      composeCache: (await get("/api/conversations/a-1/compose", ada.headers)).headers.get("cache-control"),
    }).toEqual({
      owner: { status: 200, cache: "no-store", body: { conversation: { id: "a-1", title: "Conversation 1 of Ada" } } },
      other: 404,
      signedOut: 401,
      otherCompose: 404,
      signedOutCompose: 401,
      composeCache: "no-store",
    });
    expect(await fixture.run(fixture.site.count("conversations"))).toEqual({ requests: 3, effects: 0, misdirected: 0 });
    expect(await fixture.run(fixture.site.count("compose"))).toEqual({ requests: 3, effects: 0, misdirected: 0 });
  });
});
