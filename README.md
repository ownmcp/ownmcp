# OwnMCP

OwnMCP is a desktop app that gives AI agents access to your own accounts on your own device, through a local MCP server. This repository holds its workspace. `LICENSE.md` lists the licence of each directory.

## Develop

Install [Bun](https://bun.sh) 1.4.5, then run:

```sh
bun install
bun run check
```

`bun run check` runs the lint, the type check, the boundary check and the unit tests.

## Engine

`bun run build:engine` writes the executable `apps/engine/dist/ownmcp-engine`. It has the modes `daemon`, `stdio` and `doctor`. `bun run e2e:skeleton`, `bun run e2e:front` and `bun run e2e:local-boundary` build a fresh executable and run their rows against it.
