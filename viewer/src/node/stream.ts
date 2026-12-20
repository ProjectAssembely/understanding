/* eslint-disable @typescript-eslint/no-explicit-any */
// A small node:stream: enough for process.stdin, readline, fs streams and the libraries that
// pipe text through a Transform. Not a full port: back-pressure is ignored (everything is in
// memory anyway) and object mode is the only mode that matters.

import { EventEmitter } from "events";
import { Buffer } from "buffer";

const later = (fn: () => void) => queueMicrotask(fn);

export class Readable extends EventEmitter {
  readable = true;
  readableFlowing: boolean | null = null;
  readableEnded = false;
  destroyed = false;
  readableObjectMode: boolean;
  protected _queue: unknown[] = [];
  protected _encoding: string | null = null;
  private _ended = false;
  private _reading = false;
  private _readImpl?: (size?: number) => void;

  constructor(opts: { read?: (this: Readable, size?: number) => void; objectMode?: boolean; encoding?: string; destroy?: (err: unknown, cb: (e?: unknown) => void) => void } = {}) {
    super();
    if (opts.read) this._readImpl = opts.read.bind(this);
    this.readableObjectMode = !!opts.objectMode;
    if (opts.encoding) this._encoding = opts.encoding;
  }

  _read(size?: number): void {
    this._readImpl?.(size);
  }

  push(chunk: unknown, encoding?: string): boolean {
    if (chunk === null) {
      this._ended = true;
      later(() => this._flow());
      return false;
    }
    if (typeof chunk === "string" && !this.readableObjectMode && !this._encoding) chunk = Buffer.from(chunk, (encoding as any) ?? "utf8");
    this._queue.push(chunk);
    this._reading = false;
    later(() => this._flow());
    return true;
  }

  unshift(chunk: unknown) {
    this._queue.unshift(chunk);
  }

  private _decode(chunk: unknown) {
    if (this._encoding && chunk instanceof Uint8Array) return Buffer.from(chunk).toString(this._encoding as any);
    return chunk;
  }

  protected _flow() {
    if (this.destroyed) return;
    while (this.readableFlowing && this._queue.length) this.emit("data", this._decode(this._queue.shift()));
    if (this._queue.length && this.listenerCount("readable")) this.emit("readable");
    if (this._ended && !this._queue.length && !this.readableEnded) {
      if (this.readableFlowing || this.listenerCount("readable") || this.readableFlowing === null) {
        if (this.listenerCount("readable") && !this.readableFlowing) this.emit("readable");
        this.readableEnded = true;
        this.readable = false;
        this.emit("end");
        if (!this.destroyed) {
          this.destroyed = true;
          this.emit("close");
        }
      }
      return;
    }
    if (!this._ended && !this._reading && (this.readableFlowing || this.listenerCount("readable")) && !this._queue.length) {
      this._reading = true;
      this._read();
    }
  }

  on(ev: string | symbol, fn: (...a: any[]) => void): this {
    super.on(ev, fn);
    if (ev === "data" && this.readableFlowing !== false) this.resume();
    if (ev === "readable") later(() => this._flow());
    return this;
  }
  addListener(ev: string | symbol, fn: (...a: any[]) => void): this {
    return this.on(ev, fn);
  }

  resume(): this {
    this.readableFlowing = true;
    later(() => this._flow());
    return this;
  }

  pause(): this {
    this.readableFlowing = false;
    return this;
  }

  isPaused() {
    return this.readableFlowing === false;
  }

  setEncoding(enc: string): this {
    this._encoding = enc;
    return this;
  }

  read(): unknown {
    if (!this._queue.length) {
      if (!this._ended && !this._reading) {
        this._reading = true;
        this._read();
      }
      if (this._ended) later(() => this._flow());
      return null;
    }
    const out = this._decode(this._queue.shift());
    if (!this._queue.length) later(() => this._flow());
    return out;
  }

  pipe<T extends { write(c: unknown): unknown; end?(): unknown }>(dest: T, opts: { end?: boolean } = {}): T {
    this.on("data", (c) => dest.write(c));
    if (opts.end !== false) this.on("end", () => dest.end?.());
    (dest as any).emit?.("pipe", this);
    return dest;
  }

  unpipe(): this {
    this.removeAllListeners("data");
    return this;
  }

  destroy(err?: unknown): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.readable = false;
    later(() => {
      if (err) this.emit("error", err);
      this.emit("close");
    });
    return this;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
    const queue: unknown[] = [];
    let done = false;
    let error: unknown = null;
    let wake: (() => void) | null = null;
    const poke = () => {
      wake?.();
      wake = null;
    };
    this.on("data", (c) => {
      queue.push(c);
      poke();
    });
    this.on("end", () => {
      done = true;
      poke();
    });
    this.on("close", () => {
      done = true;
      poke();
    });
    this.on("error", (e) => {
      error = e;
      poke();
    });
    try {
      for (;;) {
        if (queue.length) {
          yield queue.shift();
          continue;
        }
        if (error) throw error;
        if (done) return;
        await new Promise<void>((r) => (wake = r));
      }
    } finally {
      this.pause();
    }
  }

  static from(items: Iterable<unknown> | AsyncIterable<unknown>, opts: { objectMode?: boolean } = {}): Readable {
    const r = new Readable({ objectMode: opts.objectMode ?? true });
    (async () => {
      try {
        for await (const x of items as AsyncIterable<unknown>) r.push(x);
        r.push(null);
      } catch (e) {
        r.destroy(e);
      }
    })();
    return r;
  }
}

type WriteFn = (chunk: any, encoding: string, cb: (err?: unknown) => void) => void;

export class Writable extends EventEmitter {
  writable = true;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  private _writeImpl?: WriteFn;
  private _finalImpl?: (cb: (err?: unknown) => void) => void;

  constructor(opts: { write?: WriteFn; final?: (cb: (err?: unknown) => void) => void; objectMode?: boolean; decodeStrings?: boolean } = {}) {
    super();
    if (opts.write) this._writeImpl = opts.write.bind(this);
    if (opts.final) this._finalImpl = opts.final.bind(this);
  }

  _write(chunk: unknown, encoding: string, cb: (err?: unknown) => void): void {
    if (this._writeImpl) this._writeImpl(chunk, encoding, cb);
    else cb();
  }

  write(chunk: unknown, encoding?: string | ((e?: unknown) => void), cb?: (e?: unknown) => void): boolean {
    if (typeof encoding === "function") {
      cb = encoding;
      encoding = undefined;
    }
    if (this.writableEnded) {
      const err = new Error("write after end");
      later(() => (cb ? cb(err) : this.emit("error", err)));
      return false;
    }
    this._write(chunk, (encoding as string) ?? "utf8", (err) => {
      if (err) this.emit("error", err);
      cb?.(err);
    });
    return true;
  }

  end(chunk?: unknown, encoding?: string | (() => void), cb?: () => void): this {
    if (typeof chunk === "function") {
      cb = chunk as () => void;
      chunk = undefined;
    } else if (typeof encoding === "function") {
      cb = encoding;
      encoding = undefined;
    }
    if (chunk !== undefined && chunk !== null) this.write(chunk, encoding as string);
    if (this.writableEnded) return this;
    this.writableEnded = true;
    this.writable = false;
    const finish = () => {
      this.writableFinished = true;
      this.emit("finish");
      cb?.();
      this.emit("close");
    };
    later(() => (this._finalImpl ? this._finalImpl(() => finish()) : finish()));
    return this;
  }

  cork() {}
  uncork() {}
  setDefaultEncoding(): this {
    return this;
  }

  destroy(err?: unknown): this {
    this.destroyed = true;
    later(() => {
      if (err) this.emit("error", err);
      this.emit("close");
    });
    return this;
  }
}

export class Duplex extends Readable {
  writable = true;
  writableEnded = false;
  writableFinished = false;
  private _w: Writable;
  constructor(opts: any = {}) {
    super(opts);
    this._w = new Writable({
      write: (c: unknown, e: string, cb: (err?: unknown) => void) => this._write(c, e, cb),
      final: (cb: (err?: unknown) => void) => this._final(cb),
    });
    if (opts.write) this._write = opts.write.bind(this);
    if (opts.final) this._final = opts.final.bind(this);
    this._w.on("finish", () => {
      this.writableFinished = true;
      this.emit("finish");
    });
    this._w.on("error", (e) => this.emit("error", e));
  }
  _write(_c: unknown, _e: string, cb: (err?: unknown) => void): void {
    cb();
  }
  _final(cb: (err?: unknown) => void): void {
    cb();
  }
  write(chunk: unknown, encoding?: any, cb?: any): boolean {
    return this._w.write(chunk, encoding, cb);
  }
  end(chunk?: unknown, encoding?: any, cb?: any): this {
    this.writableEnded = true;
    this._w.end(chunk, encoding, cb);
    return this;
  }
}

export class Transform extends Duplex {
  private _transformImpl?: (chunk: unknown, enc: string, cb: (err?: unknown, out?: unknown) => void) => void;
  private _flushImpl?: (cb: (err?: unknown, out?: unknown) => void) => void;
  constructor(opts: any = {}) {
    super(opts);
    if (opts.transform) this._transformImpl = opts.transform.bind(this);
    if (opts.flush) this._flushImpl = opts.flush.bind(this);
  }
  _transform(chunk: unknown, enc: string, cb: (err?: unknown, out?: unknown) => void): void {
    if (this._transformImpl) this._transformImpl(chunk, enc, cb);
    else cb(undefined, chunk);
  }
  _flush(cb: (err?: unknown, out?: unknown) => void): void {
    if (this._flushImpl) this._flushImpl(cb);
    else cb();
  }
  _write(chunk: unknown, enc: string, cb: (err?: unknown) => void): void {
    this._transform(chunk, enc, (err, out) => {
      if (out !== undefined && out !== null) this.push(out);
      cb(err);
    });
  }
  _final(cb: (err?: unknown) => void): void {
    this._flush((err, out) => {
      if (out !== undefined && out !== null) this.push(out);
      this.push(null);
      cb(err);
    });
  }
  _read(): void {}
}

export class PassThrough extends Transform {}

export function finished(stream: EventEmitter, cb: (err?: unknown) => void) {
  let done = false;
  const end = (err?: unknown) => {
    if (done) return;
    done = true;
    cb(err);
  };
  stream.on("end", () => end());
  stream.on("finish", () => end());
  stream.on("error", (e) => end(e));
  stream.on("close", () => end());
  return () => undefined;
}

export function pipeline(...streams: any[]): any {
  const cb = typeof streams[streams.length - 1] === "function" ? streams.pop() : null;
  for (let i = 0; i < streams.length - 1; i++) streams[i].pipe(streams[i + 1]);
  const last = streams[streams.length - 1];
  if (cb) finished(last, cb);
  return last;
}

const promises = {
  pipeline: (...streams: any[]) => new Promise((ok, fail) => pipeline(...streams, (e?: unknown) => (e ? fail(e) : ok(undefined)))),
  finished: (s: EventEmitter) => new Promise((ok, fail) => finished(s, (e) => (e ? fail(e) : ok(undefined)))),
};

export function streamModule() {
  const Stream: any = Readable;
  Object.assign(Stream, { Readable, Writable, Duplex, Transform, PassThrough, Stream: Readable, pipeline, finished, promises });
  return Stream;
}
export { promises as streamPromises };
