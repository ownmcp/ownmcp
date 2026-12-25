import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ReplyLost } from "@ownmcp/core/executor";
import { Effect, Layer } from "effect";
import { AccountLease } from "../../../engine/src/dispatch.ts";
import { connectEngineAt, scriptedBrowser } from "../../../engine/test/connect-engine.ts";
import { mirrorLayout } from "../../../engine/src/mirror-layout.ts";
import { gate } from "../../../engine/test/registered-accounts.ts";
import { type Engine, engineAt, personOf, prepareFor } from "../../../engine/test/saved-accounts.ts";
import { fixtureRecipe, integration } from "../../../engine/test/platform-engine.ts";
import { scratchDirectories } from "../../../engine/test/scratch-directories.ts";
import { chromeOnSite } from "./chrome.mts";
import { useDevice } from "./device.mts";
import type { Held, Listening, Order, SeededState, Start } from "./start.ts";
import { installationAt } from "../../../engine/test/stdio-arguments.ts";

const { root, device, programs, accounts, chrome }: Start = JSON.parse(process.argv[2] ?? "");

const { endpointFile } = useDevice(device, programs);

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
const browser = scriptedBrowser(root);
const site = chrome ? await chromeOnSite(root) : undefined;
const engine = await connectEngineAt(root, site?.browser ?? { lease: requests.through(browser.lease) }, site?.options);

const signIn = async (subject: string, account: string | undefined) => {
  const attempt = await engine.start(account === undefined ? { integration, label: subject } : { account });
  await engine.waits(attempt);
  browser.signsIn(subject);
  browser.closes();
  const reply = await engine.ends(attempt);
  if (!("state" in reply) || reply.state !== "connected") throw new Error(`The sign-in ended with ${JSON.stringify(reply)}.`);
  return reply.account;
};

const blockersOf = (account: string) => {
  const directory = mirrorLayout(root).directoryOf(account);
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? [path.join(directory, entry.name, "mirror.db-journal")] : []));
};

writeFileSync(endpointFile, engine.target.path);
console.log(JSON.stringify({ endpoint: engine.target.path, installation: installationAt(root) } satisfies Listening));
for await (const line of console) {
  const order: Order = JSON.parse(line);
  switch (order.do) {
    case "hold":
      requests.hold(order.kind);
      break;
    case "release":
      requests.release();
      break;
    case "signIn":
      console.log(await signIn(order.subject, order.account));
      break;
    case "block":
      for (const blocker of blockersOf(order.account)) mkdirSync(path.join(blocker, "inner"), { recursive: true });
      console.log("blocked");
      break;
    case "unblock":
      for (const blocker of blockersOf(order.account)) rmSync(blocker, { recursive: true, force: true });
      console.log("unblocked");
      break;
    case "person":
      await site?.signsIn(order.person);
      console.log("done");
      break;
    case "signOut":
      await site?.signsOut();
      console.log("done");
      break;
    case "minuteLater":
      site?.pass(61);
      console.log("done");
      break;
  }
}
requests.release();
await engine.stop();
await site?.close();
for (const directory of scratchDirectories) rmSync(directory, { recursive: true, force: true });
process.exit(0);
