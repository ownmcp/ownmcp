# The contract of a bridge

A bridge connects OwnMCP to a service that a recipe cannot reach, such as a chat app with its own protocol. The package `@ownmcp/bridge-sdk` has the types of this contract. This page has the rules that a type cannot show, and how the contract fits eleven platforms.

The contract is a draft until the first release with a bridge.

## Parts of a bridge

`defineBridge` takes four parts:

| Part | What it is |
| --- | --- |
| `capabilities` | The content of `capabilities.json`. A misspelled or unknown field is refused. |
| `signIn` | One sign-in, from the first step to the proven identity of the account. |
| `connect` | One open connection of one account, with its events and its operations. It ends with its scope. |
| `checkSite` | Only for software that many organisations run themselves: it says whether an address belongs to that software. |

The engine starts one worker for each account. The worker gets a `Host`. A bridge uses nothing else: the session store, one private folder, its read-only files, `fetch` and `webSocket`.

The names follow `effect/chat` where both mean the same. `Mention`, `ReplyTo`, `Attachment`, `File` and `ChatError` are the ones of `effect/chat`, and the package exports them.

The engine and the worker exchange JSON. Both sides use `Schema.toCodecJson` with the schemas of this package.

## Sign-in

- The bridge offers one step at a time with `offer`. A new offer replaces the one before it, and that one ends with `replaced`. Each offer gets its own id from the engine, a renewed code too.
- `Display` has a code to scan or a text to type. The engine draws the code from `qr`. `text` beside it is a second way for a person who cannot scan.
- `expiresAt` is the end that the provider gives. A bridge leaves it out if the provider gives none. `cutoff` is the end that the engine sets.
- `Input` asks for something new. `Unlock` asks for the secret of a session that is already there. The bridge stores neither a password nor a PIN.
- `Browser` opens a page and gets back the address with the app scheme in `scheme`. `OAuth` returns to `redirect`. Both answer with `address`. It has a secret: it goes to the bridge alone, never into a log or an answer to an assistant.
- `ProvenIdentity` is what the provider says about the account, never what the person typed. `subject` is the id of the person, `authority` the place where that id is unique. The engine compares both at each new sign-in.

A sign-in stays valid after a restart. `connect` opens the saved session without a step. If a session needs a new sign-in or a PIN, the bridge reports `signed_out` or `locked`, and the engine asks the person.

## Events

- `Batch` has changes in the order in which they arrived. Its source is `live`, `repair` or `history`.
- `checkpoint` names a place from which the provider can repeat everything after it. The engine saves the changes and the checkpoint together. `after` is the checkpoint before it, or null at the start of an epoch.
- A bridge without such a place declares `acknowledged_early` and sends no checkpoint.
- `SyncGap` says that changes can be missing. It has a range only if both ends are known.
- `occurrence` is the provider's id of one event. A bridge leaves it out if the provider has none. Two equal reactions with a removal between them are three events.
- `AliasFound` says that two ids are the same person, thread or message. Both ids stay valid.
- `isSelf` of an author or a person comes from the direction of the message or from the id of the account, never from a name. It is null if neither is known. A mention always has it, because a mention has an id.
- A `MessageEdited` has the new content. Its `timestamp` is the time of the edit.
- A `ReactionRemoved` without `emoji` removes every reaction of that person to the message.

### Deletions

A `MessageDeleted` names its thread. A bridge can leave the thread out only if `messageIds` in `capabilities.json` is `account`: then each of its message ids is unique in the whole account.

Telegram shows why. Private chats and basic groups share one count of messages, and each channel has its own. A deletion in a private chat names no chat. The bridge writes the channel into the id of a channel message, such as `channel:9/5`, so that `5` means one message alone.

The engine refuses a deletion without a thread from any other bridge. If it finds two messages with the id, it deletes neither and records a gap.

### Health

The bridge reports a lost connection, because only it knows whether the phone or the provider is away. It reports `disconnected`, tries again by itself, and reports `ready` once the connection is back. The engine reports one thing itself: that the worker has ended.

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
- A batch and `HistoryDone` name a history request only if the provider names it too. Messages that a provider sends after a new link have no request.

## Writes

- `post`, `edit`, `delete` and a write of `operations` have the id of the engine, and they never fail with an error. They answer `Submitted`, `Rejected` or `Unknown`.
- `Rejected` needs a proof that nothing was sent. A lost or unreadable answer is `Unknown`.
- A bridge sends once. It turns off the retries of its library.
- `Submitted` says that the provider took the write. Later facts are events: `PostLinked` names the message, `PostUpdated` has the state for each recipient. With `upTo` the state holds for all earlier messages of the thread too.
- A bridge links a message to a write by an id, never by equal text, author or time.

## Session store

- `transact` reads the named keys and calls `merge` with them. `merge` returns the changes at once, without waiting for anything. The engine can call it again if another write came first.
- A change to a key that is not in `reads` fails with `KeyUnread`.
- A worker that is no longer the current one gets `WriterRetired`.
- A bridge that renews a token saves a mark before the request, and the new token together with the removed mark after it. If it finds a mark at its start, it checks the saved session first and does not repeat the renewal.

Only the person deletes the data of an account. `remove` reaches the keys of the session, and no operation of this contract reaches the data that OwnMCP keeps.

## Network

The engine decides what `fetch` and `webSocket` may reach. A bridge cannot widen it.

`requests` in `capabilities.json` names the places, and `allowsRequest` is the check:

- An origin is one server, such as `https://example.com`.
- `https://*.cdn.example.com` is every server under that name, for hosts that a server names later. It is not the name itself, not `evilcdn.example.com`, and no other port. An IP address or a single name such as `localhost` has no servers under it.
- `site` is the address that the person confirmed for the account, and what is under its path, such as `https://example.com/moodle`.
- Only `https` and `wss` are allowed. The one exception is a `site` that the person confirmed with `http`.

What the engine has to do, because the package cannot:

- It asks `allowsRequest` for the first address, for each redirect and for each WebSocket. A refused address gets no request, no key and no cookie.
- **One name, one owner.** It refuses a file with a shared name before the bridge starts: a public suffix such as `com` or `co.uk`, and a name where many people have servers, such as `amazonaws.com`, `cloudfront.net` or `github.io`. It uses the Public Suffix List with its private part, and each release has the current list.
- It shows the person every name before the first request, such as "all servers of cdn.example.com", never only the first host.
- An address in the home network or on this device is refused, unless the person confirms exactly that address. The engine checks the address that the name points to, not only the name.
- `checkSite` runs before an account exists. It reaches only the address that the person entered, and it has no session store. It answers with the address that the software gives for itself. If the two differ, the person confirms the new one.

## State format

`state` in `capabilities.json` names the formats that a bridge reads, the one that it writes, and its migrations. The engine checks the saved format before the worker starts. `UndeclaredFormat` changes nothing and asks the provider nothing.

## What this version cannot do

- **No raw connection and no other program.** A bridge speaks HTTP and WebSocket. E-mail over IMAP, Signal with its own program and iMessage with its local files need one more port. It comes with the first of them.
- **No passkey.** WhatsApp can ask for a passkey while it links a device. No step has it yet: the sign-in fails with `Unauthenticated` and the detail `passkey`.
- **No picture to solve.** The first three bridges show none outside of a page in the browser.

## Limits of `effect/chat`

`effect` marks its chat modules as unstable. A new version of `effect` can change a name that this package takes from it. The recorded API report of the package or one of its tests then fails, and nothing changes unnoticed.

## How the platforms fit

Read from the published code and documents of each platform between 24 November and 25 December 2026. A row is proven once a case in `fixtures/conformance/` has it. No row has a case yet.

| Platform | What differs from a plain chat | Where the contract has it |
| --- | --- | --- |
| LinkedIn | It runs in the browser of the person, as a recipe. It has pages and no live events. | `Descriptor` and `Limits`, no bridge |
| WhatsApp | A code is replaced several times before it is scanned. Older messages arrive in pushed parts. A person has a phone id and a hidden id. The library confirms a message before OwnMCP has saved it. The server names the hosts for files. | `Display`, `Pending`, `HistoryDone`, `AliasFound`, `acknowledged_early`, a family of hosts in `requests` |
| LINE | After the code, the person types a PIN on the phone. A second desktop session can end this one. The access token changes. A new device has no key for some old messages. A receipt holds for all earlier messages. | two `Display` steps, `replaced`, `transact`, `withheld`, `upTo` |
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
| `Operation` | `core_course_get_contents`, `mod_assign_get_assignments` and `gradereport_user_get_grade_items` have their own input and output. |
| `RowObserved` | `core_enrol_get_users_courses` returns the courses that a person searches later. |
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
