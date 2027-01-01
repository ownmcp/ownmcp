import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { Effect, Layer } from "effect";
import { AccountRegistry } from "../src/accounts.ts";
import { supervisorChannel } from "../src/supervised.ts";
import { enrolmentWith, scriptedBrowser, stableChrome } from "./connect-engine.ts";
import { fixtureRecipe, platformAt, runDaemon, testEndpoint } from "./platform-engine.ts";
import { engineAt, personOf, prepareFor } from "./saved-accounts.ts";

const [root = ""] = process.argv.slice(2);
const person = "alex-morgan";

mkdirSync(root, { mode: 0o700 });

const seeding = await engineAt(root);
const published = await seeding.run(
  seeding.saved.publish(await prepareFor(root, seeding, person), { ...personOf(person), bindings: [...fixtureRecipe.origins.keys()].map((origin) => ({ origin, subject: person })) }, "several", person),
);
if (published._tag !== "Connected") throw new Error(`The account ended with ${published._tag}.`);
const { account, connection } = published;
await seeding.close();

const signOut = Effect.gen(function* () {
  const registry = yield* AccountRegistry;
  while (!existsSync(path.join(root, "signs-out"))) yield* Effect.sleep("20 millis");
  yield* registry.apply(account, { _tag: "SignedOutSeen", connection });
});

const enrolment = Layer.merge(enrolmentWith(scriptedBrowser(root), [stableChrome]), Layer.effectDiscard(Effect.forkScoped(signOut)));

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      const { channel, shell } = yield* supervisorChannel;
      const target = testEndpoint(root);
      const daemon = runDaemon(platformAt(root).place, target, undefined, enrolment, undefined, undefined, shell);
      yield* Effect.promise(() => daemon.announced);
      yield* channel.announce(target.path);
      yield* channel.ended;
      yield* Effect.promise(daemon.stop);
    }),
  ),
);
