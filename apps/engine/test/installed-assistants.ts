import fs from "node:fs";
import path from "node:path";
import { givenBy } from "./client-entry.ts";
import { type Environment, fail, onFinish, pass, row, run, scratch, script, until, verdict, within } from "./harness.ts";
import { endAll, processCount, shown, targets } from "./installed-targets.ts";
import { plant } from "./planted-folders.ts";

const tool = "ownmcp_status_show";

const lines = (...messages: readonly object[]) => messages.map((message) => `${JSON.stringify(message)}\n`).join("");

const answered = async (command: readonly string[], env: Environment, input: string, id: number) => {
  const child = Bun.spawn([...command], { env, stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  void child.stdin.write(input);
  void child.stdin.flush();
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of child.stdout) {
    text += decoder.decode(chunk, { stream: true });
    if (text.split("\n").slice(0, -1).some((line) => line.startsWith("{") && JSON.parse(line).id === id)) break;
  }
  void child.stdin.end();
  await child.exited;
  clearTimeout(timer);
  return text.split("\n").find((line) => line.startsWith("{") && line.endsWith("}") && JSON.parse(line).id === id) ?? "";
};

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The harness installs and removes the native package, so it runs only on a disposable CI runner (CI=true).");
  const [bundle, prefix] = process.argv.slice(2);
  if (bundle === undefined || prefix === undefined) throw new Error("usage: bun installed-assistants.ts <bundle> <npm prefix with Claude Code and Codex>");
  const windows = process.platform === "win32";
  const modules = path.resolve(prefix, ...(windows ? [] : ["lib"]), "node_modules");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const unrelated = fs.realpathSync.native(scratch("unrelated"));
  const endPackage = async () => {
    for (const file of [target.command, target.stdio, target.shell, target.engine]) await endAll(file);
  };
  onFinish(endPackage);
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
  const homes = () => {
    const [claude, codex] = [scratch("claude"), scratch("codex")];
    fs.writeFileSync(path.join(claude, ".claude.json"), JSON.stringify({ projects: { [unrelated.replaceAll("\\", "/")]: { hasTrustDialogAccepted: true } } }));
    fs.writeFileSync(path.join(codex, "config.toml"), "# kept\n");
    return { ...inherited, CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  };
  const programs = {
    "claude-code": ["node", path.resolve(modules, "@anthropic-ai", "claude-code", "cli-wrapper.cjs")],
    "codex-cli": ["node", path.resolve(modules, "@openai", "codex", "bin", "codex.js"), "-c", "features.plugins=false"],
  };
  const connect = async (client: keyof typeof programs, env: Environment) => {
    const connected = await run([target.command, "client", "connect", "--client", client, "--json"], { env, cwd: unrelated, timeoutMs: 60_000 });
    if (connected.exitCode !== 0) throw new Error(`client connect failed: ${shown(connected)}`);
    return connected.stdout;
  };
  const claudeConnects = async (env: Environment) => {
    const listed = await run([...programs["claude-code"], "mcp", "list"], { env, cwd: unrelated, timeoutMs: 90_000 });
    return verdict(listed.exitCode === 0 && /^ownmcp: .* Connected$/mu.test(listed.stdout), `${shown(listed)}, stdout ${JSON.stringify(listed.stdout)}`);
  };
  const initialize = [{ id: 1, method: "initialize", params: { clientInfo: { name: "ownmcp-e2e", version: "1.0.0" } } }, { method: "initialized" }] as const;
  const codexLists = async (env: Environment) => {
    const answer = await answered([...programs["codex-cli"], "app-server"], env, lines(...initialize, { id: 2, method: "mcpServerStatus/list", params: {} }), 2);
    return verdict(answer.includes(`"${tool}"`), answer.slice(0, 600));
  };

  const byHand = homes();

  await row("the released Claude Code takes the printed command and connects to the installed package", async () => {
    const [, ...args] = givenBy(await connect("claude-code", inherited)).add;
    const ran = await run([...programs["claude-code"], ...args], { env: byHand, timeoutMs: 60_000 });
    if (args.length === 0 || ran.exitCode !== 0) throw new Error(`The printed command ${JSON.stringify(args)} failed: ${shown(ran)}`);
    return claudeConnects(byHand);
  });

  await row("the released Codex takes the printed entry and lists the tools of the installed package", async () => {
    fs.writeFileSync(path.join(byHand.CODEX_HOME, "config.toml"), givenBy(await connect("codex-cli", inherited)).entry);
    return codexLists(byHand);
  });

  await endPackage();
  const root = path.parse(path.resolve(prefix)).root;
  const planted = windows ? await plant(root) : undefined;
  const searched = Object.keys(inherited).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
  const found = { ...homes(), [searched]: [path.resolve(prefix, ...(windows ? [] : ["bin"])), inherited[searched]].join(path.delimiter) };
  if (windows) {
    const answersWithTheseSettings = async () => {
      await endPackage();
      const app = Bun.spawn([target.shell, "--background"], { env: found, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await run([target.command, "status", "show"], { env: found, cwd: unrelated, timeoutMs: 60_000 });
      return app.exitCode === null && (await processCount(target.shell)) === 1;
    };
    await until(answersWithTheseSettings, 120_000, "The start of the app with the settings of the test");
  }

  await row("the installed package adds itself through the released Claude Code, which then connects", async () => {
    const answer = await connect("claude-code", found);
    return JSON.parse(answer).state === "applied" ? claudeConnects(found) : fail(answer);
  });

  await row("the installed package adds itself through the released Codex, which then lists its tools", async () => {
    const answer = await connect("codex-cli", found);
    return JSON.parse(answer).state === "applied" ? codexLists(found) : fail(answer);
  });

  if (planted === undefined) return;

  await row(`no setting that another person left in ${root} takes part`, async () => {
    const kept = [path.join(found.CLAUDE_CONFIG_DIR, ".claude.json"), path.join(found.CODEX_HOME, "config.toml")].map((file) => fs.readFileSync(file, "utf8").includes("ownmcp-stdio"));
    return verdict(planted.ran().length === 0 && kept.every(Boolean), JSON.stringify({ ran: planted.ran(), kept }));
  });

  await row(`control: Claude Code runs the command from ${root} when a person starts it there`, async () => {
    planted.clear();
    const refusing = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ type: "error", error: { type: "invalid_request_error", message: "none" } }, { status: 400 }) });
    const ran = await run([...programs["claude-code"], "-p", "hi"], { env: { ...found, ANTHROPIC_BASE_URL: String(refusing.url), ANTHROPIC_API_KEY: "none" }, cwd: root, timeoutMs: 60_000 });
    await refusing.stop(true);
    return verdict(planted.ran().includes("claude"), `${JSON.stringify(planted.ran())}, ${shown(ran)}, stdout ${JSON.stringify(ran.stdout.slice(0, 200))}`);
  });

  await row(`control: Codex starts the server from ${root} once a person trusts the folder`, async () => {
    planted.clear();
    fs.writeFileSync(path.join(found.CODEX_HOME, "config.toml"), `[projects.${JSON.stringify(root.toLowerCase())}]\ntrust_level = "trusted"\n`);
    const child = Bun.spawn([...programs["codex-cli"], "app-server"], { env: found, cwd: root, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    void child.stdin.write(lines(...initialize, { id: 2, method: "thread/start", params: { cwd: root } }));
    void child.stdin.flush();
    await until(async () => planted.ran().includes("codex"), 30_000, "The start of the planted server").finally(() => child.stdin.end());
    await within(child.exited, 30_000, "The end of Codex");
    return pass(JSON.stringify(planted.ran()));
  });

  await row(`control: git runs the command from ${root} for a person who trusts the folder`, async () => {
    planted.clear();
    const ran = await run(["git", "-c", "safe.directory=*", "status", "--short", "--untracked-files=no"], { env: found, cwd: root, timeoutMs: 60_000 });
    return verdict(planted.ran().includes("git"), `${JSON.stringify(planted.ran())}, ${shown(ran)}`);
  });
});
