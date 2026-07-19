import type { EventPayload, EventType, KernelEvent } from "./events.ts";
import type { AppendEvent, TraceWriter } from "./trace.ts";

export type EventListener<T extends EventType = EventType> = (event: KernelEvent<EventPayload<T>>) => void | Promise<void>;

export class EventBus {
  readonly #writer: TraceWriter;
  readonly #listeners = new Map<EventType | "*", Set<EventListener>>();

  constructor(writer: TraceWriter) {
    this.#writer = writer;
  }

  subscribe<T extends EventType>(type: T, listener: EventListener<T>): () => void;
  subscribe(type: "*", listener: EventListener): () => void;
  subscribe(type: EventType | "*", listener: EventListener): () => void {
    const listeners = this.#listeners.get(type) ?? new Set<EventListener>();
    listeners.add(listener);
    this.#listeners.set(type, listeners);
    return () => listeners.delete(listener);
  }

  async emit<T extends EventType>(input: AppendEvent<T>): Promise<KernelEvent<EventPayload<T>>> {
    const event = await this.#writer.append(input);
    const listeners = [
      ...(this.#listeners.get(event.type) ?? []),
      ...(this.#listeners.get("*") ?? []),
    ];
    await Promise.all(listeners.map((listener) => listener(event as KernelEvent<EventPayload<EventType>>)));
    return event;
  }
}
