import { rmSync } from "node:fs";
import { ReplyLost } from "@ownmcp/core/executor";
import { Effect, Layer } from "effect";
import { AccountLease } from "../../../engine/src/dispatch.ts";
import { connectEngineAt, scriptedBrowser } from "../../../engine/test/connect-engine.ts";
import { gate } from "../../../engine/test/registered-accounts.ts";
import { type Engine, engineAt, personOf, prepareFor } from "../../../engine/test/saved-accounts.ts";
import { fixtureRecipe } from "../../../engine/test/platform-engine.ts";
import { scratchDirectories } from "../../../engine/test/scratch-directories.ts";
import { chromeOnSite } from "./chrome.mts";
import type { Held, Listening, SeededState, Start } from "./start.ts";
import { installationAt } from "../../../engine/test/stdio-arguments.ts";

const { root, accounts, chrome }: Start = JSON.parse(process.argv[2] ?? "");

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

type Hold = { readonly kind: Held; readonly gate: ReturnType<typeof gate>; account?: string; closed: boolean };

const gates = () => {
  let hold: Hold | undefined;
  const replied = (kind: Held, account: string, operation: string) =>
    Effect.suspend(() => {
      const held = hold;
      if (held === undefined || held.kind !== kind || held.account !== undefined) return Effect.void;
      held.account = account;
      return Effect.andThen(held.gate.wait, Effect.suspend(() => (held.closed ? Effect.fail(new ReplyLost({ operation })) : Effect.void)));
    });
  const browserClosed = (account: string) =>
    Effect.sync(() => {
      if (hold === undefined || hold.account !== account) return;
      hold.closed = true;
      hold.gate.open();
    });
  return {
    through: (lease: ReturnType<typeof scriptedBrowser>["lease"]) =>
      Layer.effect(AccountLease)(
        Effect.map(AccountLease, (inner) => ({
          ...inner,
          retire: (account: string) => Effect.andThen(inner.retire(account), browserClosed(account)),
          leaseOf: (account: string) => ({
            acquire: (origin: string) =>
              Effect.map(inner.leaseOf(account).acquire(origin), ({ prepare, read, write }) => ({
                prepare,
                read: (request: Parameters<typeof read>[0]) => Effect.tap(read(request), () => replied("read", account, request.operation)),
                write: (request: Parameters<typeof write>[0]) => Effect.tap(write(request), () => replied("write", account, request.operation)),
              })),
          }),
        })),
      ).pipe(Layer.provide(lease)),
    hold: (kind: Held) => {
      hold = { kind, gate: gate(), closed: false };
      console.log("held");
      void hold.gate.reached.then(() => console.log("reached"));
    },
    release: () => hold?.gate.open(),
  };
};

const seeds = Object.entries(accounts);

if (seeds.length > 0) {
  const engine = await engineAt(root);
  for (const [label, state] of seeds) await seed(engine, label, state);
  await engine.close();
}

const requests = gates();
const site = chrome ? await chromeOnSite(root) : undefined;
const engine = await connectEngineAt(root, site?.browser ?? { lease: requests.through(scriptedBrowser(root).lease) }, site?.options);
console.log(JSON.stringify({ endpoint: engine.target.path, installation: installationAt(root) } satisfies Listening));
for await (const line of console) {
  if (line === "release") requests.release();
  else if (line === "read" || line === "write") requests.hold(line);
  else if (site !== undefined) {
    if (line === "signed out") await site.signsOut();
    if (line === "a minute later") site.pass(61);
    if (line === "a" || line === "b" || line === "nobody") await site.signsIn(line);
    console.log("done");
  }
}
requests.release();
await engine.stop();
await site?.close();
for (const directory of scratchDirectories) rmSync(directory, { recursive: true, force: true });
process.exit(0);
