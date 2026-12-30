import path from "node:path";
import type { Face } from "@ownmcp.dev/contracts/device-activity";
import { RouteShown, type RouteState } from "@ownmcp.dev/contracts/tailscale";
import type { Executor } from "@ownmcp.dev/core/executor";
import { Effect, Layer, Option, Schema } from "effect";
import type { OpenRoute } from "../../src/daemon.ts";
import { ShellControl } from "../../src/supervised.ts";
import { serveDriver } from "../../src/tailscale-route/serve/driver.ts";
import { ServeHost } from "../../src/tailscale-route/serve/host.ts";
import { type Driven, RouteDriven } from "../../src/tailscale-route/serve/switch.ts";
import { listenersOf, scratch, until } from "../harness.ts";
import { callAction, enrolled, enrolmentOf, type FixtureOptions, fixtureSite, platformAt, runDaemon, scriptedLease, seedAccounts, sourceWith, testEndpoint } from "../platform-engine.ts";
import { decodeAttempts } from "../registered-accounts.ts";
import { closeRoutes, onEnd } from "./harness.ts";
import { moving } from "./issuer.ts";
import { signInOver } from "./sign-in.ts";
import { standInHost } from "./stand-in-host.ts";
import { type StandInTailscale, standInTailscale } from "./tailscale.ts";

export type SwitchedOptions = {
  readonly root?: string;
  readonly tailscale?: StandInTailscale;
  readonly host?: Parameters<typeof standInHost>[1];
  readonly hasApp?: boolean;
  readonly accounts?: ReadonlyArray<string>;
  readonly fixture?: FixtureOptions;
  readonly time?: ReturnType<typeof moving>;
  readonly executor?: (site: Executor) => Executor;
  readonly held?: Held;
};

type Held = { readonly open?: (open: OpenRoute) => OpenRoute; readonly driven?: (driven: Driven) => Driven };

const driverHeldBy = ({ open: openedBy = (open) => open, driven: drivenBy = (driven) => driven }: Held, ended: () => void) => (open: OpenRoute) =>
  Effect.andThen(
    Effect.addFinalizer(() => Effect.sync(ended)),
    Effect.flatMap(Effect.serviceOption(RouteDriven), (driven) => Effect.provideService(serveDriver(openedBy(open)), RouteDriven, drivenBy(Option.getOrThrow(driven)))),
  );

const longest = 10_000;

export const endsInTime = async (work: () => Promise<unknown>) => {
  const from = performance.now();
  await Promise.race([work(), Bun.sleep(longest)]);
  return performance.now() - from < longest;
};

export const savedAt = (root: string) => path.join(root, "tailscale-route.json");

const shownIn = Schema.decodeUnknownSync(Schema.toType(RouteShown));

export const closeSwitched = async () => {
  await closeRoutes();
  await until(async () => (await listenersOf(process.pid)).length === 0, 30_000, "The end of every listener");
};

export type Switched = Awaited<ReturnType<typeof switchedAt>>;

export const switchedAt = async ({ root = scratch("switched"), tailscale = standInTailscale(), host = {}, hasApp = true, accounts = [], fixture = {}, time = moving(), executor = (site) => site, held = {} }: SwitchedOptions = {}) => {
  if (accounts.length > 0) await seedAccounts(root, accounts);
  const { lease } = scriptedLease(() => Effect.succeed(executor(fixtureSite().executor)));
  const target = testEndpoint(scratch("switched-endpoint"));
  const enrolment = Layer.merge(enrolmentOf(sourceWith(accounts.map((account) => enrolled(account))), lease), Layer.succeed(ServeHost)(standInHost(tailscale.folder, host)));
  const driver = Promise.withResolvers<void>();
  const daemon = runDaemon(platformAt(root, fixture).place, target, undefined, enrolment, time.clock, undefined, hasApp ? undefined : ShellControl.defaultValue(), driverHeldBy(held, driver.resolve));
  let stopping: ReturnType<typeof daemon.stop> | undefined;
  const stopAlone = () => (stopping ??= daemon.stop());
  const stop = async () => {
    await stopAlone();
    await driver.promise;
  };
  onEnd(async () => void (await stopAlone()));
  await daemon.announced;
  const show = async () => shownIn(await callAction(target, "tailscale show", {}));
  const turn = async (on: boolean, face?: Face) => shownIn(await callAction(target, "tailscale route", { on }, face));
  const attempts = async () => decodeAttempts(await callAction(target, "activity device", {})).attempts;
  const reaches = async (...states: ReadonlyArray<RouteState>) => {
    for (const from = performance.now(); ; await Bun.sleep(10)) {
      const shown = await show();
      if (states.includes(shown.state)) return shown;
      if (performance.now() - from > 30_000) throw new Error(`The state stayed ${shown.state} and did not become ${states.join(" or ")}.`);
    }
  };
  let port = 0;
  const live = async () => {
    const session = await tailscale.session();
    if (session === undefined) throw new Error("The stand-in holds no session.");
    port = session.port;
    const { port: own, pathname } = new URL(session.target);
    return { ...session, own: Number(own), prefix: pathname.slice(1) };
  };
  const ready = async () => {
    await turn(true);
    const shown = await reaches("ready");
    return { shown, ...(await live()) };
  };
  return { root, target, tailscale, time, logs: daemon.logs, stop, stopAlone, show, turn, attempts, reaches, live, ready, action: <Name extends Parameters<typeof callAction>[1]>(name: Name, input: Parameters<typeof callAction<Name>>[2]) => callAction(target, name, input), ...signInOver(() => port) };
};
