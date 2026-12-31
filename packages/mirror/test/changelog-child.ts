import { Effect, Fiber, Layer } from "effect";
import { Reactivity } from "effect/reactivity";
import { Carrier } from "../carrier.ts";
import { Unicode } from "../unicode.ts";
import { batch, event, gap, step } from "./changelog-support.ts";
import { mirrorAt, unicode } from "./mirror-support.ts";
import { carrier } from "./support.ts";

const [file, way, side] = Bun.argv.slice(2);
if (file === undefined || (way !== "kill" && way !== "cancel") || (side !== "before" && side !== "after")) {
  process.stderr.write("usage: bun changelog-child.ts <file> kill|cancel before|after\n");
  process.exit(2);
}

type Statement = Parameters<Carrier["Service"]["run"]>[0];

const texts = new WeakMap<Statement, string>();
let end: (() => void) | undefined;

const ended = <A>(statement: Statement, run: () => A): A => {
  const text = texts.get(statement) ?? "";
  if (side === "before" && text.startsWith("INSERT INTO change_checkpoint")) end?.();
  const result = run();
  if (side === "after" && text === "COMMIT") end?.();
  return result;
};

const ending: Carrier["Service"] = {
  ...carrier,
  prepare: (connection, text) => {
    const statement = carrier.prepare(connection, text);
    texts.set(statement, text);
    return statement;
  },
  run: (statement, params) => ended(statement, () => carrier.run(statement, params)),
  all: (statement, params) => ended(statement, () => carrier.all(statement, params)),
  values: (statement, params) => ended(statement, () => carrier.values(statement, params)),
};

const changes = Array.from({ length: 50 }, (_, index) => event(`new-${index}`, `new ${index}`, { id: `m${index}`, at: 2 }));

await Effect.runPromise(
  Effect.gen(function* () {
    const { mirror } = yield* mirrorAt(file, "retained");
    process.stdout.write("ready\n");
    yield* Effect.promise(() => Bun.stdin.text());
    const writing = yield* Effect.forkChild(mirror.commit(batch(changes, { gaps: [gap("16", "17")], checkpoint: step("16", "17") })), { startImmediately: false });
    end = () => {
      end = undefined;
      if (way === "kill") process.kill(process.pid, "SIGKILL");
      else writing.interruptUnsafe();
    };
    const exit = yield* Fiber.await(writing);
    process.stdout.write(`${exit._tag}\n`);
  }).pipe(Effect.scoped, Effect.provideService(Carrier, ending), Effect.provideService(Unicode, unicode), Effect.provide(Layer.mergeAll(Reactivity.layer))),
);
