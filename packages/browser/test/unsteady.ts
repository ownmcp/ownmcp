import { describe, expect, test } from "bun:test";
import { FixtureSite, type Hold } from "@ownmcp.dev/fixture-site";
import { Duration, Effect, Schema } from "effect";
import { data, opened, printSamplesAtTheEnd, runWith, signIn, started, waitFor } from "./chrome.ts";
import { withoutNetwork } from "./outage.ts";

printSamplesAtTheEnd();

const at = (path: string, isSignedIn = false, server: "origin" | "transportOrigin" = "origin") =>
  Effect.gen(function* () {
    const site = yield* FixtureSite;
    const browser = yield* started(yield* data);
    const page = yield* opened(browser, site[server]);
    if (isSignedIn) yield* signIn(page, "a");
    yield* page.evaluate(`location.href = ${JSON.stringify(path)}`);
    yield* page.until(`location.pathname + location.search === ${JSON.stringify(path)} && document.readyState === "complete"`);
    return { site, browser, page };
  });

const Targets = Schema.decodeUnknownEffect(Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String })) }));

const reached = (hold: Hold) => Effect.orDie(Effect.timeout(hold.reached, Duration.seconds(15)));

describe.each([["open", {}], ["strict", { strict: true }]] as const)("an unsteady page of the %s site in Chrome", (_, options) => {
  const run = runWith(options);

  test("loses a button to an animation when the test says so, and gets it back at another place", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/unsteady/button");
        const [leaves, returns] = [yield* site.stall("leaves"), yield* site.stall("returns")];
        const top = page.evaluate(`document.querySelector("#save").getBoundingClientRect().top`);
        const click = page.evaluate(`document.querySelector("#save").click()`);
        const saved = (times: number) => waitFor("the saves", site.count("saved"), ({ effects }) => effects === times);
        yield* page.evaluate(`window.isAnimated = false; new MutationObserver(([{ target }]) => { isAnimated ||= target.getAnimations().length > 0; }).observe(document.querySelector("#save"), { attributes: true }); 1`);
        const before = Number(yield* top);
        yield* click;
        yield* saved(1);
        yield* leaves.release;
        yield* reached(returns);
        const between = yield* page.evaluate(`[isAnimated, document.querySelector("#save") === null, [...document.querySelectorAll("button")].map((button) => button.textContent).join()].join(" ")`);
        yield* returns.release;
        yield* page.until(`document.querySelector("#save") !== null`);
        const moved = Number(yield* top) - before;
        yield* click;
        yield* saved(2);
        yield* site.stall("leaves").pipe(Effect.flatMap(({ reached: waits }) => Effect.andThen(page.evaluate("location.reload()"), waits)));
        yield* page.until(`document.readyState === "complete"`);
        return { between, isElsewhere: moved > 200, isBackAfterReload: Number(yield* top) === before };
      }),
    );
    expect(seen).toEqual({ between: "true true Share", isElsewhere: true, isBackAfterReload: true });
  });

  test("signs the visitor out when the test says so, shows the form later, and goes on at the same step after the sign-in", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/unsteady/sign-in", true);
        const [signsOut, form] = [yield* site.stall("signs-out"), yield* site.stall("form")];
        const shown = page.evaluate(`[document.querySelector("h1").textContent, ...[...document.querySelectorAll("button, input")].map((element) => element.textContent || element.type)].join()`);
        const session = page.evaluate(`fetch("/session").then(({ status }) => status)`);
        const look = Effect.all([shown, session]);
        const next = (step: number) => Effect.andThen(page.evaluate(`document.querySelector("#next").click()`), page.until(`document.querySelector("#step").textContent === "${step}"`));
        yield* next(2);
        const before = yield* look;
        yield* signsOut.release;
        yield* reached(form);
        const between = yield* look;
        yield* form.release;
        yield* page.until(`document.querySelector("#sign-in") !== null`);
        const asked = yield* look;
        yield* page.evaluate(`document.querySelector("#sign-in button").click()`);
        yield* page.until(`document.querySelector("#next") !== null`);
        const after = yield* look;
        yield* next(3);
        return { before, between, asked, after };
      }),
    );
    expect(seen).toEqual({ before: ["Step 2,Next step", 200], between: ["Step 2", 401], asked: ["Step 2,password,Sign in", 401], after: ["Step 2,Next step", 200] });
  });

  test("shows the form at once to a visitor who comes signed out", async () => {
    const shown = await run(Effect.flatMap(at("/unsteady/sign-in"), ({ page }) => page.evaluate(`document.querySelector("#sign-in") !== null && document.querySelector("#next") === null`)));
    expect(shown).toBe(true);
  });

  test("goes on at the same step in the first window after a sign-in in a second one", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/unsteady/sign-in", true);
        const [signsOut, form] = [yield* site.stall("signs-out"), yield* site.stall("form")];
        const shown = `[document.querySelector("h1").textContent, document.querySelector("#place button").textContent].join()`;
        yield* page.evaluate(`document.querySelector("#next").click()`);
        yield* page.until(`document.querySelector("#step").textContent === "2"`);
        yield* signsOut.release;
        yield* reached(form);
        const second = yield* opened(browser, site.origin);
        yield* second.evaluate(`location.href = ${JSON.stringify(yield* page.evaluate("location.href"))}`);
        yield* second.until(`document.querySelector("#sign-in") !== null`);
        const asked = yield* second.evaluate(shown);
        yield* second.evaluate(`document.querySelector("#sign-in button").click()`);
        yield* second.until(`document.querySelector("#next") !== null`);
        const again = yield* site.stall("signs-out");
        yield* page.evaluate("location.reload()");
        yield* reached(again);
        yield* page.until(`document.querySelector("#next") !== null`);
        return { asked, after: yield* page.evaluate(shown), session: yield* page.evaluate(`fetch("/session").then(({ status }) => status)`) };
      }),
    );
    expect(seen).toEqual({ asked: "Step 2,Sign in", after: "Step 2,Next step", session: 200 });
  });

  test("signs in at a second origin and comes back to the page and the step where it began", async () => {
    const start = "/unsteady/sign-in?at=second&step=2";
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at(start);
        const click = page.evaluate(`document.querySelector("#sign-in button, a#sign-in").click()`);
        yield* click;
        yield* page.until(`location.origin === ${JSON.stringify(site.secondOrigin)} && document.querySelector("#sign-in button") !== null`);
        const asked = (yield* site.secondOriginPaths).filter((visited) => visited !== "/favicon.ico");
        yield* click;
        yield* page.until(`location.origin === ${JSON.stringify(site.origin)} && document.querySelector("#next") !== null`);
        return { asked, address: yield* page.evaluate("location.pathname + location.search"), step: yield* page.evaluate(`document.querySelector("h1").textContent`), session: yield* page.evaluate(`fetch("/session").then(({ status }) => status)`) };
      }),
    );
    expect(seen).toEqual({ asked: ["/unsteady/sign-in"], address: start, step: "Step 2", session: 200 });
  });

  test("adds posts only after the time that the test sets for the answer", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/unsteady/posts");
        yield* site.slowDown("700 millis");
        return yield* page.evaluate(`new Promise((resolve) => {
          const begun = performance.now();
          const list = document.querySelector("#posts");
          new MutationObserver(() => resolve([list.children.length > 3, performance.now() - begun > 690].join())).observe(list, { childList: true });
          document.querySelector("#more").click();
        })`);
      }),
    );
    expect(seen).toBe("true,true");
  });

  test("shows the messages of a socket, also one that came before the page", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        yield* site.live.append("a", { body: "Early" });
        const { page } = yield* at("/unsteady/messages", true, "transportOrigin");
        const shown = page.evaluate(`[...document.querySelectorAll("#messages li")].map((message) => message.textContent)`);
        yield* page.until(`document.querySelectorAll("#messages li").length === 1`);
        const first = yield* shown;
        yield* site.live.heartbeat("a");
        for (const body of ["Hello", "See you at <noon>"]) yield* site.live.append("a", { body });
        yield* page.until(`document.querySelectorAll("#messages li").length >= 3`);
        return [first, yield* shown];
      }),
    );
    expect(seen).toEqual([["Early"], ["Early", "Hello", "See you at <noon>"]]);
  });

  test("waits for the network that one tab has lost, and adds the posts once it is back", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/unsteady/posts");
        const other = yield* opened(browser, site.origin);
        const asked = Effect.map(site.count("limited"), ({ requests }) => requests);
        const reaches = `fetch("/home").then(({ status }) => status, () => "no network")`;
        yield* page.evaluate(`window.told = []; for (const event of ["offline", "online"]) addEventListener(event, () => told.push(event)); 1`);
        const during = yield* Effect.scoped(
          Effect.gen(function* () {
            yield* withoutNetwork(browser, page.targetId);
            yield* page.evaluate(`document.querySelector("#more").click()`);
            yield* page.until(`document.querySelector("#notice").textContent.startsWith("You are offline.")`);
            return { isOnline: yield* page.evaluate("navigator.onLine"), reaches: yield* page.evaluate(reaches), asked: yield* asked, other: yield* other.evaluate(reaches) };
          }),
        );
        yield* page.until(`document.querySelectorAll("#posts li").length === 6`);
        return { during, after: { isOnline: yield* page.evaluate("navigator.onLine"), told: yield* page.evaluate("told"), notice: yield* page.evaluate(`document.querySelector("#notice").textContent`), asked: yield* asked } };
      }),
    );
    expect(seen).toEqual({ during: { isOnline: false, reaches: "no network", asked: 0, other: 200 }, after: { isOnline: true, told: ["offline", "online"], notice: "", asked: 1 } });
  });

  test("asks again after an outage that cut a running request at the site", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/unsteady/posts");
        const asked = (times: number) => waitFor("the requests for posts", site.count("limited"), ({ requests }) => requests === times);
        yield* site.slowDown("1 minute");
        yield* page.evaluate(`document.querySelector("#more").click()`);
        yield* asked(1);
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* withoutNetwork(browser, page.targetId);
            yield* site.stop;
            yield* page.until(`document.querySelector("#notice").textContent.startsWith("You are offline.")`);
            yield* site.slowDown(0);
            yield* site.start;
          }),
        );
        yield* page.until(`document.querySelectorAll("#posts li").length === 6`);
        yield* asked(2);
        return yield* page.evaluate(`document.querySelector("#notice").textContent`);
      }),
    );
    expect(seen).toBe("");
  });

  test("asks for a person while the visitor stays signed in, until a press in any window, and goes on at the same step", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/unsteady/check", true);
        const check = yield* site.stall("check");
        const shown = `fetch("/session").then(({ status }) => [document.querySelector("h1").textContent, document.querySelector("#place button").textContent, status].join())`;
        const next = (step: number) => Effect.andThen(page.evaluate(`document.querySelector("#next").click()`), page.until(`document.querySelector("#step").textContent === "${step}"`));
        yield* next(2);
        yield* check.release;
        yield* page.until(`document.querySelector("#person") !== null`);
        const asked = yield* page.evaluate(shown);
        const second = yield* opened(browser, site.origin);
        yield* second.evaluate(`location.href = ${JSON.stringify(yield* page.evaluate("location.href"))}`);
        yield* second.until(`document.querySelector("#person") !== null`);
        yield* second.evaluate(`document.querySelector("#person").click()`);
        const passed = yield* second.evaluate(shown);
        const again = yield* site.stall("check");
        yield* page.evaluate("location.reload()");
        yield* reached(again);
        yield* page.until(`document.querySelector("#next") !== null`);
        const after = yield* page.evaluate(shown);
        yield* next(3);
        return { asked, passed, after };
      }),
    );
    expect(seen).toEqual({ asked: "Step 2,I am a person,200", passed: "Step 2,Next step,200", after: "Step 2,Next step,200" });
  });

  test("sends a one-time code in a header whose name and value stand nowhere in the page", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { page } = yield* at("/unsteady/code");
        const source = String(yield* page.evaluate(`fetch("/unsteady/code").then((answer) => answer.text())`));
        yield* page.evaluate(`window.sent = []; const ask = fetch; window.fetch = (path, options) => { sent.push(...Object.entries(options.headers).map((header) => header.join(": "))); return ask(path, options); }; document.querySelector("#confirm").click()`);
        yield* page.until(`document.querySelector("#answer").textContent !== ""`);
        return { inSource: ["x-otp", "482913"].filter((text) => source.includes(text)), sent: yield* page.evaluate("sent"), answer: yield* page.evaluate(`document.querySelector("#answer").textContent`) };
      }),
    );
    expect(seen).toEqual({ inSource: [], sent: ["x-otp: 482913"], answer: "Confirmed" });
  });

  test("opens the next page in a new tab and stays where it was", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, browser, page } = yield* at("/unsteady/new-tab");
        const others = Effect.map(Effect.flatMap(browser.call("Target.getTargets"), Targets), ({ targetInfos }) => targetInfos.filter(({ targetId, type, url }) => type === "page" && targetId !== page.targetId && url.startsWith(site.origin)).map(({ url }) => url.replace(site.origin, "")));
        const before = yield* others;
        yield* browser.call("Runtime.evaluate", { expression: `document.querySelector("#open").click()`, userGesture: true }, page.sessionId);
        const opens = yield* waitFor("the new tab", others, (paths) => paths.length > 0);
        return { before, opens, stays: yield* page.evaluate("location.pathname") };
      }),
    );
    expect(seen).toEqual({ before: [], opens: ["/next"], stays: "/unsteady/new-tab" });
  });

  test("adds posts to a list once its rate limit has passed, and nothing before", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/unsteady/posts");
        const posts = page.evaluate(`document.querySelectorAll("#posts li").length`);
        const more = page.evaluate(`document.querySelector("#more").click()`);
        yield* site.limit("1 second", "retry-after");
        yield* page.evaluate(`window.answers = []; const ask = fetch; window.fetch = async (...asked) => { const answer = await ask(...asked); answers.push(answer.status); return answer; }; 1`);
        yield* more;
        yield* page.until("answers.length === 1");
        const before = yield* posts;
        yield* Effect.sleep(Duration.millis(1050));
        yield* more;
        yield* page.until(`document.querySelectorAll("#posts li").length > 3`);
        return { answers: yield* page.evaluate("answers.join()"), before, after: yield* posts };
      }),
    );
    expect(seen).toEqual({ answers: "429,200", before: 3, after: 6 });
  });

  test("shows the text of a rate limit beside the list, and drops it with the next posts", async () => {
    const seen = await run(
      Effect.gen(function* () {
        const { site, page } = yield* at("/unsteady/posts");
        const shown = page.evaluate(`[document.querySelector("#notice").textContent, document.querySelectorAll("#posts li").length]`);
        const more = page.evaluate(`document.querySelector("#more").click()`);
        yield* site.limit("1 second", "text");
        yield* more;
        yield* page.until(`document.querySelector("#notice").textContent !== ""`);
        const before = yield* shown;
        yield* Effect.sleep(Duration.millis(1050));
        yield* more;
        yield* page.until(`document.querySelectorAll("#posts li").length > 3`);
        return { before, after: yield* shown };
      }),
    );
    expect(seen).toEqual({ before: ["You are asking too often. Try again in 1 second.", 3], after: ["", 6] });
  });
});
