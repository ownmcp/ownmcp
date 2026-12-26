import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { Effect, Redacted } from "effect";
import { type CredentialRef, Credentials, type Keyring, type Lookup, type Removal } from "../credential.ts";
import { layerDarwin } from "../credential-darwin.ts";
import { type Damage, damaged, lock, newDefaultKeychain, newDefaultOf, unlock } from "./keychain.ts";
import { keyOf } from "./support.ts";

const [settings = "{}", ...steps] = Bun.argv.slice(2);
const { tool, afterCheck }: { readonly tool?: string; readonly afterCheck?: "lock" | "changeDefault" } = JSON.parse(settings);
const home = process.env["HOME"] ?? homedir();

const refOf = (account: string): CredentialRef => ({ purpose: "mirror", account, generation: "g1" });

const shown = (answer: Lookup | Removal | Keyring) => (answer._tag === "Found" ? { _tag: "Found", digest: createHash("sha256").update(Redacted.value(answer.key)).digest("hex") } : answer);

const changedDefault = Effect.promise(async () => {
  await newDefaultKeychain(home);
  await lock(home, newDefaultOf(home));
});

const answered = (step: string) =>
  Effect.gen(function* () {
    const credentials = yield* Credentials;
    const [name, account = "a", seed = "1"] = step.split(":");
    switch (name) {
      case "create":
        return shown(yield* credentials.create(refOf(account), keyOf(Number(seed))));
      case "lookup":
        return shown(yield* credentials.lookup(refOf(account)));
      case "remove":
        return shown(yield* credentials.remove(refOf(account)));
      case "keyring":
        return shown(yield* credentials.keyring);
      case "lock":
        return yield* Effect.promise(() => lock(home));
      case "unlock":
        return yield* Effect.promise(() => unlock(home));
      case "unlockDefault":
        return yield* Effect.promise(() => unlock(home, newDefaultOf(home)));
      case "changeDefault":
        return yield* changedDefault;
      case "damage":
        return yield* Effect.sync(() => damaged(home, account as Damage));
      case "race":
        return yield* Effect.forEach([1, 2, 3, 4], (offset) => Effect.map(credentials.create(refOf(account), keyOf(Number(seed) + offset)), shown), { concurrency: "unbounded" });
      default:
        throw new Error(`no step ${step}`);
    }
  });

const onlyOnce = (work: Effect.Effect<void>) => Effect.runSync(Effect.cached(work));

const layer = layerDarwin({
  ...(tool === undefined ? {} : { tool }),
  ...(afterCheck === undefined ? {} : { afterCheck: afterCheck === "lock" ? Effect.promise(() => lock(home)) : onlyOnce(changedDefault) }),
});

const answers = await Effect.runPromise(Effect.forEach(steps, answered).pipe(Effect.provide(layer)));

process.stdout.write(`${JSON.stringify(answers.map((answer) => answer ?? null))}\n`);
