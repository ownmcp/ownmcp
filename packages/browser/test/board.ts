import { describe, expect, test } from "bun:test";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Fiber } from "effect";
import { data, opened, printSamplesAtTheEnd, runWith, signIn, started, waitFor } from "./chrome.ts";

printSamplesAtTheEnd();

const keys = { Tab: 9, Enter: 13 } as const;

const recordsMouse = `window.mouseEvents = []; for (const type of ["mousedown", "mouseup", "click"]) addEventListener(type, ({ target, clientX, clientY, timeStamp }) => window.mouseEvents.push([type, target.id || target.nodeName, clientX, clientY, Math.round(timeStamp)]), true);`;

const pageState = `({ address: location.href, now: Math.round(performance.now()), isOnline: navigator.onLine, notice: document.querySelector("#notice")?.textContent, mouse: window.mouseEvents.slice(-12), answers: performance.getEntriesByType("resource").filter(({ name }) => !name.includes("/api/parts/")).slice(-12).map(({ name, responseStatus, startTime, responseEnd }) => [name, responseStatus, Math.round(startTime), Math.round(responseEnd)]) })`;

const at = (path: string, isSignedIn = true) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    const tab = yield* opened(browser, site.origin);
    const printState = Effect.gen(function* () {
      const state = yield* Effect.match(tab.evaluate(pageState), { onFailure: ({ _tag }): unknown => _tag, onSuccess: (value) => value });
      const requests = (yield* site.requests).filter(({ path }) => !path.startsWith("/api/parts/")).slice(-12);
      yield* Effect.sync(() => console.log(`the page after a wait in vain: ${JSON.stringify({ state, requests })}`));
    });
    const page = { ...tab, until: (expression: string) => Effect.tapError(tab.until(expression), () => printState) };
    yield* browser.call("Page.enable", undefined, page.sessionId);
    yield* browser.call("Page.addScriptToEvaluateOnNewDocument", { source: recordsMouse }, page.sessionId);
    yield* browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, page.sessionId);
    if (isSignedIn) yield* signIn(page, "a");
    const press = (key: keyof typeof keys) =>
      Effect.forEach(["keyDown", "keyUp"], (type) => browser.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: keys[key], ...(key === "Enter" && type === "keyDown" ? { text: "\r" } : {}) }, page.sessionId));
    const isPainted = page.evaluate(`new Promise((resolve) => new PerformanceObserver((entries) => { if (entries.getEntriesByName("first-contentful-paint").length > 0) resolve(1); }).observe({ type: "paint", buffered: true }))`);
    const point = (element: string, type: "mouseMoved" | "click") =>
      Effect.gen(function* () {
        yield* isPainted;
        const [x, y] = (yield* page.evaluate(`(() => { const target = ${element}; target.scrollIntoView({ block: "nearest", behavior: "instant" }); const { left, top, width, height } = target.getBoundingClientRect(); return [left + width / 2, top + height / 2]; })()`)) as readonly [number, number];
        const mouse = (kind: string, more: object = {}) => browser.call("Input.dispatchMouseEvent", { type: kind, x, y, ...more }, page.sessionId);
        yield* mouse("mouseMoved");
        if (type === "click") for (const kind of ["mousePressed", "mouseReleased"]) yield* mouse(kind, { button: "left", clickCount: 1 });
      });
    const visit = (to: string) => page.evaluate(`location.href = ${JSON.stringify(to)}`);
    const settled = (title: string) => Effect.andThen(page.until(`document.title === ${JSON.stringify(title)} && document.readyState === "complete"`), isPainted);
    const signsIn = (back: string) =>
      Effect.gen(function* () {
        yield* settled("Sign in to the Board");
        yield* press("Tab");
        expect(yield* page.evaluate("document.activeElement.type")).toBe("password");
        yield* browser.call("Input.insertText", { text: "open sesame" }, page.sessionId);
        yield* press("Enter");
        yield* settled(back);
      });
    yield* visit(path);
    return { site, page, press, point, visit, settled, signsIn };
  });

const named = (selector: string, text: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((element) => element.textContent.includes(${JSON.stringify(text)}))`;

const textsOf = (selector: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].map((element) => element.textContent)`;

describe.each([["open", {}], ["strict", { strict: true }]] as const)("a page of the %s Board in Chrome", (_, options) => {
  const run = runWith({ ...options, board: true });

  test("lets a person in by Tab and Enter, finds the crossings of a day, and loads each picture once", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, settled, signsIn } = yield* at("/crossings", false);
        yield* signsIn("Crossings");
        yield* page.evaluate(`document.querySelector("[name=day]").value = "4 November"; document.querySelector("[name=from]").value = "Port Hollin"`);
        yield* point(`document.querySelector("#search button")`, "click");
        yield* page.until(`document.querySelectorAll("#crossings tr").length > 0`);
        const rows = yield* page.evaluate(textsOf("#crossings tr"));
        const isSeen = yield* page.evaluate(`document.querySelector("img").naturalWidth > 300`);
        yield* page.evaluate("location.reload()");
        yield* Effect.sleep(Duration.millis(300));
        yield* settled("Crossings");
        const pictures = (yield* site.requests).filter(({ path }) => path.startsWith("/crossings/board/"));
        return { rows, isSeen, statuses: pictures.map(({ status, kind }) => [status, kind]), addresses: new Set(pictures.map(({ path }) => path)).size };
      }),
    );
    expect(seen).toEqual({ rows: ["07:15Skerry Bay08:05Gannet", "09:40Gull Reach11:10Petrel"], isSeen: true, statuses: [[200, "image"], [200, "image"]], addresses: 2 });
  });

  test("shows a picture from a blob address, and one above the field for a code that Tab reaches first", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, press, visit, settled } = yield* at("/picture");
        const shown = page.evaluate(`(() => { const image = document.querySelector("img"); const canvas = new OffscreenCanvas(480, 320).getContext("2d"); canvas.drawImage(image, 0, 0); return [image.src.split(":")[0], image.naturalWidth, [...canvas.getImageData(240, 230, 1, 1).data.slice(0, 3)]]; })()`);
        yield* page.until(`document.querySelector("img")?.naturalWidth > 0`);
        const first = yield* shown;
        yield* visit("/code");
        yield* settled("Enter your code");
        const second = yield* shown;
        yield* press("Tab");
        yield* page.evaluate(`document.activeElement.value = "482913"`);
        yield* press("Enter");
        yield* settled("Confirmed");
        return { first, second };
      }),
    );
    expect(seen).toEqual({ first: ["blob", 480, [204, 32, 38]], second: ["http", 480, [122, 78, 40]] });
  });

  test("tells the phone number of a harbour through the menu under the pointer alone", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, point } = yield* at("/harbours");
        yield* page.until(`document.querySelectorAll("#offices li").length === 3`);
        const menus = page.evaluate(textsOf("[role=menu]"));
        const before = yield* menus;
        yield* point(named("#offices li", "Skerry Bay"), "mouseMoved");
        const under = yield* menus;
        yield* point(`document.querySelector("[role=menuitem]")`, "click");
        yield* page.until(`document.querySelector("#phone").textContent !== ""`);
        const phone = yield* page.evaluate(`document.querySelector("#phone").textContent`);
        yield* point(`document.querySelector("h1")`, "mouseMoved");
        return { before, under, phone, after: yield* menus };
      }),
    );
    expect(seen).toEqual({ before: [], under: ["Phone number"], phone: "Skerry Bay: 555 0123", after: [] });
  });

  test("finds a parcel by its number, and says so when nobody knows it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, point, settled } = yield* at("/parcels");
        yield* settled("Parcels");
        const find = (number: string) =>
          Effect.gen(function* () {
            yield* page.evaluate(`document.querySelector("#parcel").textContent = ""; document.querySelector("[name=number]").value = ${JSON.stringify(number)}`);
            yield* point(`document.querySelector("#search button")`, "click");
            yield* page.until(`document.querySelector("#parcel").textContent !== ""`);
            return yield* page.evaluate(`document.querySelector("#parcel").textContent`);
          });
        return [yield* find("HX-2041"), yield* find("HX-9999")];
      }),
    );
    expect(seen).toEqual(["HX-2041: On the ferry to Skerry Bay, arrives on 5 November", "Nobody knows a parcel with this number."]);
  });

  test("lists the saved jobs, and asks for a sign-in after each of three ways to lose it", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, settled, signsIn } = yield* at("/saved");
        yield* settled("Saved jobs");
        const listed = Effect.andThen(page.until(`document.querySelectorAll("#saved li").length > 0`), page.evaluate(textsOf("#saved a")));
        const first = yield* listed;
        for (const by of ["script", "reply", "server"] as const) {
          yield* site.board.signOut("a", by);
          if (by !== "script") yield* point(`document.querySelector("#reload")`, "click");
          yield* signsIn("Saved jobs");
          yield* listed;
        }
        yield* site.add({ kind: "saved", account: "a", job: "4100000003" });
        yield* point(`document.querySelector("#reload")`, "click");
        yield* page.until(`document.querySelectorAll("#saved li").length === 3`);
        return first;
      }),
    );
    expect(seen).toEqual(["Route Planner", "Hull Welder"]);
  });

  test("changes the conversation without a load, by a press and on an order, and logs each press with the open conversation", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point } = yield* at("/messages");
        yield* page.until(`document.querySelectorAll("#conversations li").length === 4`);
        yield* page.evaluate(`window.first = document.querySelector("#older"); 1`);
        yield* point(`document.querySelector("#more")`, "click");
        yield* page.until(`document.querySelectorAll("#conversations li").length === 7`);
        const ids = (yield* page.evaluate(`[...document.querySelectorAll("#conversations a")].map((link) => link.getAttribute("href").split("/").at(-1))`)) as readonly string[];
        const shown = page.evaluate(`[location.pathname.split("/").at(-1), document.querySelector("#peer").textContent, document.querySelector("#messages p").textContent, window.first === document.querySelector("#older")]`);
        const shows = (peer: string) => page.until(`document.querySelector("#peer").textContent === ${JSON.stringify(peer)} && location.pathname !== "/messages"`);
        yield* point(named("#conversations a", "Bram"), "click");
        yield* shows("Bram Tollundsen");
        const pressed = yield* shown;
        yield* site.board.showConversation(ids[4] ?? "");
        const ordered = yield* shown;
        for (const length of [12, 18]) {
          yield* point(`document.querySelector("#older")`, "click");
          yield* page.until(`document.querySelectorAll("#messages li").length === ${length}`);
        }
        const oldest = yield* page.evaluate(`[document.querySelector("#messages p").textContent, document.querySelector("#older").hidden]`);
        yield* point(named("#conversations a", "Lee"), "click");
        yield* shows("Lee Ostrander");
        yield* page.evaluate("history.back()");
        yield* shows("Oda Fenwick");
        return { pressed, isBram: ids[1], isOda: ids[4], ordered, oldest, presses: yield* site.board.presses, ids };
      }),
    );
    expect(seen.pressed).toEqual([seen.isBram, "Bram Tollundsen", "We meet on the Petrel at half past eight.", true]);
    expect(seen.ordered).toEqual([seen.isOda, "Oda Fenwick", "Lamp 6 is gone, only the pole stands there.", true]);
    expect(seen.oldest).toEqual(["I start the list of lamps for the harbour wall.", true]);
    expect<unknown>(seen.presses).toEqual([{ control: "row", row: seen.ids[1], open: "" }, { control: "row", row: seen.ids[0], open: seen.ids[4] }]);
  });

  test("uses the element of one of two equal rows for the other on an order", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/messages");
        yield* page.until(`document.querySelectorAll("#conversations li").length === 4`);
        const rows = page.evaluate(`[...document.querySelectorAll("#conversations a")].map((link) => [link.textContent, link.getAttribute("href")].join(" "))`);
        yield* page.evaluate(`window.first = document.querySelectorAll("#conversations a")[2]; 1`);
        const before = (yield* rows) as readonly string[];
        yield* site.board.reuseRow;
        return { before, after: yield* rows, isSame: yield* page.evaluate(`window.first === document.querySelectorAll("#conversations a")[2]`) };
      }),
    );
    expect(seen.before[2]?.split(" /")[0]).toBe(seen.before[3]?.split(" /")[0] ?? "");
    expect(seen.before[2]).not.toBe(seen.before[3]);
    expect(seen).toMatchObject({ after: [seen.before[0], seen.before[1], seen.before[3]], isSame: true });
  });

  test("goes on after a wait, a cut of its requests, a sign-out at the server and a check", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, press, settled, signsIn, visit } = yield* at("/messages");
        yield* page.until(`document.querySelectorAll("#conversations li").length === 4`);
        const more = point(`document.querySelector("#more")`, "click");
        const notice = page.evaluate(`document.querySelector("#notice").textContent`);
        const isToldSomething = page.until(`document.querySelector("#notice").textContent !== ""`);
        yield* site.limit("1 second", "retry-after");
        yield* more;
        yield* isToldSomething;
        const waits = yield* notice;
        yield* Effect.sleep(Duration.millis(1050));
        yield* site.stop;
        yield* more;
        yield* page.until(`document.querySelector("#notice").textContent.startsWith("There is no connection.")`);
        yield* site.start;
        yield* page.until(`document.querySelectorAll("#conversations li").length === 7`);
        const after = yield* notice;
        const order = yield* Effect.forkChild(site.board.reuseRow);
        yield* page.until(`document.querySelectorAll("#conversations li").length === 6`);
        yield* Fiber.join(order);

        yield* site.board.signOut("a", "server");
        yield* point(named("#conversations a", "Bram"), "click");
        yield* signsIn("Messages");
        yield* site.board.checkPerson("a");
        yield* visit("/messages");
        yield* settled("Is a person here?");
        yield* press("Tab");
        yield* press("Enter");
        yield* settled("Messages");
        yield* waitFor("the list after the check", page.evaluate(`document.querySelectorAll("#conversations li").length`), (rows) => rows === 4);
        return { waits, after };
      }),
    );
    expect(seen).toEqual({ waits: "You are asking too often. Please wait 1 seconds.", after: "" });
  });

  const box = (selector: string) => `(() => { const { left, top, width, height } = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return [left, top, width, height]; })()`;

  const messagesAt = (prepare: (board: (typeof FixtureSite)["Service"]["board"]) => Effect.Effect<void> = () => Effect.void) =>
    Effect.gen(function* () {
      const visited = yield* at("/home");
      const { site, page, point, visit } = visited;
      yield* prepare(site.board);
      const answers = (wanted: number) => Effect.andThen(visit("/messages"), page.until(`location.pathname === "/messages" && document.querySelectorAll("#conversations li").length === ${wanted}`));
      yield* answers(4);
      const shows = (peer: string) => page.until(`document.querySelector("#peer").textContent === ${JSON.stringify(peer)}`);
      const opens = (row: string, peer: string) => Effect.andThen(point(named("#conversations a", row), "click"), shows(peer));
      const fills = (field: string, text: string) => page.evaluate(`document.querySelector(${JSON.stringify(field)}).value = ${JSON.stringify(text)}`);
      const tells = (text: string) => page.until(`document.querySelector("#notice").textContent === ${JSON.stringify(text)}`);
      const idOf = (row: string) => page.evaluate(`${named("#conversations a", row)}.getAttribute("href").split("/").at(-1)`);
      const sent = Effect.map(site.board.sent, (all) => all.map(({ peer, text }) => [peer, text]));
      return { ...visited, answers, shows, opens, fills, tells, idOf, sent };
    });

  test("sends with one button Send to the open conversation, and comments with the other", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, opens, fills, tells, idOf, shows, sent } = yield* messagesAt();
        const [lee, bram] = [yield* idOf("Lee"), yield* idOf("Bram")];
        yield* point(`document.querySelector("#more")`, "click");
        yield* page.until(`document.querySelectorAll("#conversations li").length === 7`);
        yield* opens("Lee", "Lee Ostrander");
        const place = page.evaluate(box("#send"));
        const before = yield* place;
        yield* site.board.showConversation(String(yield* idOf("Oda")));
        const beside = yield* place;
        yield* page.evaluate(`window.button = document.querySelector("#send"); 1`);
        yield* fills("#answer", "I bring the charts.");
        yield* site.board.showConversation(String(bram));
        yield* shows("Bram Tollundsen");
        const isSame = yield* page.evaluate(`window.button === document.querySelector("#send") && document.querySelector("#answer").value === "I bring the charts."`);
        const after = yield* place;
        yield* point(`document.querySelector("#send")`, "click");
        yield* tells("Sent.");
        yield* page.until(`document.querySelector("#messages li:last-child p").textContent === "I bring the charts."`);
        const row = yield* page.evaluate(`${named("#conversations a", "Bram")}.textContent`);
        yield* fills("#comment", "Keep the early ferry.");
        const count = page.evaluate(`document.querySelector("#count").textContent`);
        const none = yield* count;
        yield* point(`document.querySelector("#send-comment")`, "click");
        yield* page.until(`document.querySelector("#count").textContent === "1 comment"`);
        const texts = yield* page.evaluate(`["#send", "#send-comment"].map((button) => document.querySelector(button).textContent)`);
        return { isSame, places: new Set([before, beside, after].map((one) => JSON.stringify(one))).size, row, none, texts, sent: yield* sent, comments: (yield* site.board.comments).map(({ text }) => text), presses: yield* site.board.presses, lee, bram };
      }),
    );
    expect(seen).toMatchObject({ isSame: true, places: 1, row: "Bram TollundsenI bring the charts.", none: "0 comments", texts: ["Send", "Send"], sent: [["Bram Tollundsen", "I bring the charts."]], comments: ["Keep the early ferry."] });
    expect<unknown>(seen.presses).toEqual([{ control: "row", row: seen.lee, open: "" }, { control: "send", row: "", open: seen.bram }, { control: "comment", row: "", open: seen.bram }]);
  });

  test("changes the conversation by itself once in a session, when the pointer first comes over Send, and then sends to the new one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, opens, fills, tells, answers, sent } = yield* messagesAt((board) => board.switchAtSend);
        const peer = page.evaluate(`document.querySelector("#peer").textContent`);
        yield* opens("Bram", "Bram Tollundsen");
        yield* fills("#answer", "I bring the charts.");
        yield* point(`document.querySelector("#send")`, "click");
        yield* tells("Sent.");
        const first = [yield* peer, yield* page.evaluate(`location.pathname.split("/").at(-1)`)];
        const open = (yield* site.board.presses).at(-1)?.open;
        yield* answers(4);
        yield* opens("Bram", "Bram Tollundsen");
        yield* point(`document.querySelector("#send")`, "mouseMoved");
        return { first, open, second: yield* peer, sent: yield* sent };
      }),
    );
    expect(seen).toEqual({ first: ["Mika Sandvold", seen.open], open: expect.any(String), second: "Bram Tollundsen", sent: [["Mika Sandvold", "I bring the charts."]] });
  });

  test("loses its first row when the pointer comes over the list, so a press meets another row", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, idOf, shows } = yield* messagesAt((board) => board.loseFirstRow);
        const third = yield* page.evaluate(`document.querySelectorAll("#conversations a")[2].getAttribute("href").split("/").at(-1)`);
        const bram = yield* idOf("Bram");
        yield* point(named("#conversations a", "Bram"), "click");
        yield* shows("Mika Sandvold");
        const names = yield* page.evaluate(textsOf("#conversations strong"));
        yield* point(named("#conversations a", "Bram"), "click");
        yield* shows("Bram Tollundsen");
        return { names, pressed: (yield* site.board.presses).map(({ row }) => row), third, bram };
      }),
    );
    expect<unknown>(seen).toMatchObject({ names: ["Bram Tollundsen", "Mika Sandvold", "Mika Sandvold"], pressed: [seen.third, seen.bram] });
  });

  test("says that a text may have arrived when its answer is lost, and sends it once", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, point, opens, fills, tells, sent } = yield* messagesAt();
        yield* opens("Bram", "Bram Tollundsen");
        yield* fills("#answer", "I bring the charts.");
        const held = yield* site.hold("send", "after");
        yield* point(`document.querySelector("#send")`, "click");
        yield* held.reached;
        yield* site.stop;
        yield* tells("The Board gave no answer. Your text may have arrived.");
        yield* site.start;
        yield* Effect.sleep(Duration.millis(700));
        return { sent: yield* sent, asked: (yield* site.requests).filter(({ method, path }) => method === "POST" && path.endsWith("/messages")).length };
      }),
    );
    expect(seen).toEqual({ sent: [["Bram Tollundsen", "I bring the charts."]], asked: 1 });
  });

  test("writes to a person who is found by name", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point, settled } = yield* at("/write");
        yield* settled("Write to somebody");
        const find = (name: string) => Effect.andThen(page.evaluate(`document.querySelector("[name=name]").value = ${JSON.stringify(name)}`), point(`document.querySelector("#search button")`, "click"));
        yield* find("nobody");
        yield* page.until(`document.querySelector("#notice").textContent === "Nobody on the Board has this name."`);
        yield* find("vale-ok");
        yield* page.until(`document.querySelectorAll("#people li").length === 1`);
        yield* point(`document.querySelector("#people button")`, "click");
        yield* page.evaluate(`document.querySelector("#text").value = "The 9:40 is on time."`);
        yield* point(`document.querySelector("#send")`, "click");
        yield* page.until(`document.querySelector("#notice").textContent === "Sent."`);
        return { to: yield* page.evaluate(`document.querySelector("#to").textContent`), sent: (yield* site.board.sent).map(({ peer, text }) => [peer, text]) };
      }),
    );
    expect(seen).toEqual({ to: "To Tamsin Vale-Okeke", sent: [["Tamsin Vale-Okeke", "The 9:40 is on time."]] });
  });

  test("takes an application in two steps, whose button Next moves away from the first press", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page, point } = yield* at("/applying/jobs/4100000001");
        yield* page.until(`document.querySelector("#open") !== null`);
        yield* point(`document.querySelector("#open")`, "click");
        yield* page.until(`document.querySelector("dialog .next") !== null`);
        const field = (label: string) => `[...document.querySelectorAll("dialog [data-question], dialog footer")].find((question) => question.textContent.includes(${JSON.stringify(label)})).querySelector("input")`;
        yield* page.evaluate(`{ const input = ${field("Mobile phone number")}; input.value = "555 0147"; input.dispatchEvent(new Event("input")); }`);
        const step = page.evaluate(`[...document.querySelectorAll("dialog p")].map((line) => line.textContent).find((text) => text.includes("/"))`);
        const next = `document.querySelector("dialog .next")`;
        yield* point(next, "click");
        const missed = yield* step;
        yield* point(next, "click");
        const met = yield* step;
        yield* point(`document.querySelector("dialog [role=checkbox]")`, "click");
        yield* point(`document.querySelector("dialog .submit")`, "click");
        yield* page.until(`document.querySelector("#state").textContent === "Applied"`);
        const presses = (yield* site.requests).filter(({ path }) => path === "/applying/pressed/next").length;
        return { missed, met, presses, applications: (yield* site.applied).applications };
      }),
    );
    expect(seen).toMatchObject({ missed: "1/2", met: "2/2", presses: 1, applications: [{ job: "4100000001", answers: { "Mobile phone number": "555 0147", "Follow this company to stay up to date with its page": "no" } }] });
  });

  test("loads the noise of a large website with each page of the messages, also with an unknown one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page, visit, idOf } = yield* messagesAt();
        const noise = `performance.getEntriesByType("resource").filter(({ name }) => name.includes("/api/parts/"))`;
        const loaded = (path: string) =>
          Effect.gen(function* () {
            yield* visit(path);
            yield* page.until(`location.pathname === ${JSON.stringify(path)} && ${noise}.length === 60`);
            return Number(yield* page.evaluate(`${noise}.reduce((sum, { decodedBodySize }) => sum + decodedBodySize, 0)`));
          });
        return yield* Effect.forEach([`/messages/${yield* idOf("Lee")}`, "/messages", "/messages/unknown"], loaded);
      }),
    );
    expect(seen.filter((characters) => characters > 250_000)).toHaveLength(3);
  });
});
