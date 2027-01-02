import { afterEach } from "bun:test";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { Effect, Layer, Logger, ManagedRuntime, Schema } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../fixtures/site/site.ts";
import { chromeBrowser, connectEngineAt } from "./connect-engine.ts";
import { closeByPerson, evaluateIn, settles, signedInAs } from "./fixture/person.ts";
import { scratch } from "./harness.ts";
import { actionOver, grantOver, integration, mcpAt, type Watched, watching } from "./platform-engine.ts";
import { answerOf, closeAll } from "./registered-accounts.ts";

const Targets = Schema.Struct({ targetInfos: Schema.Array(Schema.Struct({ targetId: Schema.String, type: Schema.String, url: Schema.String, subtype: Schema.optionalKey(Schema.String) })) });

const readingOf = async ({ chrome, made }: Watched) =>
  Schema.decodeUnknownSync(Targets)(await Effect.runPromise(chrome.call("Target.getTargets", { filter: [{}] }))).targetInfos.filter(({ targetId, type, subtype }) => subtype === undefined && (type === "page" || made.includes(targetId)));

export const signedInSites = (recipe: CompiledRecipe) => {
  const closers: Array<() => Promise<unknown>> = [];

  afterEach(async () => {
    await closeAll();
    for (const close of closers.splice(0).reverse()) await close();
  });

  return async (label: string, profiles: ReadonlyArray<string> = ["default"]) => {
    const runtime = ManagedRuntime.make(Layer.merge(layerWith({ ports: fixedPorts }), Logger.layer([])));
    closers.push(() => runtime.dispose());
    const site = await runtime.runPromise(FixtureSite);
    const root = scratch(label);
    writeFileSync(path.join(root, "profiles.json"), JSON.stringify({ profiles: profiles.map((id) => ({ id, desktopControl: false })) }));
    const watch = watching();
    const engine = await connectEngineAt(root, chromeBrowser(root, watch.instrument), { chromes: "installed", recipes: new Map([[integration, recipe]]) });
    closers.push(engine.stop);

    const windowOf = async (attempt: string) => {
      await engine.waits(attempt);
      const generation = watch.watched().at(-1);
      const page = generation?.made.at(-1);
      if (generation === undefined || page === undefined) throw new Error(`No sign-in window opened.\n${engine.logs.join("\n")}`);
      await settles(async () => (await evaluateIn({ generation, page }, "location.origin")) === site.origin, "The page of the sign-in window");
      return { generation, page };
    };

    const signsIn = async (attempt: string) => {
      const at = await windowOf(attempt);
      await evaluateIn(at, signedInAs("a"));
      await closeByPerson(at.generation, at.page);
      const end = await engine.ends(attempt, 60_000);
      if (!("account" in end) || end.account === undefined) throw new Error(`The account did not connect: ${JSON.stringify(end)}.`);
      return end.account;
    };

    const account = await signsIn(await engine.start({ integration }));
    const call = (tool: string, input = {}) => answerOf(actionOver(engine.target, "tool call", { tool, account, input }));

    const reading = () => {
      const generation = watch.watched().findLast(({ stopped }) => !stopped);
      if (generation === undefined) throw new Error("No Chrome reads for the account.");
      return generation;
    };
    const firstTab = async () => {
      const generation = reading();
      const [tab] = (await readingOf(generation)).filter(({ url }) => url === `${site.origin}/`);
      if (tab === undefined) throw new Error("The first tab is gone.");
      return { pid: generation.pid, tab: tab.targetId, document: await evaluateIn({ generation, page: tab.targetId }, "performance.timeOrigin") };
    };
    const signedOut = async () => evaluateIn({ generation: reading(), page: (await firstTab()).tab }, `fetch("/session", { method: "DELETE" }).then(({ status }) => status)`);
    const openPage = async (path: string) => {
      const generation = reading();
      let page: string | undefined;
      await settles(async () => (page = (await readingOf(reading())).find(({ url }) => url.includes(path))?.targetId) !== undefined, `A tab at ${path}`);
      return { generation, page: page ?? "" };
    };
    const left = async () => (await readingOf(reading())).flatMap(({ url }) => ([site.origin, site.transportOrigin].some((own) => url === `${own}/`) ? [] : [url]));
    const stateNow = async () => (await engine.list()).accounts.find(({ selector }) => selector === account)?.state;
    const arrived = async (path: string) => (await Effect.runPromise(site.arrivals)).filter((arrival) => arrival.path === path).map(({ at }) => at);

    const assistant = async (profile: string, defaultLevel: "read" | "readWrite") => {
      await grantOver(engine.target, { principal: { entry: "stdio", profile }, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [] }, [account]);
      const client = await mcpAt(engine.target, profile);
      closers.push(async () => void client.close());
      return (tool: string, input: { readonly [key: string]: string }) => client.called(tool, { account, ...input });
    };

    return { site, engine, watch, account, call, windowOf, firstTab, signedOut, openPage, left, stateNow, arrived, assistant };
  };
};
