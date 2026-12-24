import { rmSync } from "node:fs";
import { connectEngineAt, scriptedBrowser } from "../../../engine/test/connect-engine.ts";
import { type Engine, engineAt, personOf, prepareFor } from "../../../engine/test/saved-accounts.ts";
import { fixtureRecipe } from "../../../engine/test/platform-engine.ts";
import { scratchDirectories } from "../../../engine/test/scratch-directories.ts";
import { installationAt } from "../../../engine/test/stdio-arguments.ts";
import type { Listening, SeededState, Start } from "./start.ts";

const { root, accounts }: Start = JSON.parse(process.argv[2] ?? "");

const seed = async (engine: Engine, label: string, state: SeededState) => {
  const published = await engine.run(engine.saved.publish(await prepareFor(root, engine, label), { ...personOf(label), bindings: [...fixtureRecipe.origins.keys()].map((origin) => ({ origin, subject: label })) }, "several", label));
  if (published._tag !== "Connected") throw new Error(`The account ${label} ended with ${published._tag}.`);
  const { account, connection } = published;
  switch (state) {
    case "active":
      return;
    case "paused":
      return engine.run(engine.registry.apply(account, { _tag: "Pause" }));
    case "signedOut":
      return engine.run(engine.registry.apply(account, { _tag: "SignedOutSeen", connection }));
    case "disconnected":
      return engine.disconnect(account);
  }
};

const seeds = Object.entries(accounts);

if (seeds.length > 0) {
  const engine = await engineAt(root);
  for (const [label, state] of seeds) await seed(engine, label, state);
  await engine.close();
}

const engine = await connectEngineAt(root, scriptedBrowser(root));
console.log(JSON.stringify({ endpoint: engine.target.path, installation: installationAt(root) } satisfies Listening));
await Bun.stdin.text();
await engine.stop();
for (const directory of scratchDirectories) rmSync(directory, { recursive: true, force: true });
process.exit(0);
