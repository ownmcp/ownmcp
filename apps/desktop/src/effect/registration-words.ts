import type { RegistrationsUnread } from "@ownmcp.dev/actions/registry";
import { keyStore, thisDevice, windows } from "$lib/platform.ts";

const tried = "OwnMCP tries again by itself.";

const copy = {
  locked: { title: "The assistants on your private network are locked", text: `Unlock the ${keyStore} of ${thisDevice}. ${tried}` },
  unknown: { title: "OwnMCP cannot open the list of assistants", text: tried },
};

export const loadingText = "Looking for assistants on your private network. This can take a few seconds.";

export const assistantsUnloaded = "The assistants on your private network did not load.";

export const isLocked = (unread: RegistrationsUnread) => unread === "locked" && !windows;

export const wordsOf = (unread: RegistrationsUnread) => (isLocked(unread) ? copy.locked : copy.unknown);

export const unreadTitle = (unread: RegistrationsUnread) => (unread === "lost" ? assistantsUnloaded : wordsOf(unread).title);

export const unreadSentence = (unread: RegistrationsUnread) => (unread === "lost" ? assistantsUnloaded : `${wordsOf(unread).title}. ${wordsOf(unread).text}`);
