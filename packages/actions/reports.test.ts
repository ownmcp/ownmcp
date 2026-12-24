import { describe, expect, test } from "bun:test";
import { connectReport, deletionReport, integrationReport, undoReport } from "./reports.ts";

const destination = "/home/ada/.claude.json";

const entry = '{\n  "mcpServers": {\n    "ownmcp": {}\n  }\n}\n';

const step = { kind: "add", key: "mcpServers.ownmcp", entry, after: "Start again." } as const;

describe("what the command line says about a connect", () => {
  test("gives the command to run, with quotes around a path that has spaces", () => {
    const command = ["claude", "mcp", "add", "ownmcp", "--", "/opt/Own MCP/ownmcp-stdio", "--client-profile", "claude-code"];
    expect(connectReport({ state: "client_managed", destination, reason: "existing_file", step: { ...step, command } }, { client: "claude-code" })).toBe(
      'Claude Code is not connected yet.\n\nRun this command:\n\n  claude mcp add ownmcp -- "/opt/Own MCP/ownmcp-stdio" --client-profile claude-code\n\nStart again.',
    );
  });

  test("gives the entry and its file for a program without a command", () => {
    expect(connectReport({ state: "client_managed", destination, reason: "missing_directory", step }, { client: "claude-desktop" })).toBe(
      `Claude is not connected yet.\n\nAdd this entry to ${destination} and keep any existing entries. If the file does not exist yet, create it with this content:\n\n  {\n    "mcpServers": {\n      "ownmcp": {}\n    }\n  }\n\nStart again.`,
    );
  });

  test("says that a program is connected and what to do next", () => {
    expect(connectReport({ state: "applied", receipt: "r", destination, readiness: "unverified", next: "Start again." }, { client: "claude-code" })).toBe(`Claude Code is connected through ${destination}.\nStart again.`);
  });

  test("gives the two commands that replace an older entry, in their order", () => {
    const command = ["claude", "mcp", "add", "ownmcp"];
    expect(connectReport({ state: "client_managed", destination, reason: "replacement", step: { ...step, commandBefore: ["claude", "mcp", "remove", "ownmcp"], command } }, { client: "claude-code" })).toBe(
      "Claude Code still has an older entry for OwnMCP.\n\nRun these two commands, one after the other:\n\n  claude mcp remove ownmcp\n  claude mcp add ownmcp\n\nStart again.",
    );
  });

  test("says what to do with a file that it cannot read any more, and names what else is gone", () => {
    const broken = { state: "unresolved", operation: "o", destination, observed: "unreadable", step } as const;
    const sentence = `OwnMCP cannot read ${destination} any more. Repair it in an editor, then run the same command again.`;
    expect([connectReport(broken, { client: "claude-code" }), connectReport({ ...broken, changed: ["mcpServers.notes"] }, { client: "claude-code" })]).toEqual([
      sentence,
      `${sentence}\n\nSomething else in ${destination} changed or disappeared at the same moment: mcpServers.notes. Check it in the file. OwnMCP keeps no copy.`,
    ]);
  });

  test("gives the value alone for the arguments of an older entry", () => {
    const value = '["--client-profile", "work"]\n';
    expect(connectReport({ state: "client_managed", destination, reason: "replacement", step: { ...step, key: "mcpServers.ownmcp.args", entry: value } }, { client: "claude-code" })).toBe(
      `Claude Code still has an older entry for OwnMCP.\n\nSet the value of mcpServers.ownmcp.args in ${destination} to this:\n\n  ["--client-profile", "work"]\n\nStart again.`,
    );
  });

  test("names what else changed in the file, at a connect and at an undo", () => {
    const changed = ["mcpServers.github", "mcpServers.notes"];
    const warning = `Something else in ${destination} changed or disappeared at the same moment: mcpServers.github and mcpServers.notes. Check it in the file. OwnMCP keeps no copy.`;
    expect([
      connectReport({ state: "applied", receipt: "r", destination, readiness: "unverified", next: "Start again.", changed }, { client: "claude-code" }),
      undoReport({ state: "removed", destination, changed }, { client: "claude-code" }),
    ]).toEqual([
      `Claude Code is connected through ${destination}.\nStart again.\n\n${warning}`,
      `Claude Code is disconnected from OwnMCP. The entry for OwnMCP is gone from ${destination}.\n\n${warning}`,
    ]);
  });

  test("names the profile when it is not the one of the program", () => {
    expect(connectReport({ state: "already_configured", destination, profile: "work" }, { client: "claude-code" })).toBe(`Claude Code is already connected through ${destination}.\n\nClaude Code uses the work profile in OwnMCP.`);
  });

  test("names an assistant that has its access back with it", () => {
    expect(connectReport({ state: "already_configured", destination, alsoConnected: ["codex-cli"] }, { client: "claude-code" })).toBe(
      `Claude Code is already connected through ${destination}.\n\nCodex uses the same profile, so it has its access back too.`,
    );
  });

  test("says that a profile has no access and where a person changes that", () => {
    expect(connectReport({ state: "already_configured", destination, profile: "work", withoutAccess: "work" }, { client: "claude-code" })).toBe(
      `Claude Code is already connected through ${destination}.\n\nThe work profile has no access to any accounts. Open OwnMCP, go to Assistants, and choose which accounts it can use.`,
    );
  });
});

describe("what the command line says about an undo", () => {
  test("gives the command that removes the entry", () => {
    expect(undoReport({ state: "client_managed", destination, reason: "shared_file", step: { kind: "remove", key: step.key, command: ["claude", "mcp", "remove", "ownmcp"], after: "Start again." } }, { client: "claude-code" })).toBe(
      "Claude Code is disconnected from OwnMCP. Its settings still have the entry for OwnMCP.\n\nRun this command:\n\n  claude mcp remove ownmcp\n\nStart again.",
    );
  });

  test("says that access ended also when the entry stays, names each other assistant and profile that ended with it, and hints at a setup by hand", () => {
    expect(undoReport({ state: "entry_left", reason: "changed", alsoDisconnected: ["codex-cli"], closedProfile: "work", maybeByHand: "default" }, { client: "claude-code" })).toBe(
      'Claude Code is disconnected from OwnMCP. The entry for OwnMCP in its settings was changed, so OwnMCP left it as it is.\n\nCodex used the same profile, so it is disconnected too.\n\nThe settings of Claude Code named the work profile, so OwnMCP ended the access of that profile too.\n\nA program that gives the same name used the default profile in the last 30 days. It may be a second setup that was made by hand, for example in a project folder, and it may still have access. To end that access, open OwnMCP, go to Assistants, and set its accounts and "New accounts" to "No access".',
    );
  });
});

describe("what the command line says about a deletion", () => {
  test("names what is gone, what is not gone yet with its reason and what happens next, and what was not asked for", () => {
    expect(
      deletionReport({
        account: "a",
        state: "disconnected",
        classes: [
          { name: "mirror", result: "erased" },
          { name: "browser", result: "held", cause: "inUse" },
          { name: "capture", result: "retained" },
        ],
      }),
    ).toBe(
      [
        "Deleted: the stored messages.",
        "Not deleted yet: the browser folder with its sign-in. Another program still uses it.",
        "OwnMCP tries again every 30 seconds and at its next start. Until then the account cannot be connected.",
        "Still on this device: capture.",
      ].join("\n\n"),
    );
  });

  test("says that an account is being deleted while the keyring keeps the last key, and that a new sign-in adds a new account", () => {
    expect(
      deletionReport({
        account: "a",
        state: "deleting",
        classes: [
          { name: "browser", result: "erased" },
          { name: "mirror", result: "held", cause: "locked" },
        ],
      }),
    ).toBe(
      [
        "Deleted: the browser folder with its sign-in.",
        "Not deleted yet: the key of the stored messages. The keyring of this device is locked.",
        "The account is being deleted. OwnMCP tries again every 30 seconds and at its next start. A new sign-in adds a new account.",
      ].join("\n\n"),
    );
  });

  test("says that an account without data is gone, and promises no further try where nothing is held", () => {
    expect([
      deletionReport({ account: "a", state: "erased", classes: [{ name: "browser", result: "erased" }] }),
      deletionReport({
        account: "a",
        state: "disconnected",
        classes: [
          { name: "browser", result: "erased" },
          { name: "mirror", result: "retained" },
        ],
      }),
    ]).toEqual(["The account and its data are deleted from this device. A new sign-in adds a new account.", "Deleted: the browser folder with its sign-in.\n\nStill on this device: the stored messages."]);
  });
});

test("the command line names each site with its id, says which one needs no sign-in, and prints no logo", () => {
  const logo = "<svg/>";
  expect(integrationReport({ integrations: [{ integration: "maple", label: "Maple", logo, auth: "browserSession" }, { integration: "site-open", label: "Fixture site open", logo, auth: "anonymous" }] })).toBe("This version of OwnMCP has these sites:\n\n  Maple (maple)\n  Fixture site open (site-open), needs no sign-in");
});
