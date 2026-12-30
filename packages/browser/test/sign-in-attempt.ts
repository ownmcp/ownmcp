import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { Cause, Effect, Exit, Logger, Option, PubSub, Redacted, Semaphore } from "effect";
import { type Asked, type Plan, probeScheme, type Reply, type School, withSchool } from "../../../fixtures/site/school.ts";
import { locate } from "../locator.ts";
import { type Layout, legacyLayout, signInLayouts } from "../profile.ts";
import { type SignInPage, signInWindows } from "../sign-in-window.ts";
import { generation, type Generation } from "../supervisor.ts";
import type { Program } from "./programs.ts";
import { personAt, type Person } from "./sign-in-person.ts";
import { run, withData } from "./support.ts";

export const watchedMs = 10_000;

const atOnce = process.platform === "linux" ? 4 : 2;

const places = Semaphore.makeUnsafe(atOnce);

export type Case = {
  readonly plan?: Plan;
  readonly elsewhere?: (asked: Asked, school: School) => Reply | Promise<Reply>;
  readonly act?: (person: Person, school: School) => Promise<unknown>;
  readonly page?: (school: School) => Partial<SignInPage>;
  readonly unsaved?: true;
  readonly alone?: true;
  readonly secrets?: (school: School) => ReadonlyArray<string>;
  readonly opened?: (raise: () => Promise<void>) => Promise<unknown>;
  readonly instrument?: (chrome: Generation, school: School) => Generation;
};

const allowed = ({ site, provider }: School) => {
  const { origin } = new URL(site);
  return { protocol_handler: { allowed_origin_protocol_pairs: Object.fromEntries([origin, origin.replace(".localhost:", ".localhost.:"), provider].map((from) => [from, { [probeScheme]: true }])) } };
};

const preferencesOf = ({ profile }: Layout) => path.join(profile, "Default", "Preferences");

const allows = (layout: Layout, school: School) => {
  const file = preferencesOf(layout);
  mkdirSync(path.dirname(file), { recursive: true });
  const before: unknown = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...(typeof before === "object" ? before : {}), ...allowed(school) }));
};

const inPlace = <A>({ alone }: Case, work: () => Promise<A>) => Effect.runPromise(places.withPermits(alone === true ? atOnce : 1)(Effect.promise(work)));

const executable = Effect.map(locate, (found) => found.executable);

export const folders = (data: string) => (existsSync(path.join(data, "sign-in")) ? readdirSync(path.join(data, "sign-in")) : []);

export const attemptIn = async (data: string, one: Case, school: School, program: Program) => {
  const said: Array<string> = [];
  const calls = new Set<string>();
  let failure: string | undefined;
  let open = true;

  const instrument = (chrome: Generation) =>
    Effect.gen(function* () {
      const events = yield* chrome.events;
      yield* Effect.forkScoped(Effect.forever(Effect.map(PubSub.take(events), (event) => said.push(JSON.stringify(event), inspect(event, { depth: 9, showHidden: true })))));
      const person = personAt(chrome);
      const acting = async () => {
        try {
          await one.act?.(person, school);
        } catch (error) {
          if (!open) return;
          failure = String(error);
          await person.quits().catch(() => undefined);
        }
      };
      yield* Effect.forkScoped(Effect.promise(acting));
      const own = one.instrument?.(chrome, school) ?? chrome;
      const recorded: Generation = { ...own, call: (method, ...rest) => Effect.suspend(() => (calls.add(method), own.call(method, ...rest))) };
      return recorded;
    });

  const admission = Effect.sync(() => {
    if (one.unsaved !== true) for (const layout of signInLayouts(data)) allows(layout, school);
  });
  const page = { site: school.site, address: school.launch, scheme: "site", ...one.page?.(school) };
  const logger = Logger.make(({ message, cause }) => void said.push(`${inspect(message)} ${Cause.pretty(cause)}`));
  const signIn = Effect.flatMap(executable, (chrome) => signInWindows(data).signIn({ executable: chrome, admission, page, instrument, opened: (raise) => Effect.asVoid(Effect.promise(async () => one.opened?.(() => Effect.runPromise(raise)))) }));
  const exit = await run(Effect.provide(Effect.exit(signIn), Logger.layer([logger])));
  open = false;
  said.push(inspect(exit, { depth: 9 }), JSON.stringify(exit));
  const error = Exit.isSuccess(exit) ? undefined : Option.getOrUndefined(Exit.findErrorOption(exit));
  const outcome = Exit.isSuccess(exit) ? (Redacted.value(exit.value) === school.key ? "connected" : "another address") : error?._tag === "SignInEnded" ? [error.reason, ...(error.status === undefined ? [] : [error.status])].join(" ") : (error?._tag ?? "a defect");
  const secrets = [school.id, ...(one.secrets?.(school) ?? [])].flatMap((secret) => [secret, Buffer.from(secret).toString("base64").replace(/=+$/u, "")]);
  const text = said.join("\n");
  return {
    outcome: failure ?? outcome,
    starts: () => program.starts(school.id),
    calls: [...calls].toSorted(),
    result: { outcome: failure ?? outcome, left: folders(data), leaked: secrets.filter((secret) => text.includes(secret)) },
  };
};

export const attempt = (one: Case, program: Program) =>
  inPlace(one, () =>
    withSchool(
      one.plan ?? {},
      (school) =>
        withData(async (data) => {
          const { result, starts, calls } = await attemptIn(data, one, school, program);
          return { ...result, seen: school.seen, school, calls, watched: Bun.sleep(watchedMs).then(starts) };
        }),
      one.elsewhere,
    ),
  );

export const startsWithout = (one: Case, program: Program) =>
  inPlace(one, () =>
    withSchool(
      one.plan ?? {},
      (school) =>
        withData((data, layout) =>
          run(
            Effect.scoped(
              Effect.gen(function* () {
                yield* Effect.sync(() => allows(layout, school));
                const chrome = yield* generation({ executable: yield* executable, layout: legacyLayout(data), admission: Effect.void });
                yield* chrome.call("Target.createTarget", { url: school.launch, newWindow: true });
                return yield* Effect.promise(async () => {
                  const acting = one.act?.(personAt(chrome), school).catch((error: unknown) => String(error));
                  for (const deadline = Date.now() + 40_000; program.starts(school.id) === 0 && Date.now() < deadline; ) await Bun.sleep(100);
                  return program.starts(school.id) > 0 ? "started" : `never started, ${(await Promise.race([acting, Bun.sleep(100)])) ?? "the person did everything"}`;
                });
              }),
            ),
          ),
        ),
      one.elsewhere,
    ),
  );
