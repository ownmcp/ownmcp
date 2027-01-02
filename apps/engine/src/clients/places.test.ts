import { describe, expect, test } from "bun:test";
import { localClients, systems } from "@ownmcp.dev/actions/clients";
import { destinationOf, surroundingsOf } from "./places.ts";

const homes = {
  darwin: { HOME: "/Users/ada" },
  linux: { HOME: "/home/ada" },
  win32: { USERPROFILE: "C:\\Users\\ada", APPDATA: "C:\\Users\\ada\\AppData\\Roaming", LOCALAPPDATA: "C:\\Users\\ada\\AppData\\Local" },
} as const;

const moved = {
  darwin: { CODEX_HOME: "/Users/ada/codex home", GROK_HOME: "/Users/ada/grok home", CLAUDE_CONFIG_DIR: "/Users/ada/claude home" },
  linux: { CODEX_HOME: "/home/ada/codex home", GROK_HOME: "/home/ada/grok home", CLAUDE_CONFIG_DIR: "/home/ada/claude home" },
  win32: { CODEX_HOME: "D:\\codex home", GROK_HOME: "D:\\grok home", CLAUDE_CONFIG_DIR: "D:\\claude home" },
} as const;

const destinations = (env: (system: (typeof systems)[number]) => Record<string, string>) =>
  Object.fromEntries(systems.map((system) => [system, Object.fromEntries(localClients.map((client) => [client.id, destinationOf(client, system, surroundingsOf(system, env(system)))]))]));

describe("the personal destinations of the program definitions", () => {
  test("with CODEX_HOME, GROK_HOME and CLAUDE_CONFIG_DIR unset, each program resolves the vendor default of each system", () => {
    expect(destinations((system) => homes[system])).toEqual({
      darwin: {
        "claude-desktop": "/Users/ada/Library/Application Support/Claude/claude_desktop_config.json",
        "claude-code": "/Users/ada/.claude.json",
        "grok-build": "/Users/ada/.cursor/mcp.json",
        "codex-cli": "/Users/ada/.codex/config.toml",
        "codex-desktop": "/Users/ada/.codex/config.toml",
        "antigravity-cli": "/Users/ada/.gemini/config/mcp_config.json",
        "antigravity-desktop": "/Users/ada/.gemini/config/mcp_config.json",
        "grok-terminal": "/Users/ada/.grok/config.toml",
      },
      linux: {
        "claude-desktop": "/home/ada/.config/Claude/claude_desktop_config.json",
        "claude-code": "/home/ada/.claude.json",
        "grok-build": "/home/ada/.cursor/mcp.json",
        "codex-cli": "/home/ada/.codex/config.toml",
        "codex-desktop": "/home/ada/.codex/config.toml",
        "antigravity-cli": "/home/ada/.gemini/config/mcp_config.json",
        "antigravity-desktop": "/home/ada/.gemini/config/mcp_config.json",
        "grok-terminal": "/home/ada/.grok/config.toml",
      },
      win32: {
        "claude-desktop": "C:\\Users\\ada\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
        "claude-code": "C:\\Users\\ada\\.claude.json",
        "grok-build": "C:\\Users\\ada\\.cursor\\mcp.json",
        "codex-cli": "C:\\Users\\ada\\.codex\\config.toml",
        "codex-desktop": "C:\\Users\\ada\\.codex\\config.toml",
        "antigravity-cli": "C:\\Users\\ada\\.gemini\\config\\mcp_config.json",
        "antigravity-desktop": "C:\\Users\\ada\\.gemini\\config\\mcp_config.json",
        "grok-terminal": "C:\\Users\\ada\\.grok\\config.toml",
      },
    });
  });

  test("with the three variables set to directories with spaces, the Codex fixtures, the Grok terminal and Claude Code move there and the others stay", () => {
    expect(destinations((system) => ({ ...homes[system], ...moved[system] }))).toEqual({
      darwin: {
        "claude-desktop": "/Users/ada/Library/Application Support/Claude/claude_desktop_config.json",
        "claude-code": "/Users/ada/claude home/.claude.json",
        "grok-build": "/Users/ada/.cursor/mcp.json",
        "codex-cli": "/Users/ada/codex home/config.toml",
        "codex-desktop": "/Users/ada/codex home/config.toml",
        "antigravity-cli": "/Users/ada/.gemini/config/mcp_config.json",
        "antigravity-desktop": "/Users/ada/.gemini/config/mcp_config.json",
        "grok-terminal": "/Users/ada/grok home/config.toml",
      },
      linux: {
        "claude-desktop": "/home/ada/.config/Claude/claude_desktop_config.json",
        "claude-code": "/home/ada/claude home/.claude.json",
        "grok-build": "/home/ada/.cursor/mcp.json",
        "codex-cli": "/home/ada/codex home/config.toml",
        "codex-desktop": "/home/ada/codex home/config.toml",
        "antigravity-cli": "/home/ada/.gemini/config/mcp_config.json",
        "antigravity-desktop": "/home/ada/.gemini/config/mcp_config.json",
        "grok-terminal": "/home/ada/grok home/config.toml",
      },
      win32: {
        "claude-desktop": "C:\\Users\\ada\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
        "claude-code": "D:\\claude home\\.claude.json",
        "grok-build": "C:\\Users\\ada\\.cursor\\mcp.json",
        "codex-cli": "D:\\codex home\\config.toml",
        "codex-desktop": "D:\\codex home\\config.toml",
        "antigravity-cli": "C:\\Users\\ada\\.gemini\\config\\mcp_config.json",
        "antigravity-desktop": "C:\\Users\\ada\\.gemini\\config\\mcp_config.json",
        "grok-terminal": "D:\\grok home\\config.toml",
      },
    });
  });

  test("the Codex fixtures and the Grok terminal use the native TOML table mcp_servers.ownmcp, the other programs the JSON key mcpServers.ownmcp", () => {
    expect(Object.fromEntries(localClients.map(({ id, format }) => [id, `${format.format} ${format.key.join(".")}`]))).toEqual({
      "claude-desktop": "json mcpServers.ownmcp",
      "claude-code": "json mcpServers.ownmcp",
      "grok-build": "json mcpServers.ownmcp",
      "codex-cli": "toml mcp_servers.ownmcp",
      "codex-desktop": "toml mcp_servers.ownmcp",
      "antigravity-cli": "jsonc mcpServers.ownmcp",
      "antigravity-desktop": "jsonc mcpServers.ownmcp",
      "grok-terminal": "toml mcp_servers.ownmcp",
    });
  });
});
