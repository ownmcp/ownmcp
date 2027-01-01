import { existsSync } from "node:fs";
import path from "node:path";
import type { AccountConnectState } from "@ownmcp.dev/contracts/connect";
import type { CatalogError } from "@ownmcp.dev/contracts/errors";
import { Effect, Redacted, Result, type Schema } from "effect";
import type { ConnectTarget, Guest } from "../../src/connect.ts";
import { type BridgedOptions, bridgedEngine } from "./bridged-engine.ts";
import { bridge } from "./library.ts";
import { ownFile } from "./person-bridge.ts";

type Seen = AccountConnectState | CatalogError;

export const wordOf = (seen: Seen) => ("state" in seen ? seen.state : seen._tag);

const seenOf = (work: Effect.Effect<AccountConnectState, CatalogError>): Promise<Seen> => Effect.runPromise(Effect.map(Effect.result(work), Result.match({ onSuccess: (state): Seen => state, onFailure: (error): Seen => error })));

export const personEngine = async (options: BridgedOptions = {}) => {
  const engine = await bridgedEngine({ integrations: [], ...options, entry: { bridge: "person", ...options.entry } });
  const { connects, person } = engine;
  const follow = (attempt: string) => seenOf(connects.follow(attempt));
  const reaches = async (attempt: string, wanted: (word: string) => boolean) => {
    for (const deadline = performance.now() + 20_000; ; await Bun.sleep(20)) {
      const seen = await follow(attempt);
      if (wanted(wordOf(seen)) || performance.now() > deadline) return seen;
    }
  };
  const begins = async (target: ConnectTarget = { integration: bridge }, guest?: Guest) => {
    const { attempt } = await Effect.runPromise(guest === undefined ? connects.start(target) : connects.startFor(guest, target));
    const seen = await reaches(attempt, (word) => word !== "opening");
    return { attempt, step: "state" in seen && seen.state === "step" ? seen.step.id : "", seen };
  };
  const answers = (attempt: string, step: string, name: string, token: string) => seenOf(person.answer(attempt, step, { person: Redacted.make(name), token: Redacted.make(token) }));
  const ends = (attempt: string) => reaches(attempt, (word) => !["opening", "step", "checking"].includes(word));
  const signs = async (name: string, token: string, target?: ConnectTarget, guest?: Guest) => {
    const { attempt, step } = await begins(target, guest);
    await answers(attempt, step, name, token);
    return ends(attempt);
  };
  const connected = async (name: string, token: string, target?: ConnectTarget) => {
    const seen = await signs(name, token, target);
    if (!("state" in seen) || seen.state !== "connected" || seen.account === undefined) throw new Error(`The sign-in ended with ${wordOf(seen)}.`);
    return seen.account;
  };
  const asks = (account: string, name = "echo", input: Schema.Json = 1) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(engine.connections.connection(account), ({ operations }) => {
          const own = operations?.[name];
          return own?.effect === "read" ? own.run(input) : Effect.die(new Error(`no read ${name}`));
        }),
      ).pipe(Effect.match({ onSuccess: (answer) => answer, onFailure: ({ _tag }) => _tag })),
    );
  const isFree = async (account: string) => {
    for (const deadline = performance.now() + 20_000; performance.now() < deadline; await Bun.sleep(20)) if ((await asks(account)) === 1) return true;
    return false;
  };
  return { ...engine, isFree, follow, reaches, begins, answers, ends, signs, connected, asks, filesOf: (folder: string) => existsSync(path.join(engine.privateFolderOf(folder), ownFile)) };
};

export type PersonEngine = Awaited<ReturnType<typeof personEngine>>;
