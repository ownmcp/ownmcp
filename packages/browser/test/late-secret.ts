import { describe, expect, test } from "bun:test";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import { Duration, Effect, Option, Schema } from "effect";
import type { Masking, StoredEntry } from "../authoring/recorder.ts";
import type { Tab } from "../authoring/runner.ts";
import { seated, told } from "./author.ts";
import { data, opened, run, started } from "./chrome.ts";
import { written } from "./feed.ts";

const secrets = { cookie: written("hunter", "pass"), password: written("Tr0ub4dor", '&3/ü=x+"y'), words: written("correct-horse", "-battery"), code: written("493", "817"), bearer: written("quartz", "vowsphinx"), csrf: written("ajax:4410298", "837716655021") };

const person = { password: written("Winter", "garten42"), code: written("604", "127"), word: "harbor" };

const payer = { card: written("4242 4242 42", "42 4242"), check: "739", word: "harbor" };

const readings = (value: string) => [value, encodeURIComponent(value), encodeURIComponent(encodeURIComponent(value)), JSON.stringify(value).slice(1, -1), value.replaceAll("&", "&amp;"), Buffer.from(value).toString("base64").replace(/=+$/u, "")];

const heldIn = (text: string) => Object.entries(secrets).flatMap(([name, value]) => (readings(value).some((form) => text.toLowerCase().includes(form.toLowerCase())) ? [name] : []));

const script = `const secrets = ${JSON.stringify(secrets)};
const ask = (path, headers = {}) => fetch(path, { headers }).then((reply) => reply.text());
const go = () => ask("/words?pin=" + secrets.code + "&password=" + encodeURIComponent(secrets.password), { authorization: "Bearer " + secrets.bearer, "csrf-token": secrets.csrf })
  .then(() => ask("/spoken"))
  .then((text) => {
    const box = document.createElement("p");
    box.textContent = text;
    document.querySelector("main").append(box);
    document.title = secrets.words;
    return ask("/nowhere/" + encodeURIComponent(secrets.words) + "?again=" + secrets.bearer, { "x-note": secrets.code + " " + secrets.csrf });
  });`;

const six = (attributes: string, wraps: (input: string) => string, before = "", after = "") => `<h1>Morgenlatte</h1>${before}<main>${"123456".replace(/\d/gu, (digit) => wraps(`<input ${attributes.replace("$", digit)}>`))}</main>${after}${sixSent}`;

const sixSent = `<script>
  const start = (root, fields) => {
    const done = () => {
      const token = fields.map(({ value }) => value).join("");
      if (token.length === 6) void fetch("/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ word: "${person.word}", value: token }) }).then(() => {
        for (const field of fields) field.value = "";
        document.querySelector("h1").textContent = "Welcome";
      });
    };
    root.addEventListener("input", ({ target }) => { if (target.value.length === fields.length) [...target.value].forEach((digit, at) => { fields[at].value = digit; }); else { target.value = target.value.slice(-1); fields[fields.indexOf(target) + 1]?.focus(); } done(); });
    root.addEventListener("paste", (event) => { event.preventDefault(); [...event.clipboardData.getData("text/plain")].forEach((digit, at) => { fields[at].value = digit; }); done(); });
    document.addEventListener("go", () => fields[0].focus());
  };
  const inputs = [...document.querySelectorAll("main input")];
  if (inputs.length > 0) start(document, inputs);
</script>`;

const closedFields = { tick: `<label><input type="checkbox"><input type="hidden" name="answer"> I am human</label>`, slider: `<input type="range" value="0">`, pasted: `<input>` };

const closedPage = (name: keyof typeof closedFields) => `<h1>Morgenlatte</h1><x-box id="box" style="display:block;width:400px;height:60px"></x-box><script>
  const root = document.querySelector("#box").attachShadow({ mode: "closed", delegatesFocus: true });
  root.innerHTML = ${JSON.stringify(closedFields[name])};
  root.firstChild.style.cssText = "display:block;width:400px;height:60px";
  const welcomes = () => fetch("/keep").then(() => document.querySelector("h1").textContent = "Welcome");
  root.addEventListener("input", welcomes);
  root.addEventListener("paste", (event) => { event.preventDefault(); welcomes(); });
</script>`;

const html = (body: string) => new Response(`<!doctype html><title>Morgenlatte</title>${body}`, { headers: { "content-type": "text/html", "set-cookie": `li_at=${secrets.cookie}; Path=/; HttpOnly` } });

const tone = Buffer.concat([Buffer.from("52494646a4d4030057415645666d74201000000001000100401f0000401f00000100080064617461"+"80d40300", "hex"), Buffer.alloc(250_000, 128)]);

const answers: { readonly [path: string]: () => Response } = {
  "/": () => new Response(""),
  "/script.js": () => new Response(script, { headers: { "content-type": "text/javascript", "cache-control": "max-age=600" } }),
  "/at-once": () => html(`<script src="/script.js"></script><main><h1>Morgenlatte</h1></main><script>go();</script>`),
  "/later": () => html(`<script src="/script.js"></script><main><h1>Morgenlatte</h1><p>${secrets.words} ${secrets.bearer}</p><button id="go" onclick="go()">Go</button></main>`),
  "/words": () => Response.json({ login: { password: secrets.words }, session: { accessToken: secrets.bearer }, note: `Your verification code is ${secrets.code}.` }, { headers: { "x-note": `code ${secrets.code}` } }),
  "/sign-in": () => html(`<form method="post" action="/welcome"><input name="x9" type="password"><input name="k7" autocomplete="one-time-code"><input name="word"></form>
    <script>addEventListener("input", ({ target }) => void fetch("/keep/" + encodeURIComponent(target.value) + "?" + target.name + "=" + encodeURIComponent(target.value)));</script>`),
  "/digits": () => html(`<h1>Morgenlatte</h1><form>${[..."012345"].map((at) => `<input id="d${at}" name="d${at}" maxlength="1" inputmode="numeric">`).join("")}</form>
    <script>addEventListener("input", ({ target }) => {
      const digits = [...document.querySelectorAll("input")].map(({ value }) => value);
      const sends = (body, type) => fetch("/check?" + digits.map((digit, at) => "d" + at + "=" + digit).join("&"), { method: "POST", headers: { "content-type": type }, body });
      if (digits.every((digit) => digit !== "")) void Promise.all([sends(JSON.stringify({ digits, word: "${person.word}" }), "application/json"), sends(new URLSearchParams(new FormData(document.querySelector("form"))), "application/x-www-form-urlencoded")]).then(() => document.querySelector("h1").textContent = "Welcome");
      else target.nextElementSibling.focus();
    });</script>`),
  "/check": () => Response.json({ isRight: true }),
  "/six/plain": () => html(six(`inputmode="numeric" aria-label="Please enter OTP character $"`, (input) => input)),
  "/six/unnamed": () => html(six(`aria-label="Digit $"`, (input) => input)),
  "/six/deep": () => html(six(`maxlength="1" aria-label="Digit $"`, (input) => `<div><div>${input}</div></div>`)),
  "/six/side": () => html(six(`maxlength="1" aria-label="Digit $"`, (input) => input)),
  "/six/counted": () => html(six(`maxlength="1" aria-label="Digit $"`, (input) => input, `<label>Guests <input value="2"></label>`, `<label>Nights <input value="3"></label>`)),
  "/six/shadow": () => html(`<h1>Morgenlatte</h1><one-time-code></one-time-code>${sixSent}<script>
    const root = document.querySelector("one-time-code").attachShadow({ mode: "open" });
    root.innerHTML = "<div>" + "<input maxlength=1>".repeat(6) + "</div>";
    start(root, [...root.querySelectorAll("input")]);
  </script>`),
  "/drawn": () => html(`<h1>Morgenlatte</h1><input autocomplete="one-time-code"><div id="cells">${"<div></div>".repeat(6)}</div><script>
    addEventListener("input", ({ target: { value } }) => {
      [...document.querySelector("#cells").children].forEach((cell, at) => cell.textContent = value[at] ?? "");
      if (value.length === 6) document.querySelector("h1").textContent = "Welcome";
    });
  </script>`),
  "/closed/tick": () => html(closedPage("tick")),
  "/closed/slider": () => html(closedPage("slider")),
  "/closed/pasted": () => html(closedPage("pasted")),
  "/player": () => html(`<h1>Morgenlatte</h1><audio id="box" controls src="/tone" style="width:400px"></audio><script>addEventListener("input", () => document.querySelector("h1").textContent = "Welcome");</script>`),
  "/tone": () => new Response(tone, { headers: { "content-type": "audio/wav" } }),
  "/settings": () => html(`<h1>Welcome</h1><form><label><input type="checkbox" name="save_password" value="true" checked> Keep me</label><input type="radio" name="otp_channel" value="email"><input type="submit" id="password-submit" value="Change password"><input type="hidden" name="require_password" value="false"><input type="hidden" name="otp_channel" value="email">${Array.from("2026", (value) => `<input name="itemQuantity" value="${value}">`).join("")}</form><p>Change password every year</p>
    <script>void fetch("/check", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ada@shop.example", isNew: false, count: 1, year: "2026" }) });</script>`),
  "/beside": () => html(`<main><h1>Morgenlatte</h1></main><script>document.body.append(Object.assign(document.createElement("iframe"), { src: location.href.replace("127.0.0.1", "localhost").replace("beside", "sign-in") }));</script>`),
  "/pay": () => html(`<form><input name="n1"><input name="n3" autocomplete="cc-number"><input name="k2" autocomplete="cc-csc"><input name="word"></form>
    <script>addEventListener("input", () => parent.postMessage([...document.querySelectorAll("input")].map(({ value }) => value), "*"));</script>`),
  "/shop": () => html(`<main><h1>Morgenlatte</h1></main><script>
    addEventListener("message", ({ data: [plain, named, check, word] }) => {
      const card = plain || named;
      const sent = { total: card.replaceAll(" ", ""), shown: card, left: check, word };
      document.querySelector("h1").textContent = "Paid with " + card + " and " + word;
      void fetch("/keep/" + encodeURIComponent(card) + "?" + new URLSearchParams(sent), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...sent, count: Number(sent.total), part: Number(check) }) });
    });
    document.body.append(Object.assign(document.createElement("iframe"), { src: location.href.replace("127.0.0.1", "localhost").replace("shop", "pay") }));
  </script>`),
  "/filled": () => html(`<h1>Signed in with ${person.password}</h1><sign-in></sign-in><script>
    const inner = document.querySelector("sign-in").attachShadow({ mode: "open" }).appendChild(document.createElement("div")).attachShadow({ mode: "open" });
    inner.appendChild(Object.assign(document.createElement("input"), { type: "password", value: document.querySelector("h1").textContent.split(" ").at(-1) }));
  </script>`),
  "/closed": () => html(`<h1>Morgenlatte</h1><sign-in name="x9"></sign-in><script>
    const field = document.querySelector("sign-in").attachShadow({ mode: "closed", delegatesFocus: true }).appendChild(document.createElement("input"));
    field.type = "password";
    field.addEventListener("input", () => void fetch("/keep/" + field.value).then(() => document.querySelector("h1").textContent = field.value.length < ${person.password.length} ? "Morgenlatte" : "Welcome"));
  </script>`),
  "/long": () => html(`<h1>Morgenlatte</h1><input name="x9" type="password"><script>
    addEventListener("input", async ({ target }) => {
      for (let count = 0; count < 10; count += 1) {
        await fetch("/keep", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ note: target.value }) });
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      document.querySelector("h1").textContent = "Welcome";
    });
  </script>`),
  "/named": () => html(`<h1>Morgenlatte</h1><input id="note" role="${"note ".repeat(10)}${secrets.words}"><script src="/script.js"></script><script>ask("/words").then(() => document.querySelector("h1").textContent = "Welcome");</script>`),
  "/parts": () => html(`<h1>Morgenlatte</h1><form></form><p></p><script>
    const form = document.querySelector("form");
    form.innerHTML = [...new URLSearchParams(location.search)].map(([name, length]) => '<input name="' + name + '" maxlength="' + length + '">').join("");
    const fields = [...form.children];
    const done = () => {
      const parts = fields.map(({ value }) => value);
      const sends = (body, type) => fetch("/check", { method: "POST", headers: { "content-type": type }, body });
      void sends(JSON.stringify({ parts }), "application/json").then(() => sends(new URLSearchParams(new FormData(form)), "application/x-www-form-urlencoded")).then(() => {
        document.querySelector("p").textContent = "Saved " + parts.join(" ");
        document.querySelector("h1").textContent = "Welcome";
      });
    };
    addEventListener("input", ({ target }) => {
      if (target.value.length < target.maxLength) return;
      const next = fields[fields.indexOf(target) + 1];
      if (next === undefined) done();
      else next.focus();
    });
    addEventListener("paste", (event) => {
      let text = event.clipboardData.getData("text/plain");
      for (const field of fields) [field.value, text] = [text.slice(0, field.maxLength), text.slice(field.maxLength)];
      setTimeout(done, 50);
    });
  </script>`),
  "/keep": () => Response.json({ isKept: true }),
  "/welcome": () => html(`<main><h1>Welcome</h1><p>${person.password} ${person.code} ${person.word}</p></main>`),
  "/spoken": () => new Response(Object.values(secrets).flatMap(readings).join("\n")),
};

const served = Effect.acquireRelease(
  Effect.sync(() => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => answers[new URL(request.url).pathname]?.() ?? new Response("", { status: 404 }) })),
  (server) => Effect.promise(() => server.stop(true)),
);

interface Step {
  readonly action: string;
  readonly held: ReadonlyArray<string>;
  readonly disposition: string | undefined;
  readonly names: ReadonlyArray<string>;
}

type Beside = (browser: Effect.Success<ReturnType<typeof started>>, page: Effect.Success<ReturnType<typeof opened>>) => Effect.Effect<unknown, unknown>;

interface Person {
  readonly acts: Beside;
  readonly when: "during" | "before";
  readonly earlier?: string;
}

const played = (address: string, inputs: (after: string) => ReadonlyArray<AuthorInput | ((after: string) => AuthorInput)>, masksEarlier: (found: Masking) => Effect.Effect<void, unknown>, { acts, when, earlier = "" }: Person = { acts: () => Effect.void, when: "during" }) =>
  Effect.gen(function* () {
    const server = yield* served;
    const origin = `http://127.0.0.1:${server.port}`;
    const browser = yield* started(yield* data);
    const page = yield* opened(browser, origin);
    yield* page.evaluate(`document.body.innerHTML = ${JSON.stringify(earlier)}`);
    const tab: Tab = { generation: browser, current: Effect.succeed(Option.some(browser)), target: page.targetId, origin };
    return yield* seated(tab, { root: yield* data }, (post) =>
      Effect.gen(function* () {
        const act = yield* post.runner({ masksEarlier });
        const steps: Array<Step> = [];
        const captures: Array<string> = [];
        let after = post.session;
        const step = (input: AuthorInput) =>
          Effect.gen(function* () {
            const answer = yield* told(act(input));
            if (!("capture" in answer)) return yield* Effect.die(new Error(JSON.stringify(answer)));
            steps.push({ action: input.action, held: heldIn(JSON.stringify(answer)), disposition: answer.capture.disposition, names: (answer.structure?.elements ?? []).flatMap(({ name }) => (name === undefined ? [] : [name])) });
            captures.push(answer.capture.id);
            if (input.action !== "snapshot") after = answer.id;
          });
        yield* step({ action: "navigate", after, address: `${origin}${address}` });
        for (const next of inputs(after)) {
          const input = typeof next === "function" ? next(after) : next;
          yield* Effect.all([step(input), input.action === "wait" ? acts(browser, page) : Effect.void].toReversed(), { concurrency: when === "during" ? 2 : 1, discard: true });
        }
        const entries = yield* Effect.forEach(captures, post.entries);
        return { steps, entries: entries as ReadonlyArray<ReadonlyArray<StoredEntry>> };
      }),
    );
  });

const shown = { action: "snapshot" } as const satisfies AuthorInput;

describe("a secret that a reply teaches", () => {
  test("stands in no entry of the action that learned it and in no list of the page after it", async () => {
    const { steps, entries } = await run(played("/at-once", () => [shown], () => Effect.void));
    expect([steps.map(({ action, held }) => [action, held]), entries.map((found) => heldIn(JSON.stringify(found)))]).toEqual([[["navigate", []], ["snapshot", []]], [[], []]]);
    expect(steps[1]?.names).toContain("Morgenlatte");
  }, 120_000);

  test("is masked in the entries of an earlier action before the answer of the one that learned it", async () => {
    const maskings: Array<Masking> = [];
    const masksEarlier = (found: Masking) => Effect.sync(() => void maskings.push(found));
    const { steps, entries } = await run(played("/later", (after) => [shown, { action: "click", after, target: { selector: "#go" } }, shown], masksEarlier));
    const first = entries[0] ?? [];
    const masked = await Effect.runPromise(Effect.forEach(first, (entry) => Effect.reduce(maskings, () => entry, (before, masking) => masking(before))));
    expect([heldIn(JSON.stringify(first)).toSorted(), heldIn(JSON.stringify(masked)), entries.slice(2).map((found) => heldIn(JSON.stringify(found)))]).toEqual([["bearer", "words"], [], [[], []]]);
    expect(steps.slice(2).map(({ held }) => held)).toEqual([[], []]);
    expect(steps.at(-1)?.names).toContain("Go");
  }, 120_000);

  test("leaves no list of the page and a lost recording when earlier entries cannot be masked", async () => {
    const { steps } = await run(played("/at-once", () => [shown], () => Effect.fail("no")));
    expect(steps.map(({ disposition, names }) => [disposition, names])).toEqual([["lost", []], ["lost", []]]);
  }, 120_000);
});

const signsIn = [["x9", person.password], ["k7", person.code], ["word", person.word]] as const;

const pays = [["n1", payer.card], ["k2", payer.check], ["word", payer.word]] as const;

const paysInPart = [["n3", payer.card.slice(0, 7)], ["word", payer.word]] as const;

const typesIn = (session: string, browser: Parameters<Beside>[0], sends: boolean, fields: ReadonlyArray<readonly [name: string, value: string]> = signsIn) =>
  Effect.gen(function* () {
    const runs = (expression: string) => browser.call("Runtime.evaluate", { expression }, session);
    yield* Effect.sleep(Duration.millis(700));
    for (const [name, value] of fields) {
      yield* runs(`document.querySelector("[name=${name}]").focus()`);
      for (const key of value) yield* Effect.andThen(browser.call("Input.insertText", { text: key }, session), Effect.sleep(Duration.millis(30)));
    }
    if (sends) yield* runs(`document.querySelector("form").submit()`);
  });

const pageIn: Beside = (browser, page) => Effect.andThen(typesIn(page.sessionId, browser, true), page.until(`location.pathname === "/welcome" && document.readyState === "complete"`));

const Targets = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String })) }));

const Attached = Schema.decodeUnknownEffect(Schema.Struct({ sessionId: Schema.String }));

const digitsIn: Beside = (browser, { sessionId }) =>
  Effect.gen(function* () {
    yield* Effect.sleep(Duration.millis(700));
    yield* browser.call("Runtime.evaluate", { expression: `document.querySelector("#d0").focus()` }, sessionId);
    for (const text of person.code) yield* Effect.andThen(browser.call("Input.insertText", { text }, sessionId), Effect.sleep(Duration.millis(60)));
  });

const frameIn = (fields: ReadonlyArray<readonly [name: string, value: string]>): Beside => (browser, { sessionId: page, evaluate }) =>
  Effect.gen(function* () {
    const listed = Effect.map(Effect.flatMap(browser.call("Target.getTargets"), Targets), ({ targetInfos }) => targetInfos.find(({ type }) => type === "iframe")?.targetId);
    let frame = yield* listed;
    while (frame === undefined) frame = yield* Effect.andThen(Effect.sleep(Duration.millis(100)), listed);
    const { sessionId } = yield* Effect.flatMap(browser.call("Target.attachToTarget", { targetId: frame, flatten: true }), Attached);
    yield* Effect.sleep(Duration.millis(300));
    for (const type of ["mousePressed", "mouseReleased"]) yield* browser.call("Input.dispatchMouseEvent", { type, x: 150, y: 200, button: "left", clickCount: 1 }, page);
    yield* typesIn(sessionId, browser, false, fields);
    if (fields === signsIn) yield* evaluate(`document.querySelector("h1").textContent = ${JSON.stringify(Object.values(person).join(" "))}`);
  });

describe("what a person types into a password or code field", () => {
  test.each([
    ["a page during an action", "/sign-in", { acts: pageIn, when: "during" }],
    ["a page between two actions", "/sign-in", { acts: pageIn, when: "before" }],
    ["a frame of another website", "/beside", { acts: frameIn(signsIn), when: "during" }],
  ] as const)("of %s stands nowhere, from its first letters on and under any name, and another field is read", async (_, address, someone) => {
    const { steps, entries } = await run(played(address, () => [{ action: "wait", upTo: 6000, target: { role: "heading", name: "Welcome" } }, shown], () => Effect.void, someone));
    const told = JSON.stringify([steps, entries], (_, value: unknown) => (typeof value === "number" ? 0 : value)).replaceAll(/(?<=127\.0\.0\.1|localhost):\d+/gu, "");
    const beginnings = (value: string) => Array.from({ length: value.length - 2 }, (_, at) => value.slice(0, at + 3));
    const around = (text: string) => (told.includes(text) ? [told.slice(Math.max(0, told.indexOf(text) - 40), told.indexOf(text) + 40)] : []);
    expect([beginnings(person.password), beginnings(person.code)].map((all) => all.flatMap(around))).toEqual([[], []]);
    expect(told).toContain(person.word);
  }, 120_000);

  test.each([
    ["a whole number under any name", pays],
    ["the first digits in the field of a card number", paysInPart],
  ] as const)("into a card form of another website stands in no request of the page and in no list of it: %s", async (_, fields) => {
    const { steps, entries } = await run(played("/shop", () => [{ action: "wait", upTo: 8000, target: { role: "heading", name: "Welcome" } }, shown], () => Effect.void, { acts: frameIn(fields), when: "during" }));
    const sent = entries.flat().flatMap(({ kind, detail, sent: body }) => (kind === "request" && String(Reflect.get(Object(detail), "address")).includes("/keep/") ? [`${decodeURIComponent(String(Reflect.get(Object(detail), "address"))).replace(/^[^/]*\/\/[^/]*/u, "")} ${body !== undefined && "text" in body ? body.text : ""}`] : []));
    expect(sent.length).toBeGreaterThanOrEqual(fields.reduce((sum, [, value]) => sum + value.length, 0));
    expect([sent.at(-1), steps.at(-1)?.names.join()].map((text) => text?.includes(payer.word))).toEqual([true, true]);
    for (const text of [...sent, JSON.stringify(steps)]) expect([payer.card.slice(0, 4), payer.check].filter((value) => text.includes(value))).toEqual([]);
  }, 120_000);

  test("and that the page shows when it opens is known from a field inside a component", async () => {
    const { steps } = await run(played("/filled", () => [shown], () => Effect.void));
    expect(steps.map(({ names }) => names.filter((name) => name.startsWith("Signed in with")))).toEqual([[], [expect.stringMatching(/^Signed in with \[redacted:known/u)]]);
  }, 120_000);

  test("and that stood in the page before the first action is known, whatever names the elements of that page have", async () => {
    const earlier = `${["enteredBefore", "enteredSeen"].map((id) => `<p id="${id}"></p>`).join("")}<input type="password" value="${person.password}">`;
    const { steps } = await run(played("/welcome", () => [shown], () => Effect.void, { acts: () => Effect.void, when: "during", earlier }));
    expect(steps.at(-1)?.names).toEqual(expect.arrayContaining(["Welcome", expect.stringMatching(/^\[redacted:known.* harbor$/u)]));
    expect(JSON.stringify(steps)).not.toContain(person.password);
  }, 120_000);

  test("leaves no text in the recording when the page keeps the field closed", async () => {
    const { steps, entries } = await run(played("/closed", () => [{ action: "wait", upTo: 6000, target: { role: "heading", name: "Welcome" } }], () => Effect.void, { acts: (browser, { sessionId }) => typesIn(sessionId, browser, false, signsIn.slice(0, 1)), when: "during" }));
    expect(steps.map(({ disposition }) => disposition)).toEqual(["complete", "lost"]);
    const all = JSON.stringify([steps, entries]);
    expect(Array.from({ length: person.password.length - 2 }, (_, at) => person.password.slice(0, at + 3)).filter((text) => all.includes(text))).toEqual([]);
  }, 120_000);

  const welcomed = { action: "wait", upTo: 6000, target: { role: "heading", name: "Welcome" } } as const satisfies AuthorInput;

  test.each([
    ["longer than 4,096 characters leaves no text in the recording", Array.from({ length: 800 }, (_, at) => `harbor ${at}`).join(" "), "lost"],
    ["4,096 characters long is masked as a whole", "harbor quiet ".repeat(400).slice(0, 4096), "complete"],
  ])("and that is %s", async (_, typed, disposition) => {
    const { steps, entries } = await run(played("/long", () => [welcomed], () => Effect.void, { acts: (browser, { evaluate, sessionId }) => Effect.all([Effect.sleep(Duration.millis(700)), evaluate(`document.querySelector("input").focus()`), browser.call("Input.insertText", { text: typed }, sessionId)]), when: "during" }));
    expect(steps.at(-1)?.disposition).toBe(disposition);
    const all = JSON.stringify([steps, entries]);
    expect([all.includes(typed.slice(0, 20)), all.includes(typed.slice(-12)), /isKept[\\"]*:true/u.test(all)]).toEqual([false, false, disposition === "complete"]);
  }, 120_000);

  test("stands in no role of a field that an assistant types into, not even its beginning", async () => {
    const { entries } = await run(played("/named", () => [(after) => ({ action: "type", after, target: { selector: "#note" }, text: "harbor" })], () => Effect.void));
    const all = JSON.stringify(entries);
    expect([all.includes(secrets.words.slice(0, 8)), entries.length]).toEqual([false, 2]);
  }, 120_000);

  const sentTo = (entries: ReadonlyArray<ReadonlyArray<StoredEntry>>, path: string) =>
    entries.flat().flatMap(({ kind, detail, sent: body }) => (kind === "request" && String(Reflect.get(Object(detail), "address")).endsWith(path) && body !== undefined && "text" in body ? [String(body.text)] : []));

  const pastes = (browser: Parameters<Beside>[0], session: string, text: string) =>
    browser.call("Runtime.evaluate", { expression: `(() => { const clipboardData = new DataTransfer(); clipboardData.setData("text/plain", ${JSON.stringify(text)}); document.activeElement.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true, composed: true })); })()`, userGesture: true }, session);

  const sixIn = (way: "typed" | "whole" | "pasted"): Beside => (browser, { sessionId }) =>
    Effect.gen(function* () {
      const runs = (expression: string) => browser.call("Runtime.evaluate", { expression, userGesture: true }, sessionId);
      yield* Effect.sleep(Duration.millis(700));
      yield* runs(`document.dispatchEvent(new Event("go"))`);
      if (way === "typed") for (const text of person.code) yield* Effect.andThen(browser.call("Input.insertText", { text }, sessionId), Effect.sleep(Duration.millis(60)));
      else if (way === "whole") yield* browser.call("Input.insertText", { text: person.code }, sessionId);
      else yield* pastes(browser, sessionId, person.code);
    });

  test.each([
    ["fields that name no length", "/six/plain", "typed"],
    ["fields in two elements of their own", "/six/deep", "typed"],
    ["fields of an open component", "/six/shadow", "typed"],
    ["fields that the page fills after a paste", "/six/side", "pasted"],
    ["fields that the page fills from the first one", "/six/unnamed", "whole"],
    ["fields between two others with one digit", "/six/counted", "typed"],
  ] as const)("in %s is one code, in the request and in the list", async (_, address, way) => {
    const { steps, entries } = await run(played(address, () => [welcomed, shown], () => Effect.void, { acts: sixIn(way), when: "during" }));
    expect(sentTo(entries, "/check")).toEqual([expect.stringMatching(/^\{"word":"harbor","value":"\[redacted:known[^"]*"\}$/u)]);
    expect([steps.at(-1)?.names.includes("Welcome"), JSON.stringify([steps, entries]).includes(person.code)]).toEqual([true, false]);
  }, 120_000);

  test.each([
    ["a card number in four fields", { n1: "4000", n2: "0566", n3: "5566", n4: "5556" }, 4, "typed"],
    ["a card number that the page spreads after a paste", { n1: "4000", n2: "0566", n3: "5566", n4: "5556" }, 4, "pasted"],
    ["a card number in fields of 4, 6 and 5 digits", { n1: "3782", n2: "822463", n3: "10005" }, 3, "typed"],
    ["a card number beside its month", { n1: "4000", n2: "0566", n3: "5566", n4: "5556", month: "04" }, 4, "typed"],
    ["a code in two fields", { n1: "604", n2: "127" }, 2, "typed"],
    ["a code in two fields that name it, beside a postcode", { otp1: "604", otp2: "127", zip: "52062" }, 2, "typed"],
    ["a time in two fields", { hour: "10", minute: "45" }, 0, "typed"],
    ["a date in three fields", { day: "03", month: "11", year: "27" }, 0, "typed"],
    ["a phone number in three fields", { n1: "241", n2: "809", n3: "3170" }, 0, "typed"],
    ["two quantities", { quantity1: "120", quantity2: "250" }, 0, "typed"],
  ] as const)("is known from several fields that hold %s", async (_, fields, count, way) => {
    const texts = Object.values(fields);
    const lengths = new URLSearchParams(Object.entries(fields).map(([name, text]) => [name, String(text.length)] as [string, string]));
    const acts: Beside = (browser, { sessionId, evaluate }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(700));
        yield* evaluate(`document.querySelector("input").focus()`);
        if (way === "pasted") yield* pastes(browser, sessionId, texts.join(""));
        else for (const text of texts.join("")) yield* Effect.andThen(browser.call("Input.insertText", { text }, sessionId), Effect.sleep(Duration.millis(40)));
      });
    const { steps, entries } = await run(played(`/parts?${lengths}`, () => [welcomed, shown], () => Effect.void, { acts, when: "during" }));
    const without = (text: string) => text.replaceAll(/\[redacted:known[^\]]*\]/gu, "mask");
    const left = texts.map((text, at) => (at < count ? "mask" : text));
    expect(sentTo(entries, "/check").map(without)).toEqual([JSON.stringify({ parts: left }), Object.keys(fields).map((name, at) => `${name}=${left[at]}`).join("&")]);
    expect((steps.at(-1)?.names ?? []).map(without)).toContain(["Saved", ...(count > 0 ? ["mask"] : []), ...texts.slice(count)].join(" "));
  }, 120_000);

  test("stands in no list when the page draws each digit in an element of its own", async () => {
    const acts: Beside = (browser, { sessionId }) => Effect.andThen(Effect.sleep(Duration.millis(700)), Effect.andThen(browser.call("Runtime.evaluate", { expression: `document.querySelector("input").focus()` }, sessionId), browser.call("Input.insertText", { text: person.code }, sessionId)));
    const { steps } = await run(played("/drawn", () => [welcomed, shown], () => Effect.void, { acts, when: "during" }));
    const names = steps.at(-1)?.names ?? [];
    expect([names.filter((name) => /^\d$/u.test(name)), names.filter((name) => name.startsWith("[redacted:known")).length]).toEqual([[], 6]);
  }, 120_000);

  test.each([
    ["a tick in a closed component", "/closed/tick"],
    ["a slider in a closed component", "/closed/slider"],
    ["the time line of a player", "/player"],
  ])("is not meant by %s, so the recording and the list stay", async (_, address) => {
    const { steps } = await run(played(address, () => [(after) => ({ action: "click", after, target: { selector: "#box" } }), welcomed, shown], () => Effect.void));
    expect(steps.map(({ action, disposition }) => [action, disposition])).toEqual(["navigate", "click", "wait", "snapshot"].map((action) => [action, "complete"]));
    expect(steps.at(-1)?.names).toContain("Welcome");
  }, 120_000);

  test("is meant when a closed component takes a paste by itself, so no text stays", async () => {
    const acts: Beside = (browser, { sessionId }) =>
      Effect.gen(function* () {
        yield* Effect.sleep(Duration.millis(700));
        yield* browser.call("Page.bringToFront", {}, sessionId);
        yield* browser.call("Runtime.evaluate", { expression: `(() => { const box = document.body.appendChild(document.createElement("textarea")); box.value = "${person.word}"; box.select(); document.execCommand("copy"); box.remove(); document.querySelector("#box").focus(); })()`, userGesture: true }, sessionId);
        yield* browser.call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, commands: ["paste"] }, sessionId);
      });
    const { steps } = await run(played("/closed/pasted", () => [welcomed, shown], () => Effect.void, { acts, when: "during" }));
    expect(steps.map(({ disposition, names }) => [disposition, names.length])).toEqual([["complete", 0], ["lost", 0], ["lost", 0]]);
  }, 120_000);

  test("is not the value of a box, a choice, a button, a hidden field or a quantity, so these stay readable", async () => {
    const { steps, entries } = await run(played("/settings", () => [shown], () => Effect.void));
    expect(sentTo(entries, "/check")).toEqual([`{"email":"ada@shop.example","isNew":false,"count":1,"year":"2026"}`]);
    expect(steps.at(-1)?.names).toEqual(expect.arrayContaining(["Change password", "Change password every year"]));
    expect(JSON.stringify(entries)).toContain(`{\\"isRight\\":true}`);
  }, 120_000);

  const typesEach = Array.from(person.code, (text, at) => (after: string): AuthorInput => ({ action: "type", after, target: { selector: `#d${at}` }, text }));

  test.each([
    ["a person", [welcomed], { acts: digitsIn, when: "during" }],
    ["an assistant", [...typesEach, welcomed], undefined],
  ] as const)("in one field per digit stands in no request when %s types it", async (_, inputs, someone) => {
    const { entries } = await run(played("/digits", () => inputs, () => Effect.void, someone));
    const sent = entries.flat().flatMap(({ kind, detail, sent: body }) => (kind === "request" && String(Reflect.get(Object(detail), "address")).includes("/check") ? [`${Reflect.get(Object(detail), "address")} ${body !== undefined && "text" in body ? body.text : ""}`] : []));
    expect(sent).toHaveLength(2);
    expect(sent.join("\n")).toContain(person.word);
    for (const text of sent) expect(text.match(/(?:=|")\d(?![\d:])/gu)).toBeNull();
  }, 120_000);
});
