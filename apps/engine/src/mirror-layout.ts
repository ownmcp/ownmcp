import path from "node:path";
import { storeName } from "@ownmcp/mirror/storage-doctor";

export const mirrorLayout = (installation: string) => {
  const root = path.join(installation, "mirror");
  return {
    root,
    fence: path.join(installation, "fence", "fence.db"),
    ledger: path.join(installation, "storage", "reclaim"),
    directoryOf: (account: string) => path.join(root, account),
    fileOf: (account: string, generation: string) => path.join(root, account, generation, storeName),
  };
};
