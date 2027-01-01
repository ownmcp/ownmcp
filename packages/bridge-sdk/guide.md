# Write a bridge

This package has the types that a bridge and OwnMCP share. The rules behind them are in `docs/bridge-contract.md`.

1. **Write `capabilities.json` first.** Name only what your bridge does today. OwnMCP refuses an operation that the file does not name, without asking your bridge.
   Each read operation names in `entities` the kinds of data that it returns, such as `course`. The list may be empty. A person can turn off an operation for an assistant, and OwnMCP then closes the saved data of its kinds too. So each kind that your bridge delivers needs an operation that returns it. The kind `person` is internal: no operation names it.
2. **Write `signIn`.** Offer the steps with `signIn.offer`, and return what the provider says about the account. Name each page and each app that a step opens under `signIn` in the file.
3. **Write `connect`.** Return `events` and one function for each operation in the file. Put each open socket and timer into the scope, so that it closes with the account. Start from the checkpoints in `saved`.
   `connect` may return before the connection to the provider is open. Report `disconnected` then, and `ready` once it is open. Confirm no event to the provider before `connect` has returned. If your library confirms on receipt, connect it only when OwnMCP begins to read `events`, as `fixtures/chat/bridge.ts` does.
   Give `ThreadCleared` and `ThreadDeleted` the time of the last message in `lastMessageAt`, or the time of the change in `timestamp`. Take both from the provider, never from the clock of the device. Without a time OwnMCP deletes nothing.
   A row holds no content of another kind. Leave the text of a message out of a thread and out of your own rows.
4. **Keep the session in `host.store`.** Name every key that a change depends on in `reads`. Keep in `host.directory` only what you can make again from the session.
   If your provider renews tokens, run the renewal in a fiber of its own that all calls join, and let a finalizer of the connection wait at most 3 seconds for its answer. `fixtures/chat/bridge.ts` is the example.
   If a newer version of your bridge changes what it saves, raise `writes`, name the step in `migrations`, and pass `state` with `migrate` and `opens`.
5. **Send once.** Turn off the retries of your library for writes, and answer `Unknown` if you lose the answer.
   Send each write with `redirect: "manual"` and answer `Unknown` to a redirect. After a 401, send the write once more only if your provider checks the token before it takes the write, or drops a repeated id. If it only drops a repeated id, a 401 proves nothing: answer `Unknown`, unless the second send is accepted.
   Before you answer `Submitted`, report `PostLinked` or its `MessageCreated` after a post, and `MessageEdited` or `MessageDeleted` after an edit or a deletion that your provider does not report back. Give `PostLinked` the time, author and `contentState` of the provider. Without a time from the provider, report a `live` `SyncGap` for the chat, and never take the clock of the device.
   Name `findPost` if your provider can say which message belongs to the id of a write. Leave it out if the provider needs the chat too, and never look for an equal text.
6. **Move files as streams.** `download` answers with `from: 0` whenever it gives the bytes from the start, also if `resume` asks for the rest. Give a `version` only if the provider has one that changes with the bytes. Pass `from` and `size` to `bounded`. Answer with `from` above 0 only together with the `version` of `resume`.
   For an upload, read `content` of each file to its end before you send the message. Posts can overlap, so name each upload after the id of its post. Name in `limits` how many files a message can have. If a message of your platform has a text or a file, name `fileWithoutText` there too, and refuse a post with both.
7. **Pass it to `defineBridge`,** which reads the file and refuses a wrong one.
8. **Run the shared cases against it.** Do this in a checkout of [`ownmcp/ownmcp`](https://github.com/ownmcp/ownmcp), because this package has neither the command nor `fixtures/chat/`:

   ```sh
   bun run test:bridge-conformance --bridge <file>
   ```

   A relative `<file>` counts from the root of the checkout. It has a `Candidate` as its default export, whose type is in `fixtures/chat/case.ts`:
   - `bridge` is what `defineBridge` returned.
   - `behind` says what stands behind your bridge in this check. `"scripted library"` means that your `stage` plays the events of the library itself. `"local server"` means that the real library talks to a server on your computer that your `stage` starts. The report repeats it in its last line. Without it no case runs.
   - `platforms` names the platforms whose cases it has to pass, such as `["Signal"]`.
   - `stage` starts an invented service for one case. It plays what the case says that the service does, and it counts what reaches it. `fixtures/chat/candidate.ts` and `fixtures/chat/service.ts` are the example.
   - `without` names what the platform does not have, such as `["mentions"]`. The report lists each case and each probe that this leaves out, and you answer for this list. If your platform finds a mention in the text itself, such as `@` and a number, name `"marked ranges"` in place of `"mentions"`. A bridge fails if its `capabilities.json` names `history` or `edit` and `without` names both forms of it, or if it has a rule in `deliveries` and `without` names `"connection"`.

   The cases in `fixtures/conformance/every-platform.json` hold for every bridge. They run with the ids of the first platform that you name. Each case runs on every route that `messaging` names. After a write the check waits 3 seconds for a second send. An event of the write that comes more than 6 seconds after the answer can count as missing. If your `stage` stamps edits and deletions with its own clock, name `edits without a time` in `without`, and the check takes every time. Otherwise `stage` must name fixed times: the check refuses the time of now.
   Your bridge may send some events that a case does not name: an empty batch after the last step, the list of its chats and people as a `repair` that agrees with the case, the message of its own write, and the states in `allows` of the case.
   After each accepted write the check demands an event: after a post with an id and a time `PostLinked` or its `MessageCreated`, after an edit `MessageEdited`, after a deletion `MessageDeleted`. A post needs the id, chat, time, author, state and `expiresAt` of the service, or ids joined by `AliasFound`. An edit or a deletion needs its chat, and the author of the message if it names one. A `SyncGap` counts for a post without a time alone. If the service does not take a write, the check allows none of these events. `refused`, `paused` and `unavailable` in `NextWrite` say that the service takes nothing, so your `stage` keeps no message then.
   The check compares each field of these events with the write, also text, mentions and files. A field that the service did not name is wrong. An `occurrence` belongs to one event alone.
   Lines that begin with `not judged:` name the fields that the check leaves out, so check these yourself.
   The check does not see whether `PostLinked` leaves before `Submitted`, so check this yourself.
   After `NextWrite` with `id` and without `at` the service names the message and no time, in its answer and in a lookup. If your `stage` sends the message later, give it a time before the run. With `hides` the message goes away by itself, at `until` if given. `without` can name `"expiring posts"`, `"posts without a time"`, and for the answer to an edit `"edit times"` and `"edits without a time"`.
   The check also sends two posts at once, two edits at once, and a post and an edit with a mention. `NextWrite` holds for the first of the two posts to reach your `stage`.
   The check also runs each case with the invented bridge of `fixtures/chat/bridge.ts` against your `stage`. If the invented bridge passes, the case fails for you too, because your `stage` then speaks the invented protocol and the case proves nothing about your platform. A line that begins with `control:` says where the invented bridge ended: at a check of the case, by the time limit, by an error, or before its first step. A control that ended before its first step proves nothing either way, so look at such a case yourself. The control finds a copy that you did not notice, and somebody can still hide one on purpose.
   The run fails if `requests` in your `capabilities.json` names an address under `invented.example`, or if the installed version of your library is not the one that `library` names.
   The last line counts the cases that pass, that have an observation of the real platform as current evidence (`recorded`), that your bridge does not declare, and whose control ended before its first step. A case that is not declared leaves the exit code at 0.
   The check ends each case and each probe at a time limit. It cannot end a bridge that blocks the process itself, such as with `while (true) {}`. Only the time limit of your CI job ends that run.
   If your file names `download`, or `post` with more than 0 in `filesPerMessage`, the check also moves files of 250 to 400 bytes. Your `stage` then has to do this:
   - After `FileHeld` the service holds that `content` under that `version`. A second `FileHeld` with the same id replaces it. With `sends` the service states the size of `content` and sends that many bytes. With `unstated` it sends all bytes and states no size, also not as `Content-Length`. With `stalls` it sends the first half of `content` and keeps the answer open.
     If your bridge takes the size from `Content-Length`, a server library corrects or refuses a wrong one. Write such an answer to the socket yourself: the head with the size of `content`, then the bytes of `sends`, and then close the connection.
   - `open()` counts the open connections and the answers that are not at their end, so also such a download.
   - `count("open downloads")` counts the answers with a file that are not at their end, and nothing else. A long poll does not count here. If it stays at 0 after `FileHeld` with `stalls`, the check fails. Name `"open downloads"` in `without` if your platform cannot keep a download open.
   - `count("requests for a range")` counts the requests that ask for a part of a file.
   - `lastWrite` has the `files` of the message as the service holds them, with their size and SHA-256. If the platform keeps no type of a file, name `"file types"` in `without`: the check then leaves out the type and compares the rest.

   The check sends a message while no connection is open, and it connects while the provider is away. Your `stage` then has to do this:
   - After `MessageSent` without a connection the service keeps the message for the next one, and `play` returns once the bridge has taken it.
   - `count("confirmations")` counts what the bridge has confirmed to the service. If it stays at 0, the check fails. Name `"confirmations"` in `without` if your platform takes no confirmation.

   The check sees a confirmation that leaves while `connect` still runs, such as in a bridge that waits in `connect` for its provider. A bridge that opens its connection in a fiber of its own can confirm too early in rare cases, and the check does not see that. Check yourself that nothing connects before OwnMCP reads `events`.

   If your file names `findPost`, the service has to keep the id of the write beside each message, also after `NextWrite` with `lost` and for a later connection. After `NextLookup` the next lookup ends as `ends` says: `lost` is an answer that nobody can read, `unavailable` is the status 502, and `cut` is a cut connection.

   If your platform renews tokens, the check also ends the session. Your `stage` then has to do this after `TokenEnds`:
   - `given` answers the renewal with the token in `next`. `late` changes the token as well and holds its answer until `RenewalAnswered`. `play` returns once the bridge has asked for the renewal, so before the answer. The check then ends the connection, and only after that it plays `RenewalAnswered`.
   - `kept` changes the token too, and the answer gets lost. From then on the service refuses each call with the old token.
   - `lost` and `held` leave the old token valid. `lost` is an answer that nobody can read, and `held` is none at all.
   - `unsaid` tells the bridge nothing. The service refuses every call with the old token from then on, only the renewal still takes it, and `play` returns at once.

   The check then runs these calls with the refused session, if your file names them, and your bridge has to report `signed_out`: `history`, `fetchMessage`, `getThread`, `download`, `findPost`, `post` with and without a file, `edit` and `delete`. It does not run the ones under `operations`, so check these yourself. A bridge whose calls need no token of their own passes.
   With `unsaid` the check also asks two calls at once, and it interrupts the only call during a renewal. If the bridge asks for no renewal, the report has a `not declared` line.

   The check also ends the connection during an upload, a write and a download, and it calls the functions of the connection again after the end. The end may take 10 seconds in this check, and from its beginning the bridge sends no new request. The engine is stricter: it ends the worker 5 seconds after the end began. A save that still runs then is lost, and the mark stays. The check allows more time than the engine because some machines are slow. After `NextWrite` with `held` the service takes the write and gives no answer.

   A bridge for whole files alone passes, and so does one without a version or without files. The report has a line for each probe that this leaves out.
   For `since` and `until` in the `coverage` of a page, the check looks for a message of that time that did not arrive. It does not compare `from` and `to`, and it does not see the `coverage` of `HistoryDone`, so check these yourself.
   Before a renewal the check sees that the store changed, and not what changed. Check yourself that this is the mark.
   The check reads only the newest message at the service. If a second post overtakes a wrong message before either post has an answer, the check does not see it.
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
| `@ownmcp.dev/bridge-sdk/media` | files in both directions, and `bounded`, which stops a download at its limit |
| `@ownmcp.dev/bridge-sdk/message` | a message in its four states, and `validMentions` |
| `@ownmcp.dev/bridge-sdk/post` | the writes and what became of them |
| `@ownmcp.dev/bridge-sdk/session-store` | the saved session |
| `@ownmcp.dev/bridge-sdk/state-format` | the versions of the saved session, its changes, and `migrationPath` |
