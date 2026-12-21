import { Context, type Effect, type Option, Schema } from "effect";

export class StorageError extends Schema.TaggedError<StorageError>()("StorageError", {
  storage: Schema.String,
  message: Schema.String,
}) {}

/**
 * Port implemented by packages/storage adapters.
 * Values are opaque strings so core stays independent of any database format.
 */
export class Storage extends Context.Service<
  Storage,
  {
    readonly name: string;
    readonly get: (key: string) => Effect.Effect<Option.Option<string>, StorageError>;
    readonly set: (key: string, value: string) => Effect.Effect<void, StorageError>;
    readonly remove: (key: string) => Effect.Effect<void, StorageError>;
  }
>()("@uragentfriends/core/Storage") {}
