import fs from "node:fs";
import path from "node:path";
import { protocolRevision } from "@ownmcp.dev/actions/clients";
import { Option, Schema } from "effect";
import { fail, row, run, scratch, script, until, verdict } from "./harness.ts";

const Opening = Schema.fromJsonString(
  Schema.Struct({
    params: Schema.Struct({
      protocolVersion: Schema.optionalKey(Schema.String),
      _meta: Schema.optionalKey(Schema.Struct({ "io.modelcontextprotocol/protocolVersion": Schema.optionalKey(Schema.String) })),
    }),
  }),
);

const issue = "https://github.com/ownmcp/ownmcp/issues/748";

await script(async () => {
  if (process.env.CI !== "true") throw new Error("The check starts the installed editor of Grok Build, so it runs only on a disposable CI runner (CI=true).");
  await row(`the newest editor of Grok Build opens on a revision before ${protocolRevision}, so OwnMCP has no install link for it`, async () => {
    const home = scratch("editor");
    const messages = path.join(home, "messages");
    const server = path.join(home, "server.sh");
    fs.writeFileSync(messages, "");
    fs.writeFileSync(server, `#!/bin/sh\nexec cat >> '${messages}'\n`, { mode: 0o700 });
    fs.mkdirSync(path.join(home, ".cursor"));
    fs.writeFileSync(path.join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { ownmcp: { command: server, args: [] } } }));
    const build = (await run(["dpkg-query", "-W", "-f", "${Version}", "cursor"])).stdout.trim();
    const inherited = Object.fromEntries(Object.entries(process.env).flatMap(([name, value]) => (value === undefined ? [] : [[name, value]])));
    const editor = Bun.spawn(["/usr/share/cursor/cursor"], { env: { ...inherited, HOME: home, XDG_CONFIG_HOME: path.join(home, ".config") }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    await until(async () => fs.readFileSync(messages, "utf8").includes("\n"), 120_000, `The first message of Grok Build ${build}`).finally(() => editor.kill("SIGKILL"));
    await editor.exited;
    const [first = ""] = fs.readFileSync(messages, "utf8").split("\n");
    const opening = Schema.decodeUnknownOption(Opening)(first);
    const revision = Option.getOrUndefined(Option.map(opening, ({ params }) => params.protocolVersion ?? params._meta?.["io.modelcontextprotocol/protocolVersion"]));
    if (revision === undefined) return fail(`Grok Build ${build} opens with ${first.slice(0, 400)}`);
    const seen = `Grok Build ${build} opens on MCP ${revision}`;
    const older = revision < protocolRevision;
    console.log(older ? `::notice::${seen}.` : `::error::${seen}. The install link is worth another look: ${issue}`);
    return verdict(older, seen);
  });
});
