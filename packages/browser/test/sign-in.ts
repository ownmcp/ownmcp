import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, PubSub } from "effect";
import { factorPath, form, launchPath, opensTheApp, type Plan, probeScheme, providerForm, type School, sendsItself, titled, wideLink, withSchool } from "../../../fixtures/site/school.ts";
import { locate } from "../locator.ts";
import { Paused } from "../paused.ts";
import { signInLayout } from "../profile.ts";
import { signInWindows } from "../sign-in-window.ts";
import { type Program, registered } from "./programs.ts";
import { removeOnceReleased } from "./removal.ts";
import { attempt, attemptIn, type Case, folders, startsWithout, watchedMs } from "./sign-in-attempt.ts";
import type { Person } from "./sign-in-person.ts";
import type { Event } from "../supervisor.ts";
import { holders, run, withData, withEnvironment } from "./support.ts";

let directory = "";
let program: Program;
let restore = async () => {};

beforeAll(async () => {
  directory = mkdtempSync(path.join(tmpdir(), "ownmcp-programs-"));
  program = await registered(directory);
  const { promise: over, resolve: end } = Promise.withResolvers<void>();
  const held = withEnvironment(program.environment, () => over);
  restore = async () => {
    end();
    await held;
  };
}, 120_000);

afterAll(async () => {
  await restore();
  await program.remove();
  await removeOnceReleased(directory);
}, 60_000);

const connected = { outcome: "connected", left: [], leaked: [] };

const ended = (outcome: string) => ({ ...connected, outcome });

const outcomeOf = async (one: Case) => {
  const { outcome, left, leaked } = await attempt(one, program);
  return { outcome, left, leaked };
};

const beside = async (one: Case) => {
  const [control, { outcome, left, leaked, watched }] = await Promise.all([startsWithout(one, program), attempt(one, program)]);
  return { control, outcome, left, leaked, starts: await watched };
};

const neverStarts = (outcome: string) => ({ ...ended(outcome), control: "started", starts: 0 });

const waits: Plan = { form: "" };

const signedInThen = (act: (page: Awaited<ReturnType<Person["page"]>>, school: School, person: Person) => Promise<unknown>) => async (person: Person, school: School) => {
  const page = await person.page("sign in");
  school.signedIn = true;
  await act(page, school, person);
};

const afterwards = (act: (page: Awaited<ReturnType<Person["page"]>>, school: School, person: Person) => Promise<unknown>, served: (school: School) => boolean) =>
  signedInThen(async (page, school, person) => {
    await act(page, school, person);
    for (const deadline = Date.now() + 20_000; !served(school); await Bun.sleep(100)) if (Date.now() > deadline) throw new Error("the launch page was never asked");
    await Bun.sleep(watchedMs);
    await person.leaves();
  });

const launches = ({ seen }: School) => seen.filter(({ served }) => served === launchPath).length;

const frames = (asked: { readonly served: string }, school: School) => {
  if (asked.served === "/outer") return titled("outer", `<iframe src="${school.provider}/frame"></iframe>`);
  if (asked.served === "/hop") return Bun.sleep(1_500).then(() => ({ location: school.launch }));
  return asked.served === "/hop-confirmed" ? { location: `${school.launch}&confirmed=1` } : titled("frame", `<script>location.href = ${JSON.stringify(school.launch)}</script>`);
};

describe("the address of the app", () => {
  test.concurrent("comes back whole, and the program that owns its scheme never starts while Chrome still runs", async () => {
    const instrument: Case["instrument"] = (chrome) => ({
      ...chrome,
      call: (method, ...rest) => (method === "Fetch.fulfillRequest" || method === "Fetch.continueResponse" ? Effect.tap(chrome.call(method, ...rest), () => Effect.sleep(4_000)) : chrome.call(method, ...rest)),
    });
    expect(await beside({ instrument })).toEqual(neverStarts("connected"));
  });

  test.concurrent("with another scheme than the named one ends the attempt, and its program never starts", async () => {
    const { outcome, left, leaked, watched } = await attempt({ page: () => ({ scheme: "moodlemobile" }) }, program);
    expect({ outcome, left, leaked, starts: await watched }).toEqual({ ...ended("badAddress"), starts: 0 });
  });

  const opened = (expression: (school: School) => string): Case => ({ plan: waits, elsewhere: frames, act: signedInThen((page, school) => page.evaluate(expression(school))) });
  const goesTo = (address: (school: School) => string) => opened((school) => `location.href = ${JSON.stringify(address(school))}`);

  test.concurrent.each([
    ["in a second window", opened(({ launch }) => `window.open(${JSON.stringify(launch)}); true`)],
    ["in a frame of another origin", opened(({ provider }) => `document.body.innerHTML = '<iframe src="${provider}/frame"></iframe>'; true`)],
    ["in a frame inside a second window", opened(({ provider }) => `window.open("${provider}/outer"); true`)],
    ["at the host with a name in front", goesTo(({ launch }) => launch.replace("//", "//x@"))],
    ["at the host with a dot behind", goesTo(({ launch }) => launch.replace(".localhost:", ".localhost.:"))],
    ["at another spelling of the launch page", goesTo(({ launch }) => launch.replace("launch.php", "%6Caunch.php"))],
    ["without encryption for a school that has it", { page: ({ site }: School) => ({ site: site.replace("http:", "https:") }) }],
  ] satisfies ReadonlyArray<readonly [string, Case]>)("is taken %s, and the program never starts", async (_, one) => {
    expect(await beside(one)).toEqual(neverStarts("connected"));
  });
});

describe("a link that the person opens in a new tab or window", () => {
  const linked = (address: (school: School) => string, open: (page: Awaited<ReturnType<Person["page"]>>) => Promise<unknown>): Case => ({
    plan: waits,
    elsewhere: frames,
    act: signedInThen(async (page, school) => {
      await page.evaluate(`document.body.innerHTML = ${JSON.stringify(wideLink(address(school)))}; true`);
      await open(page);
    }),
  });
  const launch = ({ launch }: School) => launch;

  test.concurrent.each([
    ["a middle click", linked(launch, (page) => page.mouse({ button: "middle" }))],
    ["a click with Ctrl or Command", linked(launch, (page) => page.mouse({ with: "control" }))],
    ["a click with Shift", linked(launch, (page) => page.mouse({ with: "shift" }))],
    ["a middle click on another origin that leads to the launch page later", linked(({ provider }) => `${provider}/hop`, (page) => page.mouse({ button: "middle" }))],
  ] satisfies ReadonlyArray<readonly [string, Case]>)("by %s: the address is taken, and the program never starts", async (_, one) => {
    expect(await beside(one)).toEqual(neverStarts("connected"));
  });

  test.concurrent("by a middle click to a launch page that opens the app itself: it is refused, and the program never starts", async () => {
    const act = afterwards(
      async (page, school) => {
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(wideLink(`${school.launch}&confirmed=1`))}; true`);
        await page.mouse({ button: "middle" });
      },
      (school) => launches(school) > 1,
    );
    expect(await beside({ plan: waits, act })).toEqual(neverStarts("closed"));
  });

  test.each([
    ["for a new tab", "tab"],
    ["for an Incognito window", "incognito"],
  ] as const)("by the menu entry %s: the address is taken, and the program never starts", async (_, entry) => {
    const one = linked(launch, (page) => page.chooses(entry));
    const control = await startsWithout(one, program);
    const { outcome, left, leaked, watched } = await attempt(one, program);
    expect({ control, outcome, left, leaked, starts: await watched }).toEqual(neverStarts("connected"));
  });
});

describe("a page of the school that opens the app itself after the sign-in", () => {
  const spellings = ["/admin/tool/mobile/launch.php", "/admin/tool/mobile/%6Caunch.php", "/admin/tool/%2F../tool/mobile/launch.php", "/admin/tool/x%2F..%2Fmobile/launch.php", "/login/..%2Fadmin/tool/mobile/launch.php"];

  test.concurrent.each(spellings)("is refused at %s, and the program never starts", async (spelling) => {
    const act = afterwards(
      (page, school) => page.evaluate(`location.href = ${JSON.stringify(`${spelling}${new URL(school.launch).search}&confirmed=1`)}`),
      (school) => launches(school) > 1,
    );
    expect(await beside({ plan: waits, act })).toEqual(neverStarts("closed"));
  });

  test.concurrent.each(["prefetch", "prerender"])("is refused after a page asked Chrome to %s it, and the program never starts", async (kind) => {
    const act = afterwards(
      async (page, school) => {
        const address = `${school.launch}&confirmed=1`;
        const rules = JSON.stringify({ [kind]: [{ source: "list", urls: [address], eagerness: "immediate" }] });
        await page.evaluate(`document.body.innerHTML = ${JSON.stringify(wideLink(address))}; document.head.append(Object.assign(document.createElement("script"), { type: "speculationrules", textContent: ${JSON.stringify(rules)} })); true`);
        await Bun.sleep(3_000);
        await page.mouse();
      },
      (school) => launches(school) > 1,
    );
    expect(await beside({ plan: { ...waits, pages: { [launchPath]: ({ query }, { key }) => (query.has("confirmed") ? { ...(opensTheApp(key) as object), headers: { "cache-control": "private, max-age=600" } } : undefined) } }, act })).toEqual(neverStarts("closed"));
  });
});

describe("a service worker of the school", () => {
  const worker = `self.addEventListener("install", () => self.skipWaiting()); self.addEventListener("activate", (event) => event.waitUntil(clients.claim())); self.addEventListener("fetch", (event) => event.respondWith(fetch(event.request)));`;
  const registers = `navigator.serviceWorker.register("/sw.js", { scope: "/" }).then(() => navigator.serviceWorker.ready).then(() => "runs", () => "refused")`;
  const plan: Plan = { ...waits, pages: { "/sw.js": () => ({ script: worker }) } };

  test.concurrent.each([
    ["in the same tab", "", false],
    ["in a new tab", "", true],
    ["in the same tab, with a page that opens the app itself", "&confirmed=1", false],
    ["in a new tab, with a page that opens the app itself", "&confirmed=1", true],
  ] as const)("never starts, and the launch page is held %s", async (_, more, newTab) => {
    const states: Array<unknown> = [];
    const goes = async (page: Awaited<ReturnType<Person["page"]>>, school: School) => {
      states.push(await page.evaluate(registers));
      await page.evaluate(`document.body.innerHTML = ${JSON.stringify(wideLink(`${school.launch}${more}`))}; true`);
      await page.mouse(newTab ? { button: "middle" } : {});
    };
    const act = more === "" ? signedInThen(goes) : afterwards(goes, (school) => launches(school) > 1);
    const observed = await beside({ plan, act });
    expect({ ...observed, states: states.toSorted() }).toEqual({ ...neverStarts(more === "" ? "connected" : "closed"), states: ["refused", "runs"] });
  });
});

describe("a shown page that opens an app by itself", () => {
  const own = ({ id }: School) => `${probeScheme}://x?run=${id}`;
  const factorForm = form("", `<input name="verificationcode" value="123456">`, "");

  test.concurrent.each([
    ["the sign-in page", "a script", {}],
    ["the sign-in page", "a link", {}],
    ["the form of the second factor", "a script", { factor: "auth.php" }],
    ["the form of the second factor", "a link", { factor: "auth.php" }],
  ] as const)("%s, by %s: Chrome asks first, the program never starts, and the attempt goes on", async (where, how, more) => {
    const act = async (person: Person, school: School) => {
      if (where !== "the sign-in page") await (await person.page("sign in")).sends();
      const page = await person.page(where === "the sign-in page" ? "sign in" : "second factor");
      await page.evaluate(how === "a script" ? `location.href = "${own(school)}"` : `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(wideLink(own(school)))}); true`);
      if (how === "a link") await page.mouse();
      await Bun.sleep(watchedMs);
      await page.sends();
      if (where === "the sign-in page") return;
    };
    const plan: Plan = { ...waits, ...more, pages: { [factorPath]: ({ method }) => (method === "GET" ? titled("second factor", factorForm) : undefined) } };
    const saved: Case = { plan, act };
    const [control, { outcome, left, leaked, watched }] = await Promise.all([startsWithout(saved, program), attempt({ ...saved, unsaved: true }, program)]);
    expect({ control, outcome, left, leaked, starts: await watched }).toEqual(neverStarts("connected"));
  });
});

describe.skipIf(process.platform !== "linux")("a person who lets Chrome open the program", () => {
  const addressOf = ({ id }: School) => `${probeScheme}://token=x?run=${id}`;
  const accepts = (how: "once" | "always") => async (person: Person, school: School) => {
    const page = await person.page("sign in");
    const before = program.starts(school.id);
    await page.opensTheProgram(addressOf(school), how);
    for (const deadline = Date.now() + 10_000; program.starts(school.id) === before; await Bun.sleep(100)) if (Date.now() > deadline) throw new Error("the program never started");
    await page.sends();
  };
  const leadsThere = async (person: Person, school: School) => {
    const page = await person.page("sign in");
    await page.evaluate(`location.href = "${addressOf(school)}"`);
    await Bun.sleep(watchedMs);
    await page.sends();
  };

  test("starts it, and the attempt goes on without this address and names it nowhere", async () => {
    const { outcome, left, leaked, watched } = await attempt({ plan: waits, unsaved: true, act: accepts("once") }, program);
    expect({ outcome, left, leaked, starts: await watched }).toEqual({ ...connected, starts: 1 });
  });

  test("for always, starts it in this attempt alone", async () => {
    const observed = await withData((data) =>
      withSchool(waits, async (school) => {
        const outcomeWith = async (act: NonNullable<Case["act"]>) => {
          school.signedIn = false;
          const { outcome } = await attemptIn(data, { plan: waits, unsaved: true, act }, school, program);
          return { outcome, starts: program.starts(school.id) };
        };
        return [await outcomeWith(accepts("always")), await outcomeWith(leadsThere)];
      }),
    );
    expect(observed).toEqual([
      { outcome: "connected", starts: 1 },
      { outcome: "connected", starts: 1 },
    ]);
  });
});

describe("the second factor of the school", () => {
  const cancels = titled("second factor", form("", `<input name="logout" value="1">`, sendsItself));
  const cancelling: Plan = { factor: "auth.php", pages: { [factorPath]: ({ method }) => (method === "GET" ? cancels : undefined) } };

  test.concurrent.each([
    ["its form at the exact address is shown", { factor: "auth.php" }, "connected"],
    ["the page that sets it up is refused", { factor: "action.php" }, "factorSetup"],
    ["an address below its form is refused", { factor: "auth.php/x" }, "leadsElsewhere"],
    ["the cancelled one ends the attempt", cancelling, "cancelled"],
    ["a school whose server protects everything, without a second factor", { protected: true }, "connected"],
    ["a school whose server protects everything, with a second factor", { protected: true, factor: "auth.php" }, "connected"],
    ["a school whose server protects everything, with a cancelled one", { ...cancelling, protected: true }, "cancelled"],
  ] satisfies ReadonlyArray<readonly [string, Plan, string]>)("%s", async (_, plan, outcome) => {
    expect(await outcomeOf({ plan })).toEqual(ended(outcome));
  });

  test.concurrent("a new try after a cancelled one connects", async () => {
    const outcomes = await withData(async (data) => {
      const outcomeWith = (plan: Plan) => withSchool(plan, async (school) => (await attemptIn(data, { plan }, school, program)).outcome);
      return [await outcomeWith(cancelling), await outcomeWith({ factor: "auth.php" })];
    });
    expect(outcomes).toEqual(["cancelled", "connected"]);
  });
});

describe("a school that leads elsewhere or answers with an error", () => {
  const always = (reply: ReturnType<typeof titled>): Plan => ({ pages: { [launchPath]: () => reply } });
  const failing = (status: number) => ({ ...(titled("an error") as object), status });
  const changes: Plan = { launch: ({ site }) => ({ location: `${site}/login/change_password.php` }), pages: { "/login/change_password.php": () => titled("change password") } };

  test.concurrent.each([
    ["the first address answers 503", always(failing(503)), "notOpen 503"],
    ["the first address answers 200 with an error page", always(titled("an error")), "notOpen 200"],
    ["the first address never answers", always("neverAnswers"), "noAnswer"],
    ["the connection breaks at the first address", always("breaks"), "noAnswer"],
    ["the connection breaks at the sent form", { pages: { "/login/index.php": ({ method }) => (method === "POST" ? "breaks" : undefined) } }, "noAnswer"],
    ["the connection breaks at the launch page after the sign-in", { launch: () => "breaks" }, "noAnswer"],
    ["the launch page answers 404 after the sign-in", { launch: () => failing(404) }, "noKey"],
    ["the launch page answers 503 after the sign-in", { launch: () => failing(503) }, "failed 503"],
    ["the return from a university answers 500", { protected: true, pages: { "/Shibboleth.sso/SAML2/POST": () => failing(500) } }, "failed 500"],
    ["a password has to be changed", changes, "leadsElsewhere"],
    ["a password has to be changed at a school whose server protects everything", { ...changes, protected: true }, "leadsElsewhere"],
    ["the launch page leads to a script", { launch: () => ({ location: "javascript:alert(1)" }) }, "badAddress"],
    ["the launch page leads to data", { launch: () => ({ location: "data:text/html,x" }) }, "badAddress"],
    ["the launch page leads to text that is no address, which Chrome refuses itself", { launch: () => ({ location: "https://[" }) }, "noAnswer"],
    ["the sign-in page lies under the path of the school", { base: "/moodle" }, "connected"],
    ["the sign-in page lies beside the path of the school", { base: "/moodle", pages: { [`/moodle${launchPath}`]: () => ({ location: "/login/index.php" }) } }, "leadsElsewhere"],
  ] satisfies ReadonlyArray<readonly [string, Plan, string]>)("%s", async (_, plan, outcome) => {
    expect(await outcomeOf({ plan })).toEqual(ended(outcome));
  });

  test.concurrent.each([
    ["at once", "/sso"],
    ["after a page of its own", "/chosen"],
  ] as const)("a university that leads back by a redirect to another page of the school, %s", async (_, from) => {
    const elsewhere = ({ served }: { readonly served: string }, { site, provider }: School) => (served === from ? { location: `${site}/my/index.php` } : titled("identity provider", `<script>location.href = "${provider}/chosen"</script>`));
    expect(await outcomeOf({ plan: { protected: true, pages: { "/my/index.php": () => titled("overview") } }, elsewhere })).toEqual(ended("leadsElsewhere"));
  });

  test.concurrent("a launch page that opens the app itself after the form gives no key, and the program never starts", async () => {
    expect(await beside({ plan: { protected: true, launch: ({ key }) => opensTheApp(key) } })).toEqual(neverStarts("noKey"));
  });
});

describe("the sign-in page", () => {
  test.concurrent("stays after a click on a page elsewhere at the school, and the sign-in after it connects", async () => {
    const titles: Array<ReadonlyArray<string>> = [];
    const act = async (person: Person, { seen }: School) => {
      const page = await person.page("sign in");
      await page.mouse();
      while (!seen.some(({ served }) => served === "/admin/tool/dataprivacy/summary.php")) await Bun.sleep(50);
      await Bun.sleep(1_000);
      titles.push(await person.titles());
      await page.sends();
    };
    const observed = await outcomeOf({ plan: { ...waits, more: wideLink("/admin/tool/dataprivacy/summary.php") }, act });
    expect({ ...observed, titles }).toEqual({ ...connected, titles: [["sign in"]] });
  });

  test.concurrent("runs its worker", async () => {
    const act = async (person: Person, { seen }: School) => {
      const page = await person.page("sign in");
      for (const deadline = Date.now() + 10_000; !seen.some(({ served }) => served === "/login/worked"); await Bun.sleep(50)) if (Date.now() > deadline) throw new Error("the worker never ran");
      await page.sends();
    };
    const pages: Plan["pages"] = { "/login/worker.js": () => ({ script: `fetch("/login/worked")` }) };
    expect(await outcomeOf({ plan: { ...waits, more: `<script>new Worker("/login/worker.js")</script>`, pages }, act })).toEqual(connected);
  });
});

describe("a file that a page offers", () => {
  const file = { page: "invented", headers: { "content-type": "application/octet-stream", "content-disposition": "attachment" } };
  const goesTo = (address: (school: School) => string) => (school: School) => `location.href = ${JSON.stringify(address(school))}; true`;

  test.concurrent.each([
    ["from another host", goesTo(({ provider }) => `${provider}/invented.bin`)],
    ["from the sign-in pages of the school", goesTo(({ site }) => `${site}/login/invented.bin`)],
    ["that it makes itself", () => `{ const link = document.createElement("a"); link.href = URL.createObjectURL(new Blob(["invented"])); link.download = "invented.bin"; link.click(); } true`],
  ] satisfies ReadonlyArray<readonly [string, (school: School) => string]>)("%s is never saved, and the sign-in after it connects", async (_, offers) => {
    const offered = async (instrument?: Case["instrument"]) => {
      const downloads = mkdtempSync(path.join(directory, "downloads-"));
      let saved = 0;
      const act = async (person: Person, school: School) => {
        await (await person.page("sign in")).evaluate(offers(school));
        for (const deadline = Date.now() + watchedMs; saved === 0 && Date.now() < deadline; await Bun.sleep(100)) saved = readdirSync(downloads).length;
        const page = await person.page("sign in");
        school.signedIn = true;
        await page.evaluate(`location.href = ${JSON.stringify(school.launch)}; true`);
      };
      const pages = { "/login/invented.bin": () => file };
      return { outcome: await outcomeOf({ plan: { ...waits, pages }, elsewhere: () => file, downloads, act, ...(instrument === undefined ? {} : { instrument }) }), saved: saved > 0 };
    };
    const allowing: Case["instrument"] = (chrome) => ({ ...chrome, call: (method, ...rest) => (method === "Browser.setDownloadBehavior" ? Effect.succeed({}) : chrome.call(method, ...rest)) });
    const [control, own] = await Promise.all([offered(allowing), offered()]);
    expect({ control, own }).toEqual({ control: { outcome: connected, saved: true }, own: { outcome: connected, saved: false } });
  });
});

describe("an answer of the school that nobody can judge", () => {
  const changed = (one: Paused, kind: "throws" | "unreadable") =>
    kind === "unreadable"
      ? new Paused({ ...one, at: "unreadable" })
      : (Object.create(one, {
          at: {
            get: () => {
              throw new Error("invented");
            },
          },
        }) as Paused);
  const instrumentWith =
    (kind: "throws" | "unreadable", hits: (one: Paused) => boolean): NonNullable<Case["instrument"]> =>
    (chrome) => ({
      ...chrome,
      events: Effect.gen(function* () {
        const passed = (event: Event): Event => (event.skipped !== true && event.params instanceof Paused && hits(event.params) ? { ...event, params: changed(event.params, kind) } : event);
        const heard = yield* chrome.events;
        const events = yield* PubSub.unbounded<Event>();
        const told = yield* PubSub.subscribe(events);
        yield* Effect.forkScoped(Effect.forever(Effect.flatMap(PubSub.take(heard), (event) => PubSub.publish(events, passed(event)))));
        return told;
      }),
    });

  test.concurrent.each(["throws", "unreadable"] as const)("is refused as a page, the attempt ends, and the program never starts: %s", async (kind) => {
    const one: Case = { instrument: instrumentWith(kind, ({ leads }) => leads?.to === "app") };
    const [control, { outcome, left, leaked, calls, watched }] = await Promise.all([startsWithout(one, program), attempt(one, program)]);
    expect({ control, outcome, left, leaked, starts: await watched, refused: calls.includes("Fetch.failRequest"), taken: calls.includes("Fetch.fulfillRequest") }).toEqual({ ...neverStarts("badAddress"), refused: true, taken: false });
  });

  test.concurrent.each(["throws", "unreadable"] as const)("is refused as any other request, and the attempt goes on: %s", async (kind) => {
    const states: Array<unknown> = [];
    const act = async (person: Person) => {
      const page = await person.page("sign in");
      states.push(await page.evaluate(`fetch("/theme/style.css").then(() => "loaded", () => "refused")`));
      await page.sends();
    };
    const observed = await outcomeOf({ plan: waits, act, instrument: instrumentWith(kind, ({ type }) => type !== "Document") });
    expect({ ...observed, states }).toEqual({ ...connected, states: ["refused"] });
  });
});

describe("the window of the sign-in", () => {
  test("comes back when its caller raises it", async () => {
    const { promise: raising, resolve } = Promise.withResolvers<() => Promise<void>>();
    const states: Array<boolean> = [];
    const act = async (person: Person) => {
      const page = await person.page("sign in");
      await page.minimizes();
      states.push(await page.isIn("minimized"));
      await (await raising)();
      states.push(await page.isIn("normal"));
      await page.sends();
    };
    const observed = await outcomeOf({ plan: waits, act, opened: async (raise) => resolve(raise) });
    expect({ ...observed, states }).toEqual({ ...connected, states: [true, true] });
  });
});

describe("what a sign-in leaves behind", () => {
  test.concurrent("a typed password, a typed code and the cookie reach the school, and no event, log or error has them", async () => {
    const [password, code, cookie] = ["typed-password", "typed-code", "invented-cookie"];
    const act = async (person: Person) => {
      const page = await person.page("sign in");
      await page.types("password", password);
      await page.sends();
      const factor = await person.page("second factor");
      await factor.types("code", code);
      await factor.sends();
    };
    const pages: Plan["pages"] = {
      "/login/index.php": ({ method }, school) => {
        if (method === "GET") return undefined;
        school.signedIn = true;
        return { location: school.launch, headers: { "set-cookie": `MoodleSession=${cookie}; Path=/; HttpOnly` } };
      },
    };
    const { outcome, left, leaked, seen, calls } = await attempt({ plan: { ...waits, factor: "auth.php", pages }, act, secrets: () => [password, code, cookie] }, program);
    const bodies = seen.map(({ body }) => body).join();
    expect({ outcome, left, leaked, sent: [password, code].filter((secret) => bodies.includes(secret)) }).toEqual({ ...connected, sent: [password, code] });
    expect(calls.filter((call) => call !== "Target.getTargets")).toEqual(["Browser.setDownloadBehavior", "Fetch.continueResponse", "Fetch.enable", "Fetch.fulfillRequest", "Target.createTarget"]);
  });

  test.concurrent("a ticket in a redirect goes on, and no event, log or error has it", async () => {
    const ticket = "one-time-ticket";
    const pages: Plan["pages"] = {
      "/Shibboleth.sso/SAML2/POST": (_, school) => {
        school.passedServer = true;
        return { location: `${school.provider}/ticket?ticket=${ticket}` };
      },
      "/auth/return.php": (_, { launch }) => ({ location: launch }),
    };
    const elsewhere = ({ served }: { readonly served: string }, school: School) => (served === "/ticket" ? { location: `${school.site}/auth/return.php?ticket=${ticket}` } : providerForm(school));
    const { outcome, left, leaked, seen } = await attempt({ plan: { protected: true, pages }, elsewhere, secrets: () => [ticket] }, program);
    expect({ outcome, left, leaked, arrived: seen.some(({ query }) => query.get("ticket") === ticket) }).toEqual({ ...connected, arrived: true });
  });

  test.concurrent("a second address that is held when the window closes starts no program", async () => {
    const instrument: Case["instrument"] = (chrome, school) => ({
      ...chrome,
      call: (method, params, ...rest) => {
        const answer = chrome.call(method, params, ...rest);
        if (method !== "Fetch.fulfillRequest") return answer;
        const second = Effect.promise(async () => {
          while (launches(school) < 2) await Bun.sleep(50);
          await Bun.sleep(1_000);
        });
        return Effect.andThen(Effect.andThen(chrome.call("Target.createTarget", { url: school.launch }), second), answer);
      },
    });
    const { outcome, left, leaked, watched } = await attempt({ plan: { signedIn: true }, instrument }, program);
    expect({ outcome, left, leaked, starts: await watched }).toEqual({ ...connected, starts: 0 });
  });

  test.concurrent("the folder of a killed process has the address in its cache, and nothing of it is left after the next cleaning", async () => {
    const cached: Plan = { launch: ({ key }) => ({ location: key, headers: { "cache-control": "private, max-age=600" } }) };
    const observed = await withSchool(cached, (school) =>
      withData(async (data) => {
        const { executable } = await run(locate);
        const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "sign-in-child.ts"), executable, data, school.site, school.launch], { stdin: "ignore", stdout: "pipe", stderr: "inherit", env: { ...process.env, TELL_AFTER: "Fetch.fulfillRequest" } });
        const { value } = await child.stdout.getReader().read();
        expect(new TextDecoder().decode(value)).toContain("pid");
        child.kill("SIGKILL");
        await child.exited;
        const [folder = "none"] = folders(data);
        const layout = signInLayout(data, folder);
        for (const deadline = Date.now() + 20_000; (await holders(layout)).length > 0 && Date.now() < deadline; ) await Bun.sleep(100);
        const files = readdirSync(layout.root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
        const holding = files.filter((entry) => readFileSync(path.join(entry.parentPath, entry.name)).includes(school.id));
        await run(signInWindows(data).clear);
        return { cached: holding.length > 0, left: folders(data) };
      }),
    );
    expect(observed).toEqual({ cached: true, left: [] });
  });
});
