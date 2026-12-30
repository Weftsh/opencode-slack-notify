import { beforeEach, describe, expect, test } from "bun:test";
import type { Log, LogLevel } from "../src/log.ts";
import {
  MAX_RETRY_AFTER_MS,
  SENDER_STATES,
  SlackSender,
  retryAfterMs,
  type FetchLike,
} from "../src/sender.ts";

beforeEach(() => {
  const states = (globalThis as Record<symbol, unknown>)[SENDER_STATES];
  if (states instanceof Map) states.clear();
});

const WEBHOOK_URL = "https://hooks.slack.example/services/T000/B000/SECRETVALUE";

function fakeClock(start = 0) {
  let time = start;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    advance: (ms: number) => {
      time += ms;
    },
    sleeps,
    get time() {
      return time;
    },
  };
}

function captureLog() {
  const lines: Array<{ level: LogLevel; message: string }> = [];
  const log: Log = (level, message) => lines.push({ level, message });
  return { lines, log };
}

function textResponse(status: number, body = "", headers: Record<string, string> = {}): Response {
  return new Response(body === "" && status === 204 ? null : body, { status, headers });
}

function fakeSender(
  fetchImpl: FetchLike,
  options: {
    clock?: ReturnType<typeof fakeClock>;
    log?: Log;
    timeoutSeconds?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {},
) {
  const clock = options.clock ?? fakeClock();
  const captured = captureLog();
  const sender = new SlackSender({
    webhookUrl: WEBHOOK_URL,
    timeoutSeconds: options.timeoutSeconds ?? 10,
    fetch: fetchImpl,
    now: clock.now,
    sleep: options.sleep ?? clock.sleep,
    log: options.log ?? captured.log,
  });
  return { sender, clock, ...captured };
}

describe("retryAfterMs", () => {
  test("parses seconds, caps at 30 seconds and falls back to 1 second", () => {
    expect(retryAfterMs("5")).toBe(5000);
    expect(retryAfterMs("2.5")).toBe(2500);
    expect(retryAfterMs("0")).toBe(0);
    expect(retryAfterMs("60")).toBe(MAX_RETRY_AFTER_MS);
    expect(retryAfterMs(" 4 ")).toBe(4000);
    expect(retryAfterMs(null)).toBe(1000);
    expect(retryAfterMs(undefined)).toBe(1000);
    expect(retryAfterMs("")).toBe(1000);
    expect(retryAfterMs("-1")).toBe(1000);
    expect(retryAfterMs("soon")).toBe(1000);
    expect(retryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT")).toBe(1000);
  });
});

describe("SlackSender", () => {
  test("POSTs JSON with a timeout signal, no redirects, and resolves on 2xx", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const { sender, lines } = fakeSender(async (url, init) => {
      calls.push({ url, init });
      return textResponse(200, "ok");
    });

    await sender.send({ text: "hello", username: "OpenCode" });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(WEBHOOK_URL);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.redirect).toBe("error");
    expect(calls[0]!.init.headers).toEqual({ "content-type": "application/json" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ text: "hello", username: "OpenCode" });
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(lines.some((entry) => entry.level === "error")).toBe(false);
  });

  test("serializes queued messages and keeps at least 1000 ms between posts", async () => {
    const startTimes: number[] = [];
    const { sender, clock } = fakeSender(async () => {
      startTimes.push(clock.now());
      return textResponse(200, "ok");
    });

    await Promise.all([sender.send({ text: "one" }), sender.send({ text: "two" })]);
    expect(startTimes).toEqual([0, 1000]);
    expect(clock.sleeps).toEqual([1000]);
  });

  test("does not delay a message that arrives after the spacing window", async () => {
    const startTimes: number[] = [];
    const { sender, clock } = fakeSender(async () => {
      startTimes.push(clock.now());
      return textResponse(200, "ok");
    });

    await sender.send({ text: "one" });
    clock.advance(1500);
    await sender.send({ text: "two" });
    expect(startTimes).toEqual([0, 1500]);
    expect(clock.sleeps).toEqual([]);
  });

  test("does not start the next queued post until the first response settles", async () => {
    const startTimes: number[] = [];
    let releaseFirst!: (response: Response) => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    const { sender, clock } = fakeSender(async () => {
      startTimes.push(clock.now());
      call++;
      if (call === 1) {
        firstStarted();
        return await firstResponse;
      }
      return textResponse(200, "ok");
    });

    const one = sender.send({ text: "one" });
    const two = sender.send({ text: "two" });
    await started;
    expect(startTimes).toEqual([0]);

    releaseFirst(textResponse(200, "ok"));
    await Promise.all([one, two]);
    expect(startTimes).toEqual([0, 1000]);
  });

  test("retries 5xx twice with the 1 second fallback, then succeeds", async () => {
    const startTimes: number[] = [];
    const statuses = [500, 503, 200];
    const { sender, clock, lines } = fakeSender(async () => {
      startTimes.push(clock.now());
      return textResponse(statuses.shift()!);
    });

    await sender.send({ text: "hello" });

    expect(startTimes).toEqual([0, 1000, 2000]);
    expect(clock.sleeps).toEqual([1000, 1000]);
    expect(lines.filter((entry) => entry.level === "warn")).toHaveLength(2);
    expect(lines.some((entry) => entry.level === "error")).toBe(false);
  });

  test("honors Retry-After seconds on 429 and caps it at 30 seconds", async () => {
    const startTimes: number[] = [];
    const responses = [
      textResponse(429, "rate limited", { "retry-after": "2.5" }),
      textResponse(429, "still limited", { "retry-after": "60" }),
      textResponse(200, "ok"),
    ];
    const { sender, clock } = fakeSender(async () => {
      startTimes.push(clock.now());
      return responses.shift()!;
    });

    await sender.send({ text: "hello" });

    expect(startTimes).toEqual([0, 2500, 32_500]);
    expect(clock.sleeps).toEqual([2500, 30_000]);
  });

  test("gives up after two retries and logs the final status and a body snippet without the webhook URL", async () => {
    let calls = 0;
    const longBody = `invalid_payload ${"x".repeat(400)} ${WEBHOOK_URL}`;
    const { sender, clock, lines } = fakeSender(async () => {
      calls++;
      return textResponse(503, longBody);
    });

    await sender.send({ text: "hello" });

    expect(calls).toBe(3);
    expect(clock.sleeps).toEqual([1000, 1000]);
    const errors = lines.filter((entry) => entry.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("HTTP 503");
    expect(errors[0]!.message).toContain("after 3 attempts");
    expect(errors[0]!.message).toContain("invalid_payload");
    expect(errors[0]!.message).toContain("…");
    expect(errors[0]!.message).not.toContain(WEBHOOK_URL);
    expect(errors[0]!.message.length).toBeLessThan(400);
    for (const entry of lines) expect(entry.message).not.toContain(WEBHOOK_URL);
  });

  test("does not retry non-retryable 4xx or 3xx responses", async () => {
    for (const status of [400, 404, 302]) {
      let calls = 0;
      const { sender, lines } = fakeSender(async () => {
        calls++;
        return textResponse(status, "no_retry");
      });
      await sender.send({ text: "hello" });
      expect(calls).toBe(1);
      const errors = lines.filter((entry) => entry.level === "error");
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toContain(`HTTP ${status}`);
      expect(errors[0]!.message).toContain("no_retry");
    }
  });

  test("treats network errors as final failures, redacts the URL and never rejects", async () => {
    let calls = 0;
    const { sender, lines } = fakeSender(async () => {
      calls++;
      throw new Error(`connect ECONNREFUSED ${WEBHOOK_URL}`);
    });

    await expect(sender.send({ text: "hello" })).resolves.toBeUndefined();
    expect(calls).toBe(1);
    const errors = lines.filter((entry) => entry.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain("ECONNREFUSED");
    expect(errors[0]!.message).toContain("[redacted]");
    expect(errors[0]!.message).not.toContain(WEBHOOK_URL);
  });

  test("never rejects even when injected sleep throws unexpectedly", async () => {
    const { sender, lines } = fakeSender(
      async () => textResponse(500, "broken"),
      {
        sleep: async () => {
          throw new Error("timer exploded");
        },
      },
    );

    await expect(sender.send({ text: "hello" })).resolves.toBeUndefined();
    expect(lines.some((entry) => entry.message.includes("unexpected Slack sender error"))).toBe(true);
    expect(lines.some((entry) => entry.message.includes(WEBHOOK_URL))).toBe(false);
  });

  test("continues with the next queued message after a failed one, still spaced by one second", async () => {
    const startTimes: number[] = [];
    const statuses = [400, 200];
    const { sender, clock } = fakeSender(async () => {
      startTimes.push(clock.now());
      return textResponse(statuses.shift()!, "body");
    });

    await Promise.all([sender.send({ text: "bad" }), sender.send({ text: "good" })]);
    expect(startTimes).toEqual([0, 1000]);
  });

  test("stop() drops new sends and queued sends that have not started", async () => {
    let calls = 0;
    let releaseFirst!: (response: Response) => void;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const firstResponse = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    const { sender, lines } = fakeSender(async () => {
      calls++;
      if (calls === 1) {
        firstStarted();
        return await firstResponse;
      }
      return textResponse(200, "ok");
    });

    const one = sender.send({ text: "one" });
    const two = sender.send({ text: "two" });
    await started;
    sender.stop();
    releaseFirst(textResponse(200, "ok"));

    await expect(sender.send({ text: "three" })).resolves.toBeUndefined();
    await Promise.all([one, two]);
    expect(calls).toBe(1);
    expect(lines.some((entry) => entry.message.includes("sender is stopped"))).toBe(true);
  });

  test("stop() prevents further retry attempts", async () => {
    let sender!: SlackSender;
    const clock = fakeClock();
    let calls = 0;
    sender = new SlackSender({
      webhookUrl: WEBHOOK_URL,
      timeoutSeconds: 10,
      fetch: async () => {
        calls++;
        return textResponse(500, "retry me");
      },
      now: clock.now,
      sleep: async (ms) => {
        clock.advance(ms);
        sender.stop();
      },
      log: () => {},
    });

    await sender.send({ text: "hello" });
    expect(calls).toBe(1);
  });
});

describe("SlackSender shared queue", () => {
  test("shares one queue and spacing across senders for the same webhook URL, separately per URL", async () => {
    const clock = fakeClock();
    const starts: Array<{ url: string; at: number }> = [];
    const fetchImpl: FetchLike = async (url) => {
      starts.push({ url, at: clock.now() });
      return textResponse(200, "ok");
    };
    const make = (url: string) =>
      new SlackSender({
        webhookUrl: url,
        timeoutSeconds: 10,
        fetch: fetchImpl,
        now: clock.now,
        sleep: clock.sleep,
        minIntervalMs: 1000,
      });
    const a = make(WEBHOOK_URL);
    const b = make(WEBHOOK_URL);
    const otherUrl = "https://hooks.slack.example/services/T000/B000/OTHER";
    const c = make(otherUrl);

    await Promise.all([a.send({ text: "a1" }), b.send({ text: "b1" }), a.send({ text: "a2" })]);
    expect(starts).toEqual([
      { url: WEBHOOK_URL, at: 0 },
      { url: WEBHOOK_URL, at: 1000 },
      { url: WEBHOOK_URL, at: 2000 },
    ]);
    expect(clock.sleeps).toEqual([1000, 1000]);

    await c.send({ text: "c1" });
    expect(starts.at(-1)).toEqual({ url: otherUrl, at: 2000 });
    expect(clock.sleeps).toEqual([1000, 1000]);
  });

  test("a second sender waits for the first sender's in-flight post and spacing", async () => {
    const clock = fakeClock();
    const release = deferred();
    let inFlight = 0;
    let maxInFlight = 0;
    const starts: number[] = [];
    const fetchImpl: FetchLike = async () => {
      starts.push(clock.now());
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await release.promise;
      inFlight--;
      return textResponse(200, "ok");
    };
    const make = () =>
      new SlackSender({
        webhookUrl: WEBHOOK_URL,
        timeoutSeconds: 10,
        fetch: fetchImpl,
        now: clock.now,
        sleep: clock.sleep,
        minIntervalMs: 1000,
      });
    const first = make();
    const second = make();
    const p1 = first.send({ text: "one" });
    const p2 = second.send({ text: "two" });
    await Promise.resolve();
    await Promise.resolve();
    expect(starts).toEqual([0]);
    expect(maxInFlight).toBe(1);
    release.resolve();
    await Promise.all([p1, p2]);
    expect(starts).toEqual([0, 1000]);
    expect(maxInFlight).toBe(1);
    expect(clock.sleeps).toEqual([1000]);
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
