import fs from "node:fs";
import { runReachHelper } from "../src/clients/reach-helper.ts";

const { open } = fs.promises;

Object.assign(fs.promises, { open: (file: string, flags: number) => open(file, file.endsWith(".silent") ? fs.constants.O_RDONLY : flags) });

runReachHelper();
