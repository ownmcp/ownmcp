import { describe, expect, test } from "bun:test";
import type { AuthorInput } from "@ownmcp.dev/contracts/authoring";
import { Effect, Option } from "effect";
import type { Masking, StoredEntry } from "../authoring/recorder.ts";
import type { Tab } from "../authoring/runner.ts";
import { seated, told } from "./author.ts";
import { data, opened, run, started } from "./chrome.ts";
import { written } from "./feed.ts";

const secrets = { cookie: written("hunter", "pass"), password: written("Tr0ub4dor", '&3/ü=x+"y'), words: written("correct-horse", "-battery"), code: written("493", "817"), bearer: written("quartz", "vowsphinx"), csrf: written("ajax:4410298", "837716655021") };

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

const html = (body: string) => new Response(`<!doctype html><title>Morgenlatte</title>${body}`, { headers: { "content-type": "text/html", "set-cookie": `li_at=${secrets.cookie}; Path=/; HttpOnly` } });

const answers: { readonly [path: string]: () => Response } = {
  "/": () => new Response(""),
  "/script.js": () => new Response(script, { headers: { "content-type": "text/javascript", "cache-control": "max-age=600" } }),
  "/at-once": () => html(`<script src="/script.js"></script><main><h1>Morgenlatte</h1></main><script>go();</script>`),
  "/later": () => html(`<script src="/script.js"></script><main><h1>Morgenlatte</h1><p>${secrets.words} ${secrets.bearer}</p><button id="go" onclick="go()">Go</button></main>`),
  "/words": () => Response.json({ login: { password: secrets.words }, session: { accessToken: secrets.bearer }, note: `Your verification code is ${secrets.code}.` }, { headers: { "x-note": `code ${secrets.code}` } }),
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

const played = (address: string, inputs: (after: string) => ReadonlyArray<AuthorInput>, masksEarlier: (found: Masking) => Effect.Effect<void, unknown>) =>
  Effect.gen(function* () {
    const server = yield* served;
    const origin = `http://127.0.0.1:${server.port}`;
    const browser = yield* started(yield* data);
    const page = yield* opened(browser, origin);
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
        for (const input of inputs(after)) yield* step(input);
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
