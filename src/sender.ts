import type { Log } from "./log.ts";
import type { SlackPayload } from "./render.ts";

export const MIN_SEND_INTERVAL_MS = 1000;
export const SENDER_STATES = Symbol.for("opencode-slack-notify.sender-state");
export const MAX_RETRIES = 2;
export const RETRY_BASE_MS = 1000;
export const MAX_RETRY_AFTER_MS = 30_000;
const BODY_SNIPPET_CHARS = 200;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface SenderOptions {
  webhookUrl: string;
  timeoutSeconds: number;
  fetch?: FetchLike;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: Log;
  minIntervalMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  maxRetryAfterMs?: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Parse a Retry-After header (seconds) with a fallback and a hard cap. */
export function retryAfterMs(
  header: string | null | undefined,
  fallbackMs: number = RETRY_BASE_MS,
  maxMs: number = MAX_RETRY_AFTER_MS,
): number {
  if (header === null || header === undefined) return fallbackMs;
  const trimmed = header.trim();
  if (trimmed === "") return fallbackMs;
  const seconds = Number(trimmed);
  if (!Number.isFinite(seconds) || seconds < 0) return fallbackMs;
  return Math.min(seconds * 1000, maxMs);
}

interface QueueState {
  tail: Promise<void>;
  lastPostAt: number | undefined;
}

function queueStates(): Map<string, QueueState> {
  const global = globalThis as Record<symbol, unknown>;
  let states = global[SENDER_STATES] as Map<string, QueueState> | undefined;
  if (!(states instanceof Map)) {
    states = new Map<string, QueueState>();
    global[SENDER_STATES] = states;
  }
  return states;
}

function queueStateFor(webhookUrl: string): QueueState {
  const states = queueStates();
  let state = states.get(webhookUrl);
  if (!state) {
    state = { tail: Promise.resolve(), lastPostAt: undefined };
    states.set(webhookUrl, state);
  }
  return state;
}

/**
 * Serializes Slack incoming-webhook POSTs, spaces them at least minIntervalMs apart, and retries
 * HTTP 429 and 5xx responses. `send` never rejects: failures are logged without the webhook URL.
 * The queue and last-post time are shared process-wide per webhook URL, so several loaded plugin
 * instances posting to the same Slack webhook still respect the rate limit together.
 */
export class SlackSender {
  private readonly webhookUrl: string;
  private readonly timeoutSeconds: number;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: Log;
  private readonly minIntervalMs: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly maxRetryAfterMs: number;

  private readonly queue: QueueState;
  private stopped = false;

  constructor(options: SenderOptions) {
    this.webhookUrl = options.webhookUrl;
    this.queue = queueStateFor(options.webhookUrl);
    this.timeoutSeconds = options.timeoutSeconds;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.log = options.log ?? (() => {});
    this.minIntervalMs = options.minIntervalMs ?? MIN_SEND_INTERVAL_MS;
    this.maxRetries = options.maxRetries ?? MAX_RETRIES;
    this.retryBaseMs = options.retryBaseMs ?? RETRY_BASE_MS;
    this.maxRetryAfterMs = options.maxRetryAfterMs ?? MAX_RETRY_AFTER_MS;
  }

  /** Stop accepting queued sends and abort any later retry. In-flight requests may finish. */
  stop(): void {
    this.stopped = true;
  }

  /** Enqueue a payload. The returned promise resolves after the attempt completes and never rejects. */
  send(payload: SlackPayload): Promise<void> {
    if (this.stopped) {
      this.log("debug", "sender is stopped; dropping notification");
      return Promise.resolve();
    }

    const task = this.queue.tail.then(() => this.deliver(payload));
    const safe = task.catch((error) => {
      this.log("error", `unexpected Slack sender error: ${this.redact(errorMessage(error))}`);
    });
    this.queue.tail = safe;
    return safe;
  }

  private async deliver(payload: SlackPayload): Promise<void> {
    if (this.stopped) {
      this.log("debug", "sender is stopped; dropping queued notification");
      return;
    }

    const body = JSON.stringify(payload);

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (this.stopped) {
        this.log("debug", "sender stopped before the next Slack attempt");
        return;
      }

      await this.waitForSpacing();
      if (this.stopped) {
        this.log("debug", "sender stopped before posting to Slack");
        return;
      }

      let response: Response;
      this.queue.lastPostAt = this.now();
      try {
        response = await this.fetchImpl(this.webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          redirect: "error",
          signal: AbortSignal.timeout(this.timeoutSeconds * 1000),
        });
      } catch (error) {
        this.log("error", `Slack POST failed: ${this.redact(errorMessage(error))}`);
        return;
      }

      if (response.status >= 200 && response.status < 300) {
        this.log("debug", `Slack notification sent (HTTP ${response.status})`);
        return;
      }

      const retryable = response.status === 429 || (response.status >= 500 && response.status <= 599);
      if (retryable && attempt < this.maxRetries) {
        const delay = retryAfterMs(
          response.headers?.get("retry-after"),
          this.retryBaseMs,
          this.maxRetryAfterMs,
        );
        this.log(
          "warn",
          `Slack returned HTTP ${response.status}; retrying in ${delay}ms (retry ${attempt + 1}/${this.maxRetries})`,
        );
        await this.sleep(delay);
        continue;
      }

      const snippet = await this.bodySnippet(response);
      const attempts = attempt + 1;
      const suffix = attempts > 1 ? ` after ${attempts} attempts` : "";
      this.log("error", `Slack POST failed with HTTP ${response.status}${suffix}: ${snippet}`);
      return;
    }
  }

  private async waitForSpacing(): Promise<void> {
    if (this.queue.lastPostAt === undefined) return;
    const elapsed = this.now() - this.queue.lastPostAt;
    const wait = this.minIntervalMs - elapsed;
    if (wait > 0) await this.sleep(wait);
  }

  private async bodySnippet(response: Response): Promise<string> {
    try {
      const body = await response.text();
      const clean = this.redact(body);
      if (clean === "") return "(empty response body)";
      if (clean.length <= BODY_SNIPPET_CHARS) return clean;
      return `${clean.slice(0, BODY_SNIPPET_CHARS - 1)}…`;
    } catch {
      return "(could not read response body)";
    }
  }

  private redact(text: string): string {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!this.webhookUrl) return clean;
    return clean.split(this.webhookUrl).join("[redacted]");
  }
}
