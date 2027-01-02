export const bridgeIds = ["whatsapp", "line", "moodle"] as const;

export const isBridgeId = (id: string) => bridgeIds.some((bridge) => bridge === id);
