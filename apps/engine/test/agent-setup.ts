import fs from "node:fs";
import path from "node:path";
import { buildLaunchers } from "../build.ts";
import { filesystemOf } from "../src/clients/layer.ts";
import { system } from "../src/system.ts";
import { version } from "../src/version.ts";
import { launchIn } from "./client-entry.ts";
import { privateOnWindows } from "./configurator-fixture.ts";
import { buildEngine, type Environment, isolatedEnvironment, july, open, row, run, scratch, script, startDaemon, verdict } from "./harness.ts";

type Reply = { readonly [key: string]: unknown };

const isReply = (value: unknown): value is Reply => typeof value === "object" && value !== null;

const replyOf = (stdout: string): Reply => {
  const parsed: unknown = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
  return isReply(parsed) ? parsed : {};
};

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

await script(async () => {
  const work = scratch("agent-setup");
  privateOnWindows(work);
  const bin = path.join(work, "Own MCP", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const engine = await buildEngine(bin);
  const [, stdio = ""] = await buildLaunchers(bin);
  const codexHome = path.join(work, "codex home");
  fs.mkdirSync(codexHome);
  const base = isolatedEnvironment();
  const data = path.join(work, "local app data");
  const vendor = path.join(work, "vendor bin");
  fs.mkdirSync(vendor);
  fs.writeFileSync(path.join(vendor, "codex"), '#!/bin/sh\necho "codex-cli 0.172.0"\n', { mode: 0o755 });
  const env: Environment = { ...base, CODEX_HOME: codexHome, ...(system === "win32" ? { LOCALAPPDATA: data } : { PATH: [vendor, base["PATH"] ?? ""].join(path.delimiter) }) };
  const projects = [path.join(work, "project one"), path.join(work, "project two")];
  for (const project of projects) fs.mkdirSync(project);
  const destination = path.join(codexHome, "config.toml");
  const qualified = system === "linux" && filesystemOf(system, codexHome) === "ext4";
  const cli = (args: readonly string[], cwd: string, extra: Environment = {}) => run([engine, "cli", ...args, "--json"], { env: { ...env, ...extra }, cwd, timeoutMs: 30_000 });

  let daemon = await startDaemon(engine, env, work);

  const connected = await cli(["client", "connect", "--client", "codex-cli"], projects[0] ?? work, { CODEX_HOME: path.join(work, "caller codex home") });
  const first = replyOf(connected.stdout);
  const step = isReply(first["step"]) ? first["step"] : {};
  const [command = "", ...args] = launchIn(qualified ? (fs.existsSync(destination) ? fs.readFileSync(destination, "utf8") : "") : textOf(step["entry"]));

  await row(
    qualified
      ? "a same-user non-TTY connect of the Codex CLI from a project directory publishes its entry under the daemon's CODEX_HOME and returns exit 0, its receipt and unverified readiness"
      : "a same-user non-TTY connect of the Codex CLI without a qualified creation on this system returns exit 0 and the documented entry, and writes nothing",
    async () => {
      const seen = { exit: connected.exitCode, state: first["state"], readiness: first["readiness"], written: fs.existsSync(destination), caller: fs.existsSync(path.join(work, "caller codex home")) };
      const wanted = qualified
        ? { exit: 0, state: "applied", readiness: "unverified", written: true, caller: false }
        : { exit: 0, state: "client_managed", readiness: undefined, written: false, caller: false };
      return verdict(JSON.stringify(seen) === JSON.stringify(wanted), `${JSON.stringify(seen)} ${connected.stderr.trim()}`);
    },
  );

  await row("the connect opens the profile and leaves it unused", async () => {
    const { profiles } = replyOf((await cli(["client", "list"], work)).stdout);
    const seen = Array.isArray(profiles) ? profiles.filter(isReply).map(({ id, usedAt, label }) => [id, usedAt === undefined && label === undefined]) : [];
    return verdict(JSON.stringify(seen) === JSON.stringify([["default", true], ["codex-cli", true]]), JSON.stringify(seen));
  });

  await row("the entry holds the absolute path of the installed ownmcp-stdio with spaces, the client profile and the installation id the daemon generated in its data directory", async () => {
    const installations = [path.join(base["HOME"] ?? "", ".local", "share"), path.join(base["HOME"] ?? "", "Library", "Application Support"), data].map((root) => path.join(root, "dev.ownmcp.desktop", "installation"));
    const stored = installations.flatMap((file) => (fs.existsSync(file) ? [fs.readFileSync(file, "utf8").trim()] : []));
    const seen = { command, args, stored };
    return verdict(command === fs.realpathSync.native(stdio) && stored.length === 1 && JSON.stringify(args) === JSON.stringify(["--client-profile", "codex-cli", "--installation", stored[0]]), JSON.stringify(seen));
  });

  for (const project of projects) {
    await row(`the entry launches the installed ownmcp-stdio from ${path.basename(project)} and its session reaches the engine`, async () => {
      const client = await july.connect({ command, args, env, cwd: project });
      try {
        const result = await client.callTool("ownmcp_status_show", {});
        const status = isReply(result.structuredContent) ? result.structuredContent : {};
        return verdict(status["version"] === version, JSON.stringify(result.structuredContent));
      } finally {
        await client.close();
      }
    });
  }

  const retried = await cli(["client", "connect", "--client", "codex-cli"], projects[1] ?? work, { CODEX_HOME: path.join(work, "another codex home") });
  await row("a retry from another working directory and personal-root environment returns exit 0, the original receipt and unverified readiness", async () => {
    const again = replyOf(retried.stdout);
    const seen = { exit: retried.exitCode, state: again["state"], receipt: again["receipt"] === first["receipt"] };
    return verdict(JSON.stringify(seen) === JSON.stringify({ exit: 0, state: qualified ? "already_registered" : "client_managed", receipt: true }), JSON.stringify({ seen, again }));
  });

  await daemon.stop();
  daemon = await startDaemon(engine, env, work);

  await row("after the daemon stops behind an applied record and starts again, the retry returns the same receipt and writes no second entry", async () => {
    if (!qualified) return open(`no observed creation qualifies the Codex CLI on ${system}`);
    const before = fs.readFileSync(destination, "utf8");
    const restarted = await cli(["client", "connect", "--client", "codex-cli"], projects[0] ?? work);
    const reply = replyOf(restarted.stdout);
    return verdict(restarted.exitCode === 0 && reply["state"] === "already_registered" && reply["receipt"] === first["receipt"] && fs.readFileSync(destination, "utf8") === before, restarted.stdout);
  });

  await row("a changed command in the entry returns exit 1 and ClientRegistrationChanged with the receipt id, and runs nothing from it", async () => {
    if (!qualified) return open(`no observed creation qualifies the Codex CLI on ${system}`);
    const marker = path.join(work, "ran");
    const changed = `[mcp_servers.ownmcp]\ncommand = "/usr/bin/touch"\nargs = [${JSON.stringify(marker)}]\n`;
    fs.writeFileSync(destination, changed);
    const refused = await cli(["client", "connect", "--client", "codex-cli"], projects[1] ?? work);
    const reply = replyOf(refused.stdout);
    const error = isReply(reply["error"]) ? reply["error"] : {};
    const seen = { exit: refused.exitCode, tag: error["_tag"], code: error["code"], receipt: error["receipt"] === first["receipt"], ran: fs.existsSync(marker), kept: fs.readFileSync(destination, "utf8") === changed };
    return verdict(JSON.stringify(seen) === JSON.stringify({ exit: 1, tag: "ClientRegistrationChanged", code: "client_registration_changed", receipt: true, ran: false, kept: true }), JSON.stringify(seen));
  });

  await daemon.stop();
});
