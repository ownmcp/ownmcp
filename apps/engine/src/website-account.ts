import { createHmac } from "node:crypto";

const prefix = "website:";

export const websiteAccount = (secret: Uint8Array, origin: string) => `${prefix}${createHmac("sha256", secret).update(origin).digest("hex").slice(0, 32)}`;

export const isWebsiteAccount = (account: string) => account.startsWith(prefix);
