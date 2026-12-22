import type Database from 'better-sqlite3';

export type CommittedChanges = ReadonlySet<string>;
type Frame = { types: Set<string> };
/** Wake hints only. Every consumer must re-read durable state and authority. */
export class CommitWake {
  private readonly frames: Frame[] = [];
  private readonly listeners = new Set<(changes: CommittedChanges) => void>();
  private pending = new Set<string>();
  private queued = false;
  private closed = false;
  constructor(private readonly db: Database.Database) {
    const wake = this;
    const wrap = (target: Function) =>
      function (this: unknown, ...args: unknown[]) {
        const frame: Frame = { types: new Set() };
        wake.frames.push(frame);
        try {
          const value = Reflect.apply(target, this, args);
          wake.frames.pop();
          const parent = wake.frames.at(-1);
          if (parent) for (const type of frame.types) parent.types.add(type);
          else if (!db.inTransaction) wake.publish(frame.types);
          // A manually opened SQL transaction is deliberately not signalled. Fallback reads see its commit.
          return value;
        } catch (error) {
          wake.frames.pop();
          throw error;
        }
      };
    const transaction = db.transaction;
    db.transaction = new Proxy(transaction, {
      apply: (factory, receiver, args) => {
        const native = Reflect.apply(factory, receiver, args) as Database.Transaction;
        const variants = {
          default: wrap(native.default),
          deferred: wrap(native.deferred),
          immediate: wrap(native.immediate),
          exclusive: wrap(native.exclusive),
        };
        const properties = {
          ...Object.fromEntries(Object.entries(variants).map(([key, value]) => [key, { value }])),
          database: { value: db, enumerable: true },
        };
        for (const variant of Object.values(variants)) Object.defineProperties(variant, properties);
        return variants.default;
      },
    });
  }
  note(type: string) {
    if (this.closed) return;
    const current = this.frames.at(-1);
    if (current) current.types.add(type);
    else if (!this.db.inTransaction) this.publish(new Set([type]));
  }
  subscribe(listener: (changes: CommittedChanges) => void) {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private publish(types: Set<string>) {
    if (this.closed || types.size === 0) return;
    for (const type of types) this.pending.add(type);
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (this.closed) return;
      const changes = this.pending;
      this.pending = new Set();
      for (const listener of this.listeners)
        try {
          listener(changes);
        } catch {
          /* A failed hint cannot roll back an accepted write or stop other readers. */
        }
    });
  }
  close() {
    this.closed = true;
    this.listeners.clear();
    this.pending.clear();
  }
}
