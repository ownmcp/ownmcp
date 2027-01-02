import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import type { Press } from "@ownmcp.dev/format/change";
import { Unwanted } from "@ownmcp.dev/core/executor";
import { Data, Deferred, Duration, Effect, Exit, Fiber, Option, Schedule, Schema, Scope } from "effect";
import { attach } from "../cdp.ts";
import { type HandOver, type Pressed, pagePresser, type PressVisit } from "../page/press.ts";
import type { Generation } from "../supervisor.ts";
import { account, after, data, printSamplesAtTheEnd, run, started, waitFor } from "./chrome.ts";

printSamplesAtTheEnd();

const Created = Schema.Struct({ targetId: Schema.String });

const place: { readonly background: true; readonly hidden?: true; readonly newWindow?: true } = process.platform === "darwin" ? { background: true, hidden: true } : { background: true, newWindow: true };

const blank = (browser: Generation) =>
  browser.call("Target.createTarget", { url: "about:blank", ...place }).pipe(
    Effect.retry({ while: ({ _tag }) => _tag === "Refused", schedule: Schedule.spaced(Duration.millis(25)), times: 200 }),
    Effect.flatMap((created) => Effect.orDie(Schema.decodeUnknownEffect(Created)(created))),
    Effect.map(({ targetId }) => targetId),
  );

const prepared = (browser: Generation) => (sessionId: string) =>
  Effect.andThen(browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, sessionId), place.hidden === undefined ? Effect.void : browser.call("Emulation.setVisibleSize", { width: 1280, height: 720 }, sessionId));

const presserAt = (browser: Generation, origin: string) => pagePresser(browser, { account, origin, create: blank(browser), prepare: prepared(browser) });

class Paused extends Data.TaggedError("Paused") {}

const labelled = (exit: Exit.Exit<Pressed, { readonly _tag: string }>) =>
  Exit.isSuccess(exit) ? (exit.value.kind === "did" ? exit.value.did.state : exit.value.kind) : Option.getOrElse(Option.map(Exit.findErrorOption(exit), ({ _tag }) => _tag), () => (Exit.hasInterrupts(exit) ? "interrupted" : "defect"));

const isPress = (method: string, params: object | undefined) => method === "Input.dispatchMouseEvent" && params !== undefined && "type" in params && params.type === "mousePressed";

const around = (browser: Generation, nth: number, change: (call: Effect.Effect<unknown, never>, sessionId: string | undefined) => Effect.Effect<unknown, never>): Generation => {
  let presses = 0;
  return {
    ...browser,
    call: (method, params, sessionId, within) => {
      const sent = browser.call(method, params, sessionId, within);
      if (!isPress(method, params)) return sent;
      return Effect.suspend(() => ((presses += 1) === nth ? Effect.as(change(Effect.ignore(sent), sessionId), {}) : sent));
    },
  };
};

const inPage = (browser: Generation, sessionId: string | undefined, expression: string) => Effect.ignore(browser.call("Runtime.evaluate", { expression }, sessionId));

const before = (browser: Generation, nth: number, expression: string) => around(browser, nth, (sent, sessionId) => Effect.andThen(inPage(browser, sessionId, expression), sent));

const late = () => Date.now() + 90_000;

const archives: Press = {
  origin: "https://jobs.example",
  path: "/applying/tracker",
  language: "en",
  effect: "write",
  class: "changes",
  weight: 1,
  route: "page",
  input: {},
  compare: [{ select: "h3", input: "title" }],
  open: [{ select: `button[aria-haspopup="menu"]` }],
  submit: { select: `[role="menuitem"]`, text: ["Archive"] },
};

const planner = "4100000001";

const welder = "4100000002";

const rowOf = (job: string) => ({ select: "main li", path: `/applying/jobs/${job}/` });

const scope = Scope.makeUnsafe();
let browser: Generation;

beforeAll(async () => {
  browser = await run(Scope.provide(Effect.flatMap(data, (directory) => started(directory)), scope));
  await Effect.runPromise(blank(browser));
}, 90_000);

afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)), 60_000);

type Case = {
  readonly job?: string;
  readonly title?: string;
  readonly chrome?: (site: Generation) => Generation;
  readonly at?: "origin" | "transportOrigin";
  readonly visit?: Partial<PressVisit<Paused>>;
  readonly handOver?: (submit: Parameters<HandOver<Paused>>[0], targetId: string) => ReturnType<HandOver<Paused>>;
};

const archiving = (query: string, { job = planner, title = "Route Planner", chrome = (same) => same, at = "origin", visit = {}, handOver = (submit) => submit(late()) }: Case = {}) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const origin = site[at];
    const handed: Array<string> = [];
    const presser = yield* presserAt(chrome(browser), origin);
    const pressing = presser.press<Paused>(
      {
        operation: "archive",
        url: `${origin}/applying/tracker?${query}`,
        press: archives,
        notAfter: late(),
        unpaused: Effect.void,
        wanted: Effect.void,
        row: rowOf(job),
        compare: [{ select: "h3", value: title }],
        proof: { url: `${origin}/applying/tracker?stage=archived`, shows: { row: rowOf(job) } },
        ...visit,
      },
      (submit) => Effect.andThen(Effect.sync(() => void handed.push("handed")), handOver(submit, presser.targetId)),
    );
    const seen = Effect.gen(function* () {
      const arrivals = yield* site.arrivals;
      const posts = arrivals.flatMap(({ method, path }) => (method === "POST" ? [path] : []));
      const { archived, removed } = yield* site.applied;
      return {
        presses: posts.filter((path) => path.startsWith("/applying/pressed/")).map((path) => path.replace("/applying/pressed/", "")),
        sent: posts.filter((path) => path.startsWith("/applying/jobs/")).length,
        archived: [...archived, ...removed],
        proofs: arrivals.filter(({ method, query: asked }) => method === "GET" && asked.includes("stage=archived")).length,
        handed: handed.length,
      };
    });
    return { pressing, seen, site, presser };
  });

const archived = (query: string, options?: Case) =>
  run(
    Effect.gen(function* () {
      const { pressing, seen } = yield* archiving(query, options);
      const exit = yield* Effect.exit(pressing);
      return { label: labelled(exit), ...(yield* seen) };
    }),
  );

const nothingSent = { sent: 0, archived: [], proofs: 0 };

describe("a tracked job that is archived", () => {
  test.each([
    ["in the row of its number", "", {}],
    ["among rows with one title", "twins", { job: welder }],
    ["with a title in other letters and spaces", "", { title: " ROUTE  planner" }],
    ["in a row that moves away from the mouse", "on-move=row", {}],
    ["in a row that moves once its menu is open", "on-menu=row", {}],
    ["past a second entry that is hidden", "second-entry=hidden", {}],
    ["past a second entry without a size", "second-entry=without-size", {}],
    ["past a second menu without a size", "two-menus", {}],
    ["on a page in a kind of its language", "lang=en-GB", {}],
    ["on a page that stays as it was", "quiet", {}],
    ["by a site that answers with a failure", "answers=broken", {}],
    ["by a site whose answer gets lost", "answers=lost", { at: "transportOrigin" }],
  ] as const)("is archived once %s", async (_, query, options) => {
    const { job = planner }: Case = options;
    expect(await archived(query, options)).toEqual({ label: "done", presses: [`menu-${job}`, "archived"], sent: 1, archived: [job], proofs: 1, handed: 1 });
  }, 60_000);

  test.each([
    ["has another title", "differs", "", { title: "Lamp Keeper" }],
    ["is missing in the list", "absent", "", { job: "4100000009" }],
    ["stands on a page in another language", "language", "lang=de", {}],
    ["gets another title once the mouse moves", "changed", "on-move=title", {}],
    ["stands on a page that is not there", "status", "stage=sold", {}],
  ] as const)("is left alone without a press if it %s", async (_, label, query, options) => {
    expect(await archived(query, options)).toEqual({ label, presses: [], handed: 0, ...nothingSent });
  }, 60_000);

  test.each([
    ["gets another title once its menu is open", "on-menu=title"],
    ["has two entries to archive it", "second-entry=shown"],
  ])("is left alone if it %s", async (_, query) => {
    expect(await archived(query)).toEqual({ label: "changed", presses: [`menu-${planner}`], handed: 0, ...nothingSent });
  }, 60_000);

  test.each(["ignored", "refused"])("has an unknown outcome if the site has %s the change", async (answers) => {
    expect(await archived(`answers=${answers}`)).toMatchObject({ label: "ReplyLost", sent: 1, archived: [], proofs: 1, handed: 1 });
  }, 60_000);

  test.each(["before", "after"])("is looked for only after the site has answered, held %s it is kept", async (side) => {
    const seen = await run(
      Effect.gen(function* () {
        const { pressing, seen, site } = yield* archiving(`holds=${side}`);
        const hold = yield* site.stall(`archived-${side}`);
        const fiber = yield* Effect.forkScoped(Effect.exit(pressing));
        yield* hold.reached;
        yield* Effect.sleep(Duration.seconds(3));
        const { proofs } = yield* seen;
        yield* hold.release;
        return [proofs, labelled(yield* Fiber.join(fiber)), (yield* seen).archived];
      }),
    );
    expect(seen).toEqual([0, "done", [planner]]);
  }, 60_000);

  const entry = `document.querySelector("[role=menuitem]")`;
  const row = `document.querySelector("main li")`;

  const changes = {
    "its entry means something else": `${entry}.textContent = "Remove"`,
    "another entry takes its text": `{ const old = ${entry}; const next = old.cloneNode(true); next.addEventListener("click", () => fetch("/applying/jobs/${welder}/archived", { method: "POST" })); old.textContent = "Remove"; old.after(next); }`,
    "its entry is another element": `{ const old = ${entry}; const next = old.cloneNode(true); next.addEventListener("click", () => fetch("/applying/jobs/${welder}/archived", { method: "POST" })); old.replaceWith(next); }`,
    "a second entry shows": `document.querySelector("[role=menu]").append(${entry}.cloneNode(true))`,
    "its title changes": `${row}.querySelector("h3 a").textContent = "Lamp Keeper"`,
    "its row is gone": `${row}.remove()`,
    "a dialog asks something": `{ const dialog = document.createElement("dialog"); dialog.textContent = "Is it you?"; document.body.append(dialog); dialog.show(); dialog.setAttribute("role", "alertdialog"); }`,
    "the page speaks another language": `document.documentElement.lang = "de"`,
    "the page has another address": `history.pushState(null, "", "/login")`,
  } as const;

  test.each(Object.entries(changes))("is left alone if %s between the last look and the press", async (_, script) => {
    const chrome = (same: Generation) => before(same, 2, script);
    expect(await archived("", { chrome })).toEqual({ label: "changed", presses: [`menu-${planner}`], handed: 1, ...nothingSent });
  }, 60_000);

  test("keeps its menu closed if its title changes between the last look and the first press", async () => {
    expect(await archived("", { chrome: (same) => before(same, 1, changes["its title changes"]) })).toEqual({ label: "changed", presses: [], handed: 0, ...nothingSent });
  }, 60_000);

  test("has an unknown outcome if its entry changes while the button is down", async () => {
    const script = `${entry}.addEventListener("mousedown", ({ target }) => { target.textContent = "Remove"; })`;
    expect(await archived("", { chrome: (same) => before(same, 2, script) })).toMatchObject({ label: "ReplyLost", sent: 0, archived: [], proofs: 0 });
  }, 60_000);

  const evaluated = (targetId: string, expression: string) => Effect.ignore(Effect.flatMap(attach(browser, targetId), ({ id }) => inPage(browser, id, expression)));

  test.each(Object.entries(changes).filter(([name]) => !name.includes("another e")))("is left alone if %s while the press is handed over", async (_, script) => {
    const seen = await archived("", { handOver: (submit, targetId) => Effect.andThen(evaluated(targetId, script), submit(late())) });
    expect({ ...seen, label: "" }).toEqual({ label: "", presses: [`menu-${planner}`], handed: 1, ...nothingSent });
    expect(seen.label).toBe({ "the page speaks another language": "language", "the page has another address": "elsewhere" }[_] ?? "changed");
  }, 60_000);

  test.each([
    ["the handover refuses it", "Paused", { handOver: () => Effect.fail(new Paused()) }, [`menu-${planner}`], 1],
    ["the handover leaves it", "unread", { handOver: () => Effect.void }, [`menu-${planner}`], 1],
    ["nobody wants it any more after the handover", "Unwanted", { visit: { wanted: Effect.fail(new Unwanted()) } }, [`menu-${planner}`], 1],
    ["the time of the handover has passed", "late", { handOver: (submit) => submit(Date.now() - 1) }, [`menu-${planner}`], 1],
    ["its account is paused", "Paused", { visit: { unpaused: Effect.fail(new Paused()) } }, [], 0],
    ["the time of the call has passed", "late", { visit: { notAfter: 0 } }, [], 0],
  ] satisfies ReadonlyArray<readonly [string, string, Case, ReadonlyArray<string>, number]>)("is left alone if %s", async (_, label, options, presses, handed) => {
    expect(await archived("", options)).toEqual({ label, presses: [...presses], handed, ...nothingSent });
  }, 60_000);

  test("is left alone if its page hangs while the press is handed over", async () => {
    const hang = `setTimeout(() => { const until = Date.now() + 30_000; while (Date.now() < until); })`;
    expect(await archived("", { handOver: (submit, targetId) => Effect.andThen(evaluated(targetId, hang), submit(late())) })).toEqual({ label: "unread", presses: [`menu-${planner}`], handed: 1, ...nothingSent });
  }, 120_000);

  test("is archived once if the press is handed over twice", async () => {
    const seen = await archived("quiet", { handOver: (submit) => Effect.andThen(Effect.exit(submit(late())), submit(late())) });
    expect([seen.label, seen.sent]).toEqual(["ReplyLost", 1]);
  }, 60_000);

  test("has an unknown outcome if its tab is closed with the press", async () => {
    const chrome = (same: Generation) =>
      around(same, 2, (sent) =>
        Effect.andThen(
          sent,
          Effect.ignore(Effect.flatMap(Effect.flatMap(same.call("Target.getTargets"), Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, url: Schema.String })) }))), ({ targetInfos }) => Effect.forEach(targetInfos.filter(({ url }) => url.includes("/applying/tracker")), ({ targetId }) => same.call("Target.closeTarget", { targetId })))),
        ),
      );
    expect(await archived("", { chrome })).toMatchObject({ label: "ReplyLost", proofs: 0, handed: 1 });
  }, 60_000);

  test.each([1, 2])("leaves no mouse button down if the call is cancelled during press %d", async (nth) => {
    const calls: Array<unknown> = [];
    const label = await run(
      Effect.gen(function* () {
        let cancel = (): void => undefined;
        const cancelled = new Promise<void>((resolve) => (cancel = resolve));
        const chrome = (same: Generation) => {
          const slow = around(same, nth, (sent) => Effect.andThen(Effect.sync(cancel), Effect.andThen(Effect.sleep(Duration.millis(300)), sent)));
          return { ...slow, call: (...sent: Parameters<Generation["call"]>) => Effect.andThen(Effect.sync(() => void (sent[0] === "Input.dispatchMouseEvent" && calls.push((sent[1] as { readonly type: string }).type))), slow.call(...sent)) };
        };
        const { pressing } = yield* archiving("", { chrome });
        const fiber = yield* Effect.forkScoped(pressing);
        yield* Effect.promise(() => cancelled);
        yield* Fiber.interrupt(fiber);
        return labelled(yield* Fiber.await(fiber));
      }),
    );
    expect([label, calls.filter((type) => type === "mousePressed").length, calls.at(-1)]).toEqual(["interrupted", nth, "mouseReleased"]);
  }, 60_000);
});

const tracker = (more = "", entries = `<div role="menuitem">Archive</div>`) => `<!doctype html><html lang="en"><body><main><ul><li><h3><a href="/applying/jobs/${planner}/">Route Planner</a></h3><button aria-haspopup="menu">More</button></li></ul></main><script>
  document.querySelector("button").addEventListener("click", () => { fetch("/menu", { method: "POST" }); document.body.insertAdjacentHTML("beforeend", \`<div role="menu">${entries}</div>\`); document.querySelector("[role=menuitem]").addEventListener("click", () => fetch("/archived", { method: "POST" })); });
</script>${more}</body></html>`;

type Served = {
  readonly chrome?: (same: Generation) => Generation;
  readonly handed?: "cancelled" | ((targetId: string) => Effect.Effect<void>);
  readonly next?: (targetId: string, posts: ReadonlyArray<string>) => Effect.Effect<void>;
};

const served = (pages: Readonly<Record<string, string>>, visit: Partial<PressVisit> = {}, { chrome = (same) => same, handed, next = () => Effect.void }: Served = {}) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const posts: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              hostname: "127.0.0.1",
              port: 0,
              idleTimeout: 60,
              fetch: async (request) => {
                const { pathname } = new URL(request.url);
                if (request.method === "POST") posts.push(pathname);
                if (pathname === "/slow") {
                  await Bun.sleep(3_000);
                  if (!request.signal.aborted) posts.push("/kept");
                }
                if (pages["/"] === undefined || pathname === "/held") await new Promise((resolve) => request.signal.addEventListener("abort", resolve));
                if (pathname === "/stream") return new Response(new ReadableStream({ start: (stream) => stream.enqueue(": open\n\n") }), { headers: { "content-type": "text/event-stream" } });
                if (pathname === "/late") return new Response(new ReadableStream({ start: async (stream) => { stream.enqueue("Clo"); await Bun.sleep(2_000); stream.enqueue("sed"); stream.close(); } }));
                return request.method === "POST" ? new Response() : new Response(pages[pathname] ?? pages["/"], { headers: { "content-type": "text/html" } });
              },
            }),
          ),
          (running) => Effect.promise(() => running.stop(true)),
        );
        const origin = `http://127.0.0.1:${server.port}`;
        const presser = yield* presserAt(chrome(browser), origin);
        const isHanded = yield* Deferred.make<void>();
        const pressing = yield* Effect.forkScoped(
          presser.press(
            { operation: "archive", url: `${origin}/`, press: archives, notAfter: late(), unpaused: Effect.void, wanted: Effect.void, row: rowOf(planner), compare: [{ select: "h3", value: "Route Planner" }], proof: { url: `${origin}/archive?stage=archived`, shows: { row: rowOf(planner) } }, ...visit },
            (submit) => (handed === undefined ? submit(late()) : handed === "cancelled" ? Effect.andThen(Deferred.succeed(isHanded, undefined), Effect.never) : Effect.andThen(handed(presser.targetId), submit(late()))),
          ),
        );
        if (handed === "cancelled") yield* Effect.andThen(Deferred.await(isHanded), Fiber.interrupt(pressing));
        const exit = yield* Fiber.await(pressing);
        yield* next(presser.targetId, posts);
        return [labelled(exit), posts];
      }),
    ),
  );

describe("a page with a row", () => {
  test("is pressed once, and another page shows the row", async () => {
    expect(await served({ "/": tracker() })).toEqual(["done", ["/menu", "/archived"]]);
  }, 60_000);

  test.each([
    ["a dialog asks something", `<dialog>Is it you?</dialog><script>document.querySelector("dialog").showModal()</script>`],
    ["a part of it asks something", `<div role="alertdialog">Is it you?</div>`],
    ["a dialog inside a shadow root asks something", `<div id="host"></div><script>document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = '<div role="alertdialog">Is it you?</div>'</script>`],
    ["what it submits shows before its menu is open", `<div role="menuitem">Archive</div>`],
  ])("is never pressed if %s", async (_, more) => {
    expect(await served({ "/": tracker(more) })).toEqual(["changed", []]);
  }, 60_000);

  test.each([
    ["turns into the one that submits", `<script>document.querySelector("button").addEventListener("mousemove", ({ target }) => { target.setAttribute("role", "menuitem"); target.textContent = "Archive"; })</script>`],
    ["cannot be used", `<script>document.querySelector("button").setAttribute("aria-disabled", "true");</script>`],
    ["lies under another part", `<div style="position:fixed;inset:0" onclick="fetch('/wrong', { method: 'POST' })"></div>`],
  ])("is never pressed if its button %s", async (_, more) => {
    expect(await served({ "/": tracker(more) })).toEqual(["changed", []]);
  }, 60_000);

  test.each([
    ["has no button", "absent", `document.querySelector("button").remove()`, "Route Planner"],
    ["shows no title, and none is asked for", "differs", `document.querySelector("h3 a").innerHTML = "&nbsp;"`, " "],
  ])("is never pressed if its row %s", async (_, label, script, value) => {
    expect(await served({ "/": tracker(`<script>${script}</script>`) }, { compare: [{ select: "h3", value }] })).toEqual([label, []]);
  }, 60_000);

  test("is unread and never pressed if it does not answer", async () => {
    expect(await served({})).toEqual(["unread", []]);
  }, 60_000);

  test("is looked at again only after the change has reached another site", async () => {
    const slow = `fetch("http://localhost:" + location.port + "/slow", { method: "POST", mode: "no-cors" })`;
    expect(await served({ "/": tracker().replace(`fetch("/archived", { method: "POST" })`, slow) })).toEqual(["done", ["/menu", "/slow", "/kept"]]);
  }, 60_000);

  test("hears nothing of a press that is stopped, not even where it listens first", async () => {
    const listens = `<html lang="en"><script>for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) addEventListener(type, () => globalThis.changed && fetch("/heard-" + type, { method: "POST" }), { capture: true });</script>`;
    const script = `globalThis.changed = true; document.querySelector("[role=menuitem]").textContent = "Remove";`;
    expect(await served({ "/": tracker().replace(`<html lang="en">`, listens) }, {}, { chrome: (same) => before(same, 2, script) })).toEqual(["changed", ["/menu"]]);
  }, 60_000);

  const isAt = (chrome: Generation, sessionId: string | undefined, pathname: string) => {
    const isThere = Schema.is(Schema.Struct({ result: Schema.Struct({ value: Schema.Literal(true) }) }));
    const asked = Effect.option(chrome.call("Runtime.evaluate", { expression: `location.pathname === "${pathname}" && document.readyState === "complete" && performance.getEntriesByName("first-contentful-paint").length > 0` }, sessionId));
    return Effect.orDie(waitFor(`the page ${pathname}`, asked, Option.exists(isThere)));
  };

  const covering = `<!doctype html><html lang="en"><body><button style="position:fixed;inset:0;width:100%;height:100%" onclick="fetch('/wrong', { method: 'POST' })">Archive</button></body></html>`;

  test.each([
    ["menu", 1, "elsewhere", []],
    ["change", 2, "ReplyLost", ["/menu"]],
  ] as const)("is pressed nowhere on a page that takes its place right before the press for its %s", async (_, nth, label, posts) => {
    const chrome = (same: Generation) => around(same, nth, (sent, sessionId) => Effect.andThen(Effect.andThen(inPage(same, sessionId, `location.assign("/covering")`), isAt(same, sessionId, "/covering")), sent));
    expect(await served({ "/": tracker(), "/covering": covering }, {}, { chrome })).toEqual([label, [...posts]]);
  }, 60_000);

  const clicked = (targetId: string, y: number) =>
    Effect.orDie(
      Effect.gen(function* () {
        const { id } = yield* attach(browser, targetId);
        for (const type of ["mousePressed", "mouseReleased"]) yield* browser.call("Input.dispatchMouseEvent", { type, x: 100, y, button: "left", clickCount: 1 }, id);
      }),
    );

  const counts = (posts: ReadonlyArray<string>, wanted: number) => Effect.orDie(waitFor(`${wanted} presses`, Effect.sync(() => posts.length), (count) => count === wanted));

  const person = `<script>addEventListener("click", ({ clientX, clientY }) => clientX === 100 && clientY === 250 && fetch("/person", { method: "POST" }));</script>`;

  const renamed = `<script>document.querySelector("h3 a").textContent = "Lamp Keeper";</script>`;

  test("can be pressed by a person once the call is over, and inside a frame once its time has passed", async () => {
    const inner = `<!doctype html><html onclick="fetch('/inner', { method: 'POST' })" style="height:100%">`;
    const frame = `<iframe src="/inner" style="position:fixed;left:0;top:300px;width:200px;height:200px;border:0"></iframe>`;
    const notAfter = Date.now() + 8_000;
    const next = (targetId: string, posts: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        yield* clicked(targetId, 250);
        yield* counts(posts, 1);
        yield* Effect.sleep(Duration.millis(Math.max(0, notAfter - Date.now())));
        yield* clicked(targetId, 400);
        yield* counts(posts, 2);
      });
    expect(await served({ "/": tracker(frame + person + renamed), "/inner": inner }, { notAfter }, { next })).toEqual(["differs", ["/person", "/inner"]]);
  }, 60_000);

  test("can be pressed by a person on this page and the next once the call was cancelled", async () => {
    const next = (targetId: string, posts: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        yield* clicked(targetId, 250);
        yield* counts(posts, 2);
        const { id } = yield* Effect.orDie(attach(browser, targetId));
        yield* inPage(browser, id, `location.assign("/next")`);
        yield* isAt(browser, id, "/next");
        yield* clicked(targetId, 250);
        yield* counts(posts, 3);
      });
    expect(await served({ "/": tracker(person) }, {}, { handed: "cancelled", next })).toEqual(["interrupted", ["/menu", "/person", "/person"]]);
  }, 60_000);

  test("can be pressed by a person once its tab has crashed and is loaded again", async () => {
    const crashed = (targetId: string) =>
      Effect.orDie(
        Effect.gen(function* () {
          const { id } = yield* attach(browser, targetId);
          yield* browser.call("Inspector.enable", {}, id);
          const killed = Effect.timeoutOption(Effect.ignore(browser.call("Page.navigate", { url: "chrome://kill" }, id)), Duration.millis(100));
          yield* after(browser, id, killed, "Inspector.targetCrashed", () => true, Duration.seconds(20));
        }),
      );
    const next = (targetId: string, posts: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        const { id } = yield* Effect.orDie(attach(browser, targetId));
        yield* Effect.ignore(browser.call("Page.reload", {}, id));
        yield* isAt(browser, id, "/");
        yield* clicked(targetId, 250);
        yield* counts(posts, 2);
      });
    expect(await served({ "/": tracker(person) }, {}, { handed: crashed, next })).toEqual(["SessionUnavailable", ["/menu", "/person"]]);
  }, 60_000);

  test("is unread and never pressed if it still asks its site after 15 seconds", async () => {
    expect(await served({ "/": tracker(`<script>fetch("/held")</script>`) })).toEqual(["unread", []]);
  }, 60_000);

  test.each([
    ["sends it events", `new EventSource("/stream")`],
    ["never ends a reply", `fetch("/stream").then((reply) => reply.text())`],
  ])("is pressed while its site %s", async (_, script) => {
    expect(await served({ "/": tracker(`<script>${script}</script>`) })).toEqual(["done", ["/menu", "/archived"]]);
  }, 60_000);

  test("is looked at only once a reply that takes 2 s has ended", async () => {
    const press: Press = { ...archives, ends: [{ select: "main p", text: ["Closed"], state: "closed" }] };
    expect(await served({ "/": tracker(`<script>fetch("/late").then((reply) => reply.text()).then((text) => document.querySelector("main").insertAdjacentHTML("beforeend", "<p>" + text + "</p>"))</script>`) }, { press })).toEqual(["closed", []]);
  }, 60_000);

  test("gives the state that it shows, and is never pressed", async () => {
    const press: Press = { ...archives, ends: [{ select: "main p", text: ["Closed"], state: "closed" }] };
    expect(await served({ "/": tracker(`<script>document.querySelector("main").insertAdjacentHTML("beforeend", "<p>Closed</p>")</script>`) }, { press })).toEqual(["closed", []]);
  }, 60_000);

  const moved = tracker(`<script>document.querySelector("button").addEventListener("click", () => history.pushState(null, "", "/opened/7"))</script>`);

  test("may get an address that its format names", async () => {
    expect([await served({ "/": moved }), await served({ "/": moved }, { press: { ...archives, landing: ["/opened/*"] } })]).toEqual([["elsewhere", ["/menu"]], ["done", ["/menu", "/archived"]]]);
  }, 60_000);

  test.each([
    ["shows another list", "/archive?stage=saved"],
    ["moves to another page with the same row", "/recent?stage=archived"],
  ])("has an unknown outcome if the page to look at %s", async (_, address) => {
    const other = `${tracker()}<script>history.replaceState(null, "", "${address}")</script>`;
    expect(await served({ "/": tracker(), "/archive": other })).toEqual(["ReplyLost", ["/menu", "/archived"]]);
  }, 60_000);
});

test("an archived job has an unknown outcome if Chrome dies with the press", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const own = yield* started(yield* data);
      yield* blank(own);
      const { pressing, seen } = yield* archiving("", { chrome: () => around(own, 2, (sent) => Effect.andThen(sent, Effect.sync(() => void process.kill(own.pid, "SIGKILL")))) });
      return { label: labelled(yield* Effect.exit(pressing)), ...(yield* seen) };
    }),
  );
  expect(seen).toMatchObject({ label: "ReplyLost", proofs: 0, handed: 1 });
}, 90_000);

test("an archived job is left alone if Chrome dies before the press", async () => {
  const seen = await run(
    Effect.gen(function* () {
      const own = yield* started(yield* data);
      yield* blank(own);
      const { pressing, seen } = yield* archiving("", { chrome: () => own, handOver: (submit) => Effect.andThen(Effect.sync(() => void process.kill(own.pid, "SIGKILL")), Effect.andThen(own.ended, submit(late()))) });
      return { label: labelled(yield* Effect.exit(pressing)), ...(yield* seen) };
    }),
  );
  expect(seen).toMatchObject({ label: "SessionUnavailable", handed: 1, ...nothingSent });
}, 90_000);
