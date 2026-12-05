// The Agent Client Protocol (ACP) wire: JSON-RPC 2.0, one message per line,
// over a CLI's stdin and stdout. Vendor-neutral, so any engine whose CLI
// speaks ACP (Antigravity's `agy acp`, for one) can build on it.

/** Where the messages go: a child process in the app, an in-memory agent in tests. */
export interface AcpTransport {
  /** Sends one message (a JSON string, without the newline). */
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  /** Called once when the other side goes away, with what it last said on stderr, if anything. */
  onClose(cb: (detail?: string) => void): void;
  /** Ends the other side: politely, then forcefully after a timeout. Resolves once it's gone. */
  close(): Promise<void>;
  /** Ends the other side straight away. Resolves once it's gone. */
  kill(): Promise<void>;
}

export class AcpError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type Id = number | string;

interface Handlers {
  /** A request from the agent (such as a permission prompt). Its result or thrown error is the reply. */
  request(method: string, params: unknown): Promise<unknown>;
  /** A notification from the agent (such as a session update). */
  notify(method: string, params: unknown): void;
}

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export class AcpConnection {
  private nextId = 1;
  private pending = new Map<Id, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private closedWith: Error | null = null;
  readonly closed: Promise<string | undefined>;

  constructor(
    private readonly transport: AcpTransport,
    private readonly handlers: Handlers,
  ) {
    transport.onLine((line) => this.receive(line));
    this.closed = new Promise((resolve) => {
      transport.onClose((detail) => {
        this.closedWith = new Error(
          detail ? `The agent process ended: ${detail}` : 'The agent process ended.',
        );
        for (const p of this.pending.values()) p.reject(this.closedWith);
        this.pending.clear();
        resolve(detail);
      });
    });
  }

  get isClosed(): boolean {
    return this.closedWith !== null;
  }

  call<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const done =
        <A extends unknown[]>(fn: (...a: A) => void) =>
        (...a: A) => {
          if (timer) clearTimeout(timer);
          this.pending.delete(id);
          fn(...a);
        };
      this.pending.set(id, { resolve: done(resolve as (v: unknown) => void), reject: done(reject) });
      if (timeoutMs) {
        timer = setTimeout(
          () => this.pending.get(id)?.reject(new Error(`${method} got no answer in ${timeoutMs / 1000}s.`)),
          timeoutMs,
        );
        timer.unref?.();
      }
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closedWith) this.write({ jsonrpc: '2.0', method, params });
  }

  close(): Promise<void> {
    return this.transport.close();
  }

  kill(): Promise<void> {
    return this.transport.kill();
  }

  private write(msg: object): void {
    this.transport.send(JSON.stringify(msg));
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // Not a protocol message (some CLIs print stray lines); ignore it.
    }
    if (!msg || typeof msg !== 'object') return;
    const id = msg.id as Id | undefined;
    const method = typeof msg.method === 'string' ? msg.method : undefined;

    if (method && id !== undefined && id !== null) {
      void this.answer(id, method, msg.params);
    } else if (method) {
      try {
        this.handlers.notify(method, msg.params);
      } catch {
        // A bad notification mustn't break the connection.
      }
    } else if (id !== undefined && id !== null) {
      const p = this.pending.get(id);
      if (!p) return;
      const err = msg.error as { message?: unknown; code?: unknown; data?: unknown } | undefined;
      if (err) {
        p.reject(
          new AcpError(
            typeof err.message === 'string' ? err.message : 'The agent reported an error.',
            typeof err.code === 'number' ? err.code : INTERNAL_ERROR,
            err.data,
          ),
        );
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private async answer(id: Id, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.request(method, params);
      if (!this.closedWith) this.write({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (err) {
      const code = err instanceof AcpError ? err.code : INTERNAL_ERROR;
      if (!this.closedWith)
        this.write({ jsonrpc: '2.0', id, error: { code, message: (err as Error).message } });
    }
  }
}

/** Thrown by a request handler for a method this client doesn't offer. */
export function methodNotFound(method: string): AcpError {
  return new AcpError(`${method} isn't supported by Two Maggots Estate.`, METHOD_NOT_FOUND);
}
