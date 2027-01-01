# Follow an account from an assistant

This guide is for you if you write an assistant that should know what happened in an account since it last looked. OwnMCP gives it two reads. Both read only what OwnMCP has stored on the device, and neither sends anything to the site.

| Read | Tool for an assistant | On the command line |
| --- | --- | --- |
| What is stored now | ownmcp_feed_snapshot | ownmcp feed snapshot |
| What changed since a position | ownmcp_event_read | ownmcp event read |

## 1. Take a snapshot

Call ownmcp_feed_snapshot with the account. The answer has the entities, such as conversations and messages, and a position.

If continuation is not null, call the tool again with the account and that continuation, until it is null. Each page has the same position. Keep it.

Each entity has a kind, an id and a sequence. It has a body with its stored content, or removed is true.

## 2. Read what changed

Call ownmcp_event_read with the account and the position as after. The answer has items, oldest first, and a new position. Use the new position as after in the next call. If items is empty and the position is the same, nothing changed.

An item is one of two things:

- event: something happened at the site, such as a new message.
- updated: OwnMCP stored other content for an entity than before.

Apply an item only when its sequence is above the sequence that you hold for the same kind and id. Three fields tell you more:

- projection is on every event. With applied, take the content of the event. With kept, the event arrived late and OwnMCP already holds newer content: leave the entity as you hold it.
- skipped stands in place of a body that is too large for one answer. Its value is ResultTooLarge. The entity did change, so mark what you hold of it as old and read it with a tool of the site.
- notSearched is on every answer and every snapshot page. It names the kinds, such as message, that your tools do not cover. You get nothing of these kinds. An empty list means that you see every kind.

A position keeps its use after a restart of your assistant or of OwnMCP. Treat it as a text without a meaning, and do not change it.

An assistant can also list its resources. Each account that it may read has an address there that starts with ownmcp://events. Its content names the newest position as head.

## 3. Hear of changes without asking

An assistant that speaks MCP can listen. Send subscriptions/listen with the addresses of the accounts under notifications.resourceSubscriptions. The answer stays open.

When an account has something that you have not read, OwnMCP sends notifications/resources/updated. It holds the address and, in its metadata, an id under io.modelcontextprotocol/subscriptionId. It never holds content. To get the content, do step 2.

Put the same id under the same name into the metadata of your calls of ownmcp_event_read. OwnMCP then knows how far this listen has read. While something is left, it repeats the update every 30 seconds, so a lost update costs you no message. Over the private network, a read without the id counts for no listen.

What can happen to a listen:

- Over the private network, a listen for an account that you may not read is refused with status 403. An account that does not exist gives the same answer. A paused account is refused with status 400 and account_paused.
- When a person pauses the account, takes your right away or removes you, its updates end. Over the private network the open answer ends too. Listen again later.
- When a listen ends for another reason, open a new one. It has a new id, so your next read should name that one.
- An assistant on the same computer can open a listen, but gets no updates yet. Read every now and then instead.

## 4. When there is a gap

Sometimes a site does not hand over everything. An answer then has a gap after its items. The next read from there is refused with EventRangeUnavailable and the same gap.

- If the gap has resumeAfterGap, you can read on from that position. What was in the gap stays missing.
- If it has none, take a new snapshot.

## 5. When you have to start again

A read can be refused with one of these errors. Take a new snapshot then, and replace what you hold with it.

- EventHistoryExpired: your rights, the integration or the stored data changed, or the position is too old. The error also has a position called restartFrom. A read from there gives only what happens from now on.
- EventRangeUnavailable with the reason log_retired: OwnMCP started a new history for the account.

If a read is refused with RecipeRemoved or IntegrationUnavailable, OwnMCP has no usable version of the integration at the moment. Keep what you hold and your position, and ask again later.

EventHistoryExpired and EventRangeUnavailable have these values under details in their metadata. The text of the error has the same values in the line that starts with "Recovery:".

If a read or a listen is refused with AssistantOutdated, your assistant still runs with an older version of OwnMCP. Quit the assistant and open it again.

## 6. When something is too large

One answer has at most 1,044,480 bytes. An entity that does not fit alone has skipped in place of its body, as step 2 says. Its kind, id and sequence are there.

## What the two reads do not tell you

- The numbers in sequence can jump. A jump shows that something was written that you may not see, never what it was or who wrote it.
- Content that OwnMCP stored before it had these reads, or with an operation that an update has changed, is missing until it is read from the site again.
- A read of this guide that is on its way when a person pauses the account, takes a right away or removes the assistant is held back. If the assistant does not confirm that within 10 seconds, OwnMCP ends its connection and names it to that person.
- An answer of a site tool or of the search that is on its way at that moment can still arrive.
- Something that an assistant only opened singly is missing from events and snapshots. The search finds it.
- A snapshot of several pages is complete only after you have read the events from its position. If the kinds that you may read change meanwhile, or an update changes how the integration reads, start the snapshot again.
- An assistant that may only list conversations gets no conversation from events, because a conversation holds messages. The field notSearched then names both kinds.
