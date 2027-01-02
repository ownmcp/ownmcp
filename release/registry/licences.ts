import { readFile } from "node:fs/promises";
import path from "node:path";
import { logoFile } from "../../packages/format/brand.ts";
import { fixtureOf, isSpdxId, normalized } from "../../scripts/check-boundaries-licences.ts";

export const licenceFile = "LICENSE";
export const noticeFile = "NOTICE.md";
export const ownLicence = "Elastic-2.0";

export type LicenceRefusal = { readonly reason: "LicenceInvalid" | "LogoLicenceMissing"; readonly id: string; readonly detail: string };

const reviewed = await readFile(fixtureOf(ownLicence), "utf8");

export const isOwnLicence = (text: string) => normalized(text) === normalized(reviewed);

export const namesLicence = (notice: string, file: string) =>
  normalized(notice)
    .split("\n")
    .map((line) => line.split("|").map((cell) => cell.trim()))
    .some((cells) => cells[1] === `\`${file}\`` && isSpdxId(cells.at(-2)?.split(",", 1)[0] ?? ""));

export const licencesAgainst = ({ licence, notice }: { readonly licence: string; readonly notice: string }, ids: Iterable<string>): ReadonlyArray<LicenceRefusal> => {
  const held = [...ids];
  const unnamed = held.filter((id) => !namesLicence(notice, `recipes/${id}/${logoFile}`));
  return [
    ...(held.length === 0 || isOwnLicence(licence) ? [] : [{ reason: "LicenceInvalid" as const, id: `recipes/${licenceFile}`, detail: `the file is not the reviewed text of ${ownLicence}` }]),
    ...unnamed.map((id) => ({ reason: "LogoLicenceMissing" as const, id, detail: `${noticeFile} has no row with recipes/${id}/${logoFile} and its licence` })),
  ];
};

export const licencesIn = async (directory: string) => {
  const [licence, notice] = await Promise.all([path.join("recipes", licenceFile), noticeFile].map((name) => readFile(path.join(directory, name), "utf8").catch(() => "")));
  return { licence: licence ?? "", notice: notice ?? "" };
};
