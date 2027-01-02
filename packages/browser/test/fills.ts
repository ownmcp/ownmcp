import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect, PubSub, Schema, type Scope } from "effect";
import { legacyLayout } from "../profile.ts";
import type { Generation } from "../supervisor.ts";
import { data, run, started } from "./chrome.ts";

const kinds = {
  card: `<form><input name="c1" autocomplete="cc-name"><input name="c2" autocomplete="cc-number"><input name="c3" autocomplete="cc-exp"><input name="c4" autocomplete="cc-csc"><button>Pay</button></form>`,
  password: `<form method="post" action="/done"><input name="user" autocomplete="username"><input name="secret" type="password" autocomplete="current-password"><button>Sign in</button></form>`,
  address: `<form><input name="a1" autocomplete="name"><input name="a2" autocomplete="street-address"><input name="a3" autocomplete="postal-code"><input name="a4" autocomplete="address-level2"><input name="a5" autocomplete="email"><input name="a6" autocomplete="tel"><button>Save</button></form>`,
  entry: `<form action="/done"><input name="favourite" type="text"><button>Go</button></form>`,
} as const;

const ways = `<form><input name="list" list="offers"><datalist id="offers"><option value="harbor"></datalist><input name="text"><input name="search" type="search" value="lantern"><input name="number" type="number" value="4"><input name="date" type="date"><input name="time" type="time"><textarea name="area"></textarea><input name="tel" type="tel"></form>`;

const page = (body: string, isClosed: boolean) => `<!doctype html><title>page</title><p id="words" style="margin:0">meadow</p><x-box id="box" style="display:block"></x-box><script>
  window.seen = [];
  const host = document.querySelector("#box");
  const root = ${isClosed} ? host.attachShadow({ mode: "closed" }) : host;
  root.innerHTML = ${JSON.stringify(`<style>input,textarea{display:block;width:300px;height:22px;margin:4px;box-sizing:border-box}</style>${body}`)};
  window.field = (name) => root.querySelector("[name=" + name + "]");
  window.values = () => Object.fromEntries([...root.querySelectorAll("input,textarea")].filter(({ value }) => value !== "").map(({ name, value }) => [name, value]));
  for (const kind of ["beforeinput", "input", "change", "paste"]) addEventListener(kind, (event) => { if (event.isTrusted) window.seen.push([kind, event.constructor.name, event.inputType ?? "", event.composedPath()[0].tagName].join(" ")); }, true);
</script>`;

const origin = "https://shop.example";

const answer = (address: string) => {
  const [, kind = "", way = ""] = new URL(address).pathname.split("/");
  const body = kind === "ways" ? ways : Object.entries(kinds).find(([name]) => name === kind)?.[1];
  return body === undefined ? "<!doctype html><title>done</title>done" : page(body, way === "closed");
};

const Target = Schema.decodeUnknownEffect(Schema.Struct({ targetId: Schema.String }));
const Session = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));
const Evaluated = Schema.decodeUnknownEffect(Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }), exceptionDetails: Schema.optionalKey(Schema.Unknown) }));
const Histograms = Schema.decodeUnknownEffect(Schema.Struct({ histograms: Schema.Array(Schema.Struct({ name: Schema.String, count: Schema.Number })) }));

const pause = (ms: number) => Effect.sleep(Duration.millis(ms));

const at = (browser: Generation, url: string) =>
  Effect.gen(function* () {
    const { targetId } = yield* Effect.flatMap(browser.call("Target.createTarget", { url: url.startsWith("chrome:") ? url : "about:blank", newWindow: true }), Target);
    const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId, flatten: true }), Session);
    const send = (method: string, params: object = {}) => browser.call(method, params, sessionId);
    const evaluate = (expression: string) =>
      Effect.map(Effect.flatMap(send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true }), Evaluated), ({ result, exceptionDetails }) => (exceptionDetails === undefined ? result.value : `failed: ${JSON.stringify(exceptionDetails).slice(0, 400)}`));
    if (!url.startsWith("chrome:")) {
      const events = yield* browser.events;
      yield* Effect.forkScoped(
        Effect.forever(
          Effect.flatMap(PubSub.take(events), (event) => {
            if (event.sessionId !== sessionId || event.method !== "Fetch.requestPaused") return Effect.void;
            const held = event.params as { readonly requestId?: string; readonly id?: string; readonly request?: { readonly url: string }; readonly address?: string };
            const address = held.request?.url ?? held.address ?? url;
            return Effect.ignore(send("Fetch.fulfillRequest", { requestId: held.requestId ?? held.id, responseCode: 200, responseHeaders: [{ name: "content-type", value: "text/html" }], body: Buffer.from(answer(address)).toString("base64") }));
          }),
        ),
      );
      yield* send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
      yield* send("Page.navigate", { url });
    }
    yield* pause(900);
    yield* send("Page.bringToFront");
    const key = (name: string, code: number, more: object = {}) => Effect.andThen(send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: name, code: name, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, ...more }), send("Input.dispatchKeyEvent", { type: "keyUp", key: name, code: name, windowsVirtualKeyCode: code }));
    const press = (x: number, y: number) => Effect.forEach(["mousePressed", "mouseReleased"], (type) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }), { discard: true });
    const click = (name: string) =>
      Effect.gen(function* () {
        const place = yield* evaluate(`(() => { const { x, y, width, height } = field(${JSON.stringify(name)}).getBoundingClientRect(); return [x + 20, y + height / 2, x + width - 12]; })()`);
        const [x, y] = place as [number, number, number];
        yield* press(x, y);
        return place as [number, number, number];
      });
    const types = (text: string) => Effect.forEach(text, (one) => send("Input.dispatchKeyEvent", { type: "char", text: one }), { discard: true });
    return { send, evaluate, key, press, click, types, close: browser.call("Target.closeTarget", { targetId }) };
  });

const saved = {
  card: `new Promise((done) => { chrome.autofillPrivate.saveCreditCard({ guid: "", name: "Ada Example", cardNumber: "4242424242424242", expirationMonth: "04", expirationYear: "2031", nickname: "", cvc: "739" }); setTimeout(() => chrome.autofillPrivate.getCreditCardList().then((all) => done(all.length)), 800); })`,
  address: `new Promise((done) => { chrome.autofillPrivate.saveAddress({ guid: "", languageCode: "en", fields: [["NAME_FULL", "Ada Example"], ["ADDRESS_HOME_STREET_ADDRESS", "1 Harbor Lane"], ["ADDRESS_HOME_ZIP", "10115"], ["ADDRESS_HOME_CITY", "Berlin"], ["ADDRESS_HOME_COUNTRY", "DE"], ["EMAIL_ADDRESS", "ada@shop.example"], ["PHONE_HOME_WHOLE_NUMBER", "+49 30 901820"]].map(([type, value]) => ({ type, value })) }); setTimeout(() => chrome.autofillPrivate.getAddressList().then((all) => done(all.length)), 800); })`,
  password: (origin: string) => `chrome.passwordsPrivate.addPassword({ url: ${JSON.stringify(`${origin}/password/open`)}, username: "ada", password: ["tide", "table"].join("-"), note: "", useAccountStore: false }).then(() => 1, (error) => String(error))`,
} as const;

const counted = (directory: string) => {
  const profile = path.join(legacyLayout(directory).profile, "Default");
  const count = (file: string, table: string) => {
    try {
      const store = new Database(path.join(profile, file), { readonly: true });
      try {
        return Number(Object.values(store.query(`select count(*) from ${table}`).get() as object)[0]);
      } finally {
        store.close();
      }
    } catch (cause) {
      return String(cause);
    }
  };
  return { card: count("Web Data", "credit_cards"), address: count("Web Data", "addresses"), entry: count("Web Data", "autofill"), password: count("Login Data", "logins") };
};

const asked = (browser: Generation) =>
  Effect.map(Effect.flatMap(browser.call("Browser.getHistograms", { query: "" }), Histograms), ({ histograms }) => Object.fromEntries(histograms.filter(({ name }) => /^(?:Autofill\.(?:SuggestionsCount|Popup)|PasswordManager\.(?:PasswordDropdownShown|FillSuggestionsIncludeAndroidAppCredentials|FirstWaitForUsernameReason)|Autocomplete\.Events|Autofill\.UserHappiness|PasswordManager\.PopupOpened)/u.test(name)).map(({ name, count }) => [name, count])));

const filledIn = (browser: Generation, origin: string, kind: keyof typeof kinds, way: "open" | "closed") =>
  Effect.gen(function* () {
    const tab = yield* at(browser, `${origin}/${kind}/${way}`);
    const first = { card: "c2", password: "user", address: "a1", entry: "favourite" }[kind];
    yield* tab.click(first);
    yield* pause(900);
    if (kind === "entry") yield* tab.key("ArrowDown", 40);
    yield* pause(900);
    yield* tab.key("ArrowDown", 40);
    yield* pause(700);
    yield* tab.key("Enter", 13);
    yield* pause(900);
    const found = { values: yield* tab.evaluate("values()"), seen: yield* tab.evaluate("[...new Set(seen)]") };
    yield* tab.close;
    return found;
  });

const allFilled = (browser: Generation, origin: string) =>
  Effect.gen(function* () {
    const found: Record<string, unknown> = {};
    for (const kind of ["card", "password", "address", "entry"] as const) for (const way of ["open", "closed"] as const) found[`${kind} ${way}`] = yield* filledIn(browser, origin, kind, way);
    return { found, shown: yield* asked(browser) };
  });

const settings = {
  saving: { credentials_enable_service: false, credentials_enable_autosignin: false, autofill: { profile_enabled: false, credit_card_enabled: false } },
  listed: { credentials_enable_service: false, credentials_enable_autosignin: false, autofill: { profile_enabled: false, credit_card_enabled: false }, password_manager: { password_manager_blocklist: ["*"] } },
} as const;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const joined = (present: Record<string, unknown>, wanted: object): Record<string, unknown> => ({ ...present, ...Object.fromEntries(Object.entries(wanted).map(([name, value]) => [name, isObject(value) ? joined(isObject(present[name]) ? present[name] : {}, value) : value])) });

const fileOf = (directory: string) => path.join(legacyLayout(directory).profile, "Default", "Preferences");

const sets = (directory: string, wanted: object) => {
  mkdirSync(path.dirname(fileOf(directory)), { recursive: true });
  writeFileSync(fileOf(directory), JSON.stringify(joined(JSON.parse(readFileSync(fileOf(directory), "utf8")), wanted)));
};

const kept = (directory: string) => {
  const held = JSON.parse(readFileSync(fileOf(directory), "utf8"));
  return { service: held.credentials_enable_service, profile: held.autofill?.profile_enabled, card: held.autofill?.credit_card_enabled, list: held.password_manager?.password_manager_blocklist };
};

const tells = (name: string, found: unknown) => Effect.sync(() => console.log(`== ${process.platform} ${name}\n${JSON.stringify(found, null, 1)}`));

test("fills", async () => {
  await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const open = <A, E>(work: (browser: Generation) => Effect.Effect<A, E, Scope.Scope>) => Effect.scoped(Effect.flatMap(started(directory), work));
      yield* open((browser) =>
        Effect.gen(function* () {
          const tab = yield* at(browser, "chrome://settings/");
          const keeper = yield* at(browser, "chrome://password-manager/passwords");
          yield* pause(1500);
          for (const [name, where, expression] of [["card", tab, saved.card], ["address", tab, saved.address], ["password", keeper, saved.password(origin)]] as const) yield* tells(`saved ${name}`, yield* where.evaluate(expression));
          for (const text of ["harbor lantern", "harbor lantern"]) {
            const form = yield* at(browser, `${origin}/entry/open`);
            yield* form.click("favourite");
            yield* form.types(text);
            yield* form.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
            yield* pause(900);
          }
          yield* pause(1500);
        }),
      );
      yield* tells("stored", counted(directory));
      yield* tells("on", yield* open((browser) => allFilled(browser, origin)));
      sets(directory, settings.saving);
      yield* tells("saving off", yield* open((browser) => allFilled(browser, origin)));
      sets(directory, settings.listed);
      yield* tells("listed", yield* open((browser) => allFilled(browser, origin)));
      yield* tells("listed again", yield* open((browser) => allFilled(browser, origin)));
      yield* tells("stored at the end", [counted(directory), kept(directory)]);
    }),
  );
  expect(true).toBe(true);
}, 300_000);

const undoKey = process.platform === "darwin" ? { modifiers: 4, commands: ["undo"] } : { modifiers: 2, commands: ["undo"] };

test("ways", async () => {
  await run(
    Effect.gen(function* () {
      const directory = yield* data;
      const browser = yield* started(directory);
      const way = (name: string, field: string, acts: (tab: Effect.Success<ReturnType<typeof at>>, place: [number, number, number]) => Effect.Effect<unknown, unknown>) =>
        Effect.gen(function* () {
          const tab = yield* at(browser, `${origin}/ways/closed`);
          const place = yield* tab.click(field);
          yield* pause(300);
          const failed = yield* Effect.match(acts(tab, place), { onFailure: (cause) => JSON.stringify(cause), onSuccess: () => undefined });
          yield* pause(500);
          yield* tells(name, { failed, value: yield* tab.evaluate(`field("${field}").value`), seen: yield* tab.evaluate("seen") });
          yield* tab.close;
        });
      yield* way("datalist", "list", (tab) => Effect.gen(function* () {
        yield* tab.key("ArrowDown", 40);
        yield* pause(900);
        yield* tab.key("ArrowDown", 40);
        yield* pause(700);
        yield* tab.key("Enter", 13);
      }));
      yield* way("type", "text", (tab) => tab.types("ab"));
      yield* way("undo", "text", (tab) => Effect.gen(function* () {
        yield* tab.types("ab");
        yield* tab.evaluate("seen.push('undo')");
        yield* tab.key("z", 90, undoKey);
        yield* tab.evaluate("seen.push('redo')");
        yield* tab.key("z", 90, { ...undoKey, commands: ["redo"] });
        yield* tab.evaluate("seen.push('cut')");
        yield* tab.key("a", 65, { ...undoKey, commands: ["selectAll"] });
        yield* tab.key("x", 88, { ...undoKey, commands: ["cut"] });
        yield* tab.evaluate("seen.push('paste')");
        yield* tab.key("v", 86, { ...undoKey, commands: ["paste"] });
        yield* tab.evaluate("seen.push('delete')");
        yield* tab.key("Backspace", 8, { commands: ["deleteBackward"] });
      }));
      yield* way("drop", "text", (tab, [x, y]) => Effect.gen(function* () {
        const drop = { items: [{ mimeType: "text/plain", data: "meadow" }], dragOperationsMask: 1 };
        for (const type of ["dragEnter", "dragOver", "drop"]) yield* tab.send("Input.dispatchDragEvent", { type, x, y, data: drop });
      }));
      yield* way("drag by mouse", "text", (tab, [x, y]) => Effect.gen(function* () {
        yield* tab.evaluate(`getSelection().selectAllChildren(document.querySelector("#words"))`);
        yield* tab.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 20, y: 10, button: "left", buttons: 1, clickCount: 1 });
        for (const step of [0.2, 0.5, 0.8, 1]) yield* Effect.andThen(tab.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 20 + (x - 20) * step, y: 10 + (y - 10) * step, button: "left", buttons: 1 }), pause(80));
        yield* tab.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
      }));
      yield* way("composition", "text", (tab) => Effect.andThen(tab.send("Input.imeSetComposition", { text: "ka", selectionStart: 2, selectionEnd: 2 }), tab.send("Input.insertText", { text: "か" })));
      yield* way("search cleared", "search", (tab, [, y, right]) => tab.press(right, y));
      yield* way("search escape", "search", (tab) => tab.key("Escape", 27));
      yield* way("number step", "number", (tab) => tab.key("ArrowUp", 38));
      yield* way("date typed", "date", (tab) => tab.types("12122020"));
      yield* way("time typed", "time", (tab) => tab.types("1212"));
      yield* way("area typed", "area", (tab) => tab.types("ab"));
      yield* way("insert command", "text", (tab) => tab.evaluate(`document.execCommand("insertText", false, "ab")`));
      yield* way("value by the page", "text", (tab) => tab.evaluate(`field("text").setRangeText("ab")`));
    }),
  );
}, 200_000);
