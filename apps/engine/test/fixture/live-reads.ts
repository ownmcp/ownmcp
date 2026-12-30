import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { Generation } from "@ownmcp.dev/browser/supervisor";
import { Effect, Layer, Logger, ManagedRuntime, PubSub, type Schema } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../../fixtures/site/site.ts";
import { removeOnceReleased } from "../../../../packages/browser/test/removal.ts";
import { chromeBrowser } from "../connect-engine.ts";
import { siteRecipeWith } from "../edited-recipe.ts";
import { accountIn, forget, liveReads, openEngine, type Read, run, type Seams } from "../live-reads.ts";
import { fileCredentials, keyFile } from "../mirror-start.ts";
import { fixtureRecipe, shifted, watching } from "../platform-engine.ts";
import { frontOver } from "./harness.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./person.ts";

const closers: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const made = () => {
  const directory = realpathSync(mkdtempSync(path.join(process.platform === "win32" ? homedir() : "/tmp", "ownmcp-live-")));
  closers.push(() => removeOnceReleased(directory));
  return directory;
};

const typed = "Typed-by-a-person-7";

const early = process.platform === "darwin";

const typesPassword = `document.body.insertAdjacentHTML("beforeend", '<iframe name="other"></iframe><form method="post" action="/nowhere" target="other"><input name="password" value="${typed}"></form>'); document.forms[0].submit(); fetch("/nowhere", { method: "POST", body: new URLSearchParams({ password: "${typed}" }) }).then(({ status }) => status)`;

const keeping = (heard: Array<string>) => (chrome: Generation) =>
  Effect.gen(function* () {
    const events = yield* chrome.events;
    yield* Effect.forkScoped(Effect.forever(Effect.map(PubSub.take(events), (event) => void heard.push(JSON.stringify(event)))));
    const call: Generation["call"] = (...command) => Effect.tap(chrome.call(...command), (reply) => Effect.sync(() => void heard.push(JSON.stringify(reply))));
    return { ...chrome, call };
  });

const worldOf = async () => {
  const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: { ...fixedPorts, origin: 0 } }), Logger.layer([])));
  closers.push(() => runtime.dispose());
  const front = frontOver((await runtime.runPromise(FixtureSite)).origin);
  closers.push(async () => front.stop());
  const home = made();
  const watch = watching();
  const lines: Array<string> = [];
  const keyring = path.join(home, "keyring");
  const time = shifted();
  const waits: Array<number> = [];
  const heard: Array<string> = [];
  const acted = { at: 0 };
  const seams: Seams = {
    keyring: fileCredentials(keyring),
    app: path.join(home, "app"),
    print: (line) => void lines.push(line),
    browser: (root, instrument) => chromeBrowser(root, (account, chrome) => Effect.flatMap(Effect.flatMap(watch.instrument(account, chrome), keeping(heard)), (kept) => instrument(account, kept))),
    clock: time.clock,
    wait: async (ms) => void waits.push(ms),
  };
  const windowOf = () => {
    const generation = watch.watched().at(-1);
    const page = generation?.made.find((made) => generation.created.some(({ targetId, type }) => targetId === made && type === "page"));
    return generation === undefined || page === undefined ? undefined : { generation, page };
  };
  const isAsked = async (over: () => boolean) => {
    for (const deadline = Date.now() + 60_000; !lines.some((line) => line.startsWith("Sign in")) && Date.now() < deadline && !over(); ) await Bun.sleep(50);
  };
  const opened = async (over: () => boolean) => {
    await isAsked(over);
    if (over()) return;
    await settles(async () => {
      const at = windowOf();
      return at !== undefined && (await evaluateIn(at, "location.origin")) === `http://127.0.0.1:${fixedPorts.origin}`;
    }, "The sign-in window");
    return windowOf();
  };
  const signsIn = (first: string) => async (over: () => boolean) => {
    const at = await opened(over);
    if (at === undefined) return;
    await evaluateIn(at, first);
    await evaluateIn(at, typesPassword);
    await evaluateIn(at, signedInAs("a"));
    await Bun.sleep(1_000);
    for (let press = 0; press < 6 && windowOf()?.generation.stopped === false; press++) {
      await closeByPerson(at.generation, at.page);
      await Bun.sleep(1_000);
    }
  };
  const beside = async <A>(running: Promise<A>, person: (over: () => boolean) => Promise<unknown>) => {
    let over = false;
    const ended = running.finally(() => (over = true));
    const acted = person(() => over).catch(async (error: unknown) => {
      await Promise.race([ended, Bun.sleep(20_000)]);
      throw error;
    });
    await Promise.race([ended, acted]);
    return ended;
  };
  const signedIn = <A>(running: Promise<A>, first = "1") => beside(running, signsIn(first));
  const runs = <A>(running: Promise<A>, script: string) =>
    beside(running, async (over) => {
      const at = await opened(over);
      acted.at = performance.now();
      if (at !== undefined) await evaluateIn(at, `setTimeout(() => { ${script}; }, 0); 1`);
    });
  return { home, folder: path.join(home, "live"), keyring, front, watch, lines, waits, time, seams, signedIn, runs, acted, heard, windowOf, beside, opened, isAsked };
};

const get: Read = { tool: "get_conversation", input: { id: "c-1" } };

const fromEngine = ({ pathname }: URL) => pathname === "/session" || pathname.startsWith("/api/");

const leaves = (value: Schema.Json): ReadonlyArray<string> => {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(leaves) : [];
};

const standsIn = (text: string, value: string) => text.split(value).some((before, at, parts) => at < parts.length - 1 && !/[\w-]$/u.test(before) && !/^[\w-]/u.test(parts[at + 1] ?? ""));

const recording = () => {
  const values = new Set<string>();
  const rule = {
    matches: (_: string, url: URL) => fromEngine(url),
    answer: async (forward: () => Promise<Response>) => {
      const reply = await forward();
      const text = await reply.text();
      for (const value of leaves(JSON.parse(text === "" ? "null" : text))) values.add(value);
      return new Response(text, { status: reply.status, headers: reply.headers });
    },
  };
  const leakedIn = (text: string) =>
    [...values].flatMap((value) => ((value.length > 7 ? text.includes(value) : value.length > 2 && standsIn(text, value)) ? [`${value} in ${text.slice(Math.max(0, text.indexOf(value) - 40), text.indexOf(value) + 40)}`] : []));
  return { values, rule, leakedIn };
};

const appRefs = [
  ...["fence", "dispatch", "settings"].map((account) => ({ purpose: "journal", account, generation: "0" }) as const),
  { purpose: "mirror", account: "0dq5ukepc8vk", generation: "g1" } as const,
];

const fillAppKeys = (keyring: string) => {
  mkdirSync(path.join(keyring, "keys"), { recursive: true });
  for (const [index, ref] of appRefs.entries()) writeFileSync(keyFile(keyring, ref), new Uint8Array(32).fill(index + 1));
};

const keysIn = (keyring: string) => Object.fromEntries(readdirSync(path.join(keyring, "keys")).map((name) => [name, readFileSync(path.join(keyring, "keys", name)).toString("hex")]));

describe("live reads through Chrome", () => {
  test("a person signs in once for two runs, the output and the engine log hold no value of the site, and --forget sends nothing, leaves no file and no key, and leaves the keys of the installed app byte for byte", async () => {
    const { folder, keyring, front, watch, lines, waits, seams, signedIn, heard } = await worldOf();
    fillAppKeys(keyring);
    const appKeys = keysIn(keyring);
    const { values, rule, leakedIn } = recording();
    const reads: ReadonlyArray<Read> = [get, { tool: "read_conversation", input: { with: "Pat" } }, { tool: "list_messages", input: {}, from: { conversation: { read: 1, at: ["id"] } } }];
    const first = await front.during(rule, () => signedIn(run(fixtureRecipe, folder, reads, "recipes/site", seams)));
    const log = readFileSync(path.join(folder, "engine.log"), "utf8");
    const logRights = process.platform === "win32" ? 0o600 : statSync(path.join(folder, "engine.log")).mode & 0o777;
    const windows = watch.watched().length;
    const shown = [...lines.splice(0)];
    const second = await front.during(rule, () => run(fixtureRecipe, folder, [get], "recipes/site", seams));
    const later = [...lines.splice(0)];
    const [requests, chromes] = [front.requests().length, watch.watched().length];
    const during = Object.keys(keysIn(keyring)).length;
    await forget(fixtureRecipe, folder, seams);
    const output = [...shown, ...later].join("\n");
    expect({
      ends: [first, second],
      waits: waits.map((ms) => ms >= 30_000 && ms <= 90_000),
      logRights,
      asked: [shown, later].map((held) => held.filter((line) => line.startsWith("Sign in")).length),
      read: later.slice(0, later.indexOf("  answer: a result")),
      kept: later.at(-2),
      last: later.at(-1),
      windows: windows > 0,
      again: shown.some((line) => line.includes("string (read 1 .messages[].id)")),
      values: values.size > 5,
      leaked: [...leakedIn(output), ...leakedIn(log)],
      inputs: [output, log].map((text) => text.includes("Pat")),
      typed: { heard: heard.length > 20, found: heard.filter((text) => text.includes(typed)).length },
      forgotten: { requests: front.requests().length - requests, chromes: watch.watched().length - chromes, folder: existsSync(folder), ownKeys: during > Object.keys(appKeys).length, keys: keysIn(keyring), said: lines },
    }).toEqual({
      ends: [true, true],
      waits: [true, true],
      logRights: 0o600,
      asked: [1, 0],
      read: [
        "read 1 of 1: get_conversation",
        expect.stringMatching(/^ {2}reply 1: 200 application\/json \d+ bytes after \d+ ms$/u),
        "    . object 1",
        "    .account object 1",
        "    .account.id string 1",
        "    .account.name string 1",
        expect.stringMatching(/^ {2}reply 2: 200 application\/json \d+ bytes after \d+ ms$/u),
        ...later.slice(7, later.indexOf("  answer: a result")),
      ],
      kept: expect.stringMatching(new RegExp(`^The sign-in of 20[^ ]+Z and the stored replies stay in ${folder.replaceAll("\\", "\\\\")}\\.$`, "u")),
      last: `Delete both with: bun run live:reads --forget '${path.resolve("recipes/site")}' '${folder}'`,
      windows: true,
      again: true,
      values: true,
      leaked: [],
      inputs: [false, false],
      typed: { heard: true, found: 0 },
      forgotten: { requests: 0, chromes: 0, folder: false, ownKeys: true, keys: appKeys, said: ["The sign-in, the stored replies and their keys are deleted."] },
    });
  }, 180_000);

  test("the first unexpected answer to a read or an account proof ends the run, and no further request reaches the site", async () => {
    const { folder, front, lines, time, seams, signedIn } = await worldOf();
    const denying = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end("HTTP/1.1 999 Request denied\r\ncontent-length: 0\r\nconnection: close\r\n\r\n") } });
    closers.push(async () => denying.stop(true));
    const recipe = siteRecipeWith({ "operations.getConversation.subject": undefined });
    const live = await openEngine(recipe, folder, seams);
    closers.push(live.stop);
    const account = await signedIn(accountIn(live, fixtureRecipe.document.id, seams.print));
    const answers = {
      "401": () => new Response("{}", { status: 401 }),
      "403": () => new Response("{}", { status: 403 }),
      "429": () => new Response("{}", { status: 429 }),
      "500": () => new Response("{}", { status: 500 }),
      "999": () => fetch(`http://127.0.0.1:${denying.port}/`),
      redirect: () => new Response(null, { status: 302, headers: { location: "/elsewhere" } }),
    };
    const seen: Array<readonly [string, number, boolean, string]> = [];
    const place = async (name: keyof typeof answers, nth: number) => {
      time.at(new Date(Date.now() + (seen.length + 1) * 7_200_000).toISOString());
      const sent: Array<string> = [];
      const rule = {
        matches: (_: string, url: URL) => {
          return fromEngine(url) && sent.push(url.pathname) === nth;
        },
        answer: () => answers[name](),
      };
      live.watch.reset();
      const done = await front.during(rule, () => liveReads({ recipe, reads: [get, get], target: live.engine.target, account, watch: live.watch, print: seams.print, wait: async () => undefined }));
      seen.push([`${name} at request ${nth}`, sent.length, done, lines.at(-1) ?? ""]);
    };
    const names = ["401", "403", "429", "500", "999", "redirect"] as const;
    for (const nth of [1, 2]) for (const name of names) await place(name, nth);
    await place("403", 3);
    await place("429", 1);
    let later = 0;
    const counted = { matches: (_: string, url: URL) => fromEngine(url) && (later += 1) === 0, answer: (forward: () => Promise<Response>) => forward() };
    live.watch.reset();
    await front.during(counted, () => liveReads({ recipe, reads: [get], target: live.engine.target, account, watch: live.watch, print: seams.print, wait: async () => undefined }));
    const held = [lines.at(-1), later];
    const ended = (reason: string) => `Stopped in read 1 of 2: ${reason}. No further request was sent.`;
    const reasonOf = (name: (typeof names)[number]) => (name === "redirect" ? "the read ended with Redirected" : `the site answered ${name}`);
    expect(held).toEqual(["Stopped in read 1 of 1: the tool answered Cooldown. No further request was sent.", 0]);
    expect(seen).toEqual([...[1, 2].flatMap((nth) => names.map((name) => [`${name} at request ${nth}`, nth, false, ended(reasonOf(name))] as const)), ["403 at request 3", 3, false, ended("the site answered 403")], ["429 at request 1", 1, false, ended("the site answered 429")]]);
  }, 180_000);

  test("an answer of the page itself ends the run before anything else is asked for, in the sign-in window, right after the sign-in and in a later run, and a page on another origin is loaded once", async () => {
    const { folder, front, lines, seams, signedIn } = await worldOf();
    const denying = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end("HTTP/1.1 999 Request denied\r\ncontent-type: text/html\r\ncontent-length: 4\r\nconnection: close\r\n\r\nstop") } });
    closers.push(async () => denying.stop(true));
    const pages = {
      "403": () => new Response("stop", { status: 403, headers: { "content-type": "text/html" } }),
      "500": () => new Response("stop", { status: 500, headers: { "content-type": "text/html" } }),
      "999": () => fetch(`http://127.0.0.1:${denying.port}/`),
      elsewhere: () => new Response(null, { status: 302, headers: { location: `http://localhost:${fixedPorts.origin}/` } }),
    };
    const during = async <A>(name: keyof typeof pages, refused: (page: number, signedIn: boolean) => boolean, work: () => Promise<A>) => {
      const sent = { pages: 0, requests: 0 };
      let isIn = false;
      const rule = {
        matches: (method: string, url: URL) => {
          if (method === "GET" && fromEngine(url)) sent.requests += 1;
          isIn ||= method === "POST" && url.pathname === "/session";
          return url.hostname === "127.0.0.1" && url.pathname === "/" && refused((sent.pages += 1), isIn);
        },
        answer: () => pages[name](),
      };
      const ended = await front.during(rule, () => work().then(String, (error: unknown) => (error instanceof Error ? error.message : "no error")));
      return { ended, ...sent };
    };
    const reading = () => run(fixtureRecipe, folder, [get, get], "recipes/site", seams);
    const window = await during("403", (page) => page === (early ? 2 : 1), () => signedIn(reading()));
    lines.length = 0;
    const after = await during("403", (_, isIn) => isIn, () => signedIn(reading()));
    lines.length = 0;
    const connected = await signedIn(reading());
    const later = [];
    for (const name of ["500", "999", "elsewhere"] as const) {
      lines.length = 0;
      const seen = await during(name, () => true, reading);
      later.push({ name, ...seen, said: lines.find((line) => line.startsWith("Stopped")) });
    }
    const stopped = (reason: string) => `Stopped in read 1 of 2: ${reason}. No further request was sent.`;
    const without = "The sign-in ended without an account: the page of the site answered 403.";
    expect({ window, after, connected, later }).toEqual({
      window: { ended: without, pages: early ? 2 : 1, requests: 0 },
      after: { ended: without, pages: early ? 3 : 2, requests: 0 },
      connected: true,
      later: [
        ...(["500", "999"] as const).map((name) => ({ name, ended: "false", pages: 1, requests: 0, said: stopped(`the page of the site answered ${name}`) })),
        { name: "elsewhere", ended: "false", pages: 1, requests: 0, said: stopped("the page of the site did not open: SessionUnavailable") },
      ],
    });
  }, 180_000);

  test("a refused page ends the run at once and closes the window, also when it leaves by itself, for another site too, loads itself again or stands in a frame, so does a window that the site opens, a refused image, script, request or frame of another site does not, and no address stands in an output, an error or a file of the program", async () => {
    const { folder, front, lines, seams, runs, acted, signedIn } = await worldOf();
    const html = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/html" } });
    const pages: { readonly [at: string]: () => Response } = {
      "/fine": () => html(200, "fine"),
      "/stays": () => html(403, "stop"),
      "/leaves": () => html(403, '<script>location.replace("/fine")</script>'),
      "/loaded": () => html(429, '<script>onload = () => { location.href = "/fine"; }</script>'),
      "/again": () => html(403, '<meta http-equiv="refresh" content="2">stop'),
      "/part": () => html(403, "stop"),
      "/closes": () => html(403, "<script>close()</script>"),
      "/away": () => new Response(null, { status: 302, headers: { location: `http://localhost:${fixedPorts.origin}/leaves?login=${word}` } }),
    };
    const word = "Word-in-an-address-7";
    const errors: Array<string> = [];
    const said: Array<string> = [];
    const files = () => readdirSync(folder, { recursive: true, encoding: "utf8" }).flatMap((name) => (!name.startsWith("browser") && statSync(path.join(folder, name)).isFile() ? [name] : []));
    const during = async (work: (running: Promise<boolean>) => Promise<boolean>) => {
      let [requests, refused] = [0, 0];
      const rule = {
        matches: (_: string, url: URL) => {
          if (fromEngine(url)) requests += 1;
          return url.pathname in pages;
        },
        answer: async (_: unknown, url: URL) => {
          const reply = pages[url.pathname]?.() ?? html(404, "");
          if (reply.status === 403 || reply.status === 429) refused += 1;
          return reply;
        },
      };
      const ended = await front.during(rule, () => work(run(fixtureRecipe, folder, [get], "recipes/site", seams)).then(String, (error: unknown) => (errors.push(Bun.inspect(error, { depth: 9 })), error instanceof Error ? error.message : "no error")));
      const took = Math.round(performance.now() - acted.at);
      said.push(...lines.splice(0), ...files().map((name) => readFileSync(path.join(folder, name), "latin1")));
      return { ended, requests, refused, soon: took < 12_000 ? true : `after ${took} ms` };
    };
    const ending = async (script: string) => {
      const { ended, requests, soon } = await during((running) => runs(running, script));
      return { ended, requests, soon };
    };
    const go = (at: string) => `location.href = "${at}?login=${word}"`;
    const opens = (at: string, features: string) => `open("${at}?login=${word}", "_blank", "${features}")`;
    const frame = (origin: string) => `document.body.insertAdjacentHTML("beforeend", '<iframe src="${origin}/stays?login=${word}"></iframe>')`;
    const other = `http://localhost:${fixedPorts.origin}`;
    const parts = `${frame(other)}; document.body.insertAdjacentHTML("beforeend", '<img src="${other}/part?1"><img src="/part?2">'); document.head.append(Object.assign(document.createElement("script"), { src: "${other}/part?3" })); void fetch("/part?4")`;
    const ended = (reason: string) => ({ ended: `The sign-in ended without an account: ${reason}.`, requests: 0, soon: true });
    const [refused, throttled, second] = [ended("the page of the site answered 403"), ended("the page of the site answered 429"), ended("the site opened a window of its own, and this program watches only one")];
    expect({
      leaves: await ending(go("/leaves")),
      loaded: await ending(go("/loaded")),
      again: await ending(go("/again")),
      away: await ending(go("/away")),
      frame: await ending(frame("")),
      windows: [await ending(opens("/closes", "")), await ending(opens("/leaves", "noopener")), await ending(opens("/fine", ""))],
      errors: errors.length,
      beside: await during((running) => signedIn(running, parts)),
      log: files().includes("engine.log"),
      said: said.length > 8,
      held: [...said, ...errors].filter((text) => text.includes(word)).length,
    }).toEqual({ leaves: refused, loaded: throttled, again: refused, away: refused, frame: refused, windows: [second, second, second], errors: 8, beside: { ended: "true", requests: expect.any(Number), refused: 5, soon: expect.anything() }, log: true, said: true, held: 0 });
  }, 300_000);

  test("a first page that refuses and leaves at once ends the run in the sign-in window and in a later run, and so does a good page with a refused frame of the site, before the engine asks for anything, and the page finds the history of the app", async () => {
    const { folder, front, lines, seams, signedIn } = await worldOf();
    const html = (status: number, body: string) => new Response(body, { status, headers: { "content-type": "text/html" } });
    const pages = { leaves: () => html(429, '<script>location.replace("/?again")</script>'), frame: () => html(200, '<iframe src="/stays"></iframe>') };
    const during = async (name: keyof typeof pages, passed: number, work: () => Promise<boolean>) => {
      let [requests, opened] = [0, 0];
      const rule = {
        matches: (method: string, url: URL) => {
          if (method === "GET" && fromEngine(url)) requests += 1;
          return url.pathname === "/stays" || (url.pathname === "/" && url.search === "" && (opened += 1) > passed);
        },
        answer: async (_: unknown, url: URL) => (url.pathname === "/stays" ? html(403, "stop") : pages[name]()),
      };
      lines.length = 0;
      const ended = await front.during(rule, () => work().then(String, (error: unknown) => (error instanceof Error ? error.message : "no error")));
      return { ended, requests, said: lines.find((line) => line.startsWith("Stopped")) };
    };
    const reading = () => run(fixtureRecipe, folder, [get], "recipes/site", seams);
    const names = ["leaves", "frame", "leaves", "frame"] as const;
    const reasons = names.map((name) => `the page of the site answered ${name === "leaves" ? 429 : 403}`);
    const window = [];
    for (const name of names) window.push(await during(name, early ? 1 : 0, () => signedIn(reading())));
    lines.length = 0;
    const histories = new Set<string>();
    const telling = {
      matches: (_: string, url: URL) => {
        if (url.pathname === "/history") histories.add(url.search);
        return url.pathname === "/history" || (url.pathname === "/" && url.search === "");
      },
      answer: async (forward: () => Promise<Response>, url: URL) => {
        if (url.pathname === "/history") return new Response("");
        const page = await forward();
        return html(page.status, `${await page.text()}<script>fetch("/history?" + history.length)</script>`);
      },
    };
    const connected = await front.during(telling, () => signedIn(reading()));
    const later = [];
    for (const name of names) later.push(await during(name, 0, reading));
    expect({ window, connected, later, histories: [...histories].sort() }).toEqual({
      window: reasons.map((reason) => ({ ended: `The sign-in ended without an account: ${reason}.`, requests: 0, said: undefined })),
      connected: true,
      later: reasons.map((reason) => ({ ended: "false", requests: 0, said: `Stopped in read 1 of 1: ${reason}. No further request was sent.` })),
      histories: early ? ["?1", "?2"] : ["?1"],
    });
  }, 300_000);

  test("the window closes by itself once the site shows another page to the signed-in person, and a refused page in the check beside the window ends the run before the engine asks for anything", async () => {
    const { folder, front, lines, seams, runs } = await worldOf();
    const arrives = `${signedInAs("a")}.then(() => { location.href = "/home"; })`;
    const during = async (refuses: boolean) => {
      const sent = { pages: 0, requests: 0 };
      let isIn = false;
      const rule = {
        matches: (method: string, url: URL) => {
          if (method === "GET" && fromEngine(url)) sent.requests += 1;
          isIn ||= method === "POST" && url.pathname === "/session";
          if (url.pathname !== "/") return false;
          sent.pages += 1;
          return refuses && isIn;
        },
        answer: () => new Response("stop", { status: 403, headers: { "content-type": "text/html" } }),
      };
      const ended = await front.during(rule, () => runs(run(fixtureRecipe, folder, [get], "recipes/site", seams), arrives).then(String, (error: unknown) => (error instanceof Error ? error.message : "no error")));
      return { ended, ...sent };
    };
    const refused = await during(true);
    lines.length = 0;
    const good = await during(false);
    expect({ refused, good, done: lines.includes("All 1 reads are done.") }).toEqual({
      refused: { ended: "The sign-in ended without an account: the page of the site answered 403.", pages: early ? 3 : 2, requests: 0 },
      good: { ended: "true", pages: early ? 5 : 4, requests: expect.any(Number) },
      done: true,
    });
  }, 180_000);

  test("the first answer to the check of the account that the recipe does not know ends the sign-in, before the sign-in and after it, Chrome is gone and nothing more reaches the site, and the sign-in goes on when the site still says signed out or when the window moves on or closes during the check", async () => {
    const { home, front, seams, runs, watch, windowOf } = await worldOf();
    const denying = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: (socket) => void socket.end("HTTP/1.1 999 Request denied\r\ncontent-length: 0\r\nconnection: close\r\n\r\n") } });
    closers.push(async () => denying.stop(true));
    const recipe = siteRecipeWith({ "auth.signedOut": [{ location: "/login" }], "auth.checkpoint": [{ location: "/challenge" }] });
    const leaves = 'location.href = "/home"';
    const arrives = `${signedInAs("a")}.then(() => { ${leaves}; })`;
    let cases = 0;
    const during = async (first: (forward: () => Promise<Response>, seen: { readonly moved: Promise<void>; readonly again: Promise<void> }) => Response | Promise<Response>, script = arrives, at = "/session") => {
      const own = path.join(home, `case-${(cases += 1)}`);
      let [left, checks, pages, later, over] = [false, 0, 0, 0, false];
      const [moved, again] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const rule = {
        matches: (method: string, url: URL) => {
          if (over) later += 1;
          left ||= url.pathname === "/home";
          if (url.pathname === "/next") moved.resolve();
          if (left && url.pathname === "/") pages += 1;
          if (method === "GET" && fromEngine(url)) checks += 1;
          if (checks === 2) again.resolve();
          return method === "GET" && url.pathname === at && (at === "/" ? left && pages === 1 : checks === 1);
        },
        answer: (forward: () => Promise<Response>) => first(forward, { moved: moved.promise, again: again.promise }),
      };
      return front.during(rule, async () => {
        const ended = await runs(run(recipe, own, [get], "recipes/site", seams), script).then(String, (error: unknown) => (error instanceof Error ? error.message : "no error"));
        const open = watch.watched().filter(({ stopped }) => !stopped).length;
        over = true;
        await Bun.sleep(1_000);
        return { ended, checks, pages, later, open };
      });
    };
    const answers = (status: number) => () => (status === 999 ? fetch(`http://127.0.0.1:${denying.port}/`) : new Response("{}", { status }));
    const refused = [];
    for (const status of [403, 429, 500, 999]) refused.push(await during(answers(status)));
    const before = await during(answers(403), leaves);
    const leads = (location: string) => () => new Response(null, { status: 302, headers: { location } });
    const challenged = await during(leads("/challenge"));
    const nowhere = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
    const closed = `http://127.0.0.1:${nowhere.port}/`;
    nowhere.stop(true);
    const unloaded = await during(leads(closed), arrives, "/");
    const out = [await during(answers(401)), await during(leads("/login"))];
    const moves = await during(async (forward, { moved }) => {
      const at = windowOf();
      if (at !== undefined) await evaluateIn(at, 'setTimeout(() => { location.href = "/next"; }, 0); 1');
      await moved;
      return forward();
    });
    const closes = await during(async (forward, { again }) => {
      const at = windowOf();
      if (at !== undefined) await closeByPerson(at.generation, at.page);
      await again;
      return forward();
    });
    const ends = (status: number) => ({ ended: `The sign-in ended without an account: the site answered ${status} at the check of the sign-in.`, checks: 1, pages: 1, later: 0, open: 0 });
    const good = { ended: "true", checks: expect.any(Number), pages: expect.any(Number), later: 0, open: 0 };
    expect({ refused, before, challenged, unloaded, out, moves, closes }).toEqual({ refused: [403, 429, 500, 999].map(ends), before: ends(403), challenged: ends(302), unloaded: { ...ends(0), ended: "The sign-in ended without an account: a page of the site did not load (ERR_CONNECTION_REFUSED).", checks: 0 }, out: [good, good], moves: good, closes: good });
  }, 300_000);

  test("a window that closes before the sign-in, before its page answers or after, ends the run with at most one check more, and no second window opens", async () => {
    const { home, front, lines, seams, heard, beside, windowOf, isAsked } = await worldOf();
    const during = async (answers: boolean) => {
      lines.length = 0;
      let [opened, checks, pages, more] = [0, 0, 0, false];
      const closed = Promise.withResolvers<void>();
      const counts = {
        matches: (method: string, url: URL) => {
          if (method === "GET" && fromEngine(url)) checks += 1;
          if (url.pathname !== "/") return false;
          if (more) pages += 1;
          else opened += 1;
          return !answers && !more && opened >= (early ? 2 : 1);
        },
        answer: (forward: () => Promise<Response>) => closed.promise.then(forward),
      };
      const person = async (over: () => boolean) => {
        await isAsked(over);
        await settles(async () => over() || (opened >= (early ? 2 : 1) && windowOf() !== undefined), "The sign-in window");
        const [window, from] = [windowOf(), heard.length];
        if (answers) await settles(async () => over() || heard.slice(from).some((reply) => /"value":\[true,(?:true|false),200\]/u.test(reply)), "The look at the page");
        more = true;
        while (window !== undefined && !over()) {
          await closeByPerson(window.generation, window.page);
          await Bun.sleep(250);
        }
      };
      const folder = path.join(home, answers ? "answered" : "silent");
      const ended = await front.during(counts, () => beside(run(fixtureRecipe, folder, [get], "recipes/site", seams), person).then(String, (error: unknown) => (error instanceof Error ? error.message : "no error"))).finally(closed.resolve);
      return { ended, most: Math.max(pages, checks), asked: lines.filter((line) => line.startsWith("Sign in")).length };
    };
    const [silent, answered] = [await during(false), await during(true)];
    expect(answered).toEqual({ ended: "The sign-in ended without an account: cancelled.", most: 1, asked: 1 });
    expect(silent).toEqual({ ended: expect.stringMatching(/^The sign-in ended without an account: (?:cancelled|a page of the site closed before the program saw it)\.$/u), most: expect.any(Number), asked: 1 });
    expect(silent.most).toBeLessThanOrEqual(1);
  }, 120_000);

  test("the third check that finds no account ends the sign-in, beside the window and after the window closes, no page and no request follows, and a person who signs in after two still gets the reads", async () => {
    const { home, front, lines, seams, beside, opened } = await worldOf();
    const during = async (name: string, outs: number, then: "stays" | "closes" | "signs in") => {
      lines.length = 0;
      let [checks, pages, later, over] = [0, 0, 0, false];
      const counts = {
        matches: (method: string, url: URL) => {
          if (over) later += 1;
          if (method === "GET" && fromEngine(url)) checks += 1;
          if (url.pathname === "/") pages += 1;
          return false;
        },
        answer: () => new Response(""),
      };
      const person = async (isOver: () => boolean) => {
        const at = await opened(isOver);
        if (at === undefined) return;
        const moves = (to: number) => evaluateIn(at, `setTimeout(() => { location.href = "/home?${to}"; }, 0); 1`);
        for (let out = 1; out <= outs; out += 1) {
          await moves(out);
          await settles(async () => isOver() || checks >= out, `Check ${out}`);
          await Bun.sleep(500);
        }
        if (then === "signs in") await evaluateIn(at, signedInAs("a")).then(() => moves(outs + 1));
        while (then === "closes" && !isOver()) {
          await closeByPerson(at.generation, at.page);
          await Bun.sleep(250);
        }
      };
      return front.during(counts, async () => {
        const ended = await beside(run(fixtureRecipe, path.join(home, name), [get], "recipes/site", seams), person).then(String, (error: unknown) => (error instanceof Error ? error.message : "no error"));
        over = true;
        await Bun.sleep(1_000);
        return { ended, checks, pages: pages - (early ? 1 : 0), later };
      });
    };
    const ended = "The sign-in ended without an account: 3 checks of the sign-in found no account.";
    expect({ window: await during("window", 3, "stays"), after: await during("after", 2, "closes"), none: await during("none", 0, "signs in"), two: await during("two", 2, "signs in") }).toEqual({
      window: { ended, checks: 3, pages: 4, later: 0 },
      after: { ended, checks: 3, pages: 4, later: 0 },
      none: { ended: "true", checks: 4, pages: 4, later: 0 },
      two: { ended: "true", checks: 6, pages: 6, later: 0 },
    });
  }, 240_000);

  test("a person who goes back to a sent form, which Chrome shows as its own error page, still signs in", async () => {
    const { folder, front, seams, beside, opened } = await worldOf();
    const at = (path: string) => `http://127.0.0.1:${fixedPorts.origin}${path}`;
    const pages: Readonly<Record<string, string>> = { "/form": '<form method="post" action="/posted"><input name="step" value="1"></form>', "/posted": "sent", "/next": "next" };
    const rule = {
      matches: (_: string, { pathname }: URL) => pathname in pages,
      answer: async (_: unknown, { pathname }: URL) => new Response(pages[pathname], { headers: { "content-type": "text/html", "cache-control": "no-store" } }),
    };
    const shown: Array<string> = [];
    const person = async (over: () => boolean) => {
      const window = await opened(over);
      if (window === undefined) return;
      const goes = async (script: string, to: string) => {
        await evaluateIn(window, `setTimeout(() => { ${script}; }, 0); 1`);
        await settles(async () => over() || (await evaluateIn(window, "document.readyState + location.href")) === `complete${to}`, to);
        shown.push(to);
      };
      await goes('location.href = "/form"', at("/form"));
      await goes("document.forms[0].submit()", at("/posted"));
      await goes('location.href = "/next"', at("/next"));
      await goes("history.back()", "chrome-error://chromewebdata/");
      await Bun.sleep(500);
      await goes(`location.href = "${at("/next")}"`, at("/next"));
      await evaluateIn(window, `${signedInAs("a")}.then(() => { location.href = "/home"; }); 1`);
    };
    const ended = await front.during(rule, () => beside(run(fixtureRecipe, folder, [get], "recipes/site", seams), person).then(String, (error: unknown) => (error instanceof Error ? error.message : "no error")));
    expect({ ended, shown: shown.length }).toEqual({ ended: "true", shown: 5 });
  }, 120_000);

  test("a status that the file expects does not end the run, and an error of the tool does, on its own and when the expected status never came, and so does a value that an earlier read did not give and a refusal between two reads", async () => {
    const { folder, front, lines, seams, signedIn } = await worldOf();
    const recipe = siteRecipeWith({ "operations.getConversation.subject": undefined });
    const live = await openEngine(recipe, folder, seams);
    closers.push(live.stop);
    const account = await signedIn(accountIn(live, fixtureRecipe.document.id, seams.print));
    const reading = (reads: ReadonlyArray<Read>, wait: () => Promise<unknown> = async () => undefined) => (live.watch.reset(), liveReads({ recipe, reads, target: live.engine.target, account, watch: live.watch, print: seams.print, wait }));
    const unknown = { tool: "get_conversation", input: { id: "none" } };
    const expected = await reading([{ ...unknown, also: [404] }, get]);
    const last = lines.at(-1);
    const before = front.requests().length;
    const invalid = await reading([{ tool: "get_conversation", input: { id: 7 } }, get]);
    const stopped = lines.at(-1);
    const between = front.requests().length;
    const html = { matches: (_: string, url: URL) => url.pathname.startsWith("/api/"), answer: () => new Response("<p>Hello</p>", { headers: { "content-type": "text/html" } }) };
    const other = await front.during(html, () => reading([{ ...get, also: [404] }, get]));
    const [ended, after] = [lines.at(-1), front.requests().length];
    const missing = await reading([get, { ...get, input: {}, from: { id: { read: 1, at: ["messages", 99, "id"] } } }]);
    const [without, later] = [lines.at(-1), front.requests().length];
    const resting = await reading([get, get], () => {
      live.watch.stop("the page of the site answered 999");
      return new Promise(() => undefined);
    });
    expect({ expected, last, invalid, stopped, sent: between - before, other, ended, asked: after - between, missing, called: later - after, without, resting, before: front.requests().length - later, rested: lines.at(-1) }).toEqual({
      expected: true,
      last: "All 2 reads are done.",
      invalid: false,
      stopped: "Stopped in read 1 of 2: the tool answered InputInvalid. No further request was sent.",
      sent: 0,
      other: false,
      ended: "Stopped in read 1 of 2: the tool answered UpstreamChanged. No further request was sent.",
      asked: 1,
      missing: false,
      called: 1,
      without: "Stopped in read 2 of 2: read 1 gave no value for it. No further request was sent.",
      resting: false,
      before: 1,
      rested: "Stopped in read 2 of 2: the page of the site answered 999. No further request was sent.",
    });
  }, 180_000);

  test("a value that a read takes from an earlier one stands in no output and no log, also when the tool or the site refuses it", async () => {
    const { folder, front, lines, seams, signedIn } = await worldOf();
    const { values, rule, leakedIn } = recording();
    const live = await openEngine(fixtureRecipe, folder, seams);
    closers.push(live.stop);
    const account = await signedIn(accountIn(live, fixtureRecipe.document.id, seams.print));
    const taking = async (at: readonly [string, ...ReadonlyArray<string | number>]) => {
      const reads = [get, { ...get, input: {}, from: { id: { read: 1, at } } }];
      live.watch.reset();
      await front.during(rule, () => liveReads({ recipe: fixtureRecipe, reads, target: live.engine.target, account, watch: live.watch, print: seams.print, wait: async () => undefined }));
      return lines.at(-1);
    };
    const ends = [await taking(["messages"]), await taking(["messages", 0, "text"])];
    expect({ ends, values: values.size > 5, leaked: [...leakedIn(lines.join("\n")), ...leakedIn(live.engine.logs.join("\n"))] }).toEqual({
      ends: ["the tool answered InputInvalid", "the site answered 404"].map((reason) => `Stopped in read 2 of 2: ${reason}. No further request was sent.`),
      values: true,
      leaked: [],
    });
  }, 180_000);
});
