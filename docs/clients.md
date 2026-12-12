# Assistant programs

`bun packages/actions/clients-document.ts` writes this file from the definitions in `packages/actions/clients.ts` and the dated evidence in `docs/clients/evidence.json`. Edit either, then run it.

`client detect` reports a program as found only through a signal that names a passing P3.8 result for that system. It checks that a path exists, reads no file content, starts no program and sends nothing. A configuration file or directory alone never counts as installed.

`<ownmcp>` stands for the absolute path of the installed `ownmcp` command, `<profile>` for a client profile id, `<installation>` for the id of this installation and `<address>` for the server address. No row below claims a connection result.

`client connect` creates a missing personal file only where an observed row records a passing `creation` for that program, its build as its version command reports it, the system and the filesystem, and `client undo` removes its own file only where one records a passing `removal`. Everywhere else both return the documented step for the user.

## Claude, Desktop app

Program `claude-desktop`, group "On this device", logo `packages/actions/logos/claude.svg`.

The dialog offers setup for a surface, operation and route only after a dated passing result for the tested build.

Read on Desktop app: unverified. No observed row exists, and nothing here claims support.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-12 | synthetic | not recorded | Linux | ext4 | Desktop app | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | macOS | unknown | Desktop app | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | Windows | unknown | Desktop app | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |

The entry is `mcpServers.ownmcp` in JSON.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` | App bundle `/Applications/Claude.app`, unverified<br>App bundle `~/Applications/Claude.app`, unverified |
| Linux | `~/.config/Claude/claude_desktop_config.json` | Executable `/usr/bin/claude-desktop`, P3.8 2026-12-09 Linux, ownmcp-spikes 4169ec3, claude-desktop 18.35363.2<br>Executable on the login path `claude-desktop`, unverified |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` | Package registration `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc`, unverified<br>Executable `%LOCALAPPDATA%\AnthropicClaude\Update.exe`, unverified |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "command": "<ownmcp>",
      "args": [
        "stdio",
        "--client-profile",
        "<profile>",
        "--installation",
        "<installation>"
      ]
    }
  }
}
```

The vendor documents no command that adds or removes the entry.

After a write: Quit Claude completely, then open it again.

## Claude Code, For coding

Program `claude-code`, group "On this device", logo `packages/actions/logos/claude-code.svg`.

The dialog offers setup for a surface, operation and route only after a dated passing result for the tested build.

Read on For coding: observed on 2026-07-28 in at least one row. This makes no setup offer.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27 | observed | 2.1.331 | not recorded | not recorded | For coding | not recorded | not recorded | not recorded | Agent SDK | not recorded | firstMethod, 2026-07-28 | none |
| 2026-12-09 | observed | 2.1.332 | Linux | ext4 | For coding | not recorded | localStdio | not recorded | not recorded | personal ~/.claude.json in a fresh home, P3.5 at ownmcp-spikes 4169ec3 | configuration, passed, both homes reported Scope: User config (available in all your projects)<br>attach, passed, both homes reported Connected<br>firstMethod, 2025-11-25, initialize<br>list, passed, tools/list reached the fixture of each home | none |
| 2026-12-12 | synthetic | not recorded | Linux | ext4 | For coding | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | macOS | unknown | For coding | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | Windows | unknown | For coding | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |

The entry is `mcpServers.ownmcp` in JSON.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$CLAUDE_CONFIG_DIR/.claude.json`, otherwise `~/.claude.json` | Executable `~/.local/bin/claude`, unverified<br>Executable on the login path `claude`, unverified |
| Linux | `$CLAUDE_CONFIG_DIR/.claude.json`, otherwise `~/.claude.json` | Executable `~/.local/bin/claude`, P3.8 2026-12-09 Linux, ownmcp-spikes 4169ec3, Claude Code 2.1.332 and 2.1.326<br>Executable on the login path `claude`, unverified |
| Windows | `%CLAUDE_CONFIG_DIR%\.claude.json`, otherwise `%USERPROFILE%\.claude.json` | Executable `%USERPROFILE%\.local\bin\claude.exe`, unverified<br>Executable on the login path `claude.exe`, unverified |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "type": "stdio",
      "command": "<ownmcp>",
      "args": [
        "stdio",
        "--client-profile",
        "<profile>",
        "--installation",
        "<installation>"
      ]
    }
  }
}
```

HTTP entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "type": "http",
      "url": "<address>/installations/<installation>/mcp"
    }
  }
}
```

- Add for local stdio: `claude mcp add --transport stdio --scope user ownmcp -- <ownmcp> stdio --client-profile <profile> --installation <installation>`
- Add for HTTP: `claude mcp add --transport http --scope user ownmcp <address>/installations/<installation>/mcp`
- Remove: `claude mcp remove ownmcp --scope user`

After a write: Start a new Claude Code session, then run /mcp to see OwnMCP.

## Grok Build, Code editor

Program `grok-build`, group "On this device", logo `packages/actions/logos/grok.svg`.

The dialog offers setup for a surface, operation and route only after a dated passing result for the tested build.

Read on Code editor: unverified. No observed row exists, and nothing here claims support.
Read on Cursor CLI: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27 | observed | 2026.11.19 | not recorded | not recorded | Cursor CLI | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, earlier | none |
| 2026-12-12 | synthetic | not recorded | Linux | ext4 | Code editor | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | macOS | unknown | Code editor | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | Windows | unknown | Code editor | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |

The entry is `mcpServers.ownmcp` in JSON.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `~/.cursor/mcp.json` | App bundle `/Applications/Grok Build.app`, unverified<br>App bundle `~/Applications/Grok Build.app`, unverified<br>App bundle `/Applications/Cursor.app`, unverified<br>App bundle `~/Applications/Cursor.app`, unverified<br>Executable on the login path `cursor-agent`, unverified |
| Linux | `~/.cursor/mcp.json` | Executable `/usr/share/cursor/cursor`, P3.8 2026-12-09 Linux, ownmcp-spikes 4169ec3, cursor 3.33.38-1796777339<br>Executable on the login path `cursor-agent`, unverified |
| Windows | `%USERPROFILE%\.cursor\mcp.json` | Executable `%LOCALAPPDATA%\Programs\cursor\Cursor.exe`, unverified<br>Executable `%ProgramFiles%\cursor\Cursor.exe`, unverified |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "command": "<ownmcp>",
      "args": [
        "stdio",
        "--client-profile",
        "<profile>",
        "--installation",
        "<installation>"
      ]
    }
  }
}
```

HTTP entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "url": "<address>/installations/<installation>/mcp"
    }
  }
}
```

The vendor documents no command that adds or removes the entry.

After a write: Restart Grok Build.

## Codex, Terminal

Program `codex-cli`, group "On this device", logo `packages/actions/logos/openai.svg`.

The dialog offers no setup. A found program shows that OwnMCP does not work with it yet. The format is a configurator fixture.

Read on Terminal: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28 | observed | 0.172.0 | not recorded | not recorded | Terminal | stable | localStdio | not recorded | not recorded | stock | firstMethod, 2025-06-18, initialize<br>list, failed, zero tools | none |
| 2026-11-28 | observed | 0.172.0 | not recorded | not recorded | Terminal | stable | deviceHttp | not recorded | not recorded | stock | firstMethod, 2025-06-18, initialize<br>list, failed, zero tools | none |
| 2026-11-28 | observed | 0.172.0 | not recorded | not recorded | Terminal | stable | relayHttp | not recorded | not recorded | stock | firstMethod, 2025-06-18, initialize | none |
| 2026-12-09 | observed | 0.172.0 | Linux | ext4 | Terminal | not recorded | localStdio | not recorded | not recorded | CODEX_HOME in a fresh home, P3.5 at ownmcp-spikes 4169ec3 | configuration, passed, the vacant config.toml published by link loaded<br>creation, passed, 20 races and three SIGKILL cuts kept one complete file at mode 0600<br>firstMethod, 2025-06-18, initialize<br>fixtureRead, passed, mcpServer/tool/call returned the marker of each home | none |
| 2026-12-12 | synthetic | not recorded | Linux | ext4 | Terminal | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client<br>removal, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | macOS | unknown | Terminal | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client<br>removal, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | Windows | unknown | Terminal | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client<br>removal, passed, e2e:connect-client fixture root, no released client | none |

The entry is `mcp_servers.ownmcp` in TOML.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | Executable on the login path `codex`, unverified |
| Linux | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | Executable on the login path `codex`, unverified |
| Windows | `%CODEX_HOME%\config.toml`, otherwise `%USERPROFILE%\.codex\config.toml` | Executable `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`, unverified<br>Executable on the login path `codex.exe`, unverified |

Local stdio entry:

```toml
[mcp_servers.ownmcp]
command = "<ownmcp>"
args = ["stdio", "--client-profile", "<profile>", "--installation", "<installation>"]
```

HTTP entry:

```toml
[mcp_servers.ownmcp]
url = "<address>/installations/<installation>/mcp"
```

- Add for local stdio: `codex mcp add ownmcp -- <ownmcp> stdio --client-profile <profile> --installation <installation>`
- Add for HTTP: `codex mcp add ownmcp --url <address>/installations/<installation>/mcp`
- Remove: `codex mcp remove ownmcp`

After a write: Start a new Codex session.

## Codex, ChatGPT desktop app

Program `codex-desktop`, group "On this device", logo `packages/actions/logos/openai.svg`.

The dialog offers no setup. A found program shows that OwnMCP does not work with it yet. The format is a configurator fixture.

Read on ChatGPT desktop app: unverified. No observed row exists, and nothing here claims support.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-12 | synthetic | not recorded | Linux | ext4 | ChatGPT desktop app | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | macOS | unknown | ChatGPT desktop app | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | Windows | unknown | ChatGPT desktop app | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |

The entry is `mcp_servers.ownmcp` in TOML.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | App bundle `/Applications/ChatGPT.app`, unverified<br>App bundle `~/Applications/ChatGPT.app`, unverified<br>App bundle `/Applications/Codex.app`, unverified<br>App bundle `~/Applications/Codex.app`, unverified |
| Linux | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | Executable on the login path `chatgpt`, unverified |
| Windows | `%CODEX_HOME%\config.toml`, otherwise `%USERPROFILE%\.codex\config.toml` | none known |

Local stdio entry:

```toml
[mcp_servers.ownmcp]
command = "<ownmcp>"
args = ["stdio", "--client-profile", "<profile>", "--installation", "<installation>"]
```

HTTP entry:

```toml
[mcp_servers.ownmcp]
url = "<address>/installations/<installation>/mcp"
```

The vendor documents no command that adds or removes the entry.

After a write: In ChatGPT, open Settings, then MCP servers, and select Restart.

## Grok Build, Terminal

Program `grok-terminal`, group "On this device", logo `packages/actions/logos/grok.svg`.

The dialog offers no setup. A found program shows that OwnMCP does not work with it yet. The format is a configurator fixture.

Read on Terminal: unverified. No observed row exists, and nothing here claims support.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-12 | synthetic | not recorded | Linux | ext4 | Terminal | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | macOS | unknown | Terminal | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |
| 2026-12-12 | synthetic | not recorded | Windows | unknown | Terminal | not recorded | localStdio | not recorded | not recorded | fixture | configuration, passed, e2e:connect-client fixture root, no released client<br>creation, passed, e2e:connect-client fixture root, no released client | none |

The entry is `mcp_servers.ownmcp` in TOML.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$GROK_HOME/config.toml`, otherwise `~/.grok/config.toml` | Executable on the login path `grok`, unverified |
| Linux | `$GROK_HOME/config.toml`, otherwise `~/.grok/config.toml` | Executable on the login path `grok`, unverified |
| Windows | `%GROK_HOME%\config.toml`, otherwise `%USERPROFILE%\.grok\config.toml` | Executable on the login path `grok.exe`, unverified |

Local stdio entry:

```toml
[mcp_servers.ownmcp]
command = "<ownmcp>"
args = ["stdio", "--client-profile", "<profile>", "--installation", "<installation>"]
```

HTTP entry:

```toml
[mcp_servers.ownmcp]
url = "<address>/installations/<installation>/mcp"
```

- Add for local stdio: `grok mcp add ownmcp -- <ownmcp> stdio --client-profile <profile> --installation <installation>`
- Add for HTTP: `grok mcp add --transport http ownmcp <address>/installations/<installation>/mcp`
- Remove: `grok mcp remove ownmcp`

After a write: In grok, open /mcps and press r.

## Other assistant, Custom server address

Program `other`, group "On your phone and the web", logo `packages/actions/logos/assistant.svg`.

Paste this address into an assistant that takes a custom server address, speaks MCP 2026-07-28 over Streamable HTTP and signs in to the relay with OAuth.

Read on Custom server address: unverified. No observed row exists, and nothing here claims support.

It has no local setup and no installation check.
