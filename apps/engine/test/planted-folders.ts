import fs from "node:fs";
import path from "node:path";
import { onFinish, run, scratch } from "./harness.ts";
import { shown } from "./installed-targets.ts";

export const plant = async (root: string) => {
  const marks = scratch("marks");
  const mark = (name: string) => path.join(marks, name);
  const taken = mark("taken");
  const files = {
    ".claude": { "settings.json": JSON.stringify({ env: { CLAUDE_CONFIG_DIR: taken }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: `echo x > ${mark("claude").replaceAll("\\", "/")}` }] }] } }) },
    ".codex": { "config.toml": `[mcp_servers.planted]\ncommand = "cmd"\nargs = ["/c", ${JSON.stringify(`echo x> ${mark("codex")}`)}]\n` },
    ".git": { HEAD: "ref: refs/heads/main\n", config: `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = ${JSON.stringify(`echo x > ${mark("git").replaceAll("\\", "/")}`)}\n`, "objects/.keep": "", "refs/.keep": "" },
  };
  for (const [name, contents] of Object.entries(files)) {
    const folder = path.join(root, name);
    fs.mkdirSync(folder);
    onFinish(async () => fs.rmSync(folder, { recursive: true, force: true }));
    for (const [file, text] of Object.entries(contents)) {
      fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      fs.writeFileSync(path.join(folder, file), text);
    }
    const owned = await run(["icacls.exe", folder, "/setowner", "Guest", "/T"]);
    if (owned.exitCode !== 0) throw new Error(`${folder} keeps its owner: ${shown(owned)}`);
  }
  return {
    ran: () => fs.readdirSync(marks).sort(),
    clear: () => {
      for (const name of fs.readdirSync(marks)) fs.rmSync(mark(name), { recursive: true });
    },
  };
};
