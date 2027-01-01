import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Bridge } from "@ownmcp.dev/bridge-sdk";
import { BridgeEvent, type BridgeFailure } from "@ownmcp.dev/bridge-sdk/connect";
import { HistoryAnswer } from "@ownmcp.dev/bridge-sdk/history";
import type { Binding } from "@ownmcp.dev/bridge-sdk/identity";
import { type Cause, Effect, Queue, Schema, Stream } from "effect";
import { ChatError } from "effect/chat";
import { personBridge } from "./person-bridge.ts";
import { linesOf } from "./worker.ts";

const planFile = "plan.json";

const takenFile = "taken";

export const goOnFile = "go-on";

const Plan = Schema.Struct({ rule: Schema.Literals(["checkpointed", "acknowledged_early"]), messages: Schema.Int, connects: Schema.Literals(["well", "quietly", "never", "too late"]) });

export type Plan = typeof Plan.Type;

export const planIn = (directory: string, { rule = "checkpointed", messages = 0, connects = "well" }: Partial<Plan>) => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, planFile), JSON.stringify({ rule, messages, connects }));
};

const decodePlan = Schema.decodeUnknownSync(Schema.fromJsonString(Plan));

const decodeEvents = Schema.decodeUnknownSync(Schema.Array(BridgeEvent));

const decodeEvent = Schema.decodeUnknownSync(BridgeEvent);

const decodeAnswer = Schema.decodeUnknownSync(Schema.Struct({ events: Schema.Array(BridgeEvent), answer: HistoryAnswer }));

const healthy = decodeEvent({ _tag: "Health", state: "ready" });

const arrival = ({ account }: Binding, id: string, text: string, checkpoint?: { readonly after: string | null; readonly value: string }) =>
  decodeEvent({
    _tag: "Batch",
    source: "live",
    changes: [{ _tag: "MessageCreated", message: { id, thread: { platform: "invented", account, id: "garden" }, timestamp: "2026-12-01T10:00:00.000Z", contentState: "normal", author: { id: "ada", isSelf: false }, text, mentions: [], attachments: [] } }],
    ...(checkpoint === undefined ? {} : { checkpoint: { scope: "all", epoch: "first", ...checkpoint } }),
  });

const numbered = (from: number, to: number) => Array.from({ length: Math.max(0, to - from) }, (_, index) => from + index + 1);

export const reportingBridge = (mark: string): Bridge => ({
  ...personBridge(mark),
  connect: ({ binding, directory }, checkpoints) =>
    Effect.gen(function* () {
      const noted = (line: string) => appendFileSync(mark, `${line}\n`);
      const planned = path.join(directory, planFile);
      const plan = existsSync(planned) ? decodePlan(readFileSync(planned, "utf8")) : undefined;
      const reached = checkpoints.map(({ value }) => value);
      noted(`start ${binding.account}`);
      noted(`goes on behind ${reached.join(" ") || "nothing"}`);
      const starts = linesOf(mark).filter((line) => line.startsWith("start ")).length;
      if (plan?.connects === "never") return yield* new ChatError.ChatError({ platform: "invented", op: "connect", reason: new ChatError.Transport({ retry: "retry" }) });
      if (plan?.connects === "too late") return yield* Effect.never;
      const events = yield* Queue.unbounded<BridgeEvent, BridgeFailure | Cause.Done>();
      const reports = (...some: ReadonlyArray<BridgeEvent>) => some.forEach((event) => Queue.offerUnsafe(events, event));
      const arrivals = () => {
        if (plan === undefined) return [arrival(binding, `start-${starts}`, `After start ${starts}`)];
        if (plan.rule === "checkpointed") return numbered(Number(reached[0] ?? 0), plan.messages).map((number) => arrival(binding, `n${number}`, `Number ${number}`, { after: number === 1 ? null : `${number - 1}`, value: `${number}` }));
        const taken = path.join(directory, takenFile);
        const before = existsSync(taken) ? Number(readFileSync(taken, "utf8")) : 0;
        writeFileSync(taken, `${plan.messages}`);
        return numbered(before, plan.messages).map((number) => arrival(binding, `n${number}`, `Number ${number}`));
      };
      if (plan?.connects !== "quietly") reports(healthy);
      reports(...arrivals());
      let prepared: ReturnType<typeof decodeAnswer> | undefined;
      return {
        events: Stream.tap(Stream.fromEffectRepeat(Queue.take(events)), ({ _tag }) => Effect.sync(() => (_tag === "Batch" ? noted("handed over") : undefined))),
        history: () =>
          Effect.suspend(() => {
            noted("asked for a page");
            if (prepared === undefined) return Effect.never;
            reports(...prepared.events);
            return Effect.succeed(prepared.answer);
          }),
        fetchMessage: (_, messageId) =>
          Effect.sync(() => {
            const message = prepared?.answer._tag === "Page" ? prepared.answer.rows.find(({ id }) => id === messageId) : undefined;
            if (message === undefined) throw new Error("no such message was prepared");
            return message;
          }),
        operations: {
          echo: { effect: "read", run: Effect.succeed },
          wait: {
            effect: "read",
            run: (input) =>
              Effect.gen(function* () {
                noted(`waits ${binding.account}`);
                while (!existsSync(path.join(directory, goOnFile))) yield* Effect.sleep("20 millis");
                return input;
              }),
          },
          tell: {
            effect: "read",
            run: (input) =>
              Effect.sync(() => {
                reports(...decodeEvents(input));
                noted("told");
                return null;
              }),
          },
          prepare: {
            effect: "read",
            run: (input) =>
              Effect.sync(() => {
                prepared = decodeAnswer(input);
                return null;
              }),
          },
        },
      };
    }),
});
