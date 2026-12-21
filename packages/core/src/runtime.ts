import { Context, type Effect, Schema } from "effect";

/**
 * A request for an agent runtime to produce one reply.
 * Runtime adapters translate this into their provider's protocol.
 */
export interface RuntimeRequest {
  readonly agentId: string;
  readonly prompt: string;
}

export interface RuntimeReply {
  readonly agentId: string;
  readonly text: string;
}

export class RuntimeError extends Schema.TaggedError<RuntimeError>()("RuntimeError", {
  runtime: Schema.String,
  message: Schema.String,
}) {}

/**
 * Port implemented by packages/runtimes adapters.
 * Core depends only on this interface, never on an adapter.
 */
export class AgentRuntime extends Context.Service<
  AgentRuntime,
  {
    readonly name: string;
    readonly reply: (request: RuntimeRequest) => Effect.Effect<RuntimeReply, RuntimeError>;
  }
>()("@uragentfriends/core/AgentRuntime") {}
