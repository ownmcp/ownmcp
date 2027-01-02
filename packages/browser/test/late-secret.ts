import { expect, test } from "bun:test";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import { Effect, Option } from "effect";
import type { Tab } from "../authoring/runner.ts";
import { seated, told } from "./author.ts";
import { data, opened, run, started } from "./chrome.ts";

const secrets = { cookie: "hunterpass", password: 'Tr0ub4dor&3/ü=x+"y', words: "correct-horse-battery", code: "493817", bearer: "quartzvowsphinx", csrf: "ajax:4410298837716655021" };

const readings = (value: string) => [value, encodeURIComponent(value), encodeURIComponent(encodeURIComponent(value)), JSON.stringify(value).slice(1, -1), value.replaceAll("&", "&amp;"), Buffer.from(value).toString("hex"), Buffer.from(value).toString("base64").replace(/=+$/u, "")];

const leaksIn = (text: string) => Object.entries(secrets).flatMap(([name, value]) => (readings(value).some((form) => text.toLowerCase().includes(form.toLowerCase())) ? [name] : []));

const asks = `const secrets = ${JSON.stringify(secrets)}; const ask = (path, headers = {}) => fetch(path, { headers }).then((reply) => reply.text());
const go = () => ask("/words?pin=" + secrets.code + "&password=" + encodeURIComponent(secrets.password), { authorization: "Bearer " + secrets.bearer, "csrf-token": secrets.csrf }).then(() => ask("/spoken")).then((text) => { const box = document.createElement("p"); box.textContent = text; document.querySelector("main").append(box); document.title = secrets.words; return ask("/nowhere/" + encodeURIComponent(secrets.words) + "?again=" + secrets.bearer, { "x-note": secrets.code + " " + secrets.csrf }); });`;

const served = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const { pathname } = new URL(request.url);
        const html = (body: string) => new Response(`<!doctype html><title>x</title>${body}`, { headers: { "content-type": "text/html", "set-cookie": `li_at=${secrets.cookie}; Path=/; HttpOnly` } });
        if (pathname === "/at-once") return html(`<main>Morgenlatte</main><script>${asks} go();</script>`);
        if (pathname === "/later") return html(`<main>Morgenlatte<p>${secrets.words} ${secrets.bearer}</p><button id="go" onclick="go()">Go</button></main><script>${asks}</script>`);
        if (pathname === "/words") return Response.json({ login: { password: secrets.words }, session: { accessToken: secrets.bearer }, note: `Your verification code is ${secrets.code}.` }, { headers: { "x-note": `code ${secrets.code}` } });
        if (pathname === "/spoken") return new Response(Object.values(secrets).flatMap(readings).join("\n"));
        return new Response("", { status: pathname === "/" ? 200 : 404 });
      },
    }),
  ),
  (server) => Effect.promise(() => server.stop(true)),
);

for (const way of ["at-once", "later"] as const)
  test(`secrets that an answer teaches, ${way}`, async () => {
    const seen = await run(
      Effect.gen(function* () {
        const server = yield* served;
        const origin = `http://127.0.0.1:${server.port}`;
        const browser = yield* started(yield* data);
        const page = yield* opened(browser, origin);
        const tab: Tab = { generation: browser, current: Effect.succeed(Option.some(browser)), target: page.targetId, origin };
        return yield* seated(tab, { root: yield* data }, (post) =>
          Effect.gen(function* () {
            const act = yield* post.runner();
            const steps: Array<unknown> = [];
            let after = post.session;
            const captures: Array<string> = [];
            const step = (input: AuthorInput) =>
              Effect.gen(function* () {
                const answer = yield* told(act(input));
                const text = JSON.stringify(answer);
                const { id, capture, outcome, structure } = answer as { id?: string; capture?: { id: string; disposition: string }; outcome?: string; structure?: object };
                steps.push({ action: input.action, outcome, disposition: capture?.disposition, inAnswer: leaksIn(text), lists: structure !== undefined });
                if (id !== undefined && input.action !== "snapshot") after = id;
                if (capture !== undefined) captures.push(capture.id);
              });
            yield* step({ action: "navigate", after, address: `${origin}/${way}` });
            yield* step({ action: "snapshot" });
            if (way === "later") {
              yield* step({ action: "click", after, target: { selector: "#go" } });
              yield* step({ action: "snapshot" });
            }
            const stored = [];
            for (const id of captures) for (const entry of yield* post.entries(id)) {
              const text = JSON.stringify(entry);
              const leaks = leaksIn(text);
              stored.push({ kind: entry.kind, leaks, address: String(Reflect.get(Object(entry.detail), "address") ?? "").replace(origin, ""), at: leaks.map((name) => text.slice(Math.max(0, text.indexOf(secrets[name as keyof typeof secrets]) - 60), text.indexOf(secrets[name as keyof typeof secrets]) + 40)) });
            }
            return { steps, stored };
          }),
        );
      }),
    );
    console.log(`PROBE ${process.platform} secrets ${way} ${JSON.stringify(seen)}`);
    expect(seen.steps.length).toBeGreaterThan(1);
  }, 120_000);
