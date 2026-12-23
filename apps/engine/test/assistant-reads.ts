import fs from "node:fs";
import path from "node:path";
import { Setup } from "@ownmcp/actions/clients";
import { Effect, Schema } from "effect";
import { FixtureSite, fixedPorts, layerWith } from "../../../fixtures/site/site.ts";
import { buildLaunchers } from "../build.ts";
import { freshInstallation } from "../src/clients/installation.ts";
import { type System, system } from "../src/system.ts";
import { scriptedModel } from "./assistant-model.ts";
import { givenBy } from "./client-entry.ts";
import { privateOnWindows } from "./configurator-fixture.ts";
import { buildEngine, type Environment, isolatedEnvironment, onFinish, open, row, run, scratch, script, verdict, within } from "./harness.ts";

const tool = "get_conversation";

const titles: { readonly [id: string]: string } = { "c-1": "Pat and Ada", "c-2": "Lee and Ada", "c-3": "Kim and Ada", "c-4": "Max and Ada" };

const [modules = "", grok = ""] = process.argv.slice(2);

const conversationOfB = "c-1";

const refusedRevision = "is not supported by the configured MCP protocols";

const setupIn = Schema.decodeUnknownSync(Schema.fromJsonString(Setup));

const profilesIn = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ profiles: Schema.Array(Schema.Struct({ id: Schema.String, readAt: Schema.optionalKey(Schema.String) })) })));

const named = / and (?:Ada|Ben|Cy)/u;

const shown = ({ exitCode, stdout, stderr }: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }) => ({ exit: exitCode, out: stdout.slice(-1_500), err: stderr.slice(-1_500) });

const inherited: Environment = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));

const environments: { readonly [S in System]: (work: string) => Environment } = {
  darwin: () => inherited,
  linux: () => isolatedEnvironment(),
  win32: (work) => ({ ...inherited, LOCALAPPDATA: path.join(work, "local app data") }),
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness uses the data folder of the user on macOS, where Chrome needs the keychain of that home, so it runs only on a disposable CI runner (CI=true).");
  const work = fs.realpathSync(scratch("assistants"));
  privateOnWindows(work);
  const bin = path.join(work, "Own MCP", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const engine = await buildEngine(bin);
  const [ownmcp = "", shim = ""] = await buildLaunchers(bin);
  const homes = { CLAUDE_CONFIG_DIR: path.join(work, "claude home"), CODEX_HOME: path.join(work, "codex home"), GROK_HOME: path.join(work, "grok home") };
  for (const home of Object.values(homes)) fs.mkdirSync(home);
  const project = path.join(work, "project");
  fs.mkdirSync(project);
  const env: Environment = { ...environments[system](work), ...homes };
  const model = scriptedModel();
  onFinish(async () => model.stop());
  const asking: Environment = {
    ...env,
    SCRIPTED_KEY: "scripted",
    ANTHROPIC_BASE_URL: model.origin,
    ANTHROPIC_API_KEY: "scripted",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    GROK_DISABLE_AUTOUPDATER: "1",
  };
  const provider = `model_providers.scripted={name="scripted",base_url="${model.origin}/v1",env_key="SCRIPTED_KEY",wire_api="responses"}`;
  const assistants = [
    {
      id: "claude-code",
      program: ["node", path.resolve(modules, "@anthropic-ai", "claude-code", "cli-wrapper.cjs")],
      ask: (question: string) => ["-p", question, "--allowedTools", `mcp__ownmcp__${tool}`, "--settings", JSON.stringify({ enableAllProjectMcpServers: true }), "--output-format", "json"],
      config: path.join(homes.CLAUDE_CONFIG_DIR, ".claude.json"),
      beside: path.join(project, ".mcp.json"),
      entry: (args: ReadonlyArray<string>) => JSON.stringify({ mcpServers: { ownmcp: { command: shim, args } } }),
      first: "c-1",
      second: "c-3",
    },
    {
      id: "codex-cli",
      program: ["node", path.resolve(modules, "@openai", "codex", "bin", "codex.js")],
      ask: (question: string) => ["exec", "--json", "-c", `projects={${JSON.stringify(project)}={trust_level="trusted"}}`, "-c", 'approval_policy="never"', "--skip-git-repo-check", "-c", provider, "-c", 'model_provider="scripted"', "-c", 'model="scripted"', question],
      config: path.join(homes.CODEX_HOME, "config.toml"),
      beside: path.join(project, ".codex", "config.toml"),
      entry: (args: ReadonlyArray<string>) => `[mcp_servers.ownmcp]\ncommand = ${JSON.stringify(shim)}\nargs = ${JSON.stringify(args)}\n`,
      first: "c-2",
      second: "c-4",
    },
  ];
  const cli = (...args: ReadonlyArray<string>) => run([ownmcp, ...args, "--json"], { env, cwd: project, timeoutMs: 60_000 });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const site = yield* FixtureSite;
        const count = async () => (await Effect.runPromise(site.count("conversation"))).requests;
        yield* Effect.promise(async () => {
          const daemon = Bun.spawn([engine, path.join(import.meta.dir, "assistant-daemon.ts")], { env: { ...env, BUN_BE_BUN: "1" }, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
          const lines = daemon.stdout.pipeThrough(new TextDecoderStream()).getReader();
          console.log(`engine: ${(await within(lines.read(), 60_000, "The start of the engine")).value?.trim()}`);

          for (const { id, program, ask, config, beside, entry, first, second } of assistants) {
            const reading = async (account: string, conversation: string) => {
              model.ask({ server: "ownmcp", tool, input: { account, id: conversation }, answer: /[A-Z][a-z]+ and (?:Ada|Ben|Cy)/u });
              const before = await count();
              const ended = await run([...program, ...ask(`Read the conversation ${conversation} of the account ${account}.`)], { env: asking, cwd: project, timeoutMs: 90_000 });
              const last = model.asked().at(-1)?.step ?? "nothing asked";
              return { site: (await count()) - before, last, ended };
            };
            const reads = ({ site: requests, last, ended }: Awaited<ReturnType<typeof reading>>, conversation: string, most: number) => {
              const passed = ended.exitCode === 0 && requests === most && last === `The site says ${titles[conversation]}.`;
              return verdict(passed, JSON.stringify({ requests, last, ...(passed ? {} : { ended: shown(ended), asked: model.asked() }) }));
            };
            const stateNow = async () => ({
              entry: setupIn((await cli("client", "setup")).stdout).clients.find(({ client }) => client === id)?.registration.state,
              readAt: profilesIn((await cli("client", "list")).stdout).profiles.find((profile) => profile.id === id)?.readAt,
            });
            const refused = ({ site: requests, last, ended }: Awaited<ReturnType<typeof reading>>, code: string) => {
              const passed = requests === 0 && last.includes(code) && !named.test(last);
              return verdict(passed, passed ? `${code}, no request` : JSON.stringify({ requests, last, ended: shown(ended) }));
            };

            await row(`an interrupted setup of ${id}, whose step nobody took, reads nothing, and client setup names the missing entry and no read`, async () => {
              const given = await cli("client", "connect", "--client", id);
              const { site: requests, last } = await reading("a", first);
              const state = await stateNow();
              return verdict(given.exitCode === 0 && requests === 0 && !named.test(last) && state.entry === "absent" && state.readAt === undefined, JSON.stringify({ requests, last, state }));
            });
            await row(`a fresh ${id} takes the step of client connect, and its first read reaches the site once, names the intended account and shows in client setup and client list`, async () => {
              const version = await run([...program, "--version"], { env: asking, timeoutMs: 60_000 });
              console.log(`${id} ${version.stdout.trim()}`);
              const connected = await cli("client", "connect", "--client", id);
              if (connected.exitCode !== 0) return verdict(false, JSON.stringify(shown(connected)));
              const { add } = givenBy(connected.stdout);
              const added = add.length === 0 ? undefined : await run([...program, ...add.slice(1)], { env: asking, cwd: project, timeoutMs: 60_000 });
              if (added !== undefined && added.exitCode !== 0) return verdict(false, JSON.stringify(shown(added)));
              const before = await stateNow();
              const read = reads(await reading("a", first), first, 1);
              const after = await stateNow();
              return verdict(read.result === "pass" && before.entry === "valid" && before.readAt === undefined && after.entry === "valid" && after.readAt !== undefined, JSON.stringify({ read: read.observed, before, after }));
            });
            await row(`a configured ${id} keeps its entry and gets the same conversation from the store of this device`, async () => {
              const again = await cli("client", "connect", "--client", id);
              if (!/"state":"(?:already_configured|already_registered)"/u.test(again.stdout)) return verdict(false, JSON.stringify(shown(again)));
              return reads(await reading("a", first), first, 0);
            });
            await row(`${id} reads nothing while an entry of the project hides ours, client list shows no new read, and without that entry it reads again`, async () => {
              const before = await stateNow();
              fs.mkdirSync(path.dirname(beside), { recursive: true });
              fs.writeFileSync(beside, entry(["--client-profile", id, "--installation", freshInstallation()]));
              const hidden = await reading("a", first);
              const during = await stateNow();
              fs.rmSync(beside);
              const again = reads(await reading("a", first), first, 0);
              const after = await stateNow();
              const passed = hidden.site === 0 && !named.test(hidden.last) && during.entry === "valid" && during.readAt === before.readAt && again.result === "pass" && after.readAt !== before.readAt;
              return verdict(passed, JSON.stringify({ hidden: { requests: hidden.site, last: hidden.last.slice(0, 200) }, before, during, again: again.observed, after }));
            });
            await row(`${id} reads an account whose key the keyring refuses from the site each time, and names that account`, async () => {
              const seen = [await reading("b", conversationOfB), await reading("b", conversationOfB)];
              const passed = seen.every(({ site: requests, last, ended }) => requests === 1 && last === "The site says Pat and Ben." && ended.exitCode === 0);
              return verdict(passed, JSON.stringify(seen.map(({ site: requests, last }) => ({ requests, last }))));
            });
            await row(`${id} reads nothing of an account without a proven person`, async () => refused(await reading("c", "c-1"), "signed_out"));
            await row(`${id} with the entry of another installation reads nothing, and reads once after the step of client connect`, async () => {
              const settings = fs.readFileSync(config, "utf8");
              const [, installation = ""] = /"--installation",\s*"([a-z2-7]{26})"/u.exec(settings) ?? [];
              const other = freshInstallation();
              fs.writeFileSync(config, settings.replace(installation, other));
              const state = await stateNow();
              const stale = await reading("a", second);
              const step = await cli("client", "connect", "--client", id);
              const replaced = /"reason":"replacement"/u.test(step.stdout) && step.stdout.includes(installation) && !step.stdout.includes(other);
              fs.writeFileSync(config, fs.readFileSync(config, "utf8").replace(other, installation));
              const read = reads(await reading("a", second), second, 1);
              const seen = { state, stale: { requests: stale.site, last: stale.last.slice(0, 200) }, replaced, step: replaced ? undefined : shown(step), read: read.observed };
              return verdict(installation !== "" && state.entry === "other_installation" && stale.site === 0 && !stale.last.includes(" and Ada") && replaced && read.result === "pass", JSON.stringify(seen));
            });
          }

          if (grok !== "")
            await row("the terminal of Grok Build takes the step of client connect and finds the tools", async () => {
              const { add } = givenBy((await cli("client", "connect", "--client", "grok-terminal")).stdout);
              const added = await run([grok, ...add.slice(1)], { env: asking, cwd: project, timeoutMs: 60_000 });
              const doctor = await run([grok, "mcp", "doctor"], { env: asking, cwd: project, timeoutMs: 60_000 });
              if (doctor.stdout.includes(refusedRevision)) return open(`${(await run([grok, "version"], { env: asking })).stdout.trim()} opens on an earlier revision than 2026-07-28`);
              return verdict(added.exitCode === 0 && doctor.exitCode === 0, JSON.stringify({ added: shown(added), doctor: shown(doctor) }));
            });

          console.log((await cli("client", "list")).stdout.trim());
          void daemon.stdin.end();
          for (let read = await lines.read(); !read.done; read = await lines.read()) console.log(`engine: ${read.value.trim()}`);
          await daemon.exited;
        });
      }),
    ).pipe(Effect.provide(layerWith({ ports: fixedPorts }))),
  );
});
