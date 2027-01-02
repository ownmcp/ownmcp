import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { composeToken, openConnection, signIn, startSite } from "./harness.ts";
import { accountHeader, siteVersion, versionHeader } from "./site.ts";

const jsonType = "application/vnd.example.normalized+json+2.1";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite({ strict: true });
});

afterEach(async () => {
  await fixture.close();
});

const asked = async (origin: string, path: string, headers: Readonly<Record<string, string>> = {}, body?: unknown) => {
  const response = await fetch(`${origin}${path}`, { headers, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
  return { status: response.status, type: response.headers.get("content-type"), text: await response.text() };
};

const read = async <A>(origin: string, path: string, headers: Readonly<Record<string, string>>) => JSON.parse((await asked(origin, path, headers)).text) as A;

type Listed = { readonly account: { readonly id: string }; readonly items: readonly { readonly id: string }[] };
type Opened = { readonly account: string; readonly conversation: { readonly id: string; readonly legacyId?: string; readonly messages: readonly { readonly id: string; readonly direction: string; readonly author?: { readonly id: string } }[] } };

const everyConversation = async (headers: Readonly<Record<string, string>>) => {
  const { origin } = fixture.site;
  const { items } = await read<Listed>(origin, "/api/conversations?limit=50", headers);
  return Promise.all(items.map(({ id }) => read<Opened>(origin, `/api/conversations/${id}`, headers)));
};

describe("strict fixture site", () => {
  test("answers every JSON request with a vendor type", async () => {
    const { origin, transportOrigin } = fixture.site;
    const { headers, response } = await signIn(origin, "a");
    const [conversation] = await everyConversation(headers);
    const id = conversation?.conversation.id ?? "";
    const sent = await asked(origin, `/api/conversations/${id}/messages`, headers, { text: "Hello", token: await composeToken(origin, headers.cookie, id) });
    const answers = [
      sent,
      await asked(origin, "/session", headers),
      await asked(origin, "/session"),
      await asked(origin, "/api/conversations", headers),
      await asked(origin, "/api/conversations/none", headers),
      await asked(origin, "/open/stations"),
      await asked(transportOrigin, "/session", headers),
      await asked(transportOrigin, `/transport/${id}`, headers),
      await asked(transportOrigin, "/api/events", { [versionHeader]: siteVersion }),
    ];

    expect(response.headers.get("content-type")).toBe(jsonType);
    expect(answers.map(({ status }) => status)).toEqual([201, 200, 401, 200, 404, 200, 200, 200, 401]);
    expect(new Set(answers.map(({ type }) => type))).toEqual(new Set([jsonType]));
  });

  test("gives a script the HTML it fetches as bytes and a visitor a page", async () => {
    const { origin, transportOrigin } = fixture.site;
    for (const [at, path, heading] of [[origin, "/next", "<h1>Next</h1>"], [transportOrigin, "/transport", "<h1>Transport</h1>"]] as const) {
      const fetched = await asked(at, path, { "sec-fetch-dest": "empty" });
      const visited = await asked(at, path, { "sec-fetch-dest": "document" });

      expect(fetched.type).toBe("application/octet-stream");
      expect(visited.type).toStartWith("text/html");
      expect(fetched.text).toBe(visited.text);
      expect(fetched.text).toContain(heading);
    }
  });

  test("names accounts, people and conversations by 30 mixed letters and digits", async () => {
    const { origin } = fixture.site;
    const people = new Set<string>();
    const conversations = new Set<string>();
    const own = new Set<string>();
    for (const account of ["a", "b", "c"] as const) {
      const { headers } = await signIn(origin, account);
      const self = headers[accountHeader] ?? "";
      own.add(self);
      for (const { account: reader, conversation } of await everyConversation(headers)) {
        expect(reader).toBe(self);
        conversations.add(conversation.id);
        if (conversation.legacyId !== undefined) conversations.add(conversation.legacyId);
        for (const { author, direction, id } of conversation.messages) {
          expect(id).toStartWith(conversation.id);
          if (author === undefined) continue;
          expect(author.id === self).toBe(direction === "out");
          people.add(author.id);
        }
      }
    }

    expect([own.size, people.size, conversations.size]).toEqual([3, 19, 17]);
    for (const id of [...people, ...conversations]) expect(id).toMatch(/^(?=.*\d)(?=.*[a-z])(?=.*[A-Z])[A-Za-z\d]{30}$/u);
  });

  test("names the account by one id in every answer", async () => {
    const { origin, transportOrigin } = fixture.site;
    const { headers } = await signIn(origin, "a");
    const [opened] = await everyConversation(headers);
    const id = opened?.conversation.id ?? "";
    const answers = [
      await asked(origin, "/session", headers),
      await asked(origin, "/api/conversations", headers),
      await asked(origin, `/api/conversations/${id}/messages`, headers),
      await asked(origin, "/api/conversations/search", headers, { with: "Pat" }),
      await asked(origin, `/api/compose?conversation=${id}`, headers),
      await asked(origin, "/api/quoted", headers),
      await asked(origin, "/api/held", headers),
      await asked(transportOrigin, "/session", headers),
      await asked(transportOrigin, `/transport/${id}`, headers),
    ].map(({ text }) => (JSON.parse(text) as { readonly account?: string | { readonly id: string } }).account);

    expect(answers.map((account) => (typeof account === "object" ? account.id : account))).toEqual(answers.map(() => headers[accountHeader]));
  });

  test("keeps an id through sign-ins, servers and a sent message", async () => {
    const { origin, transportOrigin } = fixture.site;
    const first = await signIn(origin, "a");
    const again = await signIn(transportOrigin, "a");
    const [opened] = await everyConversation(first.headers);
    const id = opened?.conversation.id ?? "";
    const message = { text: "Hello", token: await composeToken(origin, again.cookie, id) };
    const refused = await asked(transportOrigin, `/transport/${id}`, { ...again.headers, [accountHeader]: "a" }, message);
    const sent = await asked(transportOrigin, `/transport/${id}`, again.headers, message);
    const receipt = JSON.parse(sent.text) as { readonly account: string; readonly conversationId: string; readonly messageId: string };

    expect(again.headers[accountHeader]).toBe(first.headers[accountHeader]);
    expect(refused.status).toBe(412);
    expect(receipt).toMatchObject({ account: first.headers[accountHeader], conversationId: id });
    expect(await read<unknown>(origin, `/api/receipts/${receipt.messageId}`, first.headers)).toEqual(receipt);
    expect((await fixture.run(fixture.site.messages("a", id))).at(-1)).toMatchObject({ id: receipt.messageId, author: { id: receipt.account } });
  });

  test("refuses a request to the API without the fixed header and its value", async () => {
    const { origin, transportOrigin } = fixture.site;
    const { headers } = await signIn(origin, "a");
    const [opened] = await everyConversation(headers);
    const id = opened?.conversation.id ?? "";
    const { [versionHeader]: _, ...without } = headers;
    const message = { text: "Hello", token: await composeToken(origin, headers.cookie, id) };
    const statuses = async (sent: Readonly<Record<string, string>>) => [
      (await asked(origin, "/api/conversations", sent)).status,
      (await asked(origin, `/api/conversations/${id}/messages`, sent, message)).status,
      (await asked(transportOrigin, `/transport/${id}`, sent)).status,
      (await asked(transportOrigin, `/transport/${id}`, sent, message)).status,
      (await asked(transportOrigin, `/api/receipts/none`, sent)).status,
    ];

    expect(await statuses(without)).toEqual([400, 400, 400, 400, 400]);
    expect(await statuses({ ...headers, [versionHeader]: "1.0.0" })).toEqual([400, 400, 400, 400, 400]);
    expect(await fixture.run(fixture.site.messages("a", id))).toHaveLength(3);
    expect(await statuses(headers)).toEqual([200, 201, 200, 409, 404]);
  });

  test("serves pages, the sign-in and a socket without the fixed header", async () => {
    const { origin, transportOrigin } = fixture.site;

    expect([(await asked(origin, "/home")).status, (await asked(transportOrigin, "/transport")).status, (await asked(origin, "/session", {}, { account: "a" })).status]).toEqual([200, 200, 200]);

    const { cookie } = await signIn(origin, "a");
    const connection = await openConnection(transportOrigin);
    const upgraded = await connection.send("GET", "/api/socket", { headers: { cookie, connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } });
    connection.close();

    expect(upgraded.status).toBe(101);
  });

  test("stays strict over https and after a restart", async () => {
    const secured = await startSite({ strict: true, https: true });
    const { origin, secure, stop, start } = secured.site;
    const seen = async (at: string) => {
      const answer = async (headers: Readonly<Record<string, string>>) => {
        const response = await fetch(`${at}/api/limited/seconds`, { headers, tls: { rejectUnauthorized: false } });
        return [response.status, response.headers.get("content-type")];
      };
      return [await answer({}), await answer({ [versionHeader]: siteVersion })];
    };
    const before = [await seen(origin), await seen(secure?.origin ?? "")];
    await secured.run(stop);
    await secured.run(start);
    const after = await seen(origin);
    await secured.close();

    const strict = [[400, jsonType], [429, jsonType]];
    expect([...before, after]).toEqual([strict, strict, strict]);
  });

  test("sends the fixed header from the page that asks the API", async () => {
    const { origin } = fixture.site;
    const script = /<script>(.*)<\/script>/su.exec((await asked(origin, "/typing")).text)?.[1] ?? "";
    const press = new Function("document", "fetch", `${script}; return step();`) as (document: unknown, send: unknown) => Promise<Response>;
    const response = await press({ querySelector: () => ({ addEventListener: () => {} }) }, (path: string, options: RequestInit) => fetch(`${origin}${path}`, options));

    expect({ status: response.status, body: await response.json() }).toEqual({ status: 200, body: [{ raise: "counter-one", raised: 1 }, { raise: "counter-two", raised: 1 }] });
  });
});
