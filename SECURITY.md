# Security

`ownmcp-engine` is a standalone executable of Bun 1.4.5. With the environment variable `BUN_BE_BUN` set to `1`, the executable acts as the Bun command line instead of the engine: `BUN_BE_BUN=1 ownmcp-engine run script.ts` runs that script with every API of Bun. No build option of Bun 1.4.5 switches this off. A process of the same operating-system user can therefore run its own script as the signed engine.
