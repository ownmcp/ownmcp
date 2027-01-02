import { afterEach, expect, test } from "bun:test";
import type { RedactedJson, RedactedText } from "@ownmcp.dev/core/redact";
import { captureLimits } from "@ownmcp.dev/mirror/capture";
import type { CaptureOwner } from "@ownmcp.dev/mirror/fence";
import { Clock, Duration, Effect } from "effect";
import { scratch } from "../test/harness.ts";
import { fixtureRecipe, shifted } from "../test/platform-engine.ts";
import { closeAll, until } from "../test/registered-accounts.ts";
import { connect, type Engine, engineAt } from "../test/saved-accounts.ts";

const engines: Array<Engine> = [];

afterEach(async () => {
  for (const engine of engines.splice(0).reverse()) await engine.close();
  await closeAll();
});

const started = async (root: string) => {
  const engine = await engineAt(root, { aging: { every: Duration.days(1), look: Duration.millis(20) } });
  engines.push(engine);
  return engine;
};

const [website = ""] = fixtureRecipe.origins.keys();

const people = ["Anna Arendt", "Bela Bartok", "Clara Schumann"];

const text = JSON.stringify({ byPerson: Object.fromEntries(people.map((name) => [name, { note: `${name} likes tea` }])), account: { id: "the value of id" } });

const records = async (engine: Engine, owner: CaptureOwner, ago: number) => {
  const captures = await engine.captures();
  const work = Effect.scoped(
    Effect.gen(function* () {
      const recording = yield* captures.open(owner);
      yield* recording.request({ reference: 1, at: 1, evidence: "unlinked", method: "GET" as RedactedText, address: `${website}/people` as RedactedText, status: 200, headers: {} as RedactedJson, sent: { state: "absent" }, received: { state: "complete", text: text as RedactedText } });
      yield* recording.end;
    }),
  );
  const { clock, at } = shifted();
  at(new Date(Date.now() - ago).toISOString());
  await engine.run(Effect.provideService(work, Clock.Clock, clock));
};

const textOf = async (engine: Engine, owner: CaptureOwner) => {
  const captures = await engine.captures();
  return engine.run(
    Effect.gen(function* () {
      const held = yield* captures.list(owner);
      return [held.map(({ form }) => form), JSON.stringify(yield* Effect.forEach(held, ({ id }) => captures.read(owner, id)))] as const;
    }),
  );
};

test("a recording of 30 days loses its texts and the names of people at the next start, in a paused account and on a website too, and keeps the names that the recipe uses", async () => {
  const root = scratch("recording-age");
  const first = await started(root);
  const [active, paused, young] = [await connect(root, first, "alice"), await connect(root, first, "bob"), await connect(root, first, "carol")];
  const owners: ReadonlyArray<CaptureOwner> = [{ _tag: "Account", account: active }, { _tag: "Account", account: paused }, { _tag: "Site", site: new URL(website).host, profile: "desk" }];
  const fresh: CaptureOwner = { _tag: "Account", account: young };
  for (const owner of owners) await records(first, owner, captureLimits.shownFor + 1000);
  await records(first, fresh, 0);
  await first.run(first.turns.pause(paused));
  await first.close();

  const next = await started(root);
  const ended = await until(async () => (await Promise.all(owners.map((owner) => textOf(next, owner)))).every(([forms]) => forms[0] === "names"));
  const seen = await Promise.all(owners.map((owner) => textOf(next, owner)));
  const [forms, whole] = await textOf(next, fresh);
  expect({ ended, left: seen.map(([, kept]) => [people.some((name) => kept.includes(name) || kept.includes("likes tea")), kept.includes("the value of id"), kept.includes('\\"account\\"')]), forms, whole: people.every((name) => whole.includes(name)) }).toEqual({
    ended: true,
    left: owners.map(() => [false, false, true]),
    forms: ["whole"],
    whole: true,
  });
});
