export type Evidence = { readonly kind: "captive"; readonly captive: boolean } | { readonly kind: "none"; readonly reason: string };

export type Value = { readonly captive: boolean; readonly at: string };

export type State = { readonly network: string; readonly value: Value | undefined; readonly fresh: boolean };

export type Status =
  | { readonly status: "unknown" }
  | { readonly status: "current"; readonly captive: boolean; readonly at: string }
  | { readonly status: "last observed"; readonly captive: boolean; readonly at: string };

export const captiveJson = "application/captive+json";

export const readApi = async (url: URL, ca: readonly string[], timeoutMs: number): Promise<Evidence> => {
  if (url.protocol !== "https:") return { kind: "none", reason: "the endpoint is not HTTPS" };
  let response: Response;
  try {
    response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs), headers: { accept: captiveJson }, tls: { ca: [...ca] } });
  } catch (error) {
    return { kind: "none", reason: `no response: ${error instanceof Error ? error.message : String(error)}` };
  }
  const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (response.status !== 200) return { kind: "none", reason: `HTTP ${response.status}` };
  if (type !== captiveJson) return { kind: "none", reason: `content type ${type ?? "missing"}` };
  const body: unknown = await response.json().catch(() => undefined);
  if (typeof body !== "object" || body === null || !("captive" in body) || typeof body.captive !== "boolean") return { kind: "none", reason: "no boolean captive member" };
  return { kind: "captive", captive: body.captive };
};

export const advance = (previous: State | undefined, network: string, evidence: Evidence, now: Date): State => {
  const kept = previous?.network === network ? previous.value : undefined;
  if (evidence.kind === "captive") return { network, value: { captive: evidence.captive, at: now.toISOString() }, fresh: true };
  return { network, value: kept, fresh: false };
};

export const statusOf = (state: State): Status => {
  if (state.value === undefined) return { status: "unknown" };
  return { status: state.fresh ? "current" : "last observed", ...state.value };
};
