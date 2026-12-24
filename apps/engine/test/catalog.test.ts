import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { accountList, integrationActions } from "@ownmcp/actions/registry";
import { Schema } from "effect";
import { callAction, enrolled, entryEngine, fixtureLogo, fixtureRecipe, fixtureSite } from "./platform-engine.ts";

const directories: Array<string> = [];

const stops: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const made = () => {
  const directory = mkdtempSync(path.join(process.platform === "win32" ? tmpdir() : "/tmp", "ownmcp-catalog-"));
  directories.push(directory);
  return directory;
};

test("the daemon lists its enrolled accounts and the name, logo and actions of their installed integration", async () => {
  const engine = await entryEngine(made, [enrolled("b"), enrolled("a", true)], fixtureSite());
  stops.push(engine.stop);
  const strict = { onExcessProperty: "error" } as const;
  const accounts = Schema.decodeUnknownSync(accountList.successSchema)(await callAction(engine.target, "account list", {}), strict);
  const { integration, label, logo, actions } = Schema.decodeUnknownSync(integrationActions.successSchema)(await callAction(engine.target, "integration actions", { integration: "site" }), strict);
  expect({ accounts, integration, label, logo, names: actions.map(({ name }) => name) }).toEqual({
    accounts: {
      accounts: [
        { selector: "b", label: "Fixture site 1", integration: "site", executionPlacement: "device", state: "active", integrationInstalled: true },
        { selector: "a", label: "Fixture site 2", integration: "site", executionPlacement: "device", state: "paused", integrationInstalled: true },
      ],
    },
    integration: "site",
    label: "Fixture site",
    logo: fixtureLogo,
    names: Object.keys(fixtureRecipe.document.tools).toSorted(),
  });
});
