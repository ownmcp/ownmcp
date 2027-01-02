import { describe, expect, test } from "bun:test";
import { FixtureSite } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Fiber } from "effect";
import { data, opened, printSamplesAtTheEnd, runWith, signIn, started, waitFor } from "./chrome.ts";

printSamplesAtTheEnd();

const keys = { Tab: 9, Enter: 13 } as const;

const at = (path: string, isSignedIn = true) =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    const page = yield* opened(browser, site.origin);
    yield* browser.call("Emulation.setFocusEmulationEnabled", { enabled: true }, page.sessionId);
    if (isSignedIn) yield* signIn(page, "a");
    const press = (key: keyof typeof keys) =>
      Effect.forEach(["keyDown", "keyUp"], (type) => browser.call("Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: keys[key], ...(key === "Enter" && type === "keyDown" ? { text: "\r" } : {}) }, page.sessionId));
    const point = (element: string, type: "mouseMoved" | "click") =>
      Effect.gen(function* () {
        const [x, y] = (yield* page.evaluate(`(() => { const { left, top, width, height } = (${element}).getBoundingClientRect(); return [left + width / 2, top + height / 2]; })()`)) as readonly [number, number];
        const mouse = (kind: string, more: object = {}) => browser.call("Input.dispatchMouseEvent", { type: kind, x, y, ...more }, page.sessionId);
        yield* mouse("mouseMoved");
        if (type === "click") for (const kind of ["mousePressed", "mouseReleased"]) yield* mouse(kind, { button: "left", clickCount: 1 });
      });
    const visit = (to: string) => page.evaluate(`location.href = ${JSON.stringify(to)}`);
    const isPainted = page.evaluate("new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(1))))");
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
        yield* page.until(`document.querySelectorAll("#conversations li").length === 6`);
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
        yield* page.until(`document.querySelectorAll("#conversations li").length === 6`);
        const after = yield* notice;
        const order = yield* Effect.forkChild(site.board.reuseRow);
        yield* page.until(`document.querySelectorAll("#conversations li").length === 5`);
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
});
