// The npm "events" package (Node's EventEmitter for browsers) ships no types of its own.
declare module "events" {
  export class EventEmitter {
    static defaultMaxListeners: number;
    on(event: string | symbol, listener: (...args: any[]) => void): this;
    addListener(event: string | symbol, listener: (...args: any[]) => void): this;
    once(event: string | symbol, listener: (...args: any[]) => void): this;
    off(event: string | symbol, listener: (...args: any[]) => void): this;
    removeListener(event: string | symbol, listener: (...args: any[]) => void): this;
    removeAllListeners(event?: string | symbol): this;
    emit(event: string | symbol, ...args: any[]): boolean;
    listenerCount(event: string | symbol): number;
    listeners(event: string | symbol): ((...args: any[]) => void)[];
    setMaxListeners(n: number): this;
    prependListener(event: string | symbol, listener: (...args: any[]) => void): this;
  }
  export default EventEmitter;
}
