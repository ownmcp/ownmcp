const admitted: ReadonlySet<string> = new Set(["invented"]);

export const isAdmitted = (bridge: string): boolean => admitted.has(bridge);
