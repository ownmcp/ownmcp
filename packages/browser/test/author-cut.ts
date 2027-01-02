import { expect, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";
import { attach } from "../cdp.ts";
import { blank, browser, prepared, readsInOneChrome } from "./page-support.ts";

const say = (name: string, value: unknown) => console.log(`PROBE ${process.platform} ${name} ${JSON.stringify(value)}`);

const Answer = Schema.Struct({ result: Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) }) });

const cuts: Readonly<Record<string, readonly string[]>> = {
  linux: ["bash", "-c", `up=$(ls /sys/class/net | grep -v '^lo$'); on=""; for one in $up; do [ "$(cat /sys/class/net/$one/operstate)" = up ] && on="$on $one"; done; echo cut:$on; for one in $on; do sudo ip link set $one down; done; sleep 25; for one in $on; do sudo ip link set $one up; done; sudo networkctl reload; for one in $on; do sudo networkctl reconfigure $one; done; echo back`],
  darwin: ["bash", "-c", `on=$(ifconfig -l | tr ' ' '\\n' | grep '^en'); live=""; for one in $on; do ifconfig $one | grep -q 'status: active' && live="$live $one"; done; echo cut:$live; for one in $live; do sudo ifconfig $one down; done; sleep 25; for one in $live; do sudo ifconfig $one up; done; echo back`],
  win32: ["powershell", "-NoProfile", "-Command", `$on = Get-NetAdapter | Where-Object Status -eq 'Up'; Write-Output "cut: $($on.Name)"; $on | Disable-NetAdapter -Confirm:$false; Start-Sleep 25; $on | Enable-NetAdapter -Confirm:$false; Write-Output back`],
};

readsInOneChrome();

test("the network cut off", async () => {
  const targetId = await Effect.runPromise(blank(browser));
  const seen = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { id } = yield* attach(browser, targetId);
        const call = (method: string, params: object = {}) => browser.call(method, params, id);
        yield* prepared(browser)(id);
        const ask = (expression: string) => Effect.map(Effect.flatMap(call("Runtime.evaluate", { expression, returnByValue: true }), Schema.decodeUnknownEffect(Answer)), ({ result }) => result.value);
        const goes = (url: string) => {
          const begun = performance.now();
          return Effect.map(Effect.exit(call("Page.navigate", { url })), (exit) => {
            const value = Exit.isSuccess(exit) ? exit.value : undefined;
            return { url, error: typeof value === "object" && value !== null ? (Reflect.get(value, "errorText") ?? "loaded") : "no answer", ms: Math.round(performance.now() - begun) };
          });
        };
        const online = yield* goes("https://example.com/");
        yield* Effect.sleep(1_000);
        const onlineBefore = yield* ask("navigator.onLine");
        yield* ask(`globalThis.heard = []; for (const name of ["online", "offline"]) addEventListener(name, () => heard.push(name + " " + Math.round(performance.now()))); globalThis.begun = Math.round(performance.now())`);
        const begun = performance.now();
        const cutting = Bun.spawn([...(cuts[process.platform] ?? [])], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        const steps: Array<readonly [number, unknown]> = [];
        let last: unknown;
        const looksUntil = (until: number, stop: (value: unknown) => boolean) =>
          Effect.gen(function* () {
            while (performance.now() - begun < until) {
              const value = yield* Effect.orElseSucceed(ask("navigator.onLine"), () => "no answer");
              if (value !== last) steps.push([Math.round(performance.now() - begun), (last = value)]);
              if (stop(value)) return;
              yield* Effect.sleep(100);
            }
          });
        yield* looksUntil(12_000, (value) => value === false);
        const heard = yield* ask(`({ begun, heard })`);
        yield* Effect.sleep(500);
        const errors = [];
        for (const url of ["https://example.com/?again", "https://example.org/", "https://www.iana.org/", "http://1.1.1.1/", "http://127.0.0.1:1/"]) errors.push(yield* Effect.timeoutOrElse(goes(url), { duration: 6_000, orElse: () => Effect.succeed({ url, error: "nothing within 6 s", ms: 6_000 }) }));
        yield* goes("about:blank");
        const fresh = yield* ask("navigator.onLine");
        yield* looksUntil(70_000, (value) => value === true && performance.now() - begun > 26_000);
        const [out, err] = yield* Effect.promise(() => Promise.all([new Response(cutting.stdout).text(), new Response(cutting.stderr).text()]));
        return { online, onlineBefore, steps, heard, errors, fresh, cut: out.trim().split(/\r?\n/u), err: err.slice(0, 200) };
      }),
    ),
  );
  say("network cut", seen);
  expect(seen.onlineBefore).toBe(true);
}, 150_000);
