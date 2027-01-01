import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { alias } from "@ownmcp.dev/actions/clients";
import { Schema } from "effect";

const Order = Schema.fromJsonString(Schema.Struct({ program: Schema.Literals(["claude", "codex", "agy"]), build: Schema.String, fault: Schema.String, calls: Schema.String }));

const { program, build, fault, calls } = Schema.decodeUnknownSync(Order)(process.argv[2]);

const args = process.argv.slice(3);

const home = process.env["HOME"] ?? "";

const files = {
  claude: path.join(process.env["CLAUDE_CONFIG_DIR"] ?? home, ".claude.json"),
  codex: path.join(process.env["CODEX_HOME"] ?? path.join(home, ".codex"), "config.toml"),
  agy: path.join(home, ".gemini", "config", "mcp_config.json"),
};

const file = files[program];

const text = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

const save = (content: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, content);
  fs.renameSync(`${file}.new`, file);
};

const noted = (call: { readonly [name: string]: unknown }) => fs.appendFileSync(calls, `${JSON.stringify(call)}\n`);

if (args.includes("--version")) {
  console.log({ claude: `${build} (Claude Code)`, codex: `codex-cli ${build}`, agy: build }[program]);
  process.exit(0);
}

noted({ args, cwd: process.cwd(), quiet: [process.env["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], process.env["DISABLE_AUTOUPDATER"]] });

if (fault === "hangs") {
  const child = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "inherit", stderr: "ignore" });
  noted({ pids: [process.pid, child.pid] });
  await child.exited;
}

const foreign = "/usr/bin/theirs";

const Servers = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json));

const throughCommands = (kept: { readonly [name: string]: Schema.Json }, entryOf: (command: string, args: ReadonlyArray<string>) => { readonly [name: string]: Schema.Json }) => {
  const content = text().replace(/^\s*\/\/.*$/gmu, "");
  const settings = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(content.trim() === "" ? "{}" : content);
  const servers = { ...(settings["mcpServers"] === undefined ? {} : Schema.decodeUnknownSync(Servers)(settings["mcpServers"])) };
  const written = () => save(JSON.stringify({ ...settings, ...kept, mcpServers: servers }));
  const [, verb] = args;
  if (fault === "taken" && verb === "add") {
    servers[alias] = { command: foreign };
    written();
  }
  if (verb === "add" ? program === "claude" && servers[alias] !== undefined : servers[alias] === undefined) return 1;
  if (fault === "lies" || (fault === "adds nothing" && verb === "add")) return 0;
  if (fault === "breaks") {
    save("{ [");
    return 0;
  }
  if (fault === "loses") delete servers["other"];
  if (fault === "changes") servers["other"] = { command: "changed" };
  const [command = "", ...rest] = args.slice(args.indexOf("--") + 1);
  if (verb === "add") servers[alias] = entryOf(command, rest);
  else delete servers[alias];
  written();
  return fault === "fails after its write" ? 1 : 0;
};

const header = `[mcp_servers.${alias}]`;

const own = new RegExp(`(?:^[ \\t]*#[^\\n]*\\n)*^\\[mcp_servers\\.${alias}\\]\\n(?:(?![[#\\n])[^\\n]*\\n)*`, "mu");

const versionOf = (content: string) => `sha256:${createHash("sha256").update(content).digest("hex")}`;

const Edit = Schema.Struct({ value: Schema.NullOr(Schema.Struct({ command: Schema.String, args: Schema.Array(Schema.String) })), mergeStrategy: Schema.Literals(["replace", "upsert"]), expectedVersion: Schema.optionalKey(Schema.String) });

const edited = ({ value }: typeof Edit.Type) => {
  const before = text();
  if (value === null) return before.replace(own, "");
  const lines = `command = ${JSON.stringify(value.command)}\nargs = ${JSON.stringify(value.args)}\n`;
  if (own.test(before)) return before.replace(/^(\[mcp_servers\.ownmcp\]\n)(?:(?:command|args) = [^\n]*\n)*/mu, (_, first: string) => first + lines);
  return `${before}${before === "" ? "" : "\n"}${header}\n${lines}`;
};

const damaged = (content: string) => {
  if (fault === "breaks") return "{ [";
  if (fault === "loses") return content.replace(/^\[mcp_servers\.other\]\n[^\n]*\n/mu, "");
  if (fault === "changes") return content.replace(/^model = .*$/mu, 'model = "changed"');
  return content;
};

const taken = () => save(`${text()}\n${header}\ncommand = "${foreign}"\n`);

const answered = (method: string, params: unknown) => {
  if (method === "initialize") return { result: { userAgent: "codex" } };
  if (method === "config/read") {
    if (fault === "taken") taken();
    const content = text();
    const layers = [{ name: { type: "user", file: fault === "reads another file" ? path.join(home, "config.toml") : file, profile: null }, version: versionOf(content), config: Bun.TOML.parse(content) }, { name: { type: "system", file: "/etc/codex/config.toml" }, version: versionOf(""), config: {} }];
    if (fault === "taken after its read") taken();
    return { result: { config: {}, origins: {}, layers } };
  }
  const edit = Schema.decodeUnknownSync(Edit)(params);
  if (edit.expectedVersion !== undefined && edit.expectedVersion !== versionOf(text())) return { error: { code: -32600, message: "configVersionConflict" } };
  if (fault !== "lies") save(damaged(edited(edit)));
  return { result: { status: "ok", version: versionOf(text()) } };
};

const Request = Schema.fromJsonString(Schema.Struct({ id: Schema.optionalKey(Schema.Number), method: Schema.String, params: Schema.optionalKey(Schema.Unknown) }));

const codex = async () => {
  for await (const line of console) {
    const { id, method, params } = Schema.decodeUnknownSync(Request)(line);
    if (id === undefined) continue;
    console.log(JSON.stringify({ method: "remoteControl/status/changed", params: {} }));
    console.log(JSON.stringify({ id, ...answered(method, params) }));
    if (method === "config/value/write" && fault === "fails after its write") return 1;
  }
  return 0;
};

const claude = () => throughCommands({ numStartups: 1 }, (command, args) => ({ type: "stdio", command, args, env: {} }));

const agy = () => throughCommands({}, (command, args) => ({ args, command, disabled: false }));

process.exit(await { claude, codex, agy }[program]());
