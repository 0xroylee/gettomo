/** The adapter families that plug into core. */
export type AdapterKind = "runtime" | "storage" | "channel";

/** Static metadata every adapter package exports for discovery and diagnostics. */
export interface AdapterDescriptor {
  readonly kind: AdapterKind;
  readonly package: string;
  readonly adapters: ReadonlyArray<string>;
}

export const defineAdapterPackage = (descriptor: AdapterDescriptor): AdapterDescriptor =>
  Object.freeze({ ...descriptor, adapters: Object.freeze([...descriptor.adapters]) });
