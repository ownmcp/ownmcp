import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { departureOf } from "@ownmcp.dev/protocol/companion";
import { startSite } from "../../../fixtures/site/harness.ts";
import { buildExtension } from "../build.ts";
import { endpoint } from "../src/endpoint.ts";
import { extensionIdOf, launchChrome, mouse } from "./chrome.ts";
import { openDesktop } from "./desktop.ts";
import { requireOwnDisplay } from "./own-display.ts";
import { until } from "./until.ts";

requireOwnDisplay(process.env);

type Started = Awaited<ReturnType<typeof startSite>>;

const secureAt = ({ site }: Started, hostname: string) => {
  if (site.secure === undefined) throw new Error("The fixture serves no https origin.");
  const url = new URL(site.secure.origin);
  url.hostname = hostname;
  return url.origin;
};

const pinAt = ({ site }: Started) => site.secure?.pin ?? "";

const started = async () => {
  const folder = mkdtempSync(path.join(tmpdir(), "ownmcp-extension-"));
  const [built, profile] = [path.join(folder, "extension"), path.join(folder, "profile")];
  mkdirSync(profile);
  const [first, second] = await Promise.all([startSite({ https: true, csrf: { rotating: true } }), startSite({ https: true, csrf: { httpOnly: true } }), buildExtension(built)]);
  const desktop = await openDesktop(folder, profile, extensionIdOf(built));
  const chrome = await launchChrome(profile, built, [pinAt(first), pinAt(second)]);
  return {
    chrome,
    desktop,
    first: { ...first, origin: secureAt(first, "127.0.0.1") },
    second: { ...second, origin: secureAt(second, "localhost") },
    close: async () => {
      await chrome.close();
      await desktop.close();
      await Promise.all([first.close(), second.close()]);
      rmSync(folder, { recursive: true, force: true, maxRetries: 5 });
    },
  };
};

type World = Awaited<ReturnType<typeof started>>;

const withChrome = (use: (world: World) => Promise<void>) => async () => {
  const world = await started();
  try {
    expect(world.chrome.extension).toBe(extensionIdOf(world.chrome.folder));
    await use(world);
  } finally {
    await world.close();
  }
};

const connected = async ({ desktop }: World) => {
  const connection = await desktop.connection();
  connection.status("ready");
  return connection;
};

const signedIn = async ({ chrome }: World, origin: string, extra: string = "") => {
  const page = await chrome.open(`${origin}/home`);
  await page.evaluate(`fetch("/session", { method: "POST", body: JSON.stringify({ account: "a" }) }).then((response) => response.status)${extra}`);
  return page;
};

const requestsAt = async ({ site, run }: Started, operation: Parameters<Started["site"]["count"]>[0]) => (await run(site.count(operation))).requests;

const large = 50_000;

type Shown = { readonly call: (method: string, params?: Record<string, unknown>) => Promise<unknown> };

const breakPage = async ({ chrome }: World, page: Shown, url: string) => {
  await page.call("Network.enable");
  await page.call("Network.emulateNetworkConditions", { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await page.call("Page.navigate", { url });
  await until("an error page", async () => {
    const refusals = await chrome.inWorker(`chrome.tabs.query({ status: "complete" }).then((all) => Promise.all(all.filter((tab) => tab.url === ${JSON.stringify(url)}).map((tab) => chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => "none" }).then(() => "none", ({ message }) => message))))`);
    return String(refusals).includes("error page") ? true : undefined;
  });
};

const tabsAt = async ({ chrome }: World, origin: string) => (await chrome.targets()).filter(({ type, url }) => type === "page" && url.startsWith(origin));

const ownTab = async (world: World, origin: string) => {
  const [target, ...others] = await until("a tab at the site", async () => {
    const found = await tabsAt(world, origin);
    return found.length === 0 ? undefined : found;
  });
  if (target === undefined || others.length > 0) throw new Error("There is more than one tab at the site.");
  return world.chrome.pageAt(target.targetId);
};

test("shows the desktop app as away until the engine is ready, and sends nothing meanwhile", withChrome(async (world) => {
  const { chrome, first, desktop } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await until("a note about the release", () => connection.notes()[0]);
  const popup = await chrome.popup(page);
  expect(await popup.line()).toBe(`Desktop app connected. ${first.origin} is released.`);

  connection.status("unavailable");
  await until("the line of a cut engine", async () => ((await popup.line()).startsWith("Desktop app connection unavailable.") ? true : undefined));
  connection.ask(first.origin, "/api/conversations");
  connection.close();
  const next = await desktop.connection(1);
  next.ask(first.origin, "/api/conversations");
  await Bun.sleep(1_000);
  expect(next.messages.map(({ tag }) => tag)).toEqual(["status"]);
  expect((await popup.line()).startsWith("Desktop app connection unavailable.")).toBe(true);
  expect(await requestsAt(first, "conversations")).toBe(0);

  next.status("ready");
  expect(await next.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
  expect(next.notes()).toEqual([{ origin: first.origin, granted: true }]);
  expect(await requestsAt(first, "conversations")).toBe(1);
}));

test("denies an origin that nobody released, and another port of a released one", withChrome(async (world) => {
  const { chrome, first } = world;
  const elsewhere = `https://site.test:${new URL(first.origin).port}`;
  await signedIn(world, first.origin);
  await chrome.open(`${elsewhere}/home`);
  const connection = await connected(world);
  const before = await requestsAt(first, "page");
  expect(await connection.request(first.origin, "/api/conversations")).toEqual({ kind: "originDenied" });

  await chrome.release(await chrome.open("https://site.test/"), "https://site.test");
  expect(await chrome.inWorker(`chrome.permissions.contains({ origins: ["${elsewhere}/*"] })`)).toBe(true);
  expect(await connection.request(elsewhere, "/home")).toEqual({ kind: "originDenied" });
  expect(await requestsAt(first, "page")).toBe(before);
  expect(await requestsAt(first, "conversations")).toBe(0);
}));

test("ends a request whose access is taken back during the wait", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const hold = await first.run(first.site.hold("held", "before"));
  const pending = connection.request(first.origin, "/api/held");
  await first.run(hold.reached);
  await chrome.inWorker(`chrome.permissions.remove({ origins: ["${first.origin}/*"] })`);

  expect(await pending).toEqual({ kind: "failed" });
  expect(await connection.request(first.origin, "/api/held")).toEqual({ kind: "originDenied" });
  await first.run(hold.release);
  expect(await requestsAt(first, "held")).toBe(1);
  await until("a note about the lost release", () => connection.notes()[1]);
  expect(connection.notes()).toEqual([{ origin: first.origin, granted: true }, { origin: first.origin, granted: false }]);
}));

test("keeps a request to its document over a navigation, a reload and the page cache", withChrome(async (world) => {
  const { chrome, first, second } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const documentOf = async () => {
    const answer = await connection.request(first.origin, "/api/conversations", { send: false });
    if (answer.kind !== "ready") throw new Error(`The probe ended as ${answer.kind}.`);
    return answer.document;
  };

  const cached = await documentOf();
  await page.goTo(`${first.origin}/next`);
  expect(await connection.request(first.origin, "/api/conversations", { document: cached })).toEqual({ kind: "documentGone" });

  const reloaded = await documentOf();
  await page.reload();
  expect(await connection.request(first.origin, "/api/conversations", { document: reloaded })).toEqual({ kind: "documentGone" });

  const left = await documentOf();
  await page.goTo(`${second.origin}/home`);
  for (const url of ["/api/conversations", `${first.origin}/api/conversations`]) expect(await connection.request(first.origin, url, { document: left })).toEqual({ kind: "originDenied" });
  expect([await requestsAt(first, "conversations"), await requestsAt(second, "conversations")]).toEqual([0, 0]);
}));

test("opens its own tab when the only tab at the origin shows an error or a sandboxed page", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  for (const show of [
    async () => {
      await page.call("Page.navigate", { url: `${first.origin}/sandboxed` });
      await until("the sandboxed page", async () => ((await chrome.inWorker(`chrome.tabs.query({ active: true }).then(([tab]) => tab.status === "complete" && tab.url.endsWith("/sandboxed"))`)) === true ? true : undefined));
    },
    () => breakPage(world, page, `${first.origin}/next`),
  ]) {
    await show();
    expect(await connection.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
    expect(await tabsAt(world, first.origin)).toHaveLength(2);
  }
  expect(await requestsAt(first, "conversations")).toBe(2);
}));

const write = async (connection: Awaited<ReturnType<typeof connected>>, origin: string) => {
  const composed = await connection.request(origin, "/api/compose?conversation=c-1");
  if (composed.kind !== "reply") throw new Error(`The compose page ended as ${composed.kind}.`);
  const { token } = JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(composed.body))) as { readonly token: string };
  return {
    method: "POST",
    headers: { "content-type": "application/json" },
    cookieHeaders: { "x-csrf-token": { cookie: "csrf", transform: "raw" } },
    body: new TextEncoder().encode(JSON.stringify({ text: "hello", token })).toBase64(),
  } as const;
};

const sendPath = "/api/conversations/c-1/messages";

test("calls a write failed when its page is loaded again after the write reached the site", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const hold = await first.run(first.site.hold("send", "after"));
  const pending = connection.request(first.origin, sendPath, await write(connection, first.origin));
  await first.run(hold.reached);
  await page.reload();
  const outcome = await pending;
  await first.run(hold.release);

  expect(outcome).toEqual({ kind: "failed" });
  expect(departureOf(outcome)).toBe("mayHaveLeft");
  expect(await first.run(first.site.count("send"))).toMatchObject({ requests: 1, effects: 1 });
}));

test("sends the value of a rotating cookie three times and lets none of them out of the page", withChrome(async (world) => {
  const { chrome, first, second } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const values = new Set<string>();
  const keep = async () => values.add(String(await page.evaluate(`document.cookie.match(/csrf=([^;]*)/)[1]`)));
  await page.evaluate(`void document.body.insertAdjacentHTML("beforeend", '<img name="cookie" alt="">')`);
  for (let round = 0; round < 3; round += 1) {
    await page.evaluate(`void document.querySelector("img[name=cookie]")?.remove()`);
    await keep();
    await page.evaluate(`void document.body.insertAdjacentHTML("beforeend", '<img name="cookie" alt="">')`);
    expect(await page.evaluate("typeof document.cookie")).toBe("object");
    expect(await connection.request(first.origin, sendPath, await write(connection, first.origin))).toMatchObject({ kind: "reply", status: 201 });
  }
  expect(values.size).toBe(3);
  expect(await first.run(first.site.count("send"))).toMatchObject({ requests: 3, effects: 3 });
  for (const value of values) expect(connection.wire()).not.toContain(value);

  const hidden = await signedIn(world, second.origin);
  await chrome.release(hidden, second.origin);
  expect(await connection.request(second.origin, sendPath, await write(connection, second.origin))).toEqual({ kind: "cookieMissing", cookie: "csrf", header: "x-csrf-token" });
  expect(await requestsAt(second, "send")).toBe(0);
}));

test("follows no redirect and counts the unpacked bytes of a body", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);

  for (const address of ["/redirect/302", "/redirect/307"]) expect(await connection.request(first.origin, address)).toEqual({ kind: "redirected" });
  expect(await first.run(first.site.secondOriginRequests)).toBe(0);

  for (const kind of ["large", "packed"]) {
    expect(await connection.request(first.origin, `/${kind}/${large}`, { ceiling: large })).toMatchObject({ kind: "reply", body: new Uint8Array(large).fill(1).toBase64() });
    expect(await connection.request(first.origin, `/${kind}/${large + 1}`, { ceiling: large })).toEqual({ kind: "bodyTooLarge" });
  }
}));

test("opens one inactive tab for two requests at once, and none stays on another origin", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await page.goTo("about:blank").catch(() => undefined);
  const tabs = async () => (await chrome.targets()).filter(({ type }) => type === "page").length;
  const before = await tabs();

  const both = await Promise.all([connection.request(first.origin, "/api/conversations"), connection.request(first.origin, "/api/conversations")]);
  expect(both).toMatchObject([{ kind: "reply", status: 200 }, { kind: "reply", status: 200 }]);
  expect(await tabs()).toBe(before + 1);
  expect(await chrome.inWorker("chrome.tabs.query({}).then((all) => all.filter((tab) => tab.url?.startsWith('https:')).map((tab) => tab.active))")).toEqual([false]);
}));

test("closes its tab when the start page leads to another origin", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await chrome.open(`${first.origin}/home`);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await page.goTo(`${world.second.origin}/home`);
  await first.run(first.site.sendSignedOutAway);
  const before = (await chrome.targets()).filter(({ type }) => type === "page").length;

  expect(await connection.request(first.origin, "/home")).toEqual({ kind: "noDocument" });
  await until("the closed tab", async () => ((await chrome.targets()).filter(({ type }) => type === "page").length === before ? true : undefined));
  const landed = await first.run(first.site.secondOriginRequests);
  expect(await connection.request(first.origin, "/home")).toEqual({ kind: "noDocument" });
  expect(await first.run(first.site.secondOriginRequests)).toBe(landed);
}));

test("replaces its tab when Chrome discarded it or it shows an error", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await page.goTo("about:blank").catch(() => undefined);
  for (const spoil of [
    async () => void (await chrome.inWorker(`chrome.tabs.query({}).then((all) => chrome.tabs.discard(all.find((tab) => tab.url?.startsWith("${first.origin}")).id)).then(() => true)`)),
    async () => breakPage(world, await ownTab(world, first.origin), `${first.origin}/next`),
  ]) {
    expect(await connection.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
    await spoil();
    await Bun.sleep(1_000);
    expect(await connection.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
    await until("one tab at the site", async () => ((await tabsAt(world, first.origin)).length === 1 ? true : undefined));
  }
}));

test("closes its tab after the person dragged another one, which keeps Chrome from closing any", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await page.goTo("about:blank").catch(() => undefined);
  await chrome.open("about:blank");
  expect(await connection.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
  const own = await ownTab(world, first.origin);
  await breakPage(world, own, `${first.origin}/next`);
  const isOpen = async () => (await chrome.targets()).some(({ targetId }) => targetId === own.targetId);

  try {
    await until("drag during which Chrome refuses each change of a tab", async () => {
      mouse("mouseup", "1", "mousemove", "100", "20", "mousedown", "1");
      for (const x of [110, 125, 140, 160, 180]) {
        mouse("mousemove", String(x), "22");
        await Bun.sleep(60);
      }
      await Bun.sleep(300);
      return (await chrome.inWorker("chrome.tabs.query({}).then((all) => all.at(-1)).then(({ id, index }) => chrome.tabs.move(id, { index })).then(() => false, () => true)")) === true ? true : undefined;
    });
    expect((await connection.request(first.origin, "/api/conversations", { timeLimit: 15_000 })).kind).toBe("noDocument");
    await Bun.sleep(1_500);
    expect(await isOpen()).toBe(true);
  } finally {
    mouse("mouseup", "1", "mousemove", "600", "500");
  }
  await until("the closed tab", async () => ((await isOpen()) ? undefined : true));
}));

test.each([["closes its tab after its worker ended", false], ["leaves the tab to the person who was in it, after its worker ended", true]] as const)("%s", (_, isVisited) =>
  withChrome(async (world) => {
    const { chrome, desktop, first } = world;
    const page = await signedIn(world, first.origin);
    const connection = await connected(world);
    await chrome.release(page, first.origin);
    await page.goTo("about:blank").catch(() => undefined);
    expect(await connection.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
    const own = await ownTab(world, first.origin);
    await chrome.endWorker();
    await until("the end of the native port", () => (connection.isOpen() ? undefined : true));
    if (isVisited) await own.activate();
    await page.activate();
    await chrome.open("about:blank");
    await desktop.connection(1);
    if (!isVisited) return void (await until("no tab at the site", async () => ((await tabsAt(world, first.origin)).length === 0 ? true : undefined)));
    await Bun.sleep(3_000);
    expect(await tabsAt(world, first.origin)).toHaveLength(1);
  })(),
);

test("serves a request from its own tab while a question is open in the tab of the person", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await page.call("Page.enable");
  await page.evaluate(`void setTimeout(() => alert("question"), 0)`);
  await Bun.sleep(500);
  expect(await connection.request(first.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
  await page.call("Page.handleJavaScriptDialog", { accept: true });
  await Bun.sleep(1_000);
  expect(await requestsAt(first, "conversations")).toBe(1);
}));

test("ends a request in time in a frozen tab and behind an open question, and serves another site meanwhile", withChrome(async (world) => {
  const { chrome, first, second } = world;
  const [page, other] = [await signedIn(world, first.origin), await signedIn(world, second.origin)];
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  await chrome.release(other, second.origin);
  const probed = await connection.request(first.origin, "/api/conversations", { send: false });
  if (probed.kind !== "ready") throw new Error(`The probe ended as ${probed.kind}.`);

  const stuck = async (expected: ReadonlyArray<string>) => {
    const began = performance.now();
    const pending = connection.request(first.origin, "/api/conversations", { document: probed.document, timeLimit: 2_000 });
    expect(await connection.request(second.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(expected).toContain((await pending).kind);
    expect(performance.now() - began).toBeLessThan(4_000);
  };
  await page.call("Page.setWebLifecycleState", { state: "frozen" });
  await stuck(["expired", "timeout"]);
  await page.call("Page.setWebLifecycleState", { state: "active" });
  await Bun.sleep(1_000);
  expect(await requestsAt(first, "conversations")).toBe(0);

  await page.call("Page.enable");
  await page.evaluate(`void setTimeout(() => alert("question"), 0)`);
  await Bun.sleep(500);
  await stuck(["expired", "timeout"]);
  await page.call("Page.handleJavaScriptDialog", { accept: true });
  await Bun.sleep(1_000);
  expect(await requestsAt(first, "conversations")).toBe(0);
}));

test("releases nothing by a grant for all sites, and tells each release once when Chrome's switch goes off and on", withChrome(async (world) => {
  const { chrome, first, second } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);

  const settings = await chrome.open(`chrome://extensions/?id=${chrome.extension}`);
  const access = (state: string) => settings.evaluate(`chrome.developerPrivate.updateExtensionConfiguration({ extensionId: "${chrome.extension}", hostAccess: "${state}" })`, { userGesture: true });
  await access("ON_SPECIFIC_SITES");
  await until("the note of the switch", () => connection.notes()[1]);
  await access("ON_ALL_SITES");
  await until("the note of the switch back", () => connection.notes()[2]);
  await Bun.sleep(500);
  expect(connection.notes()).toEqual([true, false, true].map((granted) => ({ origin: first.origin, granted })));

  const other = await signedIn(world, second.origin);
  const popup = await chrome.popup(other);
  await chrome.accepted("https://*/*", () => popup.evaluate(`void chrome.permissions.request({ origins: ["https://*/*"] })`, { userGesture: true }));
  expect(await connection.request(second.origin, "/api/conversations")).toEqual({ kind: "originDenied" });
  expect(await requestsAt(second, "conversations")).toBe(0);
  await popup.close();

  const wide = await chrome.popup(other);
  expect(await wide.line()).toEndWith(`Chrome allows all sites, and ${second.origin} still has to be released here.`);
  await wide.press("grant");
  await wide.says(`${second.origin} is released.`);
  expect(await connection.request(second.origin, "/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
}));

test("answers with the other outcomes of the page", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const ask = (url: string, extra: Parameters<typeof connection.request>[2] = {}) => connection.request(first.origin, url, extra);

  expect(await ask("/bytes")).toMatchObject({ kind: "reply", body: Uint8Array.from({ length: 256 }, (_, byte) => byte).toBase64() });
  const sent = await requestsAt(first, "conversations");
  expect(await ask("/api/conversations", { send: false })).toMatchObject({ kind: "ready" });
  expect(await ask("/api/conversations", { headers: { host: "other.test" } })).toEqual({ kind: "headerRefused", header: "host" });
  expect(await ask("/api/conversations", { headers: { "x-lines": "one\ntwo" } })).toEqual({ kind: "headerRefused", header: "x-lines" });
  expect(await ask("/api/conversations", { cookieHeaders: { "x-csrf-token": { cookie: "absent", transform: "raw" } } })).toEqual({ kind: "cookieMissing", cookie: "absent", header: "x-csrf-token" });
  expect(await ask("/api/conversations", { notAfter: Date.now() - 1 })).toEqual({ kind: "expired" });
  expect(await ask("https://127.0.0.1/api/conversations")).toEqual({ kind: "originDenied" });
  expect(await requestsAt(first, "conversations")).toBe(sent);

  const hold = await first.run(first.site.hold("held", "before"));
  expect(await ask("/api/held", { timeLimit: 1_500 })).toEqual({ kind: "timeout" });
  await first.run(hold.release);

  await page.goTo(`${first.origin}/strict`);
  expect(await ask("/api/conversations")).toMatchObject({ kind: "reply", status: 200 });
  expect(await page.evaluate("typeof globalThis.chrome?.runtime?.connect")).toBe("undefined");
}));

test("checks the current document, the address and the time in the page itself", withChrome(async (world) => {
  const { first, second } = world;
  const page = await signedIn(world, second.origin);
  const inPage = await page.isolated();
  const ask = (asked: object) =>
    inPage(`new Promise((resolve) => {
      const listened = { addListener: () => undefined };
      globalThis.chrome = { runtime: { connect: () => ({ onDisconnect: listened, onMessage: { addListener: (take) => setTimeout(take, 0, ${JSON.stringify(asked)}) }, postMessage: resolve }) } };
      (${endpoint.toString()})("token");
    })`);
  const asked = { method: "GET", headers: {}, cookieHeaders: {}, ceiling: 100_000, send: true, deadline: Date.now() + 60_000 };

  for (const url of ["/api/conversations", `${first.origin}/api/conversations`, `${second.origin}/api/conversations`]) expect(await ask({ ...asked, origin: first.origin, url })).toEqual({ kind: "originDenied" });
  expect(await ask({ ...asked, origin: second.origin, url: `${first.origin}/api/conversations` })).toEqual({ kind: "originDenied" });
  expect(await ask({ ...asked, origin: second.origin, url: "/api/conversations", deadline: Date.now() - 1 })).toEqual({ kind: "expired" });
  expect([await requestsAt(first, "conversations"), await requestsAt(second, "conversations")]).toEqual([0, 0]);
  expect(await ask({ ...asked, origin: second.origin, url: "/api/conversations" })).toMatchObject({ kind: "reply", status: 200 });
  const hold = await second.run(second.site.hold("held", "before"));
  expect(await ask({ ...asked, origin: second.origin, url: "/api/held", deadline: Date.now() + 1_000 })).toEqual({ kind: "timeout" });
  await second.run(hold.release);
}));

test("aborts its request when the port closes, and hands over a cookie without its quotes and the cache unused", withChrome(async (world) => {
  const { second } = world;
  const page = await signedIn(world, second.origin);
  const inPage = await page.isolated();
  const watched = (asked: object, use: string) =>
    inPage(`new Promise((resolve) => {
      const site = globalThis.fetch;
      let disconnect;
      globalThis.chrome = { runtime: { connect: () => ({ onDisconnect: { addListener: (told) => (disconnect = told) }, onMessage: { addListener: (take) => setTimeout(take, 0, ${JSON.stringify(asked)}) }, postMessage: () => undefined }) } };
      const end = () => disconnect();
      globalThis.fetch = (target, init) => {
        globalThis.fetch = site;
        const pending = site(target, init);
        (${use})(pending, init, end, resolve);
        return pending;
      };
      (${endpoint.toString()})("token");
    })`);
  const asked = { origin: second.origin, method: "GET", headers: {}, cookieHeaders: {}, ceiling: 100_000, send: true, deadline: Date.now() + 60_000 };

  const hold = await second.run(second.site.hold("held", "before"));
  expect(await watched({ ...asked, url: "/api/held" }, "(pending, init, end, resolve) => { pending.catch(({ name }) => resolve(name)); setTimeout(end, 300); }")).toBe("AbortError");
  await second.run(hold.release);

  await page.evaluate(`void (document.cookie = "token-old=wrong; path=/", document.cookie = 'token="right"; path=/')`);
  const cookieHeaders = { "x-token": { cookie: "token", transform: "unquote" }, "x-raw": { cookie: "token", transform: "raw" } };
  expect(await watched({ ...asked, url: "/api/conversations", cookieHeaders }, `(pending, init, end, resolve) => resolve([init.headers.get("x-token"), init.headers.get("x-raw"), init.cache])`)).toEqual(["right", '"right"', "no-store"]);
}));

const recording = async (world: World) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const popup = await chrome.popup(page);
  await popup.press("start");
  await connection.started();
  await popup.says(`Recording ${first.origin}.`);
  const isAttached = () => chrome.inWorker(`chrome.debugger.getTargets().then((all) => Promise.all(all.filter(({ tabId }) => tabId !== undefined).map(({ tabId }) => chrome.debugger.detach({ tabId }).then(() => true, () => false)))).then((all) => all.includes(true))`);
  const addresses = () => connection.frames().flatMap(({ params }) => (typeof params["request"] === "object" ? [String((params["request"] as { readonly url: string }).url)] : []));
  return { page, connection, popup, isAttached, addresses };
};

const bodiesOf = (connection: Awaited<ReturnType<typeof connected>>) => connection.frames().flatMap(({ body }) => (body === undefined ? [] : [new TextDecoder().decode(Uint8Array.fromBase64(body))]));

test("records a tab up to the last body and sends no value of the session", withChrome(async (world) => {
  const { page, connection, popup, isAttached } = await recording(world);
  const { cookies } = await page.call("Network.getCookies");
  const session = (cookies as ReadonlyArray<{ readonly name: string; readonly value: string }>).find(({ name }) => name === "sid")?.value ?? "";
  expect(session.length).toBeGreaterThan(8);

  expect(await page.evaluate(`fetch("/echo").then((response) => response.json()).then(({ session }) => session)`)).toBe(session);
  await popup.press("stop");
  await until("a call to stop", () => connection.calls("recordStop")[0]);
  expect(connection.messages.at(-1)?.tag).toBe("recordStop");
  expect(bodiesOf(connection)).toEqual([`{"session":"[redacted]","encoded":"%2F[redacted]%2B","theme":"dark","count":1}`]);
  expect(connection.frames().map(({ method }) => method)).toEqual(expect.arrayContaining(["Network.requestWillBeSent", "Network.responseReceived", "Network.loadingFinished"]));
  expect(connection.wire()).not.toContain(session);
  expect(connection.wire()).not.toMatch(/"(?:set-)?cookie"/iu);
  expect(await isAttached()).toBe(false);
  await connection.saved();
  await popup.says("The recording is saved.");
}));

test("records nothing of another origin, reached by an address or by the page cache", withChrome(async (world) => {
  const { chrome, first, second } = world;
  const page = await signedIn(world, second.origin);
  await page.goTo(`${first.origin}/home`);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const elsewhere = [
    () => page.evaluate("void history.back()").then(() => page.loaded(`${second.origin}/home`)),
    () => page.goTo(`${second.origin}/next`),
  ];
  for (const [index, leave] of elsewhere.entries()) {
    await page.goTo(`${first.origin}/home`);
    const popup = await chrome.popup(page);
    await popup.press("start");
    await until("a further call to start", () => connection.calls("recordStart")[index]);
    await connection.started();
    await popup.says(`Recording ${first.origin}.`);
    await leave();
    await until("a further call to stop", () => connection.calls("recordStop")[index]).catch(() => undefined);
    expect(connection.calls("recordStop")).toHaveLength(index + 1);
    await page.evaluate(`fetch("/api/conversations").then(() => 1)`);
    await Bun.sleep(300);
    await connection.saved();
    await popup.close();
  }
  expect(JSON.stringify(connection.frames())).not.toContain(second.origin);
}));

test("ends the recording of a closed tab and of a site whose access is taken back", withChrome(async (world) => {
  const { chrome, first } = world;
  const { page, connection, popup, isAttached } = await recording(world);
  await chrome.inWorker(`chrome.permissions.remove({ origins: ["${first.origin}/*"] })`);
  await until("a call to stop", () => connection.calls("recordStop")[0]);
  expect(await isAttached()).toBe(false);
  await connection.saved();
  await popup.says("The recording is saved.");
  await popup.close();

  await chrome.release(page, first.origin);
  const again = await chrome.popup(page);
  await again.press("start");
  await until("a second call to start", () => connection.calls("recordStart")[1]);
  await connection.started();
  await again.says(`Recording ${first.origin}.`);
  await page.close();
  await until("a second call to stop", () => connection.calls("recordStop")[1]);
}));

test("lets go of a tab whose recording worker ended", withChrome(async (world) => {
  const { chrome, desktop } = world;
  const { page, connection, popup, isAttached } = await recording(world);
  await chrome.endWorker();
  await until("the end of the native port", () => (connection.isOpen() ? undefined : true));
  await popup.close();
  await page.reload();
  await desktop.connection(1);
  await (await chrome.popup(page)).says("The recording ended, and nothing of it was saved.");
  expect(await isAttached()).toBe(false);
}));

test("starts no recording for a page of the site", withChrome(async (world) => {
  const { chrome, first } = world;
  const page = await signedIn(world, first.origin);
  const connection = await connected(world);
  await chrome.release(page, first.origin);
  const [id] = (await chrome.inWorker(`chrome.tabs.query({}).then((all) => all.filter(({ url }) => url?.startsWith("${first.origin}")).map(({ id }) => id))`)) as ReadonlyArray<number>;
  await chrome.inWorker(`chrome.scripting.executeScript({ target: { tabId: ${id} }, args: [${id}, "${first.origin}"], func: (tab, origin) => chrome.runtime.connect({ name: "popup" }).postMessage({ command: "startRecording", tab, origin }) })`);
  await Bun.sleep(500);
  expect(connection.calls("recordStart")).toEqual([]);
  await page.evaluate(`fetch("/api/conversations").then(() => 1)`);
  expect(connection.frames()).toEqual([]);
}));
