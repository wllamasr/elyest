/** Thrown by `FrameReader` when the peer breaks the framing rules. The connection must be closed. */
export class FrameError extends Error {}

/**
 * Cuts a byte stream into frames: a 4-byte big-endian length, then that many bytes. The declared length is checked against `max`
 * as soon as the header is complete, before any of the body is kept, so a hostile header allocates nothing.
 */
export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(private readonly max: number) {}

  /**
   * Adds received bytes and returns the frames that are complete. Throws `FrameError` for an empty or oversized frame.
   * Chunks are kept in a list and joined only when a whole frame is available, so many tiny segments cost no copying.
   */
  push(chunk: Uint8Array): Buffer[] {
    this.chunks.push(Buffer.from(chunk));
    this.size += chunk.length;
    const frames: Buffer[] = [];
    while (this.size >= 4) {
      const length = this.take(4, false).readUInt32BE(0);
      if (length === 0 || length > this.max) {
        this.chunks = [];
        this.size = 0;
        throw new FrameError(`A frame declared ${length} bytes; the limit is ${this.max}`);
      }
      if (this.size < 4 + length) break;
      frames.push(this.take(4 + length, true).subarray(4));
    }
    return frames;
  }

  /** The first `count` bytes (the caller checked that they exist); `consume` removes them. */
  private take(count: number, consume: boolean): Buffer {
    const first = this.chunks[0]!;
    if (first.length >= count) {
      if (consume) {
        if (first.length === count) this.chunks.shift();
        else this.chunks[0] = first.subarray(count);
        this.size -= count;
      }
      return first.subarray(0, count);
    }
    let have = 0;
    let used = 0;
    while (have < count) have += this.chunks[used++]!.length;
    const joined = Buffer.concat(this.chunks.slice(0, used), have);
    if (consume) {
      this.chunks.splice(0, used, ...(have > count ? [joined.subarray(count)] : []));
      this.size -= count;
    }
    return joined.subarray(0, count);
  }
}

/** The part of a Bun socket that `FrameWriter` needs. */
export interface Writable {
  write(data: Uint8Array): number;
}

/** Writes frames to a socket, keeping what the socket did not accept until it drains. */
export class FrameWriter {
  private pending: Buffer | null = null;
  private waiters: Array<{ end: number; resolve(): void }> = [];
  private written = 0; // bytes accepted by the socket so far
  private queued = 0; // bytes handed to this writer so far
  private dead = false;

  constructor(
    private readonly socket: Writable,
    private readonly maxPending: number,
    /** Called when the output buffer overflows: close the connection so the normal disconnect path runs. */
    private readonly onOverflow?: () => void,
  ) {}

  /** Queues one frame. Resolves when the socket has taken all of it; resolves too (without it) when the connection is lost. */
  send(payload: string | Uint8Array): Promise<void> {
    if (this.dead) return Promise.resolve();
    const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32BE(body.length, 0);
    body.copy(frame, 4);
    this.queued += frame.length;
    const end = this.queued;
    if (this.pending) {
      if (this.pending.length + frame.length > this.maxPending) {
        this.fail();
        this.onOverflow?.();
        return Promise.reject(new Error('The peer is too slow to read: the output buffer is full'));
      }
      this.pending = Buffer.concat([this.pending, frame]);
    } else {
      this.write(frame);
    }
    if (this.written >= end) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.push({ end, resolve }));
  }

  /** Call when the socket can take more data. */
  drain(): void {
    if (this.pending) {
      const frame = this.pending;
      this.pending = null;
      this.write(frame);
    }
  }

  /** Call when the connection is closed: nothing more will be written and waiting senders are released. */
  fail(): void {
    this.dead = true;
    this.pending = null;
    for (const waiter of this.waiters) waiter.resolve();
    this.waiters = [];
  }

  private write(frame: Buffer): void {
    const accepted = this.socket.write(frame);
    const count = accepted < 0 ? 0 : accepted;
    this.written += count;
    if (count < frame.length) this.pending = frame.subarray(count);
    this.waiters = this.waiters.filter((waiter) => {
      if (this.written < waiter.end) return true;
      waiter.resolve();
      return false;
    });
  }
}
