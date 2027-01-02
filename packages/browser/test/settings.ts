import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, Option, PubSub, Schema } from "effect";
import { legacyLayout } from "../profile.ts";
import { ownSettings, type Settings } from "../settings.ts";
import type { Generation } from "../supervisor.ts";
import { data, run, started, waitFor } from "./chrome.ts";

const profileOf = (directory: string) => path.join(legacyLayout(directory).profile, "Default");

const settingsFile = (directory: string) => path.join(profileOf(directory), "Preferences");

const html = (body: string) => new Response(`<!doctype html><title>page</title>${body}`, { headers: { "content-type": "text/html" } });

const form = `<form method="post" action="/enter"><input id="user" name="user" autocomplete="username"><input id="secret" name="secret" type="password" autocomplete="current-password"><button>Sign in</button></form>`;

const signInSite = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/enter") return new Response(null, { status: 303, headers: { location: "/inside" } });
        return html(pathname === "/inside" ? "<h1>Inside</h1>" : form);
      },
    }),
  ),
  (site) => Effect.promise(() => site.stop(true)),
);

const Target = Schema.Struct({ targetId: Schema.String });
const Session = Schema.Struct({ sessionId: Schema.String });
const Evaluated = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });
const Histograms = Schema.Struct({ histograms: Schema.Array(Schema.Struct({ count: Schema.Number })) });

const pageAt = (browser: Generation, url: string, place: { readonly newWindow?: true } = {}) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url, ...place }), Schema.decodeUnknownEffect(Target));
    const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Session));
    const evaluate = (expression: string) => Effect.map(Effect.flatMap(browser.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId), Schema.decodeUnknownEffect(Evaluated)), ({ result }) => result.value);
    const shows = (expression: string) => Effect.catchTag(evaluate(expression), "Refused", () => Effect.succeed(undefined));
    return { evaluate, shows, send: (method: string, params: object) => browser.call(method, params, sessionId) };
  });

const offers = (browser: Generation) =>
  Effect.map(Effect.flatMap(browser.call("Browser.getHistograms", { query: "PasswordBubble.DisplayDisposition" }), Schema.decodeUnknownEffect(Histograms)), ({ histograms }) => histograms.reduce((sum, { count }) => sum + count, 0));

const signedIn = (browser: Generation, origin: string, user: string) =>
  Effect.gen(function* () {
    const page = yield* pageAt(browser, origin);
    yield* waitFor("the sign-in form", page.shows(`document.querySelector("#secret") !== null`), (isThere) => isThere === true);
    yield* page.send("Page.bringToFront", {});
    yield* page.evaluate("new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)))");
    for (const [field, text] of [["user", user], ["secret", ["tide", "table", user].join("-")]] as const) {
      yield* page.evaluate(`document.querySelector("#${field}").focus()`);
      for (const key of text) yield* page.send("Input.dispatchKeyEvent", { type: "char", text: key });
    }
    yield* page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
    yield* waitFor("the page behind the sign-in", page.shows("location.pathname"), (at) => at === "/inside");
  });

const usual: Settings = {};

const offersAfterSignIn = (settings?: Settings) =>
  run(
    Effect.gen(function* () {
      const browser = yield* started(yield* data, undefined, settings);
      const site = yield* signInSite;
      yield* signedIn(browser, site.url.origin, "ada");
      if (settings === undefined) yield* Effect.sleep(Duration.seconds(2));
      return yield* settings === undefined ? offers(browser) : waitFor("the offer of Chrome", offers(browser), (count) => count > 0, Duration.seconds(10));
    }),
  );

test("Chrome offers to save no password after a sign-in, and does so with its usual settings", async () => {
  expect([await offersAfterSignIn(), await offersAfterSignIn(usual)]).toEqual([0, 1]);
}, 90_000);

const shop = "https://shop.example";

const kinds = {
  password: [form, "user", 2],
  card: [`<form><input id="name" autocomplete="cc-name"><input id="number" autocomplete="cc-number"><input autocomplete="cc-exp"><input autocomplete="cc-csc"></form>`, "number", 1],
  address: [`<form><input id="name" autocomplete="name"><input autocomplete="street-address"><input autocomplete="postal-code"><input autocomplete="address-level2"></form>`, "name", 1],
  entry: [`<form action="/enter"><input id="favourite" name="favourite"><button>Go</button></form>`, "favourite", 2],
} as const;

type Kind = keyof typeof kinds;

const pageOf = (address: string) => Object.entries(kinds).find(([kind]) => new URL(address).pathname === `/${kind}`)?.[1][0] ?? "<h1>Inside</h1>";

const Paused = Schema.decodeUnknownOption(Schema.Struct({ requestId: Schema.String, request: Schema.Struct({ url: Schema.String }) }));

const shopPage = (browser: Generation, kind: Kind) =>
  Effect.gen(function* () {
    const page = yield* Effect.acquireRelease(pageAt(browser, "about:blank", { newWindow: true }), ({ send }) => Effect.ignore(send("Page.close", {})));
    const events = yield* browser.events;
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.flatMap(PubSub.take(events), ({ method, params }) =>
          Option.match(method === "Fetch.requestPaused" ? Paused(params) : Option.none(), {
            onNone: () => Effect.void,
            onSome: ({ requestId, request }) => Effect.ignore(page.send("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: Buffer.from(`<!doctype html><title>page</title>${pageOf(request.url)}`).toString("base64") })),
          }),
        ),
      ),
    );
    yield* page.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    yield* page.send("Page.navigate", { url: `${shop}/${kind}` });
    yield* waitFor("the page of the shop", page.shows("document.querySelector('input') !== null"), (isThere) => isThere === true);
    return page;
  });

const pointsAt = (page: Effect.Success<ReturnType<typeof pageAt>>, kind: Kind) =>
  Effect.gen(function* () {
    yield* page.send("Page.bringToFront", {});
    const [x, y] = Schema.decodeUnknownSync(Schema.Tuple([Schema.Number, Schema.Number]))(yield* page.evaluate(`(() => { const { x, y, width, height } = document.querySelector("#${kinds[kind][1]}").getBoundingClientRect(); return [x + width / 2, y + height / 2]; })()`));
    for (const type of ["mousePressed", "mouseReleased"]) yield* page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  });

const values = `[...document.querySelectorAll("input")].map(({ value }) => value).filter((value) => value !== "")`;

const offeredIn = (browser: Generation, kind: Kind, tries: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const page = yield* shopPage(browser, kind);
      const presses = (key: string, code: number) => Effect.forEach(["rawKeyDown", "keyUp"], (type) => page.send("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code }), { discard: true });
      let filled: unknown = [];
      for (let attempt = 0; attempt < tries && Array.isArray(filled) && filled.length === 0; attempt += 1) {
        yield* pointsAt(page, kind);
        yield* Effect.sleep(Duration.millis(800));
        for (let down = 0; down < kinds[kind][2]; down += 1) yield* Effect.andThen(presses("ArrowDown", 40), Effect.sleep(Duration.millis(800)));
        yield* Effect.andThen(presses("Enter", 13), Effect.sleep(Duration.millis(500)));
        filled = yield* page.evaluate(values);
      }
      return filled;
    }),
  );

const allOffered = (browser: Generation, tries: number) => Effect.map(Effect.forEach(Object.keys(kinds) as ReadonlyArray<Kind>, (kind) => Effect.map(offeredIn(browser, kind, tries), (filled) => [kind, filled] as const)), (found) => Object.fromEntries(found));

const secret = ["tide", "table"].join("-");

const number = "4242".repeat(4);

const saves = (browser: Generation) =>
  Effect.gen(function* () {
    const settings = yield* pageAt(browser, "chrome://settings/");
    const passwords = yield* pageAt(browser, "chrome://password-manager/passwords");
    yield* waitFor("the settings of Chrome", settings.evaluate("typeof chrome.autofillPrivate"), (kind) => kind === "object", Duration.seconds(10));
    yield* waitFor("the passwords of Chrome", passwords.evaluate("typeof chrome.passwordsPrivate"), (kind) => kind === "object", Duration.seconds(10));
    yield* settings.evaluate(`chrome.autofillPrivate.saveCreditCard({ guid: "", name: "Ada Example", cardNumber: "${number}", expirationMonth: "04", expirationYear: "2099", nickname: "" })`);
    yield* settings.evaluate(`chrome.autofillPrivate.saveAddress({ guid: "", languageCode: "en", fields: [["NAME_FULL", "Ada Example"], ["ADDRESS_HOME_STREET_ADDRESS", "1 Harbor Lane"], ["ADDRESS_HOME_ZIP", "10115"], ["ADDRESS_HOME_CITY", "Berlin"], ["ADDRESS_HOME_COUNTRY", "DE"]].map(([type, value]) => ({ type, value })) })`);
    yield* passwords.evaluate(`chrome.passwordsPrivate.addPassword({ url: "${shop}/password", username: "ada", password: "${secret}", note: "", useAccountStore: false })`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const page = yield* shopPage(browser, "entry");
        yield* pointsAt(page, "entry");
        for (const text of "lantern") yield* page.send("Input.dispatchKeyEvent", { type: "char", text });
        yield* page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
        yield* waitFor("the page after the form", page.shows("location.pathname"), (at) => at === "/enter");
        yield* Effect.sleep(Duration.seconds(1));
      }),
    );
  });

const savedIn = (directory: string) =>
  Object.fromEntries(
    ([["password", "Login Data", "logins"], ["card", "Web Data", "credit_cards"], ["address", "Web Data", "addresses"], ["entry", "Web Data", "autofill"]] as const).map(([kind, file, table]) => {
      const store = new Database(path.join(profileOf(directory), file), { readonly: true });
      try {
        return [kind, store.query(`select * from ${table}`).all().length];
      } finally {
        store.close();
      }
    }),
  );

test("Chrome fills in no password, card, address or form entry that the profile holds, and keeps them", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const before = yield* Effect.scoped(Effect.flatMap(started(directory, undefined, usual), (browser) => Effect.andThen(saves(browser), allOffered(browser, 5))));
      const after = yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => allOffered(browser, 2)));
      return { before, after, saved: savedIn(directory) };
    }),
  );
  expect(seen).toEqual({
    before: { password: ["ada", secret], card: expect.arrayContaining(["Ada Example", number]), address: ["Ada Example", "1 Harbor Lane", "10115", "Berlin"], entry: ["lantern"] },
    after: { password: [], card: [], address: [], entry: [] },
    saved: { password: 1, card: 1, address: 1, entry: 1 },
  });
}, 120_000);

const Cookies = Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) });

test("a profile from before keeps its sign-in and its other settings", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const file = settingsFile(directory);
      const cookie = { name: "session", value: "kept", url: "https://site.example/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1_000) + 86_400 };
      yield* Effect.scoped(Effect.flatMap(started(directory, undefined, usual), (browser) => browser.call("Storage.setCookies", { cookies: [cookie] })));
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), autofill: { profile_enabled: true }, intl: { accept_languages: "de" } }));
      const { cookies } = yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => Effect.flatMap(browser.call("Storage.getCookies", {}), Schema.decodeUnknownEffect(Cookies))));
      return { cookies, settings: JSON.parse(readFileSync(file, "utf8")) };
    }),
  );
  expect(seen.cookies).toEqual([{ name: "session", value: "kept" }]);
  expect(seen.settings).toMatchObject({ ...ownSettings, intl: { accept_languages: "de" } });
}, 90_000);

test.skipIf(process.platform === "win32")("a profile whose settings nobody may read keeps them, and starts no Chrome", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const file = settingsFile(directory);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, "{\"intl\":{}}", { mode: 0o000 });
      const failed = yield* Effect.flip(Effect.scoped(Effect.asVoid(started(directory))));
      chmodSync(file, 0o600);
      return { failed: failed._tag, text: readFileSync(file, "utf8") };
    }),
  );
  expect(seen).toEqual({ failed: "SetupFailed", text: "{\"intl\":{}}" });
}, 60_000);
