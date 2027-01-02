import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { Cause, Deferred, Effect, Exit, Fiber, Logger, Option, PubSub, Redacted } from "effect";
import { Refused } from "./errors.ts";
import { Paused, type SignInPage } from "./paused.ts";
import { signInLayout } from "./profile.ts";
import { type SignInOptions, signInWindows } from "./sign-in-window.ts";
import type { Event, Generation } from "./supervisor.ts";
import { alive, hearsAll, holders, run, standInExecutable, undeletable, withData } from "./test/support.ts";

const page: SignInPage = { site: "https://school.example", address: "https://school.example/admin/tool/mobile/launch.php?passport=own", scheme: "site" };

const login = "https://school.example/login/index.php";

const held = (requestId: string, url: string, answer: object = { responseStatusCode: 200 }, request: object = {}) => ({
  method: "Fetch.requestPaused",
  params: { requestId, request: { url, method: "GET", headers: {}, ...request }, frameId: "frame", resourceType: "Document", ...answer },
});

const leading = (location: string) => ({ responseStatusCode: 302, responseHeaders: [{ name: "location", value: location }] });

const key = "app://token=invented-key";

const taken = held("key", page.address, leading(key));

const foldersIn = (data: string) => (existsSync(path.join(data, "sign-in")) ? readdirSync(path.join(data, "sign-in")) : []);

type Told = { readonly calls: Array<string>; readonly heard: Array<string>; readonly logged: Array<string> };

const speaking =
  (told: Told, frames: ReadonlyArray<object>, filler = 0) =>
  (chrome: Generation) =>
    Effect.gen(function* () {
      yield* hearsAll(chrome, (event) => void told.heard.push(`${JSON.stringify(event)} ${inspect(event, { depth: 9, showHidden: true })}`));
      const scope = yield* Effect.scope;
      const says = chrome.call("Stand.says", { frames: frames.map((frame) => JSON.stringify(frame)), filler });
      return {
        ...chrome,
        call: (method, params, sessionId, within) => {
          told.calls.push([method, ...Object.entries(params ?? {}).flatMap(([name, value]) => (name === "requestId" || name === "responseCode" || name === "behavior" ? [value] : []))].join(" "));
          return Effect.tap(chrome.call(method, params, sessionId, within), () => (method === "Target.createTarget" ? Effect.forkIn(Effect.ignore(says), scope) : Effect.void));
        },
      } satisfies Generation;
    });

const attempted = async (data: string, frames: ReadonlyArray<object>, { filler, ...more }: Partial<SignInOptions<never>> & { readonly filler?: number } = {}) => {
  const told: Told = { calls: [], heard: [], logged: [] };
  const attempt = signInWindows(data).signIn({ executable: standInExecutable(data, "obedient"), admission: Effect.void, page, instrument: speaking(told, frames, filler), ...more });
  const logger = Logger.make(({ message, cause }) => void told.logged.push(`${inspect(message)} ${Cause.pretty(cause)}`));
  const exit = await run(Effect.provide(Effect.exit(attempt), Logger.layer([logger])));
  const outcome = Exit.isSuccess(exit) ? Redacted.value(exit.value) : Option.match(Exit.findErrorOption(exit), { onNone: () => "a defect", onSome: (error) => (error._tag === "SignInEnded" ? error.reason : error._tag) });
  return { ...told, outcome, text: [...told.heard, ...told.logged, inspect(exit, { depth: 9 }), JSON.stringify(exit)].join("\n") };
};

const decided = (calls: ReadonlyArray<string>) => calls.filter((call) => /^Fetch\.(?!enable)/u.test(call));

describe("what a held answer leaves behind", () => {
  test("the address of the app comes back whole, and no event, log or error has it, the password, the code, a cookie or a ticket", async () => {
    await withData(async (data) => {
      const form = "username=invented&password=invented-password&code=123456";
      const secrets = ["invented-password", "123456", "invented-cookie", "invented-ticket", "invented-key"];
      const encoded = Buffer.from(form).toString("base64");
      const headers = { Cookie: "MoodleSession=invented-cookie" };
      const posted = { method: "POST", hasPostData: true, postData: form, postDataEntries: [{ bytes: encoded }], headers };
      const ticket = `https://idp.example/sso?ticket=invented-ticket`;
      const frames = [
        held("first", page.address, leading(login)),
        held("form", login, { ...leading(ticket), responseHeaders: [...leading(ticket).responseHeaders, { name: "set-cookie", value: "MoodleSession=invented-cookie" }] }, posted),
        held("back", "https://school.example/auth/return.php?ticket=invented-ticket", leading(page.address), posted),
        { method: "Fetch.requestPaused", params: { requestId: "unreadable", request: { ...posted, url: 7 }, resourceType: "Image" } },
        taken,
      ];
      const { outcome, text, heard, calls, logged } = await attempted(data, frames);
      expect({ outcome, held: heard.length, decided: decided(calls), logged }).toEqual({
        outcome: key,
        held: expect.any(Number),
        decided: ["Fetch.continueResponse first", "Fetch.continueResponse form", "Fetch.continueResponse back", "Fetch.failRequest unreadable", "Fetch.fulfillRequest key 200"],
        logged: [],
      });
      expect(heard.filter((event) => event.includes("Fetch.requestPaused"))).toHaveLength(frames.length);
      expect([...secrets, encoded].filter((secret) => text.replaceAll(key, "").includes(secret))).toEqual([]);
    });
  }, 40_000);

  test("a held request without an id ends the attempt, and its content is in no error and no log", async () => {
    await withData(async (data) => {
      const { outcome, text } = await attempted(data, [{ method: "Fetch.requestPaused", params: { request: { postData: "invented-password" } } }]);
      expect({ outcome, leaks: text.includes("invented-password"), left: foldersIn(data) }).toEqual({ outcome: "chromeEnded", leaks: false, left: [] });
    });
  }, 40_000);

  test("a held answer over the limit of a message ends the attempt", async () => {
    await withData(async (data) => {
      const { outcome } = await attempted(data, [held("large", login, undefined, { method: "POST", postData: "$filler" })], { filler: 17 * 1024 * 1024 });
      expect({ outcome, left: foldersIn(data) }).toEqual({ outcome: "chromeEnded", left: [] });
    });
  }, 40_000);
});

test.each([
  ["a page", "Document", "badAddress", ["Fetch.failRequest unjudged"]],
  ["any other request", "Image", key, ["Fetch.failRequest unjudged", "Fetch.fulfillRequest key 200"]],
] as const)("a decision that throws refuses %s, and ends the attempt for a page alone", async (_, type, expected, answered) => {
  await withData(async (data) => {
    const told: Told = { calls: [], heard: [], logged: [] };
    const fails = () => {
      throw new Error("invented");
    };
    const throwing = Object.create(Paused.prototype, { id: { value: "unjudged" }, type: { value: type }, at: { get: fails } }) as Paused;
    const address = new Paused({ id: "key", method: "GET", type: "Document", workerScript: false, follows: false, status: 302, broke: undefined, at: "launch", leads: { to: "app", address: Redacted.make(key) } });
    const { outcome } = await attempted(data, [], {
      instrument: (chrome) =>
        Effect.gen(function* () {
          const events = yield* PubSub.unbounded<Event>({ replay: 2 });
          for (const params of [throwing, address]) yield* PubSub.publish(events, { method: "Fetch.requestPaused", params });
          return { ...(yield* speaking(told, [])(chrome)), events: PubSub.subscribe(events) };
        }),
    });
    expect({ outcome, decided: decided(told.calls), left: foldersIn(data) }).toEqual({ outcome: expected, decided: [...answered], left: [] });
  });
}, 40_000);

test("a page whose event nobody can decode ends the attempt", async () => {
  await withData(async (data) => {
    const { outcome, calls } = await attempted(data, [{ method: "Fetch.requestPaused", params: { requestId: "unjudged", resourceType: "Document" } }, taken]);
    expect({ outcome, decided: decided(calls), left: foldersIn(data) }).toEqual({ outcome: "badAddress", decided: ["Fetch.failRequest unjudged"], left: [] });
  });
}, 40_000);

describe("the window", () => {
  test("is named to its caller once it is open, comes to the front when the caller raises it, and raising it after its end does nothing", async () => {
    await withData(async (data) => {
      const raises: Array<Effect.Effect<void>> = [];
      const told: Told = { calls: [], heard: [], logged: [] };
      const { promise: raised, resolve } = Promise.withResolvers<void>();
      const opened = (raise: Effect.Effect<void>) =>
        Effect.gen(function* () {
          raises.push(raise);
          yield* raise;
          resolve();
        });
      const instrument = (chrome: Generation) =>
        Effect.map(speaking(told, [taken])(chrome), (speaks): Generation => ({ ...speaks, call: (method, ...rest) => (method === "Fetch.fulfillRequest" ? Effect.andThen(Effect.promise(() => raised), speaks.call(method, ...rest)) : speaks.call(method, ...rest)) }));
      const { outcome } = await attempted(data, [], { opened, instrument });
      const during = told.calls.filter((call) => call === "Target.createTarget" || call === "Target.activateTarget");
      await Promise.all(raises.map((raise) => run(raise)));
      expect({ outcome, during, raises: raises.length }).toEqual({ outcome: key, during: ["Target.createTarget", "Target.activateTarget"], raises: 1 });
    });
  }, 40_000);

  test("never opens for an address at another host or port than its site", async () => {
    await withData(async (data) => {
      const outcomes: Array<string> = [];
      for (const address of ["https://other.example/launch.php", "https://school.example:8443/launch.php"]) outcomes.push((await attempted(data, [taken], { page: { ...page, address } })).outcome);
      expect({ outcomes, left: foldersIn(data) }).toEqual({ outcomes: ["SetupFailed", "SetupFailed"], left: [] });
    });
  }, 40_000);

  test("holds every answer before the first page opens, and asks Chrome for nothing but these commands", async () => {
    await withData(async (data) => {
      const { outcome, calls } = await attempted(data, [held("first", page.address, leading(login)), held("form", login), held("click", "https://school.example/summary.php"), taken]);
      expect({ outcome, calls: calls.filter((call) => call !== "Target.getTargets") }).toEqual({
        outcome: key,
        calls: ["Browser.setDownloadBehavior deny", "Fetch.enable", "Target.createTarget", "Fetch.continueResponse first", "Fetch.continueResponse form", "Fetch.fulfillRequest click 204", "Fetch.fulfillRequest key 200"],
      });
    });
  }, 40_000);

  test("never opens when Chrome cannot refuse downloads", async () => {
    await withData(async (data) => {
      const told: Told = { calls: [], heard: [], logged: [] };
      const instrument = (chrome: Generation) =>
        Effect.map(speaking(told, [taken])(chrome), (speaks): Generation => ({ ...speaks, call: (method, ...rest) => (method === "Browser.setDownloadBehavior" ? Effect.fail(new Refused({ method, detail: "invented" })) : speaks.call(method, ...rest)) }));
      const { outcome } = await attempted(data, [], { instrument });
      expect({ outcome, calls: told.calls, left: foldersIn(data) }).toEqual({ outcome: "Refused", calls: [], left: [] });
    });
  }, 40_000);

  test("answers nothing more once it has an address", async () => {
    await withData(async (data) => {
      const { outcome, calls } = await attempted(data, [taken, held("second", page.address, leading(key))]);
      expect({ outcome, decided: decided(calls) }).toEqual({ outcome: key, decided: ["Fetch.fulfillRequest key 200"] });
    });
  }, 40_000);

  test("ends when the person closes its last page", async () => {
    await withData(async (data) => {
      const { outcome } = await attempted(data, [], {
        instrument: (chrome) => Effect.succeed({ ...chrome, call: (method, params, sessionId, within) => Effect.tap(chrome.call(method, params, sessionId, within), () => (method === "Target.createTarget" ? Effect.ignore(chrome.call("Target.closeTarget", { targetId: "page" })) : Effect.void)) }),
      });
      expect({ outcome, left: foldersIn(data) }).toEqual({ outcome: "closed", left: [] });
    });
  }, 40_000);
});

describe("the folder of the window", () => {
  const settings = { net: { network_prediction_options: 2 }, autofill: { profile_enabled: false, credit_card_enabled: false }, credentials_enable_service: false, credentials_enable_autosignin: false };

  const preferencesIn = (data: string) => foldersIn(data).map((folder) => JSON.parse(readFileSync(path.join(signInLayout(data, folder).profile, "Default", "Preferences"), "utf8")) as unknown);

  test("starts without a saved permission, loads nothing in advance and keeps nothing that a person types, each time anew", async () => {
    await withData(async (data) => {
      const seen: Array<unknown> = [];
      const names: Array<string> = [];
      const admission = Effect.sync(() => {
        seen.push(preferencesIn(data));
        names.push(...foldersIn(data));
        for (const folder of foldersIn(data)) writeFileSync(path.join(signInLayout(data, folder).profile, "Default", "Preferences"), JSON.stringify({ protocol_handler: { allowed_origin_protocol_pairs: { [page.site]: { app: true } } } }));
      });
      for (let attempt = 0; attempt < 2; attempt++) await attempted(data, [taken], { admission });
      expect({ seen, folders: new Set(names).size }).toEqual({ seen: [[settings], [settings]], folders: 2 });
    });
  }, 60_000);

  test("has both the preferences and, on Windows alone, the local state that spares the Windows account a sign-in with a blank password", async () => {
    await withData(async (data) => {
      const told: Told = { calls: [], heard: [], logged: [] };
      const localStates: Array<unknown> = [];
      const from = Date.now();
      const checkedSince = (moment: unknown) => {
        const millis = Number(moment) / 1000 + Date.UTC(1601, 0);
        return millis >= from - 1 && millis <= Date.now() + 1;
      };
      const preferences: Array<unknown> = [];
      const instrument = (chrome: Generation) => {
        for (const folder of foldersIn(data)) {
          const file = path.join(signInLayout(data, folder).profile, "Local State");
          const saved = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
          localStates.push(saved === undefined ? "none" : { blank: saved.password_manager?.os_password_blank, checkedNow: checkedSince(saved.password_manager?.os_password_last_changed) });
        }
        preferences.push(...preferencesIn(data));
        return speaking(told, [taken])(chrome);
      };
      const { outcome } = await attempted(data, [], { instrument });
      expect({ outcome, preferences, localStates }).toEqual({ outcome: key, preferences: [settings], localStates: [process.platform === "win32" ? { blank: false, checkedNow: true } : "none"] });
    });
  }, 40_000);

  test("is gone when the attempt ends with an address, with a refusal and by an interruption", async () => {
    await withData(async (data) => {
      const connected = await attempted(data, [taken]);
      const afterConnected = foldersIn(data);
      const refused = await attempted(data, [held("first", page.address, { responseStatusCode: 503 })]);
      const afterRefused = foldersIn(data);
      const open = await run(
        Effect.gen(function* () {
          const opened = yield* Deferred.make<void>();
          const instrument = (chrome: Generation) => Effect.as(Deferred.succeed(opened, undefined), chrome);
          const fiber = yield* Effect.forkChild(signInWindows(data).signIn({ executable: standInExecutable(data, "obedient"), admission: Effect.void, page, instrument }));
          yield* Deferred.await(opened);
          const during = foldersIn(data).length;
          yield* Fiber.interrupt(fiber);
          return during;
        }),
      );
      expect({ outcomes: [connected.outcome, refused.outcome], afterConnected, afterRefused, open, afterInterruption: foldersIn(data) }).toEqual({ outcomes: [key, "notOpen"], afterConnected: [], afterRefused: [], open: 1, afterInterruption: [] });
    });
  }, 60_000);

  test("stays while its attempt is open and another one starts", async () => {
    await withData(async (data) => {
      const windows = signInWindows(data);
      const seen: Array<number> = [];
      const executable = standInExecutable(data, "obedient");
      const told: Told = { calls: [], heard: [], logged: [] };
      const inner = windows.signIn({ executable, admission: Effect.sync(() => seen.push(foldersIn(data).length)), page, instrument: speaking(told, [taken]) });
      const outer = windows.signIn({ executable, admission: Effect.void, page, instrument: (chrome) => Effect.andThen(Effect.promise(() => run(inner)), speaking(told, [taken])(chrome)) });
      const address = await run(outer);
      expect({ address: Redacted.value(address), seen, left: foldersIn(data) }).toEqual({ address: key, seen: [2], left: [] });
    });
  }, 60_000);
});

describe("the folder of a window whose process was killed", () => {
  const killed = async (data: string, mode: string) => {
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "test", "sign-in-child.ts"), standInExecutable(data, mode), data, page.site, page.address], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
    const { value } = await child.stdout.getReader().read();
    const { pid } = JSON.parse(new TextDecoder().decode(value)) as { readonly pid: number };
    const [folder = "none"] = foldersIn(data);
    child.kill("SIGKILL");
    await child.exited;
    return { pid, folder, layout: signInLayout(data, folder) };
  };

  test("is gone with its crash dumps after the next cleaning, and a browser that still runs in it is ended", async () => {
    await withData(async (data) => {
      const { pid, folder, layout } = await killed(data, "ignores-close");
      const before = { folders: foldersIn(data), dump: readdirSync(layout.generations, { recursive: true }).some((name) => String(name).endsWith("written.txt")), runs: alive(pid) };
      await run(signInWindows(data).clear);
      expect({ before, after: { folders: foldersIn(data), runs: alive(pid), holders: await holders(layout) } }).toEqual({
        before: { folders: [folder], dump: true, runs: process.platform !== "win32" },
        after: { folders: [], runs: false, holders: [] },
      });
    });
  }, 60_000);

  test("is gone before the next window opens, also when nobody cleaned before", async () => {
    await withData(async (data) => {
      const { folder } = await killed(data, "obedient");
      const seen: Array<ReadonlyArray<string>> = [];
      const { outcome } = await attempted(data, [taken], { admission: Effect.sync(() => seen.push(foldersIn(data))) });
      expect({ outcome, folders: seen.map((names) => ({ count: names.length, old: names.includes(folder) })), left: foldersIn(data) }).toEqual({ outcome: key, folders: [{ count: 1, old: false }], left: [] });
    });
  }, 60_000);

  test("stays after a removal that fails, no window opens in it, the log names neither the folder nor the address, and it is gone before a later window opens", async () => {
    await withData(async (data) => {
      const old = signInLayout(data, "earlier");
      mkdirSync(path.join(old.profile, "Default"), { recursive: true });
      const file = path.join(old.profile, "Default", "held");
      writeFileSync(file, key);
      const release = await undeletable(file);
      const seen: Array<ReadonlyArray<string>> = [];
      const admission = Effect.sync(() => seen.push(foldersIn(data)));
      const during = await attempted(data, [taken], { admission }).finally(release);
      const after = await attempted(data, [taken], { admission });
      expect({ outcomes: [during.outcome, after.outcome], seen: seen.map((names) => ({ count: names.length, old: names.includes("earlier") })), left: foldersIn(data) }).toEqual({
        outcomes: [key, key],
        seen: [
          { count: 2, old: true },
          { count: 1, old: false },
        ],
        left: [],
      });
      expect(during.logged).toEqual([expect.stringMatching(/not removed: E[A-Z]+/u)]);
      expect(["earlier", data, "invented-key"].filter((secret) => during.logged.join().includes(secret))).toEqual([]);
    });
  }, 60_000);
});
