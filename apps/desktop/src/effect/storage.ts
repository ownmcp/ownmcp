import { catalog, type CatalogError } from "@ownmcp/contracts/errors";
import type { Bytes, ReclaimReceipt, StorageReclaim, StorageShown } from "@ownmcp/contracts/storage";
import { Result } from "effect";

export const storageCopy = { title: "Storage", subtitle: "What OwnMCP keeps on this device" };

const isKnown = (bytes: Bytes): bytes is number => typeof bytes === "number";

const inUnits = (bytes: number, whole: (value: number) => number) => {
  if (whole(bytes / 1e6) >= 1000) return `${whole(bytes / 1e8) / 10} GB`;
  if (whole(bytes / 1e3) >= 1000) return `${whole(bytes / 1e6)} MB`;
  return `${bytes === 0 ? 0 : Math.max(1, whole(bytes / 1e3))} KB`;
};

export const sizeText = (bytes: Bytes) => (isKnown(bytes) ? inUnits(bytes, Math.round) : "Size unknown");

const sumOf = (parts: ReadonlyArray<Bytes>) => parts.filter(isKnown).reduce((sum, bytes) => sum + bytes, 0);

export const totalText = ({ accounts, other, selections }: StorageShown) => {
  const parts = [...accounts, other, ...selections].map(({ apparent }) => apparent);
  const sum = sumOf(parts);
  if (parts.every(isKnown)) return `OwnMCP uses ${sizeText(sum)} on this device.`;
  return sum < 1e3 ? null : `OwnMCP uses at least ${inUnits(sum, Math.floor)} on this device.`;
};

export const temporaryBytes = ({ selections }: Pick<StorageShown, "selections">): Bytes => {
  const parts = selections.map(({ apparent }) => apparent);
  return parts.find((bytes) => !isKnown(bytes)) ?? sumOf(parts);
};

export const showsOther = ({ other }: Pick<StorageShown, "other">) => other.apparent !== 0;

export const isEmpty = ({ accounts, other, selections }: StorageShown) =>
  accounts.length === 0 && selections.length === 0 && (isKnown(other.apparent) ? other.apparent === 0 : other.apparent.unknown === "notReported");

export const reclaimCalls = ({ selections }: Pick<StorageShown, "selections">): ReadonlyArray<StorageReclaim> =>
  [...new Set(selections.map(({ destination }) => destination))].map((destination) => ({ selections: selections.filter((selection) => selection.destination === destination).map(({ id }) => id) }));

export type Note = { readonly text: string; readonly locked: boolean };

export const noteOf = (results: ReadonlyArray<Result.Result<ReclaimReceipt, CatalogError>>): Note | null => {
  const receipts = results.flatMap((result) => (Result.isSuccess(result) ? [result.success] : []));
  const failure = results.find(Result.isFailure)?.failure;
  if (failure !== undefined && receipts.length === 0)
    return failure._tag === "StoreLocked"
      ? { text: "Nothing was cleared. OwnMCP cannot open your data. Quit OwnMCP and open it again.", locked: true }
      : { text: catalog[failure._tag].summary, locked: false };
  if (receipts.some(({ skipped }) => skipped.some(({ reason }) => reason === "Leased"))) return { text: "Some files are still in use. You can clear them later.", locked: false };
  if (failure !== undefined || receipts.some(({ remaining, skipped }) => remaining.length + skipped.length > 0)) return { text: "Some files could not be cleared.", locked: false };
  return null;
};

export const temporaryText = ({ clearing, offered, note }: { readonly clearing: boolean; readonly offered: boolean; readonly note: Note | null }) => {
  if (clearing) return "Clearing now. Your accounts stay as they are.";
  if (!offered) return "Nothing to clear right now";
  return note?.text ?? "Clearing them leaves your accounts as they are";
};

export const sameSelections = (left: StorageShown, right: StorageShown) => JSON.stringify(reclaimCalls(left)) === JSON.stringify(reclaimCalls(right));

export const unreadText = (error: CatalogError) =>
  error._tag === "StoreLocked" ? "OwnMCP could not open your data when it started. To try again, quit OwnMCP and open it again." : catalog[error._tag].summary;
