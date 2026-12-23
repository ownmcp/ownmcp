import { describe, expect, test } from "bun:test";
import { connectReport, undoReport } from "./reports.ts";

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
      `Claude is not connected yet.\n\nAdd this to ${destination}:\n\n  {\n    "mcpServers": {\n      "ownmcp": {}\n    }\n  }\n\nStart again.`,
    );
  });

  test("says that a program is connected and what to do next", () => {
    expect(connectReport({ state: "applied", receipt: "r", destination, readiness: "unverified", next: "Start again." }, { client: "claude-code" })).toBe(`Claude Code is connected through ${destination}.\nStart again.`);
  });

  test("names the profile when it is not the one of the program", () => {
    expect(connectReport({ state: "already_configured", destination, profile: "work" }, { client: "claude-code" })).toBe(`Claude Code is already connected through ${destination}.\n\nClaude Code uses the work profile in OwnMCP.`);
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
      "Claude Code is still connected.\n\nRun this command:\n\n  claude mcp remove ownmcp\n\nStart again.",
    );
  });
});
