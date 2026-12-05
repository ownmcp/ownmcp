export const keyOf = (seed: number) => new Uint8Array(32).map((_, i) => (seed * 31 + i * 7) & 0xff);
export const hexOf = (key: Uint8Array) => Buffer.from(key).toString("hex");
