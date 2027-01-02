import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { Duration, Effect, Exit, Option, Schema } from "effect";
import { legacyLayout } from "../profile.ts";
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

const pageAt = (browser: Generation, url: string) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url }), Schema.decodeUnknownEffect(Target));
    const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Schema.decodeUnknownEffect(Session));
    const evaluate = (expression: string) => Effect.map(Effect.flatMap(browser.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId), Schema.decodeUnknownEffect(Evaluated)), ({ result }) => result.value);
    return { evaluate, send: (method: string, params: object) => browser.call(method, params, sessionId) };
  });

const offers = (browser: Generation) =>
  Effect.map(Effect.flatMap(browser.call("Browser.getHistograms", { query: "PasswordBubble.DisplayDisposition" }), Schema.decodeUnknownEffect(Histograms)), ({ histograms }) => histograms.reduce((sum, { count }) => sum + count, 0));

const signedIn = (browser: Generation, origin: string, user: string) =>
  Effect.gen(function* () {
    const page = yield* pageAt(browser, origin);
    yield* waitFor("the sign-in form", page.evaluate(`document.querySelector("#secret") !== null`), (isThere) => isThere === true);
    for (const [field, text] of [["user", user], ["secret", ["tide", "table", user].join("-")]] as const) {
      yield* page.evaluate(`document.querySelector("#${field}").focus()`);
      for (const key of text) yield* page.send("Input.dispatchKeyEvent", { type: "char", text: key });
    }
    yield* page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
    yield* waitFor("the page behind the sign-in", page.evaluate("location.pathname"), (at) => at === "/inside");
  });

const allowed = (browser: Generation, name: string) =>
  Effect.gen(function* () {
    const page = yield* pageAt(browser, "chrome://settings/");
    yield* waitFor("the settings of Chrome", page.evaluate("typeof chrome.settingsPrivate"), (kind) => kind === "object", Duration.seconds(10));
    expect(yield* page.evaluate(`chrome.settingsPrivate.setPref(${JSON.stringify(name)}, true)`)).toBe(true);
  });

const savedPasswords = (directory: string) => {
  const store = new Database(path.join(profileOf(directory), "Login Data"), { readonly: true });
  try {
    return store.query("select origin_url from logins").all();
  } finally {
    store.close();
  }
};

test("Chrome offers to save no password after a sign-in, until somebody allows it in the settings of Chrome", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const site = yield* signInSite;
      const counts = yield* Effect.scoped(
        Effect.gen(function* () {
          const browser = yield* started(directory);
          yield* signedIn(browser, site.url.origin, "ada");
          yield* Effect.sleep(Duration.seconds(2));
          const before = yield* offers(browser);
          yield* allowed(browser, "credentials_enable_service");
          yield* signedIn(browser, site.url.origin, "ben");
          return { before, after: yield* waitFor("the offer of Chrome", offers(browser), (count) => count > 0, Duration.seconds(10)) };
        }),
      );
      return { ...counts, saved: savedPasswords(directory) };
    }),
  );
  expect(seen).toEqual({ before: 0, after: 1, saved: [] });
}, 90_000);

const german = `<html lang="de"><p>${"Die Katze sitzt am Fenster und sieht den Regen an. Am Abend bringt der Nachbar frisches Brot. ".repeat(12)}`;

const Decisions = Schema.Struct({ histograms: Schema.Array(Schema.Struct({ buckets: Schema.Array(Schema.Struct({ low: Schema.Number })) })) });

const decisions = (browser: Generation) =>
  Effect.map(Effect.flatMap(browser.call("Browser.getHistograms", { query: "Translate.PageLoad.TriggerDecision" }), Schema.decodeUnknownEffect(Decisions)), ({ histograms }) => histograms.flatMap(({ buckets }) => buckets.map(({ low }) => low)));

const isOnline = Object.values(networkInterfaces()).some((addresses) => addresses?.some(({ internal }) => !internal) === true);

test.skipIf(!isOnline)("Chrome never offers to translate a page, until somebody allows it in the settings of Chrome", async () => {
  const neverOffered = 7;
  const offered = 13;
  const seen = await run(
    Effect.gen(function* () {
      const site = yield* Effect.acquireRelease(Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => html(german) })), (serving) => Effect.promise(() => serving.stop(true)));
      const browser = yield* started(yield* data);
      const visit = Effect.gen(function* () {
        const page = yield* pageAt(browser, site.url.href);
        yield* waitFor("the language of the page", browser.call("Browser.getHistograms", { query: "Translate.LanguageDeterminedDuration" }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Histograms))), ({ histograms }) => histograms.length > 0, Duration.seconds(10));
        yield* Effect.sleep(Duration.seconds(1));
        yield* page.send("Page.navigate", { url: "about:blank" });
      });
      yield* visit;
      const before = yield* waitFor("the first decision of Chrome", decisions(browser), (found) => found.length > 0, Duration.seconds(10));
      yield* allowed(browser, "translate.enabled");
      yield* visit;
      return { before, after: yield* waitFor("the second decision of Chrome", decisions(browser), (found) => found.length > before.length, Duration.seconds(10)) };
    }),
  );
  expect(seen).toEqual({ before: [neverOffered], after: [neverOffered, offered] });
}, 90_000);

const Cookies = Schema.Struct({ cookies: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.String })) });

const cookieKept = (change: (file: string) => void) =>
  run(
    Effect.gen(function* () {
      const directory = yield* data;
      const cookie = { name: "session", value: "kept", url: "https://site.example/", secure: true, httpOnly: true, expires: Math.floor(Date.now() / 1_000) + 86_400 };
      yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => browser.call("Storage.setCookies", { cookies: [cookie] })));
      change(settingsFile(directory));
      const { cookies } = yield* Effect.scoped(Effect.flatMap(started(directory), (browser) => Effect.flatMap(browser.call("Storage.getCookies", {}), Schema.decodeUnknownEffect(Cookies))));
      return { cookies, settings: JSON.parse(readFileSync(settingsFile(directory), "utf8")) };
    }),
  );

test("a profile from before keeps its sign-in and its other settings", async () => {
  const { cookies, settings } = await cookieKept((file) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), credentials_enable_service: true, intl: { accept_languages: "de" } })));
  expect({ cookies, offers: settings.credentials_enable_service, languages: settings.intl.accept_languages }).toEqual({ cookies: [{ name: "session", value: "kept" }], offers: false, languages: "de" });
}, 90_000);

test("a profile whose settings are damaged keeps its sign-in", async () => {
  const { cookies, settings } = await cookieKept((file) => writeFileSync(file, "{ \"net\": "));
  expect({ cookies, offers: settings.credentials_enable_service }).toEqual({ cookies: [{ name: "session", value: "kept" }], offers: false });
}, 90_000);

const isFolder = (file: string) => statSync(file).isDirectory();

const afterStart = (place: (file: string) => void, look: (file: string) => unknown = isFolder) =>
  run(
    Effect.gen(function* () {
      const directory = yield* data;
      const file = settingsFile(directory);
      mkdirSync(path.dirname(file), { recursive: true });
      place(file);
      const exit = yield* Effect.exit(Effect.scoped(Effect.asVoid(started(directory))));
      const label = Exit.isSuccess(exit) ? "started" : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => "defect");
      return { label, left: look(file), kept: existsSync(`${file}.bad`) ? readFileSync(`${file}.bad`, "utf8") : undefined };
    }),
  );

test("a profile that holds a folder in place of its settings keeps it, and its start fails by name", async () => {
  expect(await afterStart((file) => mkdirSync(file))).toEqual({ label: "SetupFailed", left: true, kept: undefined });
}, 60_000);

test.skipIf(process.platform === "win32")("a profile whose settings nobody may read keeps them, and its start fails by name", async () => {
  const place = (file: string) => writeFileSync(file, JSON.stringify({ intl: { accept_languages: "de" } }), { mode: 0o000 });
  const look = (file: string) => {
    chmodSync(file, 0o600);
    return JSON.parse(readFileSync(file, "utf8"));
  };
  expect(await afterStart(place, look)).toEqual({ label: "SetupFailed", left: { intl: { accept_languages: "de" } }, kept: undefined });
}, 60_000);

test("a profile whose settings are damaged starts with new ones, and keeps the damaged file in place of an older one", async () => {
  const place = (file: string) => {
    writeFileSync(`${file}.bad`, "older");
    writeFileSync(file, "{ \"net\": ");
  };
  expect(await afterStart(place)).toEqual({ label: "started", left: false, kept: "{ \"net\": " });
}, 60_000);
