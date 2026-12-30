import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ExecutorLease, type Host, type HostedExecutor, OriginDenied } from "@ownmcp.dev/core/executor";
import type { Journal } from "@ownmcp.dev/core/journal";
import { type Dispatcher, layerDispatch, makeSession, type Operation, type Session, settingsOf } from "@ownmcp.dev/core/kernel";
import { Effect, type Schema } from "effect";
import type { Digest } from "effect/crypto";
import type { Zones } from "../../../../packages/core/schedule.ts";
import { always, type LimitValues, limitsOf, session } from "../../../../packages/core/test/dispatch.ts";
import { runAt } from "../../../../packages/core/test/journal-store.ts";

export const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-bridge-kernel-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

export const running = <A, E>(program: Effect.Effect<A, E, Digest.Digest | Zones>) => runAt(Effect.provide(program, layerDispatch));

const offSite = ({ operation }: { readonly operation: string }) => Effect.fail(new OriginDenied({ operation }));

export const executorOf = (host: Host): HostedExecutor => ({ prepare: offSite, read: offSite, write: offSite, host });

export const answersOf = ({ dispatch }: Dispatcher) => (tool: string, input: Schema.Json) => Effect.result(dispatch({ tool, input }));

export const sessionOver = (journal: Journal, lease: ExecutorLease["Service"], operationFor: (tool: string) => Operation, bound: Session = session, limits: LimitValues = {}) =>
  Effect.map(makeSession(journal, settingsOf(limitsOf(limits), always), bound), (dispatcherOf) => answersOf(dispatcherOf((tool) => Effect.sync(() => operationFor(tool))))).pipe(Effect.provideService(ExecutorLease, lease));
