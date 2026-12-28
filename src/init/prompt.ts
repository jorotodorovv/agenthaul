class InitCancelledError extends Error {
  constructor(message = "Setup cancelled.") {
    super(message);
    this.name = "InitCancelledError";
  }
}

export interface PromptIO {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  signal?: AbortSignal;
}

interface SelectChoice<T extends string> {
  value: T;
  label: string;
  description?: string;
  note?: string;
  recommended?: boolean;
  aliases?: readonly string[];
}

interface TextOptions {
  defaultValue?: string;
  placeholder?: string;
  validate?: (value: string) => string | undefined;
}

interface SecretOptions {
  required?: boolean;
  hint?: string;
  hasExisting?: boolean;
}

export interface Prompter {
  select<T extends string>(question: string, choices: readonly SelectChoice<T>[], defaultValue: T): Promise<T>;
  text(question: string, options?: TextOptions): Promise<string>;
  secret(question: string, options?: SecretOptions): Promise<string>;
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  close(): void;
}

interface TtyReadable extends NodeJS.ReadableStream {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => void;
}

/** Zero-dependency interactive prompter writing to stderr by default (keeping stdout clean for results). */
export function createPrompter(io: PromptIO = { input: process.stdin, output: process.stderr }): Prompter {
  const { input, output, signal } = io;
  let buffer = "";
  let ended = false;
  let closed = false;
  let waiter: (() => void) | undefined;

  const wake = () => {
    const fn = waiter;
    waiter = undefined;
    fn?.();
  };

  const onAbort = () => {
    wake();
  };

  const onData = (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    wake();
  };

  const onEnd = () => {
    ended = true;
    wake();
  };

  signal?.addEventListener("abort", onAbort, { once: true });
  input.on("data", onData);
  input.on("end", onEnd);
  input.on("close", onEnd);
  if (typeof (input as { resume?: () => void }).resume === "function") {
    (input as { resume: () => void }).resume();
  }

  const waitForData = async (): Promise<void> => {
    if (ended || closed || signal?.aborted) return;
    await new Promise<void>((resolve) => {
      waiter = resolve;
    });
  };

  const readLine = async (): Promise<string> => {
    for (;;) {
      if (signal?.aborted) throw new InitCancelledError();
      const nl = buffer.search(/\r?\n/);
      if (nl >= 0) {
        const line = buffer.slice(0, nl);
        const step = buffer[nl] === "\r" && buffer[nl + 1] === "\n" ? 2 : 1;
        buffer = buffer.slice(nl + step);
        return line;
      }
      if (ended || closed) {
        if (buffer.length > 0) {
          const line = buffer;
          buffer = "";
          return line;
        }
        throw new InitCancelledError("Input closed before setup completed.");
      }
      await waitForData();
    }
  };

  const readMaskedLine = async (): Promise<string> => {
    if (signal?.aborted) throw new InitCancelledError();
    const tty = input as TtyReadable;
    if (!tty.isTTY || typeof tty.setRawMode !== "function") {
      const line = await readLine();
      output.write("\n");
      return line;
    }

    let value = "";
    const consumeChunk = (text: string): { done: true; result: string } | { done: true; cancelled: true } | { done: false } => {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === undefined) continue;
        const code = ch.charCodeAt(0);
        if (ch === "\x03") {
          output.write("^C\n");
          return { done: true, cancelled: true };
        }
        if (ch === "\r" || ch === "\n") {
          if (ch === "\r" && text[i + 1] === "\n") i++;
          const remainder = text.slice(i + 1);
          if (remainder) buffer = remainder + buffer;
          output.write("\n");
          return { done: true, result: value };
        }
        if (ch === "\x7f" || ch === "\b") {
          if (value.length > 0) {
            value = value.slice(0, -1);
            output.write("\b \b");
          }
          continue;
        }
        if (code < 32) continue;
        value += ch;
        output.write("*");
      }
      return { done: false };
    };

    if (buffer.length > 0) {
      const pending = buffer;
      buffer = "";
      const outcome = consumeChunk(pending);
      if (outcome.done) {
        if ("cancelled" in outcome) throw new InitCancelledError();
        return outcome.result;
      }
    }

    input.off("data", onData);
    tty.setRawMode(true);
    try {
      return await new Promise<string>((resolve, reject) => {
        const cleanup = () => {
          input.off("data", onRaw);
          input.off("end", onRawEnd);
          input.off("close", onRawEnd);
          signal?.removeEventListener("abort", onRawAbort);
        };
        const onRawAbort = () => {
          cleanup();
          reject(new InitCancelledError());
        };
        const onRawEnd = () => {
          cleanup();
          reject(new InitCancelledError("Input closed before setup completed."));
        };
        const onRaw = (chunk: Buffer | string) => {
          const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
          const outcome = consumeChunk(text);
          if (outcome.done) {
            cleanup();
            if ("cancelled" in outcome) reject(new InitCancelledError());
            else resolve(outcome.result);
          }
        };
        signal?.addEventListener("abort", onRawAbort, { once: true });
        input.on("data", onRaw);
        input.on("end", onRawEnd);
        input.on("close", onRawEnd);
      });
    } finally {
      try {
        tty.setRawMode(false);
      } catch {
        // Stream may already be closed.
      }
      if (!closed) input.on("data", onData);
    }
  };

  return {
    async select<T extends string>(
      question: string,
      choices: readonly SelectChoice<T>[],
      defaultValue: T,
    ): Promise<T> {
      const defaultIndex = Math.max(
        1,
        choices.findIndex((c) => c.value === defaultValue) + 1,
      );
      output.write(`\n${question}\n`);
      for (const [idx, choice] of choices.entries()) {
        const tag = choice.recommended ? " (recommended)" : "";
        output.write(`  ${idx + 1}. ${choice.label}${tag}${choice.description ? ` — ${choice.description}` : ""}\n`);
        if (choice.note) output.write(`     ${choice.note}\n`);
      }

      for (;;) {
        output.write(`Choose [1-${choices.length}] (default ${defaultIndex}): `);
        const answer = (await readLine()).trim();
        if (!answer) return defaultValue;
        const asNum = Number(answer);
        if (Number.isInteger(asNum) && asNum >= 1 && asNum <= choices.length) {
          const hit = choices[asNum - 1];
          if (hit) return hit.value;
        }
        const lower = answer.toLowerCase();
        const byValue = choices.find(
          (c) => c.value.toLowerCase() === lower || c.label.toLowerCase() === lower || c.aliases?.includes(lower),
        );
        if (byValue) return byValue.value;
        output.write(`Please enter a number between 1 and ${choices.length}.\n`);
      }
    },

    async text(question: string, options: TextOptions = {}): Promise<string> {
      const suffix = options.defaultValue
        ? ` [${options.defaultValue}]`
        : options.placeholder
          ? ` (${options.placeholder})`
          : "";
      for (;;) {
        output.write(`${question}${suffix}: `);
        const raw = (await readLine()).trim();
        const value = raw || options.defaultValue || "";
        const error = options.validate?.(value);
        if (error) {
          output.write(`${error}\n`);
          continue;
        }
        return value;
      }
    },

    async secret(question: string, options: SecretOptions = {}): Promise<string> {
      if (options.hint) output.write(`  ${options.hint}\n`);
      const suffix = options.hasExisting ? " [press Enter to keep existing]" : "";
      for (;;) {
        output.write(`${question}${suffix}: `);
        const value = (await readMaskedLine()).trim();
        if (!value && options.required && !options.hasExisting) {
          output.write("A value is required.\n");
          continue;
        }
        return value;
      }
    },

    async confirm(question: string, defaultYes = true): Promise<boolean> {
      const hint = defaultYes ? "[Y/n]" : "[y/N]";
      for (;;) {
        output.write(`${question} ${hint}: `);
        const answer = (await readLine()).trim().toLowerCase();
        if (!answer) return defaultYes;
        if (answer === "y" || answer === "yes") return true;
        if (answer === "n" || answer === "no") return false;
        output.write("Please answer y or n.\n");
      }
    },

    close(): void {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("close", onEnd);
      if (typeof (input as { pause?: () => void }).pause === "function") {
        (input as { pause: () => void }).pause();
      }
      wake();
    },
  };
}
