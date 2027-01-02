import { AsyncLocalStorage } from "node:async_hooks";
import type { RunObserver } from "../shared/dashboard/host.js";

/** Keep concurrent tool invocations isolated, including detached work. */
export const observer = new AsyncLocalStorage<RunObserver>();
