/**
 * EventEmitter base class with type-safe event maps, cancellable `once` listeners,
 * and isolated listener error handling.
 */
type EventArgs<TEvents, TEvent extends keyof TEvents> =
  TEvents[TEvent] extends unknown[] ? TEvents[TEvent] : never;

type GenericListener = (...args: unknown[]) => void;

export class EventEmitter<
  TEvents extends object = Record<string, unknown[]>,
> {
  private events: Map<string, Set<GenericListener>>;
  private onceWrappers: Map<string, Map<GenericListener, GenericListener>>;

  constructor() {
    this.events = new Map();
    this.onceWrappers = new Map();
  }

  /**
   * Register an event listener.
   */
  on<E extends keyof TEvents & string>(
    event: E,
    callback: (...args: EventArgs<TEvents, E>) => void,
  ): this {
    if (!this.events.has(event)) {
      this.events.set(event, new Set<GenericListener>());
    }
    this.events.get(event)!.add(callback as GenericListener);
    return this;
  }

  /**
   * Remove an event listener (works for both `on` and `once` registrations).
   */
  off<E extends keyof TEvents & string>(
    event: E,
    callback: (...args: EventArgs<TEvents, E>) => void,
  ): this {
    const callbacks = this.events.get(event);
    const fn = callback as GenericListener;
    if (callbacks) {
      callbacks.delete(fn);

      const wrappers = this.onceWrappers.get(event);
      const wrapped = wrappers?.get(fn);
      if (wrapped) {
        callbacks.delete(wrapped);
        wrappers!.delete(fn);
        if (wrappers!.size === 0) {
          this.onceWrappers.delete(event);
        }
      }

      if (callbacks.size === 0) {
        this.events.delete(event);
      }
    }
    return this;
  }

  /**
   * Register a one-time event listener.
   */
  once<E extends keyof TEvents & string>(
    event: E,
    callback: (...args: EventArgs<TEvents, E>) => void,
  ): this {
    const fn = callback as GenericListener;
    const existingWrappers = this.onceWrappers.get(event);
    if (existingWrappers?.has(fn)) {
      return this;
    }

    const onceWrapper: GenericListener = (...args: unknown[]) => {
      this.off(event, callback);
      fn(...args);
    };

    if (!this.events.has(event)) {
      this.events.set(event, new Set<GenericListener>());
    }
    this.events.get(event)!.add(onceWrapper);

    if (!this.onceWrappers.has(event)) {
      this.onceWrappers.set(event, new Map<GenericListener, GenericListener>());
    }
    this.onceWrappers.get(event)!.set(fn, onceWrapper);

    return this;
  }

  /**
   * Emit an event with typed arguments.
   * Individual listener errors are isolated so one faulty handler cannot
   * break subsequent listeners or internal state transitions.
   */
  emit<E extends keyof TEvents & string>(
    event: E,
    ...args: EventArgs<TEvents, E>
  ): void {
    const callbacks = this.events.get(event);
    if (!callbacks) {
      return;
    }

    const callbackArray = Array.from(callbacks);
    for (const callback of callbackArray) {
      try {
        callback(...args);
      } catch (error) {
        this.handleListenerError(event, error);
      }
    }
  }

  /**
   * Remove all listeners for a specific event or all events.
   */
  removeAllListeners<E extends keyof TEvents & string>(event?: E): void {
    if (event) {
      this.events.delete(event);
      this.onceWrappers.delete(event);
    } else {
      this.events.clear();
      this.onceWrappers.clear();
    }
  }

  protected handleListenerError(_event: string, _error: unknown): void {
    // Subclasses can override to route listener errors; default isolates safely.
  }
}
