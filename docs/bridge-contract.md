# The contract of a bridge

A bridge connects OwnMCP to a service that a recipe cannot reach, such as a chat app with its own protocol. The package `@ownmcp.dev/bridge-sdk` has the types of this contract. This page has the rules that a type cannot show, and how the contract fits eleven platforms.

The contract is a draft until the first release with a bridge.

## Parts of a bridge

`defineBridge` takes five parts:

| Part | What it is |
| --- | --- |
| `capabilities` | The content of `capabilities.json`. A misspelled or unknown field is refused. |
| `signIn` | One sign-in, from the first step to the proven identity of the account. |
| `connect` | One open connection of one account, with its events and its operations. It ends with its scope, and each operation under way ends with it. |
| `checkSite` | Only for software that many organisations run themselves: it says whether an address belongs to that software. |
| `state` | Only for a bridge whose `capabilities.json` names migrations: it changes a saved session to a newer format. |

The engine starts one worker for each account. The worker gets a `Host`. A bridge uses nothing else: the session store, one private folder, its read-only files, `fetch` and `webSocket`.

A bridge keeps in its private folder only what it can make again from its session. The folder has no format number, and the engine changes nothing in it.

`connect` also gets the last checkpoint that the engine saved for each scope, and goes on from there. The list is empty for a new account.

`connect` may return before the connection to the provider is open. The bridge then reports `disconnected`, and `ready` once the connection is open.

A bridge confirms no event to its provider before `connect` has returned, because the engine records only from then on what may be lost. A library that confirms an event on receipt, as the one for WhatsApp does, starts its connection only after `connect` has returned, for example when the engine begins to read `events`.

After the end of a connection the bridge calls the provider no more, except for a renewal that is under way. A read or a download under way fails with a `BridgeFailure`.

The names follow `effect/chat` where both mean the same. `Mention`, `ReplyTo`, `Attachment` and `ChatError` are the ones of `effect/chat`, and the package exports them. `BridgeAttachment` is an `Attachment` with a `locator`.

The engine and the worker exchange JSON. Both sides use `Schema.toCodecJson` with the schemas of this package. `PostRequest`, `Download` and `OutgoingFile` are plain types: the bytes of a file go beside the JSON, not in it.

## Kinds of data

A person can turn off an operation for an assistant. The saved data behind it is then closed too, so OwnMCP has to know which kinds of data each operation returns.

- Every read `Operation` has `entities`, a list of kinds such as `course`. It may be empty. A write has none.
- The kinds of the chat operations are fixed: `history` and `fetchMessage` return `message`, and `getThread` returns `thread`. The other five return none.
- Each kind that a bridge delivers needs an operation that returns it. `defineBridge` refuses a file where it is missing:

| Change | Kind |
| --- | --- |
| `MessageCreated`, `MessageEdited`, `ReactionAdded` | `message` |
| `ThreadUpdated` | `thread` |
| `RowObserved` | the one in its `entity` |
| `MessageDeleted`, `ReactionRemoved`, `ThreadCleared`, `ThreadDeleted`, `RowRemoved` | none |
| `PersonUpdated` | none, `person` is internal |

- `person` is internal. No operation, search or event shows a person alone, and a message has its author. `entities` cannot name it.
- `RowObserved` uses a kind of the bridge itself, never `person`, `message` or `thread`.
- A row holds no content of another kind. The text of a message is in the message alone, never in the topic of a thread or in a field of a row.

## Sign-in

- The bridge offers one step at a time with `offer`. A new offer replaces the one before it, and that one ends with `replaced`. Each offer gets its own id from the engine, a renewed code too.
- `Display` has no answer. It ends with `WaitEnded` alone, such as `replaced` by the next offer. The bridge learns from the provider that the person has scanned the code. It then interrupts that offer, so `expiresAt` of the code no longer ends the sign-in.
- `Display` has a code to scan or a text to type. The engine draws the code from `qr`. `text` beside it is a second way for a person who cannot scan.
- `place.destination` is the name of the list of devices alone, such as "Linked devices".
- `place.steps` has the steps on the phone one by one. A bridge leaves it out if there are none. The first step is inside the app of the service, since OwnMCP shows "Open WhatsApp on your phone" itself.
- A step has the same words for every phone in `any`, or its own ones in `android` and `iphone`. A step for one phone alone is refused, since OwnMCP does not know the phone.
- A word is a `name` if it stands on the phone like that, such as "Settings", and a `text` otherwise. OwnMCP shows both as text, never as a link.
- `expiresAt` is the end that the provider gives. A bridge leaves it out if the provider gives none. `cutoff` is the end that the engine sets.
- `Input` asks for something new. `Unlock` asks for the secret of a session that is already there. The bridge stores neither a password nor a PIN.
- `Browser` opens a page and takes the address with the app scheme in `scheme`. That address can come from another attempt or from someone on the network. So `offer` asks for a second argument with this step: a function that reads the address and gives back the key, or `Option.none()` if the address does not belong to this attempt. The bridge puts a random value into the address of the page, and the function looks for it in the answer. `offer` gives back only what the function found. After `Option.none()` or an error in the function, `offer` fails with `Unauthenticated`, and the bridge ends the sign-in.
- `OAuth` returns to `redirect` and answers with `address`. That address can come from someone else too. Until `offer` asks for a function with this step as well, the bridge compares `state` in the returned address with the value of this attempt before it uses anything else. If `state` is missing or has another value, the bridge ends the sign-in with `Unauthenticated`.
- The address of both has a secret: it goes to the bridge alone, never into a log or an answer to an assistant.
- `signIn` in `capabilities.json` names what a step may open: `pages` has origins or `site`, and `schemes` has the schemes of apps. `site` in `schemes`, with `site` in `scheme` of the step, says that the site decides the scheme. A bridge whose site is given may use it, and the address of the step then has to lie under that site. `allowsStep` is the check. The engine asks it for each offer and opens nothing that it refuses. It covers the first address. The page itself can lead on, such as to the sign-in of a school.
- The engine shows the host of the address beside the text of the bridge. For a link to an app it shows the scheme, and it gives the link to the operating system, never to a browser window. It opens the link of a `Display` only when the person presses it, never by itself. It opens the page in the browser window of this account, without the sign-ins of the person's own browser.
- `ProvenIdentity` is what the provider says about the account, never what the person typed. `subject` is the id of the person, `authority` the place where that id is unique. The engine compares both at each new sign-in.

A sign-in stays valid after a restart. `connect` opens the saved session without a step. If a session needs a new sign-in or a PIN, the bridge reports `signed_out` or `locked`, and the engine asks the person.

## Events

- `Batch` has changes in the order in which they arrived. Its source is `live`, `repair` or `history`.
- `checkpoint` names a place from which the provider can repeat everything after it. The engine saves the changes and the checkpoint together. `after` is the checkpoint before it, or null at the start of an epoch.
- A bridge without such a place declares `acknowledged_early` and sends no checkpoint.
- `SyncGap` says that changes can be missing. It has a range only if both ends are known.
- `occurrence` is the provider's id of one event. A bridge leaves it out if the provider has none. Two equal reactions with a removal between them are three events.
- `AliasFound` says that two ids are the same person, thread or message. Both ids stay valid.
- `capabilities` in `ThreadInfo` names the operations that this thread allows. If it is missing, the thread allows every operation that `capabilities.json` names. `findPost` names no thread, so this list does not count for it.
- `isSelf` of an author or a person comes from the direction of the message or from the id of the account, never from a name. It is null if neither is known. A mention always has it, because a mention has an id.
- A `MessageEdited` has the new content. Its `timestamp` is the time of the edit.
- `authorId` in `MessageEdited` and `MessageDeleted` is the author of the message. Without `authorId` the change applies to whoever wrote the message. A bridge whose message ids are unique only per sender has to set it.
- `authorId` in an `expiring`, `view_once` or `withheld` message is its author. A bridge names it if the provider names it, and leaves it out otherwise.
- A `ReactionRemoved` without `emoji` removes every reaction of that person to the message.
- If a platform allows one reaction for each person, the bridge reports `ReactionRemoved` without `emoji` before each new one, in the same batch and with an `occurrence` of its own.
- `ThreadCleared` says that the person emptied a chat, and `ThreadDeleted` that they deleted it. Both hold for the messages up to `lastMessageAt`, or up to `timestamp` if it is missing. A message of exactly that time belongs to them, and a later one stays. A bridge names at least one of the two times, as the provider gives it, and never the time at which the change arrived. If both are missing, the engine deletes nothing and records a gap for the chat: a change that arrives late or twice would otherwise delete messages sent after it. `keepsStarred` says that the person kept the starred messages of an emptied chat. The engine then deletes only what it knows to be without a star, and records a gap if it does not know.
- For both, the engine deletes its copy of these messages: the text, the files and the entries in the search. It keeps a marker without content. The marker holds against history that arrives later too: an old page does not bring the messages back.
- `RowRemoved` takes back a `RowObserved` with the same `entity` and `key`.

### Deletions

A `MessageDeleted` names its thread. A bridge can leave the thread out only if `messageIds` in `capabilities.json` is `account`: then each of its message ids is unique in the whole account.

Telegram shows why. Private chats and basic groups share one count of messages, and each channel has its own. A deletion in a private chat names no chat. The bridge writes the channel into the id of a channel message, such as `channel:9/5`, so that `5` means one message alone.

The engine refuses a deletion without a thread from any other bridge. If it finds two messages with the id, it deletes neither and records a gap.

### Health

The bridge reports a lost connection, because only it knows whether the phone or the provider is away. It reports `disconnected`, tries again by itself, and reports `ready` once the connection is back. After each refused attempt the bridge waits longer, up to a limit that it chooses, and it starts over once the provider has accepted the connection. The engine reports one thing itself: that the worker has ended.

| State | Meaning |
| --- | --- |
| `ready` | The connection is open. |
| `disconnected` | The connection is lost, and the bridge tries again. |
| `locked` | The session is there and needs its PIN or password. |
| `signed_out` | The provider has ended the session. |
| `rate_limited` | The provider asks for a pause, until `until` if it gives a time. |
| `replaced` | Another device has taken the place of this one. |
| `outdated` | The provider asks for a newer version of the library. |
| `incompatible` | The saved session has a format that this version cannot read. |

`symptom` is a short fixed name of the cause, without text of the provider.

## Messages

Every message has its `thread`, in every state. A message that expires, that a person can open once, or that the bridge cannot show has its id, its thread and its time, and no text, preview or file.

Mentions count in UTF-16 units of the text as it arrived. `validMentions` leaves out each range that cuts a character, is empty, is outside the text or overlaps another one. A mention without a place in the text is left out.

## History

- `history` answers with a `Page`, or with `Pending` if the rows come later as events.
- `from` is excluded. It is the place that an earlier page reached, or a message that OwnMCP already has.
- `reached` is the place up to which the bridge looked, also on an empty page.
- `more` says whether another page exists. `coverage` says which range is complete. A last page alone proves no complete range.
- `coverage` can also name a time, from `since` to `until`. Both ends belong to it, and neither comes without the other. A bridge names the two only if its provider delivered every message of that time. A place in a history is opaque, so only a time lets the engine prove that there is no message.
- If older messages remain, `since` is later than the time of the oldest message on the page, because the provider can have another message of that time. If all messages of the page have the same time, the bridge leaves out both times.
- A batch and `HistoryDone` name a history request only if the provider names it too. Messages that a provider sends after a new link have no request.

## Writes

- `post`, `edit`, `delete` and a write of `operations` have the id of the engine, and they never fail with an error. They answer `Submitted`, `Rejected` or `Unknown`.
- `Rejected` needs a proof that nothing was sent. A lost or unreadable answer is `Unknown`. So is an error of the server, such as the status 502, even if its reason says `retry`. The engine refuses a `Rejected` with `PlatformUnavailable`, with `InvalidResponse`, or with `Transport` without `retry: "retry"`.
- A bridge sends once. It turns off the retries of its library.
- `DeleteRequest` has the author of the message as far as OwnMCP knows it, because a provider can ask for it. Both fields are null if OwnMCP does not know it.
- `Submitted` says that the provider took the write. Later facts are events: `PostLinked` names the message, `PostUpdated` has the state for each recipient. With `upTo` the state holds for all earlier messages of the thread too.
- A write ends with its connection. One that has not left answers `Rejected` with `Transport` and `retry: "retry"`, and one that may have left answers `Unknown`.
- A bridge links a message to a write by an id, never by equal text, author or time.
- The message of a write may also arrive as `MessageCreated`, with the id that `PostLinked` names, before or after it. The engine keeps one message per id.

### Look up a post

When the outcome of a post is unknown, the engine can ask the provider whether the message is there, with files or without. `findPost` gets the id of the post.

- `Posted` says that the provider has a message for this id. `null` says that the provider answered and has none.
- A failed or unreadable answer is a `BridgeFailure`, never `null`. So is a time that the bridge cannot read.
- The lookup can come in a later connection than the post. The answer comes from the provider, so a bridge needs no list of the posts that it sent.
- `findPost` reads. It never sends the message again.
- The provider has to know the id of the write, such as in a field for the id of the client. A bridge never looks for an equal text: two posts can have the same one.
- A bridge whose provider can look up only together with the chat leaves `findPost` out of `capabilities.json`, because the engine has the id alone.

## Files

The bytes of a file move as a stream in both directions, so neither side holds a whole file in memory. Only a post has files: an `EditRequest` with `files` is refused.

The files of one message or row have different ids.

### Locator

- `locator` is a text of the bridge at an attachment, with 1 to 2,048 bytes in UTF-8. It holds what the bridge needs to fetch the file later, such as an address and the key that opens the file. A bridge leaves it out if the ids are enough.
- OwnMCP saves the `locator` with the file and gives it back in the `attachment` of a `DownloadRequest`. It shows the text in no tool, search, log, error or recording, and `Attachment` has no field for it.
- No `occurrence`, `id` or `name` holds the `locator` or a part of it.
- A `MessageEdited` with `attachments` keeps the saved `locator` of each file whose id stays and that brings none. A file that is no longer in the list loses it.
- A `Download` with a `locator` replaces the saved one.

### Download

- `download` answers with a `Download` once the provider has answered, and `content` brings the bytes. The request to the provider ends with the scope, also if nobody reads `content`.
- `resume` asks for the rest of a file: OwnMCP has the bytes before `from`, and `version` is the one that came with them.
- `from` of the answer is 0 or the `from` of `resume`. 0 says that these are the bytes from the start, and OwnMCP drops the ones that it had. A bridge answers with 0 if the file has changed, if it does not know the version, or if its library gives whole files alone. None of these is an error.
- An answer with `from` above 0 has the `version` of `resume`. OwnMCP refuses every other one, because the bytes that it had belong to that version.
- `version` is a value of the provider that changes with the bytes, such as an `ETag`. It has at least one character. A bridge leaves it out if the provider has none, and OwnMCP then never sends `resume`.
- `size` and `sha256` describe the whole file, also if the content starts in the middle. `sha256` has 64 small hexadecimal digits. A bridge leaves out what the provider does not state.
- `maxBytes` is the limit for the whole file. `bounded` checks the limit and the size, and it counts from `from`. A size that the provider states with the bytes goes before the one in the `attachment`.
- A download that stops ends with `DownloadStopped`, either `download` itself or `content`. `interrupted` is a body that ends without an error and has fewer or more bytes than its size. `limit` is a file above `maxBytes`. `expired` says that the provider no longer gives this file under its address, such as with the status 404 or 410.
- If the library reads only as many bytes as the size says, as HTTP does with `Content-Length`, the bytes after them never reach the bridge, and the file is whole.
- A connection that breaks is a `BridgeFailure` such as `PlatformUnavailable`, also in the middle of a file.
- OwnMCP publishes no file whose download ended in one of these ways. It may keep the first bytes to go on from there, after a `DownloadStopped` and after a broken connection.
- `Forbidden` is a refusal, by the provider or by the `fetch` of the `Host`.

### Upload

- `files` of a `PostContent` has the name, the type, the size and the SHA-256 of each file, and its bytes as `content`.
- If `fileWithoutText` stands in `limits`, a post has a text or a file. The bridge answers `Rejected` with `InvalidRequest` to a post with both, before it reads a byte of the file. It never makes two messages of one post.
- A bridge can read `content` again from the start, for a provider whose upload has to be repeated before anything is published. The engine checks each reading. A reading fails with `FileStopped` if the file is no longer the stated one, or if the person has ended the upload.
- A bridge sends the message only after a reading of each file that ended without `FileStopped`. The check comes with the end of the reading, so a bridge waits for it after the last byte too.
- After a `FileStopped` before the message, the bridge answers `Rejected` with `Transport` and `retry: "retry"`. Once the message may have left, a lost answer is `Unknown`, as for every write.
- The engine never sends a post again under the same id. When the outcome of a post is unknown, the engine may ask `findPost` for its id, on this connection or a later one. If the bridge does not declare `findPost`, the outcome stays unknown.
- Posts can overlap in one connection: a second one can start while the files of the first one still move. Each has its own id, its own files and its own outcome.
- A bridge guards against a second message too. If a post with files comes again under the same id within one connection, the bridge answers with the outcome that it knows and sends nothing. A `Rejected` proves that nothing was sent, so after it the bridge can answer the same or send. A bridge does not save these ids.

## Session store

- `transact` reads the named keys and calls `merge` with them. `merge` returns the changes at once, without waiting for anything. The engine can call it again if another write came first.
- A change to a key that is not in `reads` fails with `KeyUnread`.
- A worker that is no longer the current one gets `WriterRetired`.
- The engine opens the store before it calls `connect`, so a locked key store starts no connection.

Only the person deletes the data of an account. `remove` reaches the keys of the session, and no operation of this contract reaches the data that OwnMCP keeps. If an event says that the person deleted a message or a chat on the platform, OwnMCP follows it.

### Renew a token

- A bridge that renews a token saves a mark before the request, and the new token together with the removed mark after it. If it finds a mark at its start, it checks the saved session first and does not repeat the renewal. In a running connection it asks for no renewal either while the mark is there. If the provider accepts that session, the bridge removes the mark, and a later renewal is a new one. If the provider refuses it, the bridge reports `signed_out`. If the provider gives no answer or a server error, the mark stays, and the bridge checks again later without a renewal.
- All calls with an old token share one renewal. Once the request has left, neither the end of the connection nor the interruption of a call ends it.
- After the mark is saved, the bridge looks once more whether the end of the connection has begun. If it has, the bridge removes the mark and sends no request.
- The request has a limit of 30 seconds. Once the connection ends, the bridge waits at most 3 seconds more for the answer. An answer that has arrived in this time is saved, also if the save ends later. The engine ends the worker 5 seconds after the end began. A save that still runs then is lost, and the mark stays. Without an answer the mark stays too.
- The engine ends a connection in one of two ways. When it stops, pauses or updates, the bridge can still save until the connection has ended. When the person disconnects the account, the store refuses every save from then on, and a renewal under way is lost.
- A renewal whose request reaches the provider only after a restart can end the old token after the bridge has removed the mark. The next call then asks for a second renewal with that token. If the provider refuses it, the bridge reports `signed_out` and renews nothing more.
- The bridge can send a refused read once more with the new token. It sends a refused write once more only if its provider checks the token before it takes the write, or drops a repeated id. If the provider only drops a repeated id, a 401 proves nothing: the answer is `Unknown`, unless the second send is accepted. A provider that does neither gets no second send, and the answer is `Unknown` too. This holds for `post`, `edit`, `delete` and each write of `operations`.
- A write follows no redirect: the bridge sends it with `redirect: "manual"`, and an answer with a status from 300 to 399 is `Unknown`. The provider may have taken the write before it redirects, and a 401 from the next address says nothing about that.
- If the provider refuses the saved session and no renewal can follow, the bridge reports `signed_out`. This holds for every call of a running connection: a read, a write, a part of an upload and a lookup.

## Network

The engine decides what `fetch` and `webSocket` of the `Host` may reach. These rules hold for the two functions. A library in the worker can still open a connection by itself, see "What this version cannot do".

`requests` in `capabilities.json` names the places, and `allowsRequest` is the check:

- An origin is one server, such as `https://example.com`.
- `https://*.cdn.example.com` is every server under that name, for hosts that a server names later. It is not the name itself, not `evilcdn.example.com`, and no other port. An IP address or a single name such as `localhost` has no servers under it.
- `site` is the address that the person confirmed for the account, and what is under its path, such as `https://example.com/moodle`. An address that climbs out of that path is refused, also if `..` is written as `%2e%2e`, `..%2f`, `..;` or `..%3f`. So is one with a control character, or one that is still encoded after three rounds.
- `fetch` takes only `https`, and `webSocket` takes only `wss`, which `allowsRequest` gets with the method `GET`. The one exception is a `site` with `http` in the home network or on this device, see the duties below.
- An address with a name or a password in it is refused.

`fetch` and `webSocket` reject a refused address with `RequestRefused`. The error has the origin alone, because the rest of an address can have a secret. After a redirect it does not prove that nothing was sent: a write then ends with `Unknown`.

`NotConnected` always means that nothing was sent: the name is unknown, the lookup got no answer, or no address opened. Its `code` says which, such as `ENOTFOUND`. A write may then end with `Rejected` and `Transport`. Every other failure of `fetch` leaves that open, and the write ends with `Unknown`: a failure after a redirect, and a name with one address alone that refuses the connection.

A bridge asks for these classes with `Schema.is(RequestRefused)`. A bridge from a folder has a copy of the package of its own, and `instanceof` is `false` there.

`webSocket` answers with a promise, because the engine looks the name up first. A bridge adds its listeners right after the `await`, else it can miss the first message. If its `signal` ends before that, the promise rejects and no socket opens. Later the `signal` changes nothing, and the bridge closes the socket itself.

What the engine has to do, because the package cannot:

- It asks `allowsRequest` for the first address, for each redirect that it follows and for each WebSocket. A refused address gets no request, no key and no cookie. It sends the address as `new URL` writes it, the same text that passed the check.
- It follows a redirect only within the same origin, at most 20 for one request, and asks with the method of the next request: `GET` after a 303 that answers a `POST`. The bridge gets a redirect to another origin as the answer, with its status and `Location`. With `redirect: "manual"` it gets every redirect that way. It can then send a new request with headers of its own. With `redirect: "error"` it rejects every redirect.
- A WebSocket follows no redirect, and an address with a fragment (`#`) is refused.
- It builds the request itself from the method, the headers, the body, the signal and `redirect`. Every other option, such as `proxy`, `unix` or `tls`, has no effect. The same holds for a variable that a library sets in the worker, such as `HTTPS_PROXY` or `NODE_TLS_REJECT_UNAUTHORIZED`: `fetch` and `webSocket` check every certificate and use no proxy.
- It sets `Host` from the address, and the length and the framing of the body from the body itself. It drops what the bridge sends for them: `Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Upgrade`, `Expect`, `TE`, `Trailer` and every `Sec-WebSocket-` header. A body that looks like a second request stays a body.
- It sends a write once. A call with `POST`, `PUT`, `PATCH` or `DELETE` is one request on the wire and has a connection of its own. A `GET` can arrive twice if the server drops a used connection before the answer, so a bridge writes with another method.
- It replaces the globals of the worker before it loads the bridge. The global `fetch` goes through the same check as `fetch` of the `Host`. The globals `WebSocket` and `EventSource` throw `RequestRefused`. This helps a library that takes them as its default, and it stops no library that opens a connection in another way.
- It adds no cookie of its own.
- It sends a body that is a stream piece by piece, and the bridge can read the answer before the body ends.
- It checks the capabilities of every bridge before the bridge starts, in the form that `defineBridge` returns. So a bridge goes through `defineBridge`, which also turns the numbers of a `capabilities.json` into that form and checks `checkSite` and `state`.
- **One name, one owner.** It refuses a file with a shared name before the bridge starts: a public suffix such as `com` or `co.uk`, and a name where many people have servers, such as `amazonaws.com`, `cloudfront.net` or `github.io`. A name is shared if the Public Suffix List with its private part has it, by a wildcard too, or has any suffix below it. The list in a release is at most 30 days old when the release is built.
- It shows the person every name before the first request, such as "all servers of cdn.example.com", never only the first host. The same holds for `pages` and `schemes` of `signIn` before the first step.
- An address in the home network or on this device is refused, unless the person confirms exactly that address. This holds for every address that the registries of IANA do not mark as globally reachable, in IPv4, in IPv6 and for IPv4 inside of IPv6. The engine looks the name up once, checks the address, and connects to that same address. The confirmation covers the origin: the scheme, the name and the port. `wss` counts as `https` there, and `ws` as `http`. The name may then lead to any address in the home network or on this device.
- It looks the name up again for each request, each redirect and each WebSocket. If a name has several addresses, the engine opens a connection to the next one after 250 ms, or at once after a refusal, and sends the request once, to the first that opens. The lookup and this choice take 10 seconds at most.
- The `url` of an answer, of its `clone()` and of a WebSocket has the name, never the address behind it. An error of a request, of a reader such as `text()` or of a WebSocket has the `code` alone. An error of the stream `body` can have the address, so a bridge passes no such error on.
- If a declared name has no public address at all, the account shows the symptom `local_address` until it is ready. A failed sign-in and a failed `checkSite` have it too. A site with `http` whose name has a public address is refused without this symptom. No text has the address.
- It accepts a `site` with `http` only if the address that it looked up is not globally reachable. Then `fetch` and the sign-in page may use `http`, and before the password the person reads that others in the same network can read it. A public address with `http` is refused, with the hint to try `https`.
- `checkSite` runs before an account exists. It reaches only the address that the person entered, and it has no session store. It answers with the address that the software gives for itself. If the two differ, the person confirms the new one. It answers `Moved` if the server sends it to an address outside of the one that the person entered, on another origin or under another path. It finds out with `redirect: "manual"`. The person confirms that address, and `checkSite` runs again with it.

## State format

`state` in `capabilities.json` names the formats that a bridge reads, the one that it writes, and its migrations. The engine checks the saved format before the worker starts. A format that `reads` does not name is an `UndeclaredFormat`, also if a path begins at it. `UndeclaredFormat` changes nothing and asks the provider nothing.

- Every format that a bridge reads has a path of migrations to the one that it writes. An empty path says that the saved format is already the written one.
- `migrate` of the part `state` runs one step. It gets every key of the session with its bytes, and returns every key that the session has after the step, also the ones that it leaves unchanged, such as the mark of a renewal. It throws if it cannot read what it gets.
- `opens` says whether the bridge can read the keys in the written format. The engine asks it after the last step. It cannot see that a step lost a key such as the mark of a renewal, so a developer tests each migration with a saved session of the old format.
- Both are plain functions. They wait for nothing and reach neither the store nor the provider.
- The engine saves the new keys and the new number together, and only if `opens` agrees. Until then the old ones stay as they were. If a step throws or `opens` refuses the result, the account is `incompatible`.

## What this version cannot do

- **No proof on every system that a worker reaches only its places.** A library can open a connection without `fetch` and `webSocket`. The engine starts the worker in the sandbox of the system where one is proven. Elsewhere the app says that the bridge runs with the rights of the person's own programs.
- **Some shared names are in no list.** The Public Suffix List misses names such as `storage.googleapis.com`. A maintainer reads every name with `*` before a bridge gets into a release, and the person still sees it before the first request.
- **No proxy of the system.** In a network that reaches the internet through a proxy alone, an account stays `disconnected`.
- **Some addresses belong to someone else than they seem.** The check of an address misses a device at home that has a public IPv6 address, an IPv4 address inside an IPv6 prefix that a network operator chose, and a router or a VPN that sends a public address somewhere else. An exact origin can have many owners too, such as a store that names its owner in the path.
- **A lookup tells the name.** The name server of the network learns each name that a bridge asks for.
- **No file from a store that nobody named.** A school can send the person on to a store of another company for a file. A bridge gets that redirect as the answer, and reaches the store only if its origin is in `requests`.
- **One format of a saved checkpoint.** `capabilities.json` counts the versions of the session, not the ones of a checkpoint. A bridge that cannot read a saved checkpoint starts a new `epoch` and reports a `SyncGap`.
- **No raw connection and no other program.** A bridge speaks HTTP and WebSocket. E-mail over IMAP, Signal with its own program and iMessage with its local files need one more port. It comes with the first of them.
- **No passkey.** WhatsApp can ask for a passkey while it links a device. No step has it yet: the sign-in fails with `Unauthenticated` and the detail `passkey`.
- **No picture to solve.** The first three bridges show none outside of a page in the browser.

## Limits of `effect/chat`

`effect` marks its chat modules as unstable. A new version of `effect` can change a name that this package takes from it. The recorded API report of the package or one of its tests then fails, and nothing changes unnoticed.

## How the platforms fit

Read from the published code and documents of each platform between 24 November and 31 December 2026. A row is proven once a case in `fixtures/conformance/` has it. The cases of Moodle come with its own bridge, and every other platform has its cases there.

| Platform | What differs from a plain chat | Where the contract has it |
| --- | --- | --- |
| LinkedIn | It runs in the browser of the person, as a recipe. It has pages and no live events. | `Descriptor` and `Limits`, no bridge |
| WhatsApp | A code is replaced several times before it is scanned. Older messages arrive in pushed parts. A person has a phone id and a hidden id. The library confirms a message before OwnMCP has saved it. The server names the hosts for files. | `Display`, `Pending`, `HistoryDone`, `AliasFound`, `acknowledged_early`, a family of hosts in `requests`, `headers` of `webSocket`, `ThreadCleared`, `ThreadDeleted` |
| LINE | After the code, the person types a PIN on the phone. A second desktop session can end this one. The access token changes. A new device has no key for some old messages. A receipt holds for all earlier messages. | two `Display` steps, `signed_out`, `transact`, `withheld`, `upTo`, `fileWithoutText` in `Limits` |
| Telegram | A code can be followed by a password. A deletion in a private chat names the message and no chat. A long absence needs a repair, or leaves a gap. | `Display`, `Input`, `messageIds`, `repair`, `SyncGap` |
| Discord | A server has channels, and a channel has threads. A person can use a channel for reading only. The server names the address for a new connection. | `ThreadParent`, `capabilities` in `ThreadInfo`, a family of hosts in `requests` |
| X | An encrypted chat needs a PIN on this device. Its keys come back only with that PIN. | `Unlock`, `locked`, `withheld` |
| Signal | It is a program of its own. A message is known by its author and its time. Each recipient has a state. The history starts with the link, unless the person brings the chats along. | `process`, `MessageId`, `PostUpdated`, `Coverage` |
| iMessage | It exists on macOS alone. One message can arrive in several envelopes. A receipt belongs to one address of the person. | `Route` with `darwin-arm64`, `OccurrenceId`, `recipient` |
| E-mail | A server can renumber a mailbox. It can take a mail for one recipient and refuse another. An accepted mail is not a delivered one. | `epoch` in `Checkpoint`, `PostUpdated`, `Submitted` |
| Threema | The person compares symbols on both devices. Ids have 64 bits. The history starts with the link. | `Display` with `text`, ids as text, `Coverage` |
| Moodle | It has courses, assignments and grades, and no chat. Each school runs its own. | see below |

### What Moodle needs

| Name | The call of Moodle that needs it |
| --- | --- |
| `Operation` | `core_course_get_contents`, `mod_assign_get_assignments` and `gradereport_user_get_grade_items` have their own input, output and kinds of data. |
| `RowObserved` | `core_enrol_get_users_courses` returns the courses that a person searches later. |
| `attachments` of `RowObserved` | `core_course_get_contents` names the files of a course, and no message has them. |
| `site` with the value `given` | Every call goes to `/webservice/rest/server.php` under the address of the person's own school. |
| `checkSite` | `tool_mobile_get_public_config` answers without a sign-in and has the name and the address of the school. |
| `scheme` of `Browser` | `admin/tool/mobile/launch.php` returns the key to an app scheme, after the sign-in of the school. |

### The chat with oneself

An assistant can get access to the chat of a person with themself and to no other one. A bridge says in `messaging` how it recognises that chat, for each route. Null means that it cannot, and then this choice is not offered.

| Platform | The chat | `self` |
| --- | --- | --- |
| WhatsApp | the chat with the own number, under the phone id or the hidden id | `account_id` |
| Telegram | Saved Messages, the chat with the own id | `account_id` |
| Signal | Note to Self, the chat with the own account | `account_id` |
| LINE, X, iMessage, Threema | not shown yet | null |
| LinkedIn, Discord, e-mail | none | null |
