import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Duration, Effect } from "effect";
import { locate } from "../locator.ts";
import type { Place } from "../launch.ts";
import { accountLayout } from "../profile.ts";
import { generation } from "../supervisor.ts";
import { waitFor } from "./chrome.ts";
import { run, withData, withEnvironment } from "./support.ts";

const html = (body: string) => new Response(`<!doctype html><title>page</title>${body}`, { headers: { "content-type": "text/html" } });

const script = (address: string) => html(`<script>location.href = "${address}"</script>`);

const allowedScheme = "ownmcp-allowed";

const ways: Readonly<Record<string, (address: string) => Response>> = {
  "a script that sets the location": script,
  "a refresh in the head": (address) => html(`<meta http-equiv="refresh" content="0;url=${address}">`),
  "a redirect of the server": (address) => new Response(null, { status: 302, headers: { location: address } }),
  "a hidden frame": (address) => html(`<iframe hidden src="${address}"></iframe>`),
  "a form that a script sends": (address) => html(`<form action="${address}"></form><script>document.forms[0].submit()</script>`),
};

const cases = [...Object.entries(ways).map(([way, page]) => ({ way, page, scheme: "mailto" })), { way: "a script that asks for an address that the user allowed the site for good", page: script, scheme: allowedScheme }];

const givenChrome = process.env["OWNMCP_TEST_CHROME"];

const chromeStartsWithin = Duration.seconds(25);

const opened = (data: string, place: Place, url: string, until: Effect.Effect<unknown, unknown>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const executable = givenChrome ?? (yield* locate).executable;
      const chrome = yield* generation({ executable, layout: accountLayout(data, place), admission: Effect.void, place });
      yield* chrome.call("Target.createTarget", { url, background: true });
      yield* until;
    }),
  );

const allowing = (data: string, place: Place, origin: string) => {
  const profile = path.join(accountLayout(data, place).profile, "Default");
  mkdirSync(profile, { recursive: true });
  writeFileSync(path.join(profile, "Preferences"), JSON.stringify({ protocol_handler: { allowed_origin_protocol_pairs: { [origin]: { [allowedScheme]: true } } } }));
};

describe.skipIf(process.platform !== "linux")("a page that opens another program without a click", () => {
  for (const { way, page, scheme } of cases) {
    test(`${way} starts it from a window of the user and not from the display of an account`, async () => {
      await withData(async (data) => {
        const programs = path.join(data, "programs");
        const calls = path.join(data, "calls");
        mkdirSync(programs);
        for (const starter of ["xdg-email", "xdg-open"]) writeFileSync(path.join(programs, starter), `#!/bin/sh\necho "\${1%\\?}" >> "${calls}"\n`, { mode: 0o755 });
        const started = Effect.sync(() => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []));
        const asked: Array<string> = [];
        const site = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch: (request) => {
            const place = new URL(request.url).pathname.slice(1);
            asked.push(place);
            return page(`${scheme}:${place}@example.com`);
          },
        });
        for (const place of ["ownDesktop", "userDesktop"] as const) allowing(data, place, site.url.origin);
        try {
          await withEnvironment({ PATH: `${programs}:${process.env["PATH"] ?? "/usr/bin:/bin"}` }, () =>
            run(
              Effect.gen(function* () {
                const own = waitFor("the page on the display of the account", Effect.sync(() => asked.includes("ownDesktop")), Boolean, chromeStartsWithin);
                const users = waitFor("the program from the window of the user", started, (calls) => calls.some((call) => call.includes("userDesktop")), chromeStartsWithin);
                yield* Effect.all([opened(data, "ownDesktop", `${site.url}ownDesktop`, Effect.andThen(own, users)), Effect.andThen(own, opened(data, "userDesktop", `${site.url}userDesktop`, users))], { concurrency: "unbounded" });
              }),
            ),
          );
        } finally {
          await site.stop(true);
        }
        expect(await run(started)).toEqual([`${scheme}:userDesktop@example.com`]);
      });
    }, 60_000);
  }
});
