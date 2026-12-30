import path from "node:path";
import { storeName } from "@ownmcp.dev/mirror/storage-doctor";

export const registryFile = (installation: string) => path.join(installation, "accounts.sqlite");

export const journalFile = (installation: string) => path.join(installation, "storage", "dispatch.sqlite");

export const settingsFile = (installation: string) => path.join(installation, "storage", "settings.sqlite");

export const registrationsFile = (installation: string) => path.join(installation, "storage", "registrations.sqlite");

export const registrationsMarker = (installation: string) => path.join(installation, "registrations");

export const mirrorLayout = (installation: string) => {
  const root = path.join(installation, "mirror");
  return {
    root,
    fence: path.join(installation, "fence", "fence.db"),
    captures: path.join(installation, "capture"),
    media: path.join(installation, "media"),
    ledger: path.join(installation, "storage", "reclaim"),
    directoryOf: (account: string) => path.join(root, account),
    fileOf: (account: string, generation: string) => path.join(root, account, generation, storeName),
  };
};
