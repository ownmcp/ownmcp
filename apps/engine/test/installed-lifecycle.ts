import path from "node:path";
import { Schema } from "effect";
import { type Environment, onFinish, row, run, scratch, script, verdict } from "./harness.ts";
import { type Ran, shown, type Target, targets } from "./installed-targets.ts";

const variants = ["rcmap", "scope"] as const;

const Cell = Schema.Struct({ name: Schema.Literal("lifecycle"), variant: Schema.String, cell: Schema.String, passed: Schema.Boolean });
const Halting = Schema.Struct({ name: Schema.Literal("lifecycle"), halting: Schema.String });
const Marker = Schema.Struct({ row: Schema.Boolean, hits: Schema.Array(Schema.String) });
const Restart = Schema.Struct({
  name: Schema.Literal("lifecycle"),
  step: Schema.Literal("restart-check"),
  lifetime: Schema.Array(Schema.Struct({ account: Schema.String, state: Schema.String, epoch: Schema.Number })),
  beforeConnect: Schema.String,
  afterMutation: Schema.Number,
  receipts: Schema.Array(Schema.Struct({ marker: Schema.String, source: Schema.String })),
  a: Marker,
  heldWriteAbsent: Schema.Boolean,
  b: Marker,
  bWrite: Schema.String,
});
const Erased = Schema.Struct({
  name: Schema.Literal("lifecycle"),
  step: Schema.Literal("erase-retry"),
  recovered: Schema.Number,
  requested: Schema.Number,
  receipt: Schema.NullOr(Schema.Number),
  aStore: Schema.Boolean,
  aKey: Schema.Boolean,
  aLog: Schema.Boolean,
  b: Marker,
});

const Rotated = Schema.Struct({ name: Schema.Literal("lifecycle"), step: Schema.Literal("rotate"), rotated: Schema.String, oldKeyOnNew: Schema.String });
const RotationChecked = Schema.Struct({
  name: Schema.Literal("lifecycle"),
  step: Schema.Literal("rotate-check"),
  recovered: Schema.Array(Schema.String),
  selector: Schema.NullOr(Schema.String),
  a: Marker,
  stores: Schema.Struct({ g1: Schema.Boolean, g2: Schema.Boolean }),
  keys: Schema.Struct({ g1: Schema.Boolean, g2: Schema.Boolean }),
  b: Marker,
});

const rotationHalts = ["credential", "exported", "reopened", "verified", "renamed", "published", "removed"] as const;

type Probed = { readonly ran: Ran; readonly lines: ReadonlyArray<unknown>; readonly shown: string };

const parsed = (ran: Ran): Probed => {
  const lines = ran.stdout.split(/\r?\n/u).flatMap((line) => (line.startsWith("{") ? [JSON.parse(line) as unknown] : []));
  return { ran, lines, shown: `${shown(ran)}, stdout ${JSON.stringify(ran.stdout.trim().slice(-1_500))}` };
};

const pick = <A>(schema: Schema.Decoder<A>, probed: Probed) => probed.lines.flatMap((line) => (Schema.is(schema)(line) ? [line] : []));

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const [bundle] = process.argv.slice(2);
  if (bundle === undefined) throw new Error("usage: bun installed-lifecycle.ts <bundle>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target: Target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  const work = scratch("lifecycle");
  const env: Environment = { ...Object.fromEntries(Object.entries(process.env).flatMap(([key, value]) => (value === undefined ? [] : [[key, value]]))), OWNMCP_PROBE: "1" };
  const probe = async (store: string, step: string, ...flags: ReadonlyArray<string>) =>
    parsed(await run([target.engine, "probe", "lifecycle", path.join(work, store), step, ...flags], { env, cwd: work, timeoutMs: 300_000 }));

  for (const variant of variants) {
    const cells = await probe("cells", "cells", `--variant=${variant}`);
    console.log(`lifecycle ${variant} events: ${JSON.stringify(cells.lines.filter((line) => Schema.is(Schema.Struct({ name: Schema.Literal("lifecycle-events") }))(line)))}`);
    const found = pick(Cell, cells);
    const expected = variant === "rcmap" ? ["shared-handle", "disconnect-order", "reopened-marker", "sibling-progress", "lock-retirement", "sidecar-files", "acknowledged-writes", "sibling-progress", "interrupted-opener", "generation-substitute", "shutdown-order", "ungated-second-handle"] : ["shared-handle", "disconnect-order", "reopened-marker", "sibling-progress", "lock-retirement", "sidecar-files", "acknowledged-writes", "sibling-progress", "interrupted-opener", "generation-substitute", "shutdown-order"];
    await row(`${variant}: every runnable in-process cell reports`, async () =>
      verdict(cells.ran.exitCode === 0 && expected.every((cell) => found.some((line) => line.cell === cell)), `cells ${JSON.stringify(found.map(({ cell, variant: v }) => `${v}:${cell}`))}, ${cells.shown}`),
    );
    for (const line of found) {
      const label = line.variant === "bare" ? "control: RcMap without the gate opens a second handle while a borrower holds the first" : `${variant} ${line.cell}`;
      await row(label, async () => verdict(line.passed, JSON.stringify(line)));
    }

    const quiescence = `bq-${variant}`;
    const seeded = await probe(quiescence, "seed");
    const halted = await probe(quiescence, "halt", `--variant=${variant}`, "--halt=before-quiescence");
    const restarted = await probe(quiescence, "restart-check", `--variant=${variant}`);
    const [restart] = pick(Restart, restarted);
    await row(`${variant}: a kill after the durable fence and before quiescence restarts with A fenced until connect, A's marker and FTS hit readable, the held write absent and B intact`, async () =>
      verdict(
        seeded.ran.exitCode === 0 &&
          halted.ran.exitCode !== 0 &&
          pick(Halting, halted)[0]?.halting === "before-quiescence" &&
          restart !== undefined &&
          restart.lifetime.find(({ account }) => account === "a")?.state === "fenced" &&
          restart.beforeConnect === "StoreRetired" &&
          restart.a.row &&
          restart.a.hits.includes("marker-a-g1") &&
          restart.heldWriteAbsent &&
          restart.b.row &&
          restart.bWrite === "success",
        `restart ${JSON.stringify(restart)}, halt ${halted.shown}, ${restarted.shown}`,
      ),
    );

    const mutation = `am-${variant}`;
    await probe(mutation, "seed");
    const killed = await probe(mutation, "halt", `--variant=${variant}`, "--halt=after-mutation");
    const recovered = await probe(mutation, "restart-check", `--variant=${variant}`);
    const [after] = pick(Restart, recovered);
    await row(`${variant}: a kill after the mutation and before its receipt restarts with the marker present once and the receipt reconciled from durable state`, async () =>
      verdict(
        killed.ran.exitCode !== 0 &&
          pick(Halting, killed)[0]?.halting === "after-mutation" &&
          after !== undefined &&
          after.beforeConnect === "success" &&
          after.afterMutation === 1 &&
          after.receipts.some(({ marker, source }) => marker === "after-mutation" && source === "reconciled") &&
          after.a.row &&
          after.b.row,
        `restart ${JSON.stringify(after)}, halt ${killed.shown}, ${recovered.shown}`,
      ),
    );

    const erase = `er-${variant}`;
    await probe(erase, "seed");
    const interrupted = await probe(erase, "erase", `--variant=${variant}`, "--halt=after-intent");
    const retried = await probe(erase, "erase-retry", `--variant=${variant}`);
    const [erased] = pick(Erased, retried);
    await row(`${variant}: an erase killed after its durable intent completes on restart after verified release, and the retry repeats zero removals`, async () =>
      verdict(
        interrupted.ran.exitCode !== 0 &&
          pick(Halting, interrupted)[0]?.halting === "after-intent" &&
          erased !== undefined &&
          erased.recovered > 0 &&
          erased.requested === 0 &&
          erased.receipt === erased.recovered &&
          !erased.aStore &&
          !erased.aKey &&
          erased.aLog &&
          erased.b.row,
        `erase ${JSON.stringify(erased)}, halt ${interrupted.shown}, ${retried.shown}`,
      ),
    );
  }

  const serves = (checked: typeof RotationChecked.Type | undefined, generation: "g1" | "g2") =>
    checked !== undefined &&
    checked.selector === (generation === "g2" ? "g2" : null) &&
    checked.a.row &&
    checked.a.hits.includes("marker-a-g1") &&
    checked.stores.g1 === (generation === "g1") &&
    checked.stores.g2 === (generation === "g2") &&
    checked.keys.g1 === (generation === "g1") &&
    checked.keys.g2 === (generation === "g2") &&
    checked.b.row;

  for (const step of rotationHalts) {
    const store = `rot-${step}`;
    const generation = step === "renamed" || step === "published" || step === "removed" ? "g2" : "g1";
    await probe(store, "seed");
    const killed = await probe(store, "rotate", `--halt=after-${step}`);
    const restarted = await probe(store, "rotate-check");
    const [checked] = pick(RotationChecked, restarted);
    await row(`1467 rotation killed after ${step}: the restart serves the ${generation === "g2" ? "new" : "old"} pair with A's marker and FTS hit, and removes the other pair and its key`, async () =>
      verdict(
        killed.ran.exitCode !== 0 && pick(Halting, killed)[0]?.halting === `after-${step}` && checked?.recovered.join() === generation && serves(checked, generation),
        `check ${JSON.stringify(checked)}, halt ${killed.shown}, ${restarted.shown}`,
      ),
    );
  }

  await probe("rot-complete", "seed");
  const completed = await probe("rot-complete", "rotate");
  const [rotated] = pick(Rotated, completed);
  const afterRotation = await probe("rot-complete", "rotate-check");
  const [served] = pick(RotationChecked, afterRotation);
  await row("1467 a completed rotation serves the new pair after a restart, and the old key fails on the new file", async () =>
    verdict(rotated?.rotated === "success" && rotated.oldKeyOnNew === "KeyRejected" && served?.recovered.length === 0 && serves(served, "g2"), `rotate ${JSON.stringify(rotated)}, check ${JSON.stringify(served)}, ${completed.shown}`),
  );
});
