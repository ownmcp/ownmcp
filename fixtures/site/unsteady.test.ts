import { afterEach, describe, expect, test } from "bun:test";
import { startSite } from "./harness.ts";

let fixture: Awaited<ReturnType<typeof startSite>> | undefined;

afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
});

test("refuses a confirmation without the one-time code", async () => {
  fixture = await startSite();
  const { origin } = fixture.site;
  const confirm = async (headers: Readonly<Record<string, string>>) => (await fetch(`${origin}/unsteady/code`, { method: "POST", headers })).status;

  expect([await confirm({}), await confirm({ "x-otp": "482914" }), await confirm({ "x-otp": "482913" })]).toEqual([403, 403, 200]);
});

test("answers the posts as late as the test sets it, and at once again after it", async () => {
  fixture = await startSite();
  const { site, run } = fixture;
  const ask = async (path: string) => {
    const begun = performance.now();
    const { status } = await fetch(`${site.origin}${path}`);
    return { status, isLate: performance.now() - begun > 390 };
  };
  const both = async () => [await ask("/unsteady/posts"), await ask("/unsteady/posts/more?from=3")];
  const expected = (isLate: boolean) => [{ status: 200, isLate }, { status: 200, isLate }];

  await run(site.slowDown("400 millis"));
  expect(await both()).toEqual(expected(true));
  expect((await ask("/home")).isLate).toBe(false);
  await run(site.slowDown(0));
  expect(await both()).toEqual(expected(false));
});

test("leads a sign-in back only to a page of the site", async () => {
  fixture = await startSite();
  const { origin, secondOrigin } = fixture.site;
  const leads = async (to: string) => (await fetch(`${origin}/login/finish?${new URLSearchParams({ to })}`, { redirect: "manual" })).headers.get("location");
  const signIn = async (back: string) => (await fetch(`${secondOrigin}/unsteady/sign-in?${new URLSearchParams({ back })}`)).status;

  expect([await leads("/unsteady/sign-in?at=second&step=2"), await leads("//elsewhere.test/"), await leads("https://elsewhere.test/")]).toEqual(["/unsteady/sign-in?at=second&step=2", "/home", "/home"]);
  expect([await signIn(`${origin}/login/finish?to=%2Fhome`), await signIn("https://elsewhere.test/login/finish?")]).toEqual([200, 404]);
});

describe.each([["open", {}], ["strict", { strict: true }]] as const)("the rate limit of the %s site", (_, options) => {
  const started = async () => {
    fixture = await startSite(options);
    const { site, run } = fixture;
    const ask = async (path: string) => {
      const response = await fetch(`${site.origin}${path}`);
      return { status: response.status, after: response.headers.get("retry-after"), text: await response.text() };
    };
    return { ask, limit: (...limit: Parameters<typeof site.limit>) => run(site.limit(...limit)) };
  };

  test.each([["retry-after", "60"], ["bare", null]] as const)("answers the page and its button with 429 for the set time, in the form %s", async (form, after) => {
    const { ask, limit } = await started();
    await limit("1 minute", form);
    const [page, more] = [await ask("/unsteady/posts"), await ask("/unsteady/posts/more?from=3")];

    expect(page).toMatchObject({ status: 429, after });
    expect([more.status, more.after === null]).toEqual([429, after === null]);
    expect(page.text).not.toContain("Post 1");
    expect(JSON.parse(more.text)).toEqual({ error: "rate-limited" });
    expect((await ask("/home")).status).toBe(200);
  });

  test("says only in the text that it was asked too often, with status 200", async () => {
    const { ask, limit } = await started();
    const notice = "You are asking too often. Try again in 1 second.";
    await limit("1 second", "text");
    const page = await ask("/unsteady/posts");
    await limit("1 second", "text");
    const more = await ask("/unsteady/posts/more?from=3");
    await Bun.sleep(1050);
    const later = await ask("/unsteady/posts");

    expect([page, more]).toMatchObject([{ status: 200, after: null }, { status: 200, after: null }]);
    expect(page.text).toContain(notice);
    expect(page.text).not.toContain("Post 1");
    expect(JSON.parse(more.text)).toEqual({ posts: [], notice });
    expect(later.text).toContain("Post 1");
    expect(later.text).not.toContain(notice);
  });

  test("starts the set time with the first refusal and answers normally after it", async () => {
    const { ask, limit } = await started();
    await limit("300 millis", "retry-after");
    await Bun.sleep(350);
    const refused = await ask("/unsteady/posts/more?from=3");
    await Bun.sleep(350);
    const [more, page] = [await ask("/unsteady/posts/more?from=3"), await ask("/unsteady/posts")];

    expect(refused).toMatchObject({ status: 429, after: "1" });
    expect({ ...more, text: JSON.parse(more.text) }).toEqual({ status: 200, after: null, text: { posts: ["Post 4", "Post 5", "Post 6"] } });
    expect(page).toMatchObject({ status: 200, after: null });
    expect(page.text).toContain("Post 1");
  });
});
