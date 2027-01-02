import { cp, writeFile } from "node:fs/promises";
import path from "node:path";
import { logoFile } from "../../packages/format/brand.ts";
import { fixtureOf } from "../../scripts/check-boundaries-licences.ts";
import { licenceFile, noticeFile, ownLicence } from "./licences.ts";

export const noticeOf = (id: string, licence = "Apache-2.0, text in [`LICENSE`](LICENSE)") =>
  ["# Logo sources", "", "| File | Icon | Source | Licence |", "| --- | --- | --- | --- |", `| \`recipes/${id}/${logoFile}\` | \`synthetic\` | none | ${licence} |`, ""].join("\n");

export const writeLicences = (registry: string, id: string) => Promise.all([cp(fixtureOf(ownLicence), path.join(registry, "recipes", licenceFile)), writeFile(path.join(registry, noticeFile), noticeOf(id))]);
