import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import type { Generation } from "../supervisor.ts";
import { signInWindows } from "../sign-in-window.ts";
import { run } from "./support.ts";

const [executable, data, site, address] = process.argv.slice(2);
if (executable === undefined || data === undefined || site === undefined || address === undefined) process.exit(2);

const told = (chrome: Generation): Generation => ({
  ...chrome,
  call: (method, params, sessionId, within) =>
    Effect.tap(chrome.call(method, params, sessionId, within), () =>
      Effect.sync(() => {
        if (method !== (process.env["TELL_AFTER"] ?? "Target.createTarget")) return;
        mkdirSync(path.join(chrome.crashDumps, "reports"), { recursive: true });
        writeFileSync(path.join(chrome.crashDumps, "reports", "written.txt"), "a dump");
        console.log(JSON.stringify({ pid: chrome.pid }));
      }),
    ).pipe(Effect.tap(() => (method === process.env["TELL_AFTER"] ? Effect.never : Effect.void))),
});

await run(signInWindows(data).signIn({ executable, admission: Effect.void, page: { site, address, scheme: "site" }, instrument: (chrome) => Effect.succeed(told(chrome)) }));
