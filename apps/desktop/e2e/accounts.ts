import type { Page } from "@playwright/test";
import type { AccountState } from "@ownmcp.dev/contracts/grant";
import type { MockedShell } from "./ipc.ts";

const logo = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>';

export const sites = { linkedin: { label: "LinkedIn", logo, actions: [] }, whatsapp: { label: "WhatsApp", logo, actions: [] } };

export const account = (selector: string, label: string, integration: keyof typeof sites, state: AccountState) => ({ selector, label, integration, state });

export const set = (page: Page, change: Partial<Pick<MockedShell, "accountsFailing" | "unreadableSites" | "stoppedBridges" | "newerVersions" | "resume" | "pause" | "disconnect" | "deletion" | "files" | "filesFailing" | "folder" | "recorded" | "profiles" | "grants" | "limits" | "ownLimits" | "ownSchedules" | "stores" | "renewal" | "usedLimits" | "startFresh" | "registry" | "schedule" | "storage" | "holding" | "settings" | "settingRefusal" | "signInRefusal" | "replyRefusal" | "signInOpens" | "codes" | "savingSignIn" | "followsWithin">>) => page.evaluate((next) => void Object.assign(window.ownmcpShell, next), change);

export const enroll = (page: Page, accounts: MockedShell["access"]["accounts"], integrations: MockedShell["access"]["integrations"] = sites) =>
  page.evaluate(
    ({ accounts, integrations }) => {
      window.ownmcpShell.access = { ...window.ownmcpShell.access, accounts, integrations };
    },
    { accounts, integrations },
  );

export const closeSlowly = (page: Page) => page.addStyleTag({ content: "[data-slot=dialog-content], [data-slot=dialog-overlay] { animation-duration: 1s !important }" });

export const enter = (page: Page, phase: string) =>
  page.evaluate((next) => {
    window.ownmcpShell.answering = false;
    window.ownmcpShell.phase({ phase: next, since: Date.now(), episode: 1, version: "0.1.0" });
  }, phase);

export const reread = (page: Page) => page.evaluate(() => void window.dispatchEvent(new Event("focus")));

export const heldReplies = (page: Page) => page.evaluate(() => window.ownmcpShell.held());

export const release = (page: Page, tag?: string) => page.evaluate((only) => window.ownmcpShell.release(only), tag);

export const lists = (page: Page) => page.evaluate(() => window.ownmcpShell.requests.filter((sent) => sent === "account list").length);
