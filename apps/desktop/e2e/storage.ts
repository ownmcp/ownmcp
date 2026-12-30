import type { Page } from "@playwright/test";
import type { Bytes, StorageShown } from "@ownmcp.dev/contracts/storage";
import type { MockedShell } from "./ipc.ts";

export const megabytes = (count: number) => count * 1_000_000;

export const unreadable = { unknown: "unreadable" } as const;

export const device = "D".repeat(22);

export const drive = "E".repeat(22);

export const selectionId = (letter: string) => `${letter.repeat(22)}.${letter.repeat(22)}`;

type Selected = { readonly id: string; readonly apparent: Bytes; readonly destination?: string };

type Parts = { readonly linkedin?: Bytes; readonly whatsapp?: Bytes; readonly other?: Bytes; readonly selections?: ReadonlyArray<Selected> };

const share = (bytes: Bytes) => ({ apparent: bytes, allocated: bytes });

const summed = (parts: ReadonlyArray<Bytes>): Bytes => parts.find((bytes) => typeof bytes !== "number") ?? parts.reduce<number>((sum, bytes) => sum + (typeof bytes === "number" ? bytes : 0), 0);

export const stored = ({ linkedin, whatsapp, other = 0, selections = [] }: Parts): StorageShown => {
  const accounts = [
    ...(linkedin === undefined ? [] : [{ selector: "linkedin-1", ...share(linkedin) }]),
    ...(whatsapp === undefined ? [] : [{ selector: "whatsapp-1", ...share(whatsapp) }]),
  ];
  const bytesOn = (id: string) => summed([...(id === device ? [...accounts.map(({ apparent }) => apparent), other] : []), ...selections.flatMap(({ apparent, destination = device }) => (destination === id ? [apparent] : []))]);
  return {
    destinations: [...new Set([device, ...selections.map(({ destination = device }) => destination)])].map((id) => ({
      id,
      available: 250_000_000_000,
      quota: { unknown: "notReported" },
      ...share(bytesOn(id)),
      categories: [{ category: "database", files: 1, ...share(bytesOn(id)), payload: { unknown: "notReported" }, reusable: { unknown: "notReported" } }],
    })),
    selections: selections.map(({ id, apparent, destination = device }) => ({ id, destination, apparent, releases: apparent, exclusive: "known" })),
    accounts,
    other: share(other),
  };
};

export const inUse = selectionId("b");

export const temporary = [
  { id: selectionId("a"), apparent: megabytes(30) },
  { id: inUse, apparent: megabytes(12) },
];

export const both = { linkedin: megabytes(180), whatsapp: megabytes(130) };

const logo = (path: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${path}"/></svg>`;

const held = {
  accounts: [
    { selector: "linkedin-1", label: "alex-morgan-consulting", integration: "linkedin", state: "active" },
    { selector: "whatsapp-1", label: "+1 415 555 0132", integration: "whatsapp", state: "active" },
  ],
  integrations: {
    linkedin: {
      label: "LinkedIn",
      logo: logo(
        "M18.3362 18.339H15.6707V14.1622C15.6707 13.1662 15.6505 11.8845 14.2817 11.8845C12.892 11.8845 12.6797 12.9683 12.6797 14.0887V18.339H10.0142V9.75H12.5747V10.9207H12.6092C12.967 10.2457 13.837 9.53325 15.1367 9.53325C17.8375 9.53325 18.337 11.3108 18.337 13.6245V18.339H18.3362ZM7.00373 8.57475C6.14573 8.57475 5.45648 7.88025 5.45648 7.026C5.45648 6.1725 6.14648 5.47875 7.00373 5.47875C7.85873 5.47875 8.55173 6.1725 8.55173 7.026C8.55173 7.88025 7.85798 8.57475 7.00373 8.57475ZM8.34023 18.339H5.66723V9.75H8.34023V18.339ZM19.6697 3H4.32923C3.59498 3 3.00098 3.5805 3.00098 4.29675V19.7033C3.00098 20.4202 3.59498 21 4.32923 21H19.6675C20.401 21 21.001 20.4202 21.001 19.7033V4.29675C21.001 3.5805 20.401 3 19.6675 3H19.6697Z",
      ),
      actions: [],
    },
    whatsapp: {
      label: "WhatsApp",
      logo: logo("M12 2a10 10 0 0 0-8.6 15L2 22l5-1.4A10 10 0 1 0 12 2z"),
      actions: [],
    },
  },
} satisfies Pick<MockedShell["access"], "accounts" | "integrations">;

export const prepare = (page: Page, storage: Partial<MockedShell["storage"]>, enrolled = true) =>
  page.evaluate(
    ({ storage, access }) => {
      window.ownmcpShell.access = { ...window.ownmcpShell.access, ...access };
      window.ownmcpShell.storage = { ...window.ownmcpShell.storage, ...storage };
    },
    { storage, access: enrolled ? held : { accounts: [], integrations: {} } },
  );
