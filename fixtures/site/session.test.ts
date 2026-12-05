import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { signIn, startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>>;

beforeEach(async () => {
  fixture = await startSite();
});

afterEach(async () => {
  await fixture.close();
});

const collect = async (first: string, cookie: string) => {
  const pages: { readonly ids: readonly string[]; readonly link: string | null; readonly next: string | null; readonly cache: string | null }[] = [];
  let url: string | null = first;
  while (url !== null) {
    const response: Response = await fetch(url, { headers: { cookie } });
    const body = (await response.json()) as { readonly items: readonly { readonly id: string }[]; readonly next: string | null };
    pages.push({ ids: body.items.map((item) => item.id), link: response.headers.get("link"), next: body.next, cache: response.headers.get("cache-control") });
    url = body.next;
  }
  return pages;
};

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
    expect(await fixture.run(fixture.site.count("session"))).toEqual({ requests: 5, effects: 0, handoffs: 0, misdirected: 0 });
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

    const adaPages = await collect(`${origin}/api/conversations`, ada.cookie);
    const benPages = await collect(`${origin}/api/conversations`, ben.cookie);

    expect(adaPages.map((page) => page.ids)).toEqual([["a-1", "a-2"], ["a-3", "a-4"], ["a-5"]]);
    expect(benPages.map((page) => page.ids)).toEqual([["b-1", "b-2"], ["b-3"]]);
    expect(adaPages.map((page) => page.link)).toEqual(adaPages.map((page) => (page.next === null ? null : `<${page.next}>; rel="next"`)));
    expect(adaPages.every((page) => page.cache === "private, max-age=600")).toBe(true);
    expect(await fixture.run(fixture.site.count("conversations"))).toEqual({ requests: 5, effects: 0, handoffs: 0, misdirected: 0 });
  });

  test("pages a conversation's messages and hides it from the other account", async () => {
    const { origin } = fixture.site;
    const ada = await signIn(origin, "a");
    const ben = await signIn(origin, "b");

    const pages = await collect(`${origin}/api/conversations/a-2/messages`, ada.cookie);

    expect(pages.map((page) => page.ids)).toEqual([["a-2-m1", "a-2-m2"], ["a-2-m3"]]);
    expect((await fetch(`${origin}/api/conversations/a-2/messages`, { headers: { cookie: ben.cookie } })).status).toBe(404);
    expect(await fixture.run(fixture.site.count("messages"))).toEqual({ requests: 3, effects: 0, handoffs: 0, misdirected: 0 });
  });
});
