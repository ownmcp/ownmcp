# Assistant programs

`bun packages/actions/clients-document.ts` writes this file, `packages/actions/qualified.json` and `packages/actions/signals.json` from the definitions in `packages/actions/clients.ts` and the dated evidence in `docs/clients/evidence.json`. Edit either, then run it.

`client detect` looks only at checked signals. A signal is checked on a system once the released program was installed there, was found by that signal, and was no longer found after its removal. The observation `detection` in the evidence records that. A program is `found` when one checked signal is present, and `not found` when every signal of the program on that system is checked and absent. In every other case the answer is `unknown`. An absent executable on the login path proves nothing, because the engine can have a shorter path than a terminal, so such a program is never `not found`. The command checks that a path exists, reads no file content, starts no program and sends nothing. A configuration file or directory alone never counts as installed.

`<ownmcp-stdio>` stands for the absolute path of the installed `ownmcp-stdio` program, `<profile>` for a client profile id, `<installation>` for the id of this installation and `<address>` for the server address. No row below claims a connection result.

A program that starts `ownmcp-stdio` keeps the input of the command open until the answer to a change arrives. Once the input ends, OwnMCP sends no change that still waits. A change that is already at the site runs on, and a read still gets its answer.

After a person's yes to a second copy of a change, the program repeats the call with `repeatOf`, the attempt the answer named, in place of `intentId`. A new `intentId` is never that yes.

OwnMCP reads `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and `GROK_HOME` from the environment of its app, not from the terminal that runs `client connect`. An app that starts when the user signs in to the computer has no variable that is set only in a terminal, so OwnMCP uses the default folder. On Windows the same is true for an app that a command starts.

`client connect` creates a missing personal file only where every copy of the program that it finds reports a build with an observed row of a passing `creation` on that system and filesystem, and `client undo` removes its own file only where every copy has one of a passing `removal`. In every other case both let the program change its own settings: Claude Code through `claude mcp add` and `claude mcp remove`, Codex through `codex app-server`, Antigravity through `agy mcp add` and `agy mcp remove`. That needs an observed row of a passing `vendorWrite` on that system. A pass counts for its build and every later one. OwnMCP first tests its own command, reads the file again after each change, and names every other entry that is missing or different. Without such a row, and where the write changes nothing, both return the documented step for the user. They also return it for a settings file that this user may not write, for a Codex file that has its servers in an inline table or in dotted keys at the top, for an Antigravity file with a comment or a comma before a closing bracket and for one that is a link, and for an own entry in Codex that is an inline table or holds a table or a comment. `client undo` returns it too when the own entry holds more than OwnMCP writes. A copy is an executable at a place that this page lists, or the first one in an absolute folder on the login path. A copy at any other place, such as an nvm folder, stays unseen.

Known behaviour of the programs, measured on 24 December 2026:

- `claude mcp remove` removes the entry that has the name when the command runs, whatever it holds. It took 50 to 600 ms. OwnMCP looks at the entry right before it, so an entry that takes the name in between is removed.
- Claude Code keeps copies of its own settings file in the folder `~/.claude/backups`, the 5 newest. OwnMCP keeps none.
- `agy mcp add` replaces an entry of the same name without a question, and writes the file again without its comments, and puts a file in the place of a link. Measured on 1 January 2027 with 1.6.7. OwnMCP looks at the entry right before it, so an entry that takes the name in between is replaced.
- Antigravity in the terminal and the Antigravity desktop app read the same file. The app 2.43.1 reads it when it starts, and started its server before anyone signed in to Google. A call of a tool in the app is not tried yet. Antigravity IDE 2.10.0 started no server of that file without that sign-in, so this page does not name it.
- Codex writes `config.toml` with LF line ends and without a byte order mark, also when the file had CRLF or one before.
- The Claude app 20.3155.1 on Windows shows the file of `client connect` with a warning about access to everything on the computer, and asks twice before it installs it. It has the extension under Settings, Desktop app, Extensions. This was measured on 26 December 2026. The installation on macOS and a read of an account in the Claude app are not tried yet.

## Claude, Desktop app

Program `claude-desktop`, group "On this device", logo `packages/actions/logos/claude.svg`.

The app offers no setup, because no observed row has a read of an account.

Read on Desktop app: unverified.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-09 | observed | 18.35363.2 | Linux | not recorded | Desktop app | not recorded | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 19.9903.1 | macOS | not recorded | Desktop app | Homebrew | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51596862476) | 19.9903.1 | macOS | not recorded | Desktop app | Homebrew, `--appdir=~/Applications` | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 19.39161.7 | Windows | not recorded | Desktop app | WinGet | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-26 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51887903880) | 19.39161.7 | Windows | not recorded | Desktop app | MSIX | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal | none |
| 2026-12-26 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51888464992) | 19.39161.7 | Windows | not recorded | Desktop app | MSIX | not recorded | not recorded | not recorded | not recorded | settingsFile, made by the first start in `%LOCALAPPDATA%\Claude-Data\claude_pzs8sxrjxfjjc` | none |
| 2026-12-26 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51902397343) | 19.39161.7 | Windows | not recorded | Desktop app | MSIX | not recorded | not recorded | not recorded | not recorded | settingsFile, kept in `%APPDATA%\Claude` at the first and the second start when an exe installation left that folder, also after the exe was removed | none |
| 2026-12-26 | observed | 20.3155.1 | Windows | not recorded | Desktop app | the vendor's `Claude Setup.exe` | localStdio | not recorded | not recorded | the file of `client connect`, signed in to Claude | configuration, passed, Claude opened OwnMCP.mcpb, warned that the extension gets access to everything on the computer, asked twice, then showed it as enabled<br>attach, passed, Claude showed the extension as running<br>firstMethod, 2026-07-28, server/discover, after OwnMCP refused initialize<br>list, passed, Claude showed the 18 tools of OwnMCP | none |

The entry is `mcpServers.ownmcp` in JSON.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` | App bundle `/Applications/Claude.app`, checked 2026-12-24 with 19.9903.1<br>App bundle `~/Applications/Claude.app`, checked 2026-12-24 with 19.9903.1 |
| Linux | `~/.config/Claude/claude_desktop_config.json` | Executable `/usr/bin/claude-desktop`, checked 2026-12-09 with 18.35363.2<br>Executable on the login path `claude-desktop`, not checked |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` | Package registration `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc`, checked 2026-12-26 with 19.39161.7<br>Executable `%LOCALAPPDATA%\AnthropicClaude\claude.exe`, checked 2026-12-24 with 19.39161.7 |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "command": "<ownmcp-stdio>",
      "args": [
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

The app offers its setup on macOS, Linux, Windows: an observed row has a read of an account there.

Read on For coding: observed on 2026-07-28 in at least one row.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27 | observed | 2.1.331 | not recorded | not recorded | For coding | not recorded | not recorded | not recorded | Agent SDK | not recorded | firstMethod, 2026-07-28 | none |
| 2026-12-09 | observed | 2.1.332 | Linux | ext4 | For coding | not recorded | localStdio | not recorded | not recorded | personal ~/.claude.json in a fresh home | detection, passed, missing before the installation and after the removal, the same with 2.1.326<br>configuration, passed, both homes reported Scope: User config (available in all your projects)<br>attach, passed, 2025-11-25, both homes sent initialize on this revision and reported Connected<br>firstMethod, server/discover<br>list, passed, tools/list reached the fixture of each home | none |
| 2026-12-23 | [observed](https://github.com/ownmcp/ownmcp/actions/runs/51281102240) | 2.1.333 | macOS | not recorded | For coding | not recorded | localStdio | not recorded | not recorded | CLAUDE_CONFIG_DIR in a fresh folder | attach, passed, claude mcp list reported ownmcp as Connected after the command that client connect prints<br>firstMethod, 2026-07-28 | none |
| 2026-12-23 | [observed](https://github.com/ownmcp/ownmcp/actions/runs/51281102240) | 2.1.333 | Linux | not recorded | For coding | not recorded | localStdio | not recorded | not recorded | CLAUDE_CONFIG_DIR in a fresh folder | attach, passed, claude mcp list reported ownmcp as Connected after the command that client connect prints<br>firstMethod, 2026-07-28 | none |
| 2026-12-23 | [observed](https://github.com/ownmcp/ownmcp/actions/runs/51281102240) | 2.1.333 | Windows | not recorded | For coding | not recorded | localStdio | not recorded | not recorded | CLAUDE_CONFIG_DIR in a fresh folder | attach, passed, claude mcp list reported ownmcp as Connected after the command that client connect prints<br>firstMethod, 2026-07-28 | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 2.1.345 | macOS | not recorded | For coding | Homebrew | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597852060) | 2.1.345 | macOS | not recorded | For coding | Homebrew on an Intel Mac | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 2.1.358 | macOS | not recorded | For coding | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made by the installation | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 2.1.358 | macOS | not recorded | For coding | npm | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597852060) | 2.1.358 | macOS | not recorded | For coding | npm on an Intel Mac | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 2.1.352 | Linux | not recorded | For coding | apt | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 2.1.358 | Linux | not recorded | For coding | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made by the installation | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 2.1.358 | Linux | not recorded | For coding | npm | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597564045) | 2.1.356 | Windows | not recorded | For coding | WinGet | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597564045) | 2.1.358 | Windows | not recorded | For coding | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made by the installation | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597564045) | 2.1.358 | Windows | not recorded | For coding | npm | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation, made by the first start | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51434428249) | 2.1.357 | Linux | not recorded | For coding | npm | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, the step of `client connect` wrote the entry<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51434428249) | 2.1.357 | Windows | not recorded | For coding | npm | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, the step of `client connect` wrote the entry<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51434428249) | 2.1.357 | macOS | not recorded | For coding | npm | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, the step of `client connect` wrote the entry<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51613541139) | 2.1.358 | Linux | not recorded | For coding | npm | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, a broken file. Every other entry stayed as it was | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51613541139) | 2.1.358 | Windows | not recorded | For coding | npm | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, a broken file. Every other entry stayed as it was | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51613541139) | 2.1.358 | macOS | not recorded | For coding | npm | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, a broken file. Every other entry stayed as it was | none |
| 2026-12-30 | observed | 2.1.358 | Linux | not recorded | For coding | not recorded | deviceHttp | not recorded | not recorded | --strict-mcp-config with an --mcp-config file that has OwnMCP alone | firstMethod, 2026-07-28, server/discover<br>markedWrite, passed, one write reached the fixture site, and Claude Code got the result. Claude Code ends a call that has no answer after 60 s: in 5 of 5 writes without an answer from the site, the model got only "The operation timed out." | none |

The entry is `mcpServers.ownmcp` in JSON.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$CLAUDE_CONFIG_DIR/.claude.json`, otherwise `~/.claude.json` | Executable `~/.local/bin/claude` ([install page](https://code.claude.com/docs/en/setup)), checked 2026-12-24 with 2.1.358<br>Executable `/opt/homebrew/bin/claude` ([install page](https://code.claude.com/docs/en/setup)), checked 2026-12-24 with 2.1.345 and 2.1.358<br>Executable `/usr/local/bin/claude` ([install page](https://code.claude.com/docs/en/setup)), checked 2026-12-24 with 2.1.345 and 2.1.358<br>Executable on the login path `claude`, checked 2026-12-24 with 2.1.345 and 2.1.358 |
| Linux | `$CLAUDE_CONFIG_DIR/.claude.json`, otherwise `~/.claude.json` | Executable `~/.local/bin/claude` ([install page](https://code.claude.com/docs/en/setup)), checked 2026-12-24 with 2.1.358<br>Executable `/usr/local/bin/claude` ([install page](https://code.claude.com/docs/en/setup)), checked 2026-12-24 with 2.1.358<br>Executable `/usr/bin/claude` ([install page](https://code.claude.com/docs/en/setup)), checked 2026-12-24 with 2.1.352<br>Executable on the login path `claude`, checked 2026-12-24 with 2.1.352 |
| Windows | `%CLAUDE_CONFIG_DIR%\.claude.json`, otherwise `%USERPROFILE%\.claude.json` | Executable `%USERPROFILE%\.local\bin\claude.exe`, checked 2026-12-24 with 2.1.358<br>Executable `%LOCALAPPDATA%\Microsoft\WinGet\Links\claude.exe`, checked 2026-12-24 with 2.1.356<br>Executable on the login path `claude.exe`, not checked<br>Executable on the login path `claude.cmd`, checked 2026-12-24 with 2.1.358 |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "type": "stdio",
      "command": "<ownmcp-stdio>",
      "args": [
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

- Add for local stdio: `claude mcp add --transport stdio --scope user ownmcp -- <ownmcp-stdio> --client-profile <profile> --installation <installation>`
- Add for HTTP: `claude mcp add --transport http --scope user ownmcp <address>/installations/<installation>/mcp`
- Remove: `claude mcp remove ownmcp --scope user`

After a write: Start a new Claude Code session, then run /mcp to see OwnMCP.

## Grok Build, Code editor

Program `grok-build`, group "On this device", logo `packages/actions/logos/grok.svg`.

The app offers no setup, because no observed row has a read of an account.

Read on Code editor: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.
Read on Cursor CLI: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-27 | observed | 2026.11.19-f005e9d | not recorded | not recorded | Cursor CLI | not recorded | not recorded | not recorded | not recorded | not recorded | firstMethod, 2025-11-25<br>list, failed, zero tools on a server that speaks only 2026-07-28 | none |
| 2026-12-22 | [vendor-declared](https://github.com/stickerdaniel/probes-tmp/actions/runs/51072414685) | not recorded | not recorded | not recorded | Cursor CLI | not recorded | not recorded | not recorded | not recorded | `https://x.ai/cli/unified/install.sh`, line 614, links Grok's program under this name where the name is free: `ln -s agent-host "$LINK_DIR/cursor-agent"`. `~/.local/bin/cursor-agent` is therefore no signal | none | none |
| 2026-12-09 | observed | 3.33.38-1796777339 | Linux | not recorded | Code editor | not recorded | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 3.36.4 | macOS | not recorded | Code editor | the vendor's disk image | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 3.36.4-1797985397 | Linux | not recorded | Code editor | the vendor's DEB | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | not recorded | Windows | not recorded | Code editor | WinGet | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-26 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51947913751) | 3.36.4-1797985397 | Linux | not recorded | Code editor | the vendor's DEB | localStdio | not recorded | not recorded | an entry by hand in `~/.cursor/mcp.json`, without a sign-in | firstMethod, 2025-11-25, initialize | none |

The entry is `mcpServers.ownmcp` in JSON.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `~/.cursor/mcp.json` | App bundle `/Applications/Grok Build.app`, checked 2026-12-24 with 3.36.4<br>App bundle `~/Applications/Grok Build.app`, not checked<br>App bundle `/Applications/Cursor.app`, not checked<br>App bundle `~/Applications/Cursor.app`, not checked |
| Linux | `~/.cursor/mcp.json` | Executable `/usr/share/cursor/cursor`, checked 2026-12-24 with 3.36.4-1797985397 |
| Windows | `%USERPROFILE%\.cursor\mcp.json` | Executable `%LOCALAPPDATA%\Programs\cursor\Cursor.exe`, checked 2026-12-24<br>Executable `%ProgramFiles%\cursor\Cursor.exe`, not checked |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "command": "<ownmcp-stdio>",
      "args": [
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

The app offers its setup on macOS, Linux, Windows: an observed row has a read of an account there.

Read on Terminal: observed on 2026-07-28 in at least one row.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-11-28 | observed | 0.172.0 | not recorded | not recorded | Terminal | stable | localStdio | not recorded | not recorded | stock | firstMethod, 2025-06-18, initialize<br>list, failed, zero tools | none |
| 2026-11-28 | observed | 0.172.0 | not recorded | not recorded | Terminal | stable | deviceHttp | not recorded | not recorded | stock | firstMethod, 2025-06-18, initialize<br>list, failed, zero tools | none |
| 2026-11-28 | observed | 0.172.0 | not recorded | not recorded | Terminal | stable | relayHttp | not recorded | not recorded | stock | firstMethod, 2025-06-18, initialize | none |
| 2026-12-09 | observed | 0.172.0 | Linux | ext4 | Terminal | not recorded | localStdio | not recorded | not recorded | CODEX_HOME in a fresh home | configuration, passed, the vacant config.toml published by link loaded<br>creation, passed, 20 races produced one complete 0600 file each. At two SIGKILL cuts the target was absent until retry. After the link the complete target survived and retry returned EEXIST.<br>firstMethod, 2025-06-18, initialize<br>fixtureRead, passed, mcpServer/tool/call returned the marker of each home | none |
| 2026-12-23 | [observed](https://github.com/ownmcp/ownmcp/actions/runs/51281102240) | 0.179.0 | macOS | not recorded | Terminal | not recorded | localStdio | not recorded | not recorded | CODEX_HOME in a fresh folder | firstMethod, 2026-07-28<br>list, passed, mcpServerStatus/list of the app server had ownmcp_status_show after the command that client connect prints | none |
| 2026-12-23 | [observed](https://github.com/ownmcp/ownmcp/actions/runs/51281102240) | 0.179.0 | Linux | not recorded | Terminal | not recorded | localStdio | not recorded | not recorded | CODEX_HOME in a fresh folder | firstMethod, 2026-07-28<br>list, passed, mcpServerStatus/list of the app server had ownmcp_status_show after the command that client connect prints | none |
| 2026-12-23 | [observed](https://github.com/ownmcp/ownmcp/actions/runs/51281102240) | 0.179.0 | Windows | not recorded | Terminal | not recorded | localStdio | not recorded | not recorded | CODEX_HOME in a fresh folder | firstMethod, 2026-07-28<br>list, passed, mcpServerStatus/list of the app server had ownmcp_status_show after the command that client connect prints | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 0.177.4 | macOS | not recorded | Terminal | Homebrew | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597852060) | 0.177.4 | macOS | not recorded | Terminal | Homebrew on an Intel Mac | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 0.180.0 | macOS | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 0.180.0 | macOS | not recorded | Terminal | npm | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597852060) | 0.180.0 | macOS | not recorded | Terminal | npm on an Intel Mac | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 0.180.0 | Linux | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 0.180.0 | Linux | not recorded | Terminal | npm | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597564045) | 0.180.0 | Windows | not recorded | Terminal | WinGet | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597564045) | 0.180.0 | Windows | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 0.180.0 | Windows | not recorded | Terminal | npm | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51426557271) | 0.180.0 | Linux | not recorded | Terminal | not recorded | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, `codex mcp add` wrote the entry<br>firstMethod, 2026-07-28, server/discover<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51434428249) | 0.180.0 | Windows | not recorded | Terminal | npm | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, the step of `client connect` wrote the entry<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51434428249) | 0.180.0 | macOS | not recorded | Terminal | npm | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, the step of `client connect` wrote the entry<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51613541139) | 0.180.0 | Linux | not recorded | Terminal | npm | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, a broken file. Every other entry stayed as it was, and the file had the same bytes after the undo | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51613541139) | 0.180.0 | Windows | not recorded | Terminal | npm | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, a broken file. Every other entry stayed as it was, and the file had the same bytes after the undo | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51613541139) | 0.180.0 | macOS | not recorded | Terminal | npm | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, a broken file. Every other entry stayed as it was, and the file had the same bytes after the undo | none |
| 2026-12-30 | observed | 0.180.0 | Linux | not recorded | Terminal | not recorded | deviceHttp | not recorded | not recorded | CODEX_HOME in a fresh folder, stock features | firstMethod, 2025-06-18, initialize, answered with status 400<br>list, failed, zero tools | none |
| 2026-12-30 | observed | 0.180.0 | Linux | not recorded | Terminal | not recorded | deviceHttp | not recorded | not recorded | CODEX_HOME in a fresh folder, mcp_2026_07_28 = true under features, which Codex calls under development | firstMethod, 2026-07-28, server/discover<br>markedWrite, no write with an answer from the site was tried. In 2 of 2 writes without one, Codex waited for the answer of OwnMCP, OutcomeUnknown after 60.3 s and 64.6 s | none |

The entry is `mcp_servers.ownmcp` in TOML.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | Executable `~/.local/bin/codex` ([install page](https://github.com/openai/codex/blob/main/README.md)), checked 2026-12-24 with 0.180.0<br>Executable `/opt/homebrew/bin/codex` ([install page](https://github.com/openai/codex/blob/main/README.md)), checked 2026-12-24 with 0.177.4 and 0.180.0<br>Executable `/usr/local/bin/codex` ([install page](https://github.com/openai/codex/blob/main/README.md)), checked 2026-12-24 with 0.177.4 and 0.180.0<br>Executable on the login path `codex`, checked 2026-12-24 with 0.177.4 and 0.180.0 |
| Linux | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | Executable `~/.local/bin/codex` ([install page](https://github.com/openai/codex/blob/main/README.md)), checked 2026-12-24 with 0.180.0<br>Executable `/usr/local/bin/codex` ([install page](https://github.com/openai/codex/blob/main/README.md)), checked 2026-12-24 with 0.180.0<br>Executable on the login path `codex`, not checked |
| Windows | `%CODEX_HOME%\config.toml`, otherwise `%USERPROFILE%\.codex\config.toml` | Executable `%LOCALAPPDATA%\Programs\OpenAI\Codex\bin\codex.exe`, checked 2026-12-24 with 0.180.0<br>Executable `%LOCALAPPDATA%\Microsoft\WinGet\Links\codex.exe`, checked 2026-12-24 with 0.180.0<br>Executable on the login path `codex.exe`, not checked<br>Executable on the login path `codex.cmd`, checked 2026-12-24 with 0.180.0 |

Local stdio entry:

```toml
[mcp_servers.ownmcp]
command = "<ownmcp-stdio>"
args = ["--client-profile", "<profile>", "--installation", "<installation>"]
```

HTTP entry:

```toml
[mcp_servers.ownmcp]
url = "<address>/installations/<installation>/mcp"
```

OwnMCP writes and removes this entry through the program's app server. `codex mcp add` overwrites an entry of the same name, so OwnMCP shows the entry for the file instead. It shows `codex mcp add` and `codex mcp remove` where the file has its servers in an inline table or in dotted keys, because an entry for the file could stop Codex from starting there.

After a write: Start a new Codex session.

## Codex, ChatGPT desktop app

Program `codex-desktop`, group "On this device", logo `packages/actions/logos/openai.svg`.

The app offers one setup for "Codex, Terminal" and "Codex, ChatGPT desktop app", because both read the same settings file. No observed row has a read of an account through "Codex, ChatGPT desktop app" yet.

Read on ChatGPT desktop app: unverified.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51592740568) | 26.1212.21740 | macOS | not recorded | ChatGPT desktop app | Homebrew | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51596862476) | 26.1212.21740 | macOS | not recorded | ChatGPT desktop app | Homebrew, `--appdir=~/Applications` | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation | none |

The entry is `mcp_servers.ownmcp` in TOML.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | App bundle `/Applications/ChatGPT.app`, checked 2026-12-24 with 26.1212.21740<br>App bundle `~/Applications/ChatGPT.app`, checked 2026-12-24 with 26.1212.21740<br>App bundle `/Applications/Codex.app`, not checked<br>App bundle `~/Applications/Codex.app`, not checked |
| Linux | `$CODEX_HOME/config.toml`, otherwise `~/.codex/config.toml` | Executable on the login path `chatgpt`, not checked |
| Windows | `%CODEX_HOME%\config.toml`, otherwise `%USERPROFILE%\.codex\config.toml` | none known |

Local stdio entry:

```toml
[mcp_servers.ownmcp]
command = "<ownmcp-stdio>"
args = ["--client-profile", "<profile>", "--installation", "<installation>"]
```

HTTP entry:

```toml
[mcp_servers.ownmcp]
url = "<address>/installations/<installation>/mcp"
```

The vendor documents no command that adds or removes the entry.

After a write: In ChatGPT, open Settings, then MCP servers, and select Restart.

## Antigravity, Terminal

Program `antigravity-cli`, group "On this device", logo `packages/actions/logos/antigravity.svg`.

The app offers its setup on macOS, Linux, Windows: an observed row has a read of an account there.

Read on Terminal: observed on 2026-07-28 in at least one row.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | macOS | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after `agy mcp list` | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | Linux | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after `agy mcp list` | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | Windows | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after `agy mcp list` | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | macOS | not recorded | Terminal | install script | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, an empty file, a file with a comment, a broken file. Every other entry stayed as it was. A linked file stayed a link and got no write | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | Linux | not recorded | Terminal | install script | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, an empty file, a file with a comment, a broken file. Every other entry stayed as it was. A linked file stayed a link and got no write | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | Windows | not recorded | Terminal | install script | localStdio | not recorded | not recorded | a home folder made for the test | vendorWrite, passed, 20 of 20 each: connect, connect again, undo, undo again, an entry of another installation, an entry of another profile, a foreign entry, a missing file, an empty file, a file with a comment, a broken file. Every other entry stayed as it was | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | macOS | not recorded | Terminal | install script | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model, a permission for the tools of OwnMCP | configuration, passed, `client connect` wrote the entry through `agy mcp add`<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | Linux | not recorded | Terminal | install script | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model, a permission for the tools of OwnMCP | configuration, passed, `client connect` wrote the entry through `agy mcp add`<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 1.6.7 | Windows | not recorded | Terminal | install script | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model, a permission for the tools of OwnMCP | configuration, passed, `client connect` wrote the entry through `agy mcp add`<br>firstMethod, 2026-07-28, OwnMCP answers no earlier revision<br>fixtureRead, passed, one read reached the fixture site and named the intended account | none |

The entry is `mcpServers.ownmcp` in JSONC.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `~/.gemini/config/mcp_config.json` | Executable `~/.local/bin/agy` ([install page](https://antigravity.google/download)), checked 2027-01-01 with 1.6.7<br>Executable on the login path `agy`, not checked |
| Linux | `~/.gemini/config/mcp_config.json` | Executable `~/.local/bin/agy` ([install page](https://antigravity.google/download)), checked 2027-01-01 with 1.6.7<br>Executable on the login path `agy`, checked 2027-01-01 with 1.6.7 |
| Windows | `%USERPROFILE%\.gemini\config\mcp_config.json` | Executable `%LOCALAPPDATA%\agy\bin\agy.exe`, checked 2027-01-01 with 1.6.7<br>Executable on the login path `agy.exe`, not checked |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "command": "<ownmcp-stdio>",
      "args": [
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
      "serverUrl": "<address>/installations/<installation>/mcp"
    }
  }
}
```

OwnMCP runs these commands itself. `agy mcp add` overwrites an entry of the same name, so OwnMCP looks at the file first, and shows the entry for the file where it cannot write.

- Add for local stdio: `agy mcp add ownmcp -- <ownmcp-stdio> --client-profile <profile> --installation <installation>`
- Add for HTTP: `agy mcp add ownmcp <address>/installations/<installation>/mcp`
- Remove: `agy mcp remove ownmcp`

After a write: Start a new Antigravity session. Antigravity asks you before it uses a tool.

## Antigravity, Desktop app

Program `antigravity-desktop`, group "On this device", logo `packages/actions/logos/antigravity.svg`.

The app offers one setup for "Antigravity, Terminal" and "Antigravity, Desktop app", because both read the same settings file. No observed row has a read of an account through "Antigravity, Desktop app" yet.

Read on Desktop app: unverified.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 2.43.1 | macOS | not recorded | Desktop app | disk image | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 2.43.1 | Linux | not recorded | Desktop app | DEB | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation<br>firstMethod, 2026-07-28, server/discover from the app before a sign-in to Google | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53113922211) | 2.43.1 | Windows | not recorded | Desktop app | the vendor's installer | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made empty by the installation<br>firstMethod, 2026-07-28, server/discover from the app before a sign-in to Google | none |
| 2027-01-01 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/53114453709) | 2.43.1 | macOS | not recorded | Desktop app | disk image | localStdio | not recorded | not recorded | a file with one server | firstMethod, 2026-07-28, server/discover from the app before a sign-in to Google | none |

The entry is `mcpServers.ownmcp` in JSONC.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `~/.gemini/config/mcp_config.json` | App bundle `/Applications/Antigravity.app`, checked 2027-01-01 with 2.43.1<br>App bundle `~/Applications/Antigravity.app`, not checked |
| Linux | `~/.gemini/config/mcp_config.json` | Executable `/opt/Antigravity/antigravity-app`, checked 2027-01-01 with 2.43.1<br>Executable on the login path `antigravity-app`, checked 2027-01-01 with 2.43.1 |
| Windows | `%USERPROFILE%\.gemini\config\mcp_config.json` | Executable `%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe`, checked 2027-01-01 with 2.43.1 |

Local stdio entry:

```json
{
  "mcpServers": {
    "ownmcp": {
      "command": "<ownmcp-stdio>",
      "args": [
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
      "serverUrl": "<address>/installations/<installation>/mcp"
    }
  }
}
```

The vendor documents no command that adds or removes the entry.

After a write: Quit Antigravity completely, then open it again.

## Grok Build, Terminal

Program `grok-terminal`, group "On this device", logo `packages/actions/logos/grok.svg`.

The app offers no setup, because no observed row has a read of an account.

Read on Terminal: not supported until it updates. An observed row opened on an earlier revision than 2026-07-28.

Evidence from `docs/clients/evidence.json`. A synthetic or vendor-declared row establishes no read. An observation or feature without an entry reads unverified.

| Observed | Class | Build | System | Filesystem | Surface | Channel | Route | Tier | Runtime | Settings | Observations | Features |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51596862476) | 2.0.21 | macOS | not recorded | Terminal | Homebrew | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597852060) | 2.0.21 | macOS | not recorded | Terminal | Homebrew on an Intel Mac | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, missing after the installation and after the first start | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51596862476) | 2.0.25 | macOS | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made by the installation | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51595574072) | 2.0.25 | Linux | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made by the installation | none |
| 2026-12-24 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51597564045) | 2.0.25 | Windows | not recorded | Terminal | install script | not recorded | not recorded | not recorded | not recorded | detection, passed, missing before the installation and after the removal<br>settingsFile, made by the installation | none |
| 2026-12-23 | [observed](https://github.com/stickerdaniel/probes-tmp/actions/runs/51420856817) | 2.0.25 | Linux | not recorded | Terminal | not recorded | localStdio | not recorded | not recorded | the entry of `client connect`, a scripted model | configuration, passed, `grok mcp add` wrote the entry<br>firstMethod, 2025-11-25, initialize<br>list, failed, zero tools on a server that speaks only 2026-07-28 | none |

The entry is `mcp_servers.ownmcp` in TOML.

| System | Personal destination | Installation signals |
| --- | --- | --- |
| macOS | `$GROK_HOME/config.toml`, otherwise `~/.grok/config.toml` | Executable `~/.grok/bin/grok` ([install page](https://docs.grok.com/build/overview)), checked 2026-12-24 with 2.0.25<br>Executable `~/.local/bin/grok` ([install page](https://docs.grok.com/build/overview)), checked 2026-12-24 with 2.0.25<br>Executable `/opt/homebrew/bin/grok` ([install page](https://docs.grok.com/build/overview)), checked 2026-12-24 with 2.0.21<br>Executable `/usr/local/bin/grok` ([install page](https://docs.grok.com/build/overview)), checked 2026-12-24 with 2.0.21<br>Executable on the login path `grok`, checked 2026-12-24 with 2.0.21 |
| Linux | `$GROK_HOME/config.toml`, otherwise `~/.grok/config.toml` | Executable `~/.grok/bin/grok` ([install page](https://docs.grok.com/build/overview)), checked 2026-12-24 with 2.0.25<br>Executable `~/.local/bin/grok` ([install page](https://docs.grok.com/build/overview)), checked 2026-12-24 with 2.0.25<br>Executable on the login path `grok`, not checked |
| Windows | `%GROK_HOME%\config.toml`, otherwise `%USERPROFILE%\.grok\config.toml` | Executable `%USERPROFILE%\.grok\bin\grok.exe`, checked 2026-12-24 with 2.0.25<br>Executable on the login path `grok.exe`, not checked |

Local stdio entry:

```toml
[mcp_servers.ownmcp]
command = "<ownmcp-stdio>"
args = ["--client-profile", "<profile>", "--installation", "<installation>"]
```

HTTP entry:

```toml
[mcp_servers.ownmcp]
url = "<address>/installations/<installation>/mcp"
```

- Add for local stdio: `grok mcp add ownmcp -- <ownmcp-stdio> --client-profile <profile> --installation <installation>`
- Add for HTTP: `grok mcp add --transport http ownmcp <address>/installations/<installation>/mcp`
- Remove: `grok mcp remove ownmcp`

After a write: In grok, open /mcps and press r.

## Other assistant, Custom server address

Program `other`, group "On your phone and the web", logo `packages/actions/logos/assistant.svg`.

Paste this address into an assistant that takes a custom server address, speaks MCP 2026-07-28 over Streamable HTTP and signs in to the relay with OAuth.

Read on Custom server address: unverified.

It has no local setup and no installation check.
