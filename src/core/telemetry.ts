import { AsyncLocalStorage } from "node:async_hooks";

interface RunObserver {
  lease(state: "queued"|"acquired"|"released", ahead?:number):void;
  admit(provider: string): void;
  machine(provider: string, id: string, owned: boolean): void;
  sync(files: number, bytes: number): void;
  line?: (stream: string, message: string, step?: string) => void;
  signal: AbortSignal;
}

/** Keep concurrent tool invocations isolated, including detached work. */
export const observer = new AsyncLocalStorage<RunObserver>();
