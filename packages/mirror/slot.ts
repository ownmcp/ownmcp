export const slots = ["a", "b"] as const;
export type Slot = (typeof slots)[number];

export const text = (slot: Slot) => `search_text_${slot}`;
export const index = (slot: Slot) => `search_${slot}`;
export const dirty = (slot: Slot) => `search_dirty_${slot}`;

export const batchCharacters = 65_536;
