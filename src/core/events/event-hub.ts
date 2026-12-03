import type { AppEvent } from '../../shared/ipc';

type Listener = (event: AppEvent) => void;

/** Typed pub/sub between core and whoever forwards events (main → renderer, tests). */
export class EventHub {
  private listeners = new Set<Listener>();

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publish(event: AppEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        console.error('[estate] event listener failed', err);
      }
    }
  }
}
