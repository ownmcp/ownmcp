import net from "node:net";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Effect, Layer, Schedule, Schema } from "effect";
import { actionTools } from "../src/actions.ts";
import type { Endpoint } from "../src/endpoint.ts";
import { fencedDaemon, runCommand } from "../src/engine.ts";
import { ShellControl, SupervisorChannel, supervisorChannel } from "../src/supervised.ts";
import { type EngineTool, makeToolbox } from "../src/tools.ts";
import { Transport } from "../src/transport.ts";
import { failNextPipes, overwriteLastError } from "./pipe-failure.ts";
import { enrolled, enrolmentOf, fixtureSite, platformAt, scriptedLease, sourceWith } from "./platform-engine.ts";

export type Setup = { readonly writeMs?: number; readonly within?: number; readonly stopHangs?: true; readonly breaksAtStart?: true; readonly notBefore?: number; readonly notAfter?: number; readonly writesUntilRefused?: true };

export const runningAfter = (ms: number) => `The engine still runs ${ms} ms after the first error.`;

export const refusedDuringWrite = "The engine refuses a new connection while a write runs.";

export const Break = Schema.Struct({ how: Schema.Literals(["exception", "rejection", "socket", "pipe"]), after: Schema.Array(Schema.Number) });

const connectionsOfAnAssistant = 2;

const servers: net.Server[] = [];

const breaking = (how: typeof Break.Type.how) => () => {
  if (how === "socket") return servers.forEach((server) => void server.emit("error", new RangeError("broken")));
  if (how === "pipe") return failNextPipes(connectionsOfAnAssistant - 1);
  if (how === "rejection") return void Promise.reject(new RangeError("broken"));
  throw new RangeError("broken");
};

const breakTool: EngineTool = {
  definition: { name: "break", description: "Leaves errors that nothing catches.", input: Break, output: Schema.Struct({}), annotations: { readOnlyHint: true } },
  run: (input) =>
    Effect.promise(async () => {
      const { how, after } = Schema.decodeUnknownSync(Break)(input);
      for (const ms of after) setTimeout(breaking(how), ms);
      if (how === "socket") await new Promise((broken) => setTimeout(broken, Math.max(...after)));
      return { value: {} };
    }),
};

const untilRefused = (target: Endpoint) => {
  const broken = new Promise((resolve) => {
    process.once("uncaughtException", resolve);
    process.once("unhandledRejection", resolve);
  });
  const taken = Transport.use(({ attempt }) => attempt(target)).pipe(
    Effect.match({
      onFailure: () => false,
      onSuccess: (duplex) => {
        if (duplex !== "absent") duplex.destroy();
        return duplex !== "absent";
      },
    }),
  );
  return Effect.promise(() => broken).pipe(
    Effect.andThen(Effect.repeat(taken, { while: (again) => again, schedule: Schedule.spaced("50 millis") })),
    Effect.andThen(Effect.sync(() => console.error(refusedDuringWrite))),
    Effect.provide(Transport.layer),
  );
};

const sinceFirstError = (ms: number | undefined, then: (ms: number) => void) => {
  if (ms !== undefined) process.once("uncaughtException", () => void setTimeout(then, ms, ms));
};

if (import.meta.main) {
  const [root = "", address = "", given = "{}"] = process.argv.slice(2);
  const target: Endpoint = JSON.parse(address);
  const setup: Setup = JSON.parse(given);
  const { createServer } = net;
  Object.assign(net, {
    createServer: (...options: Parameters<typeof createServer>) => {
      const server = createServer(...options);
      servers.push(server);
      return server;
    },
  });
  const site = fixtureSite();
  const refused = setup.writesUntilRefused === true ? untilRefused(target) : Effect.void;
  const executor: Executor = { ...site.executor, write: (request) => refused.pipe(Effect.andThen(Effect.sleep(setup.writeMs ?? 0)), Effect.andThen(site.executor.write(request))) };
  const enrolment = enrolmentOf(sourceWith([enrolled("a")]), scriptedLease(() => Effect.succeed(executor)).lease);
  const hanging = Layer.effectDiscard(Effect.addFinalizer(() => (setup.stopHangs === true ? Effect.never : Effect.void)));
  const starting = Effect.andThen(
    Effect.sync(() => setTimeout(breaking("exception"), 0)),
    Effect.never,
  );
  const toolbox = setup.breaksAtStart === true ? starting : Effect.flatMap(actionTools, (tools) => makeToolbox({ tools: [...tools, breakTool] }));
  const daemon = Effect.updateService(fencedDaemon(toolbox, platformAt(root).place, { target, enrolment: Layer.provideMerge(enrolment, hanging) }), Transport, (transport) =>
    process.platform === "win32" ? { ...transport, listen: (endpoint, accept, report) => transport.listen(endpoint, (duplex) => (accept(duplex), overwriteLastError()), report) } : transport,
  );
  sinceFirstError(setup.notBefore, (ms) => console.error(runningAfter(ms)));
  const running = runCommand(
    Effect.scoped(Effect.flatMap(supervisorChannel, ({ channel, shell }) => daemon.pipe(Effect.provideService(SupervisorChannel, channel), Effect.provideService(ShellControl, shell)))),
    ["daemon"],
    1_000,
    setup.within,
  );
  sinceFirstError(setup.notAfter, () => process.exit(3));
  await running;
}
