import type { Generation } from "@ownmcp.dev/browser/supervisor";
import { Duration, Effect, Exit, PubSub, Schema } from "effect";
import type { Instrument } from "../../src/lease.ts";

const Target = Schema.Struct({ targetId: Schema.String, type: Schema.Literals(["page", "other"]), url: Schema.String });

const isShown = Schema.is(Schema.Struct({ targetInfo: Target }));

const isDestroyed = Schema.is(Schema.Struct({ targetId: Schema.String }));

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ ...Target.fields, type: Schema.String })) });

const told = new Set(["Target.createTarget", "Target.attachToTarget", "Target.closeTarget", "Runtime.evaluate"]);

const shortened = (value: unknown) => {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 320 ? `${text.slice(0, 80)} ... ${text.slice(-240)}` : text;
};

const pagesNow = (chrome: Generation) =>
  Effect.flatMap(chrome.call("Target.getTargets", { filter: [{}] }, undefined, Duration.seconds(5)), Schema.decodeUnknownEffect(Targets)).pipe(
    Effect.match({ onFailure: ({ _tag }) => [_tag], onSuccess: ({ targetInfos }) => targetInfos.map(({ targetId, type, url }) => `${type} ${targetId} ${url}`) }),
    Effect.runPromise,
  );

export const windowRecord = () => {
  const began = performance.now();
  const lines: Array<{ readonly at: number; readonly text: string; times: number }> = [];
  const chromes: Array<Generation> = [];
  const running = new Set<{ readonly at: number; readonly text: string }>();

  const now = () => performance.now() - began;

  const shown = (at: number, text: string) => `${(at / 1_000).toFixed(2).padStart(7)} s  ${text}`;

  const notes = (text: string) => {
    const last = lines.at(-1);
    if (last?.text === text) last.times += 1;
    else lines.push({ at: now(), text, times: 1 });
  };

  const over =
    (inner: Instrument): Instrument =>
    (account, chrome) =>
      Effect.gen(function* () {
        const name = `Chrome ${chromes.push(chrome)}`;
        notes(`${name} of ${account} has started`);
        yield* Effect.forkDetach(Effect.andThen(chrome.stopped, Effect.sync(() => notes(`${name} has stopped`))));
        const events = yield* chrome.events;
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.map(PubSub.take(events), ({ method, params }) => {
              if (isShown(params)) notes(`${name} ${method} ${params.targetInfo.type} ${params.targetInfo.targetId} ${params.targetInfo.url}`);
              else if (method === "Target.targetDestroyed" && isDestroyed(params)) notes(`${name} ${method} ${params.targetId}`);
            }),
          ),
        );
        const instrumented = yield* inner(account, chrome);
        const call: Generation["call"] = (method, params, sessionId, within) =>
          Effect.suspend(() => {
            const asked = { at: now(), text: `${name} ${method} ${shortened(params)}${sessionId === undefined ? "" : ` in ${sessionId}`}` };
            running.add(asked);
            return Effect.onExit(instrumented.call(method, params, sessionId, within), (exit) =>
              Effect.sync(() => {
                running.delete(asked);
                const took = Math.floor((now() - asked.at) / 1_000);
                if (told.has(method) || Exit.isFailure(exit)) notes(`${asked.text} -> ${shortened(Exit.isSuccess(exit) ? exit.value : exit.cause)}${took === 0 ? "" : ` after ${took} s`}`);
              }),
            );
          });
        return { ...instrumented, call };
      });

  const report = async () => {
    const open = await Promise.all(chromes.map(pagesNow));
    return [
      "Pages that are open now:",
      ...open.flatMap((pages, index) => pages.map((page) => `  Chrome ${index + 1} ${page}`)),
      "Calls to Chrome without an answer yet:",
      ...[...running].map(({ at, text }) => shown(at, text)),
      "What happened:",
      ...lines.map(({ at, text, times }) => shown(at, times === 1 ? text : `${text} (${times} times)`)),
    ];
  };

  return { over, notes, report };
};
