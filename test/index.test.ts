import { describe, expect, test, spyOn } from "bun:test";
import plugin from "../src/index.ts";

const ENV = "SLACK_NOTIFY_TEST_WEBHOOK_ENV";

function captureConsole(method: "log" | "error", onLine?: (line: string) => void) {
  const lines: string[] = [];
  const spy = spyOn(console, method).mockImplementation((...args: unknown[]) => {
    const line = args.map((arg) => String(arg)).join(" ");
    lines.push(line);
    onLine?.(line);
  });
  return {
    lines,
    restore: () => spy.mockRestore(),
  };
}

function fakeContext(options: Record<string, unknown>, subscribe: (options: any) => AsyncIterable<unknown>) {
  const subscribeCalls: any[] = [];
  const sessionCalls: string[] = [];
  const ctx = {
    options,
    event: {
      subscribe: (subscribeOptions: any) => {
        subscribeCalls.push(subscribeOptions);
        return subscribe(subscribeOptions);
      },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        sessionCalls.push(sessionID);
        return {
          id: sessionID,
          agent: "builder",
          title: "[gh issue #12] builder: Some title",
          metadata: {
            source: "opencode-github-triggers",
            repo: "Weftsh/mill",
            rule: "issue-build",
            kind: "issue",
            number: 12,
            sha: "",
          },
        };
      },
    },
  };
  return { ctx, subscribeCalls, sessionCalls };
}

describe("opencode-slack-notify plugin", () => {
  test("has the expected plugin id", () => {
    expect(plugin.id).toBe("opencode-slack-notify");
  });

  test("logs invalid configuration, does not throw and does not subscribe", async () => {
    const errorConsole = captureConsole("error");
    try {
      const { ctx, subscribeCalls } = fakeContext({ bogus: true }, () => {
        throw new Error("should not subscribe");
      });
      const cleanup = await plugin.setup(ctx as never);
      expect(cleanup).toBeUndefined();
      expect(subscribeCalls).toEqual([]);
      expect(errorConsole.lines).toHaveLength(1);
      expect(errorConsole.lines[0]).toContain("[slack-notify] invalid configuration:");
      expect(errorConsole.lines[0]).toContain('unknown option "bogus"');
    } finally {
      errorConsole.restore();
    }
  });

  test("logs an error naming the env var and disables notifications when it is missing or empty", async () => {
    const previous = process.env[ENV];
    const errorConsole = captureConsole("error");
    try {
      for (const value of [undefined, "", "   "]) {
        if (value === undefined) delete process.env[ENV];
        else process.env[ENV] = value;
        errorConsole.lines.length = 0;

        const { ctx, subscribeCalls } = fakeContext({ webhookEnv: ENV }, () => {
          throw new Error("should not subscribe");
        });
        const cleanup = await plugin.setup(ctx as never);
        expect(cleanup).toBeUndefined();
        expect(subscribeCalls).toEqual([]);
        expect(errorConsole.lines).toHaveLength(1);
        expect(errorConsole.lines[0]).toContain("[slack-notify]");
        expect(errorConsole.lines[0]).toContain(ENV);
        expect(errorConsole.lines[0]).toContain("missing or empty");
      }
    } finally {
      errorConsole.restore();
      if (previous === undefined) delete process.env[ENV];
      else process.env[ENV] = previous;
    }
  });

  test("subscribes with configured types and signal in the background and cleanup aborts", async () => {
    const previous = process.env[ENV];
    const webhookUrl = "https://hooks.slack.example/services/T000/B000/SECRET";
    process.env[ENV] = webhookUrl;

    const logConsole = captureConsole("log");
    const errorConsole = captureConsole("error");
    try {
      let streamSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        streamSettled = resolve;
      });

      const { ctx, subscribeCalls } = fakeContext(
        { webhookEnv: ENV, events: ["session.execution.succeeded"], sources: ["opencode-github-triggers"] },
        (options) => ({
          [Symbol.asyncIterator]() {
            return {
              next: () =>
                new Promise<IteratorResult<unknown>>((_, reject) => {
                  const signal = options?.signal as AbortSignal | undefined;
                  const fail = () => {
                    streamSettled();
                    reject(new Error("aborted"));
                  };
                  if (!signal) {
                    reject(new Error("expected an AbortSignal"));
                    return;
                  }
                  if (signal.aborted) fail();
                  else signal.addEventListener("abort", fail, { once: true });
                }),
              return: async () => ({ done: true as const, value: undefined }),
            };
          },
        }),
      );

      const cleanup = await plugin.setup(ctx as never);
      expect(cleanup).toBeTypeOf("function");
      expect(subscribeCalls).toHaveLength(1);
      expect(subscribeCalls[0]!.types).toEqual(["session.execution.succeeded"]);
      expect(subscribeCalls[0]!.signal).toBeInstanceOf(AbortSignal);
      expect(subscribeCalls[0]!.signal.aborted).toBe(false);

      expect(logConsole.lines.some((line) => line.includes("[slack-notify] notifying Slack"))).toBe(true);
      expect(logConsole.lines.join("\n")).not.toContain(webhookUrl);

      expect(cleanup).toBeTypeOf("function");
      await (cleanup as () => void)();
      expect(subscribeCalls[0]!.signal.aborted).toBe(true);
      await settled;
      await Promise.resolve();
      expect(errorConsole.lines).toEqual([]);
    } finally {
      logConsole.restore();
      errorConsole.restore();
      if (previous === undefined) delete process.env[ENV];
      else process.env[ENV] = previous;
    }
  });

  test("logs a warning when the event stream fails, without logging the webhook URL", async () => {
    const previous = process.env[ENV];
    const webhookUrl = "https://hooks.slack.example/services/T000/B000/SECRET";
    process.env[ENV] = webhookUrl;

    const logConsole = captureConsole("log");
    let warned!: () => void;
    const warning = new Promise<void>((resolve) => {
      warned = resolve;
    });
    const errorConsole = captureConsole("error", (line) => {
      if (line.includes("event subscription failed")) warned();
    });

    try {
      const { ctx } = fakeContext({ webhookEnv: ENV }, () => ({
        [Symbol.asyncIterator]() {
          return {
            next: async () => {
              throw new Error("stream exploded");
            },
            return: async () => ({ done: true as const, value: undefined }),
          };
        },
      }));

      const cleanup = await plugin.setup(ctx as never);
      await warning;

      expect(errorConsole.lines).toHaveLength(1);
      expect(errorConsole.lines[0]).toContain("[slack-notify]");
      expect(errorConsole.lines[0]).toContain("event subscription failed: stream exploded");
      expect(errorConsole.lines[0]).not.toContain(webhookUrl);
      expect(cleanup).toBeTypeOf("function");
      await (cleanup as () => void)();
    } finally {
      logConsole.restore();
      errorConsole.restore();
      if (previous === undefined) delete process.env[ENV];
      else process.env[ENV] = previous;
    }
  });

  test("does not warn for a stream error after cleanup aborted the subscription", async () => {
    const previous = process.env[ENV];
    process.env[ENV] = "https://hooks.slack.example/services/T000/B000/SECRET";

    const logConsole = captureConsole("log");
    const errorConsole = captureConsole("error");
    try {
      let aborted!: () => void;
      const streamAborted = new Promise<void>((resolve) => {
        aborted = resolve;
      });
      const { ctx } = fakeContext({ webhookEnv: ENV }, (options) => ({
        [Symbol.asyncIterator]() {
          return {
            next: () =>
              new Promise<IteratorResult<unknown>>((_, reject) => {
                const signal = options?.signal as AbortSignal;
                const fail = () => {
                  aborted();
                  reject(new Error("aborted"));
                };
                if (signal.aborted) fail();
                else signal.addEventListener("abort", fail, { once: true });
              }),
            return: async () => ({ done: true as const, value: undefined }),
          };
        },
      }));

      const cleanup = await plugin.setup(ctx as never);
      (cleanup as () => void)();
      await streamAborted;
      await Promise.resolve();
      await Promise.resolve();
      expect(errorConsole.lines).toEqual([]);
    } finally {
      logConsole.restore();
      errorConsole.restore();
      if (previous === undefined) delete process.env[ENV];
      else process.env[ENV] = previous;
    }
  });

  test("wires server events through session lookup and the Slack sender", async () => {
    const previousEnv = process.env[ENV];
    const originalFetch = globalThis.fetch;
    const webhookUrl = "https://hooks.slack.example/services/T000/B000/SECRET";
    process.env[ENV] = webhookUrl;

    const logConsole = captureConsole("log");
    const errorConsole = captureConsole("error");
    const fetchCalls: Array<{ url: string; init: RequestInit }> = [];
    let fetchCalled!: () => void;
    const didFetch = new Promise<void>((resolve) => {
      fetchCalled = resolve;
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), init: init ?? {} });
      fetchCalled();
      return new Response("ok", { status: 200 });
    }) as typeof fetch;

    try {
      const { ctx, sessionCalls } = fakeContext(
        { webhookEnv: ENV, sources: ["opencode-github-triggers"] },
        () =>
          (async function* () {
            yield {
              type: "session.execution.succeeded",
              data: { sessionID: "ses_wired" },
            };
          })(),
      );

      const cleanup = await plugin.setup(ctx as never);
      await didFetch;

      expect(sessionCalls).toEqual(["ses_wired"]);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]!.url).toBe(webhookUrl);
      expect(fetchCalls[0]!.init.method).toBe("POST");
      expect(fetchCalls[0]!.init.redirect).toBe("error");
      const payload = JSON.parse(String(fetchCalls[0]!.init.body));
      expect(payload.text).toBe(
        [
          ":white_check_mark: *builder* succeeded — <https://github.com/Weftsh/mill/issues/12|Weftsh/mill#12> issue: Some title",
          "Session: ses_wired",
        ].join("\n"),
      );
      expect(errorConsole.lines).toEqual([]);
      expect(logConsole.lines.join("\n")).not.toContain(webhookUrl);
      await (cleanup as () => void)();
    } finally {
      globalThis.fetch = originalFetch;
      logConsole.restore();
      errorConsole.restore();
      if (previousEnv === undefined) delete process.env[ENV];
      else process.env[ENV] = previousEnv;
    }
  });
});
