import { scope } from "../checks.ts";

export const isRepeated = (parameters: URLSearchParams) => [...new Set(parameters.keys())].some((name) => name !== "resource" && parameters.getAll(name).length > 1);

export const valueOf = (parameters: URLSearchParams, name: string) => {
  const [value, ...others] = parameters.getAll(name);
  return value === "" || others.length > 0 ? undefined : value;
};

export const namesResource = (parameters: URLSearchParams, canonical: string) => valueOf(parameters, "resource")?.replace(/^[^/]*\/\/[^/]*/, (origin) => origin.toLowerCase()) === canonical;

export const scopesOf = (parameters: URLSearchParams) => (valueOf(parameters, "scope") ?? scope).split(" ");
