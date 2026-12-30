import type { StoreName } from "@ownmcp.dev/contracts/errors";
import type { CheckedStore } from "@ownmcp.dev/contracts/storage";
import { Effect, Result } from "effect";
import { connectRpc } from "../../src/rpc.ts";
import { Transport } from "../../src/transport.ts";
import type { Served } from "./served.ts";

export const allReady = { journal: "ready", settings: "ready", accounts: "ready", account_list: "ready" };

export type Asked = Pick<Served, "target">;

type Client = Effect.Success<ReturnType<typeof connectRpc>>;

const asked = <A, E>({ target }: Asked, ask: (client: Client) => Effect.Effect<A, E>) => Effect.runPromise(Effect.flatMap(connectRpc(target), (client) => Effect.result(ask(client))).pipe(Effect.scoped, Effect.provide(Transport.layer)));

export const answered = async <A, E>(engine: Asked, ask: (client: Client) => Effect.Effect<A, E>) => Result.getOrThrow(await asked(engine, ask));

export const checked = async (engine: Asked) => (await answered(engine, (client) => client["storage check"]({}))).stores;

const wordsOf = ({ state, reason, restartFirst, canRenew }: CheckedStore) => [state, ...(reason === null ? [] : [reason]), ...(restartFirst ? ["restart"] : []), ...(canRenew ? ["renew"] : [])].join(" ");

export const statesOf = async (engine: Asked) => Object.fromEntries((await checked(engine)).map((held) => [held.store, wordsOf(held)]));

export const renewal = async (engine: Asked, store?: StoreName) => Result.match(await asked(engine, (client) => client["storage renew"](store === undefined ? {} : { store })), { onFailure: (error) => error, onSuccess: (answer) => answer });

export const refusalIn = (answer: object) => ("_tag" in answer ? [answer._tag, ...("reason" in answer ? [answer.reason] : [])].join(" ") : "answered");
