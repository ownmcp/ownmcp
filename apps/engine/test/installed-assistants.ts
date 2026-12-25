import fs from "node:fs";
import path from "node:path";
import { givenBy } from "./client-entry.ts";
import { type Environment, onFinish, row, run, scratch, script, verdict } from "./harness.ts";
import { endAll, shown, targets } from "./installed-targets.ts";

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
  const [bundle, modules] = process.argv.slice(2);
  if (bundle === undefined || modules === undefined) throw new Error("usage: bun installed-assistants.ts <bundle> <node_modules with Claude Code and Codex>");
  const factory = targets[process.platform];
  if (factory === undefined) throw new Error(`No installed target exists for ${process.platform}.`);
  const target = await factory(path.resolve(bundle));
  onFinish(async () => {
    await target.remove();
  });
  const unrelated = scratch("unrelated");
  onFinish(async () => {
    await endAll(target.shell);
    await endAll(target.engine);
  });
  const installed = await target.install();
  if (installed.exitCode !== 0) throw new Error(`The install failed: ${shown(installed)}`);
  const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
  const codexHome = scratch("codex");
  const env: Environment = { ...inherited, CLAUDE_CONFIG_DIR: scratch("claude"), CODEX_HOME: codexHome, DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" };
  const programs = {
    "claude-code": ["node", path.resolve(modules, "@anthropic-ai", "claude-code", "cli-wrapper.cjs")],
    "codex-cli": ["node", path.resolve(modules, "@openai", "codex", "bin", "codex.js")],
  };
  const given = async (client: keyof typeof programs) => {
    const connected = await run([target.command, "client", "connect", "--client", client, "--json"], { env: inherited, cwd: unrelated, timeoutMs: 30_000 });
    if (connected.exitCode !== 0) throw new Error(`client connect failed: ${shown(connected)}`);
    return givenBy(connected.stdout);
  };

  await row("the released Claude Code takes the printed command and connects to the installed package", async () => {
    const [, ...args] = (await given("claude-code")).add;
    const ran = await run([...programs["claude-code"], ...args], { env, timeoutMs: 60_000 });
    if (args.length === 0 || ran.exitCode !== 0) throw new Error(`The printed command ${JSON.stringify(args)} failed: ${shown(ran)}`);
    const listed = await run([...programs["claude-code"], "mcp", "list"], { env, timeoutMs: 90_000 });
    return verdict(listed.exitCode === 0 && /^ownmcp: .* Connected$/mu.test(listed.stdout), `${shown(listed)}, stdout ${JSON.stringify(listed.stdout)}`);
  });

  await row("the released Codex takes the printed entry and lists the tools of the installed package", async () => {
    fs.writeFileSync(path.join(codexHome, "config.toml"), (await given("codex-cli")).entry);
    const input = lines({ id: 1, method: "initialize", params: { clientInfo: { name: "ownmcp-e2e", version: "1.0.0" } } }, { method: "initialized" }, { id: 2, method: "mcpServerStatus/list", params: {} });
    const answer = await answered([...programs["codex-cli"], "app-server"], env, input, 2);
    return verdict(answer.includes(`"${tool}"`), answer.slice(0, 600));
  });
});
