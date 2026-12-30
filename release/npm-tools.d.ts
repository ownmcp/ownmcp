declare module "@npmcli/arborist" {
  export type Edge = {
    readonly name: string;
    readonly type: "prod" | "dev" | "optional" | "peer" | "peerOptional" | "workspace";
    readonly optional: boolean;
    readonly to: Node | null | undefined;
    readonly error: string | null;
  };

  export type Node = {
    readonly name: string;
    readonly packageName: string | null;
    readonly location: string;
    readonly version: string;
    readonly resolved: string | null;
    readonly integrity: string | null;
    readonly isLink: boolean;
    readonly inBundle: boolean;
    readonly patched: unknown;
    readonly packageExtensionsApplied: unknown;
    readonly npmExtensionApplied: unknown;
    readonly package: Readonly<Record<string, unknown>>;
    readonly edgesOut: ReadonlyMap<string, Edge>;
    readonly inventory: ReadonlyMap<string, Node>;
    readonly meta: { readonly originalLockfileVersion: number } | null;
  };

  type Allowed = "all" | "root" | "none";

  export type Options = {
    readonly path: string;
    readonly registry?: string;
    readonly cache?: string;
    readonly npmVersion?: string;
    readonly retry?: { readonly retries: number; readonly factor: number; readonly minTimeout: number; readonly maxTimeout: number };
    readonly installStrategy?: "hoisted" | "nested";
    readonly save?: boolean;
    readonly strictPeerDeps?: boolean;
    readonly ignoreScripts?: boolean;
    readonly ignoreExtension?: boolean;
    readonly audit?: boolean;
    readonly packageLockOnly?: boolean;
    readonly allowGit?: Allowed;
    readonly allowRemote?: Allowed;
    readonly allowFile?: Allowed;
    readonly allowDirectory?: Allowed;
  };

  export default class Arborist {
    constructor(options: Options);
    reify(): Promise<Node>;
    loadVirtual(): Promise<Node>;
    loadActual(): Promise<Node>;
  }
}

declare module "npm-install-checks" {
  export const checkPlatform: (target: Readonly<Record<string, unknown>>, force: boolean, environment: { readonly os: string; readonly cpu: string; readonly libc?: string }) => void;
}
