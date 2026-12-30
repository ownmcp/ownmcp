import fs from "node:fs";
import path from "node:path";
import { RegistryShown } from "@ownmcp.dev/contracts/grant";
import { Schema } from "effect";
import { onFinish, row, run, script, until, verdict } from "./harness.ts";
import { endAll, launch, shown, type Target, targets } from "./installed-targets.ts";

const port = 31_812;

const decodeRegistry = Schema.decodeUnknownSync(Schema.fromJsonString(RegistryShown));
const decodeStatus = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ registry: RegistryShown })));

const served = (folder: string) => {
  let state: string | undefined;
  let holds = false;
  const held = Promise.withResolvers<void>();
  const answer = async (request: Request) => {
    const file = path.join(folder, state ?? "", ...new URL(request.url).pathname.split("/"));
    if (holds && file.endsWith(".recipes.json")) {
      held.resolve();
      return Promise.withResolvers<never>().promise;
    }
    return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response(null, { status: 404 });
  };
  let server: ReturnType<typeof Bun.serve> | undefined;
  const stop = async () => {
    await server?.stop(true);
    server = undefined;
  };
  const start = (next: string, holding = false) => {
    [state, holds] = [next, holding];
    server ??= Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 0, fetch: answer });
  };
  return { start, stop, held: held.promise };
};

const seen = ({ failure, integrations }: RegistryShown) => ({ ...(failure === undefined ? {} : { failure }), versions: integrations.map(({ version }) => version ?? "off") });

const same = (left: unknown, right: unknown) => verdict(JSON.stringify(left) === JSON.stringify(right), `${JSON.stringify(left)}, expected ${JSON.stringify(right)}`);

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs the native package and deletes the recipes in its data folder, so it runs only on a disposable CI runner (CI=true).");
  const [bundle, folder] = process.argv.slice(2);
  if (bundle === undefined || folder === undefined) throw new Error("usage: bun installed-registry.ts <bundle> <signed registry>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target: Target = await factory(path.resolve(bundle));
  const registry = served(path.resolve(folder));
  const killed = async () => {
    await endAll(target.shell);
    await endAll(target.engine);
  };
  onFinish(async () => {
    await registry.stop();
    await killed();
    await target.remove();
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  await killed();
  for (const root of target.dataRoots) for (const name of ["registry", "recipes.json"]) fs.rmSync(path.join(root, name), { recursive: true, force: true });

  const asked = async (...command: ReadonlyArray<string>) => {
    const ran = await run([target.engine, "cli", ...command, "--json"], { timeoutMs: 120_000 });
    if (ran.exitCode !== 0) throw new Error(`${command.join(" ")} failed: ${shown(ran)} ${ran.stdout.slice(-400)}`);
    return ran.stdout;
  };
  const refreshed = async () => seen(decodeRegistry(await asked("integration", "refresh")));
  const status = async () => seen(decodeStatus(await asked("status", "show")).registry);
  const listed = async () => (await asked("integration", "list")).match(/Fixture site \d+\.\d+\.\d+/gu) ?? [];

  await launch(target);
  await row("registry: a first start without a network has no integration and names the reason", async () => same([await refreshed(), await listed()], [{ failure: "offline", versions: [] }, []]));

  registry.start("first");
  await row("registry: the running app installs the recipe once the network is there", async () => same([await refreshed(), await listed()], [{ versions: ["1.0.0"] }, ["Fixture site 1.0.0"]]));

  registry.start("update");
  await row("registry: the running app updates the recipe", async () => same([await refreshed(), await listed()], [{ versions: ["1.0.1"] }, ["Fixture site 1.0.1"]]));

  registry.start("next", true);
  await row("registry: an app that is killed during a refresh starts without a network with the recipe it had", async () => {
    const cut = refreshed().catch(() => undefined);
    await registry.held;
    await killed();
    await cut;
    await registry.stop();
    await launch(target);
    return same([await listed(), await refreshed()], [["Fixture site 1.0.1"], { failure: "offline", versions: ["1.0.1"] }]);
  });

  registry.start("next");
  await row("registry: the next refresh brings the update that the kill cut off", async () => same([await refreshed(), await listed()], [{ versions: ["1.0.2"] }, ["Fixture site 1.0.2"]]));

  registry.start("withdrawn");
  await row("registry: a withdrawal switches the recipe off in the running app", async () => same([await refreshed(), await listed()], [{ versions: ["off"] }, []]));

  await registry.stop();
  await killed();
  await launch(target);
  await row("registry: a withdrawn recipe stays off after a restart without a network", async () => {
    await until(async () => (await status()).failure === "offline", 30_000, "The failed check of the restarted app");
    return same([await status(), await listed()], [{ failure: "offline", versions: ["off"] }, []]);
  });
});
