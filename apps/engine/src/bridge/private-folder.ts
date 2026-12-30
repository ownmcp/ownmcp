import path from "node:path";

export const privateFolder = (installation: string, folder: string) => path.join(installation, "bridge-accounts", Buffer.from(folder, "utf8").toString("hex"));
