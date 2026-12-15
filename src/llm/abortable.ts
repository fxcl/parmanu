import type { ChatRequest, ChatResult, LLM, Message } from './types';

/** The user stopped the turn (Esc or Ctrl-C). Not an infrastructure error: the session is kept as it is. */
export class Interrupted extends Error {
  constructor() {
    super('interrupted');
    this.name = 'Interrupted';
  }
}

/**
 * Wraps a model so one controller cancels the request in flight and refuses every later one until reset().
 * Only chat uses it; `anu run` and `-p` keep the bare client, so their requests are unchanged.
 */
export class AbortableLLM implements LLM {
  private ctl = new AbortController();

  constructor(readonly inner: LLM) {}

  get aborted(): boolean {
    return this.ctl.signal.aborted;
  }

  abort(): void {
    this.ctl.abort();
  }

  /** A fresh controller for the next turn. */
  reset(): void {
    if (this.ctl.signal.aborted) this.ctl = new AbortController();
  }

  /** Chat wraps the bare client in this, so the loop's carried-reasoning check must reach through it to the holder. */
  hasCarriedReasoning(messages: Message[]): boolean {
    return this.inner.hasCarriedReasoning?.(messages) ?? false;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    const sig = this.ctl.signal;
    if (sig.aborted) throw new Interrupted();
    const signal = req.signal ? AbortSignal.any([req.signal, sig]) : sig;
    try {
      return await this.inner.chat({ ...req, signal });
    } catch (e) {
      if (sig.aborted) throw new Interrupted();
      throw e;
    }
  }
}
