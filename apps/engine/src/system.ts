export type System = "darwin" | "linux" | "win32";

export const system: System = process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";
