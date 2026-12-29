export const bridgeIds = ["whatsapp", "line"] as const;

export const isBridgeId = (id: string) => bridgeIds.some((bridge) => bridge === id);
