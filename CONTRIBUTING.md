# Contributing

When you submit a contribution to this repository, you agree that OwnMCP may use, modify, copy and redistribute your contribution under terms of OwnMCP's choice.

## Tests

Run the unit tests with `bun run test` from the repository root. The command gives each test a default of 60,000 ms. A test or a file can set its own timeout, and an explicit `--timeout` after the command takes precedence over the default. From a subdirectory, run `bun run --cwd <absolute-repository-root> test telemetry` to run the tests whose path contains `telemetry`. A direct `bun test` gets Bun's default of 5,000 ms.
