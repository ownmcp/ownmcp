# Write a bridge

This package has the types that a bridge and OwnMCP share. The rules behind them are in `docs/bridge-contract.md`.

1. **Write `capabilities.json` first.** Name only what your bridge does today. OwnMCP refuses an operation that the file does not name, without asking your bridge.
   Each read operation names in `entities` the kinds of data that it returns, such as `course`. The list may be empty. A person can turn off an operation for an assistant, and OwnMCP then closes the saved data of its kinds too. So each kind that your bridge delivers needs an operation that returns it. The kind `person` is internal: no operation names it.
2. **Write `signIn`.** Offer the steps with `signIn.offer`, and return what the provider says about the account. Name each page and each app that a step opens under `signIn` in the file.
3. **Write `connect`.** Return `events` and one function for each operation in the file. Put each open socket and timer into the scope, so that it closes with the account. Start from the checkpoints in `saved`.
   A row holds no content of another kind. Leave the text of a message out of a thread and out of your own rows.
4. **Keep the session in `host.store`.** Name every key that a change depends on in `reads`.
5. **Send once.** Turn off the retries of your library for writes, and answer `Unknown` if you lose the answer.
6. **Pass it to `defineBridge`,** which reads the file and refuses a wrong one.
7. **Run the shared cases against it.** Do this in a checkout of [`ownmcp/ownmcp`](https://github.com/ownmcp/ownmcp), because this package has neither the command nor `fixtures/chat/`:

   ```sh
   bun run test:bridge-conformance --bridge <file>
   ```

   A relative `<file>` counts from the root of the checkout. It has a `Candidate` as its default export, whose type is in `fixtures/chat/case.ts`:
   - `bridge` is what `defineBridge` returned.
   - `platforms` names the platforms whose cases it has to pass, such as `["Signal"]`.
   - `stage` starts an invented service for one case. It plays what the case says that the service does, and it counts what reaches it. `fixtures/chat/candidate.ts` and `fixtures/chat/service.ts` are the example.
   - `without` names what the platform does not have, such as `["mentions"]`. The report lists each case and each probe that this leaves out, and you answer for this list. A bridge fails if its `capabilities.json` names `history` and `without` names both forms of it, or if it has a rule in `deliveries` and `without` names `"connection"`.

   The cases in `fixtures/conformance/every-platform.json` hold for every bridge. They run with the ids of the first platform that you name. Each case runs on every route that `messaging` names. After a write the check waits 3 seconds for a second send.
   The check ends each case and each probe at a time limit. It cannot end a bridge that blocks the process itself, such as with `while (true) {}`. Only the time limit of your CI job ends that run.
   The check does not compare the range in `coverage`, so check it yourself.
   Before a renewal the check sees that the store changed, and not what changed. Check yourself that this is the mark.
   A passed check shows that the named cases are right. It does not prove a bridge free of faults.
   [`fixtures/chat/capabilities.json`](https://github.com/ownmcp/ownmcp/blob/main/fixtures/chat/capabilities.json) is a whole file as an example, with every required field.

| Import | What it has |
| --- | --- |
| `@ownmcp.dev/bridge-sdk` | `Bridge`, `Host`, `Network`, `SiteAnswer`, `RequestRefused`, `defineBridge`, `ChatError` |
| `@ownmcp.dev/bridge-sdk/attempt` | the steps of a sign-in, and `allowsStep` |
| `@ownmcp.dev/bridge-sdk/capabilities` | the format of `capabilities.json`, and `allowsRequest` |
| `@ownmcp.dev/bridge-sdk/connect` | the connection, its events and changes |
| `@ownmcp.dev/bridge-sdk/history` | the requests and pages of older messages |
| `@ownmcp.dev/bridge-sdk/identity` | the ids and addresses |
| `@ownmcp.dev/bridge-sdk/media` | files and `bounded`, which stops a download at its limit |
| `@ownmcp.dev/bridge-sdk/message` | a message in its four states, and `validMentions` |
| `@ownmcp.dev/bridge-sdk/post` | the writes and what became of them |
| `@ownmcp.dev/bridge-sdk/session-store` | the saved session |
| `@ownmcp.dev/bridge-sdk/state-format` | the versions of the saved session, and `migrationPath` |
