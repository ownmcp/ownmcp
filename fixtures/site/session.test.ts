import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { signIn, startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

type Page = { readonly ids: readonly string[]; readonly next: string | null; readonly end: boolean; readonly cache: string | null };

const collect = async (first: string, cookie: string, field: "items" | "messages", follow: (url: string, next: string) => string) => {
  const pages: Page[] = [];
  let url: string | null = first;
  while (url !== null) {
    const response: Response = await fetch(url, { headers: { cookie } });
    const body = (await response.json()) as { readonly [name: string]: unknown; readonly next: string | null; readonly end: boolean };
    const rows = body[field] as readonly { readonly id: string }[];
    pages.push({ ids: rows.map((row) => row.id), next: body.next, end: body.end, cache: response.headers.get("cache-control") });
    url = body.next === null ? null : follow(url, body.next);
  }
  return pages;
};

const byCursor = (url: string, next: string) => {
  const target = new URL(url);
  target.searchParams.set("cursor", next);
  return target.href;
};

const byLink = (url: string, next: string) => new URL(next, url).href;

describe("fixture site session", () => {
  test("keeps a separate cookie session for each of two accounts", async () => {
    const { origin } = fixture.site;
    const ada = await signIn(origin, "a");
    const ben = await signIn(origin, "b");
    const sessionCookie = ada.response.headers.getSetCookie().find((header) => header.startsWith("sid="));
    const csrfCookie = ada.response.headers.getSetCookie().find((header) => header.startsWith("csrf="));

    expect(sessionCookie?.toLowerCase()).toContain("httponly");
    expect(csrfCookie?.toLowerCase()).not.toContain("httponly");
    expect(await (await fetch(`${origin}/session`, { headers: { cookie: ada.cookie } })).json()).toEqual({ account: { id: "a", name: "Ada" } });
    expect(await (await fetch(`${origin}/session`, { headers: { cookie: ben.cookie } })).json()).toEqual({ account: { id: "b", name: "Ben" } });
    expect((await fetch(`${origin}/session`)).status).toBe(401);
    expect(await fixture.run(fixture.site.count("session"))).toEqual({ requests: 5, effects: 0, misdirected: 0 });
  });

  test("ends a session on sign-out", async () => {
    const { origin } = fixture.site;
    const ada = await signIn(origin, "a");

    expect((await fetch(`${origin}/session`, { method: "DELETE", headers: { cookie: ada.cookie } })).status).toBe(204);
    expect((await fetch(`${origin}/session`, { headers: { cookie: ada.cookie } })).status).toBe(401);
    expect((await fetch(`${origin}/api/conversations`, { headers: { cookie: ada.cookie } })).status).toBe(401);
  });

  test("lists each account's conversations in cacheable pages joined by next links", async () => {
    const { origin } = fixture.site;
    const ada = await signIn(origin, "a");
    const ben = await signIn(origin, "b");

    const adaPages = await collect(`${origin}/api/conversations`, ada.cookie, "items", byCursor);
    const benPages = await collect(`${origin}/api/conversations`, ben.cookie, "items", byCursor);

    expect(adaPages.map((page) => page.ids)).toEqual([["c-1", "c-2"], ["c-3", "c-4"], ["c-5"]]);
    expect(benPages.map((page) => page.ids)).toEqual([["c-1", "c-2"], ["c-3"]]);
    expect(adaPages.map((page) => page.end)).toEqual([false, false, true]);
    expect(adaPages.every((page) => page.cache === "private, max-age=600")).toBe(true);
    expect(await fixture.run(fixture.site.count("conversations"))).toEqual({ requests: 5, effects: 0, misdirected: 0 });
  });

  test("pages a conversation's messages and hides it from the other account", async () => {
    const { origin } = fixture.site;
    const ada = await signIn(origin, "a");
    const ben = await signIn(origin, "b");

    const pages = await collect(`${origin}/api/conversations/c-2/messages`, ada.cookie, "messages", byLink);
    const authorOf = async (cookie: string) => ((await (await fetch(`${origin}/api/conversations/c-2/messages`, { headers: { cookie } })).json()) as { messages: Array<{ author: { id: string } }> }).messages[1]?.author.id;

    expect(pages.map((page) => page.ids)).toEqual([["c-2-m1", "c-2-m2"], ["c-2-m3"]]);
    expect({ ada: await authorOf(ada.cookie), ben: await authorOf(ben.cookie) }).toEqual({ ada: "a", ben: "b" });
    expect((await fetch(`${origin}/api/conversations/c-5/messages`, { headers: { cookie: ben.cookie } })).status).toBe(404);
    expect(await fixture.run(fixture.site.count("messages"))).toEqual({ requests: 5, effects: 0, misdirected: 0 });
  });
});
