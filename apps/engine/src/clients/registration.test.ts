import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { launchOf, type LocalClient, localClients } from "@ownmcp.dev/actions/clients";
import { Effect, Option, type Schema } from "effect";
import { connectIn, definition, destinationIn, type Options, outcomeOf, prepareDirectory, type Root, rootIn, undoIn, using } from "../../test/configurator-fixture.ts";
import { argumentsText, entryText } from "./document.ts";
import { freshInstallation, installationFile } from "./installation.ts";
import { journalIn } from "./layer.ts";

type Entry = { readonly [name: string]: Schema.Json };

const secret = "sk-neighbour-0451";

const admitted = new Set(["default", "work"]);

const profiles = { chosen: "work", find: (profile: string) => Effect.succeed(admitted.has(profile) ? Option.some({}) : Option.none()) };

const registrationIn = async (where: Root, client: LocalClient, options: Options = {}) =>
  outcomeOf(await using(where, (configurator) => configurator.registration(client, profiles), { qualifies: () => Effect.die(new Error("A read asks for no build.")), ...options }));

const idIn = async (where: Root) => {
  await registrationIn(where, definition("codex-cli"));
  return fs.readFileSync(installationFile(where.data), "utf8").trim();
};

const neighbour = (client: LocalClient) => (client.format.format === "json" ? { mcpServers: { other: { command: "other", env: { TOKEN: secret } } } } : `[mcp_servers.other]\ncommand = "other"\n\n[mcp_servers.other.env]\nTOKEN = "${secret}"\n`);

const fileWith = (client: LocalClient, entry: Entry | undefined) => {
  const beside = neighbour(client);
  if (typeof beside === "string") return entry === undefined ? beside : `${beside}\n${entryText(client.format, entry)}`;
  return JSON.stringify({ mcpServers: { ...beside.mcpServers, ...(entry === undefined ? {} : { ownmcp: entry }) } });
};

const written = (where: Root, client: LocalClient, text: string) => {
  prepareDirectory(where, client);
  fs.writeFileSync(destinationIn(where, client), text);
};

const operationsIn = (where: Root) => {
  const db = new Database(journalIn(where.data), { readonly: true });
  try {
    return db.query("SELECT count(*) AS rows FROM operation").get();
  } finally {
    db.close();
  }
};

describe("the registration of an assistant", () => {
  for (const client of localClients) {
    test(`names each state of the entry of ${client.id}, gives the replacing step with the chosen profile for another installation alone, and never holds a byte of a neighbouring entry`, async () => {
      const where = rootIn(`registration-${client.id}`);
      const id = await idIn(where);
      const other = freshInstallation();
      const entryOf = (profile: string, installation: string, command = where.command): Entry => client.entries.stdio(launchOf(command, profile, installation));
      const seen: { [name: string]: unknown } = { "no file": await registrationIn(where, client) };
      const files: { readonly [name: string]: string } = {
        "no entry": fileWith(client, undefined),
        ours: fileWith(client, entryOf("work", id)),
        "a value of its own beside it": fileWith(client, { ...entryOf("work", id), note: "mine" }),
        "switched off": fileWith(client, { ...entryOf("work", id), enabled: false }),
        "another installation": fileWith(client, entryOf("default", other)),
        "no installation": fileWith(client, client.entries.stdio({ command: where.command, args: [] })),
        "another command": fileWith(client, entryOf("work", id, path.join(where.root, "moved", "ownmcp-stdio"))),
        "a profile that is gone": fileWith(client, entryOf("gone", id)),
        broken: `${fileWith(client, entryOf("work", id))}{`,
      };
      for (const [name, text] of Object.entries(files)) {
        written(where, client, text);
        seen[name] = await registrationIn(where, client);
      }
      fs.rmSync(destinationIn(where, client));
      fs.mkdirSync(destinationIn(where, client));
      seen["a folder in its place"] = await registrationIn(where, client);
      const replacing = (profile: string) => ({ ok: { state: "other_installation", profile, step: { kind: "add", key: `${client.format.key.join(".")}.args`, entry: argumentsText(launchOf(where.command, profile, id).args), after: client.after } } });
      expect(seen).toEqual({
        "no file": { ok: { state: "absent" } },
        "no entry": { ok: { state: "absent" } },
        ours: { ok: { state: "valid", profile: "work" } },
        "a value of its own beside it": { ok: { state: "valid", profile: "work" } },
        "switched off": { ok: { state: "changed" } },
        "another installation": replacing("work"),
        "no installation": replacing("work"),
        "another command": { ok: { state: "changed" } },
        "a profile that is gone": { ok: { state: "changed" } },
        broken: { ok: { state: "unknown" } },
        "a folder in its place": { ok: { state: "unknown" } },
      });
      expect(JSON.stringify(seen)).not.toContain(secret);
      expect(operationsIn(where)).toEqual({ rows: 0 });
    });
  }

  test("follows a connect and an undo", async () => {
    const where = rootIn("registration-connected");
    const client = definition("codex-cli");
    prepareDirectory(where, client);
    const before = await registrationIn(where, client);
    await connectIn(where, client.id);
    const connected = await registrationIn(where, client);
    await undoIn(where, client.id);
    expect({ before, connected, undone: await registrationIn(where, client) }).toEqual({ before: { ok: { state: "absent" } }, connected: { ok: { state: "valid", profile: "default" } }, undone: { ok: { state: "absent" } } });
  });

  test("is unknown after a second for a file that never answers, holds back no other program, and asks for that file once", async () => {
    const where = rootIn("registration-hanging");
    const [slow, fast] = [definition("claude-code"), definition("codex-cli")];
    const hanging = destinationIn(where, slow);
    let asked = 0;
    const contents: Options["contents"] = (file) => {
      if (file !== hanging) return Promise.resolve({ _tag: "Absent" });
      asked += 1;
      return new Promise(() => {});
    };
    const seen = await using(
      where,
      (configurator) =>
        Effect.gen(function* () {
          const started = Date.now();
          const other = yield* configurator.registration(fast, profiles);
          const waited = Date.now() - started;
          const all = yield* Effect.all([configurator.registration(slow, profiles), configurator.registration(fast, profiles)], { concurrency: "unbounded" });
          return { other, prompt: waited < 500, all, again: yield* configurator.registration(slow, profiles) };
        }),
      { contents },
    );
    expect({ seen: outcomeOf(seen), asked }).toEqual({
      seen: { ok: { other: { state: "absent" }, prompt: true, all: [{ state: "unknown" }, { state: "absent" }], again: { state: "unknown" } } },
      asked: 1,
    });
  });
});
