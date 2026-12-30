export const SUPPORTED_EVENTS = [
  "session.created",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
] as const;

export type NotifyEventType = (typeof SUPPORTED_EVENTS)[number];

export const DEFAULT_EVENTS: readonly NotifyEventType[] = [
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
];

export const DEFAULT_WEBHOOK_ENV = "SLACK_WEBHOOK_URL";
export const DEFAULT_TIMEOUT_SECONDS = 10;

export interface Config {
  webhookEnv: string;
  events: NotifyEventType[];
  sources?: string[];
  username?: string;
  iconEmoji?: string;
  channel?: string;
  timeoutSeconds: number;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

const TOP_KEYS = new Set([
  "webhookEnv",
  "events",
  "sources",
  "username",
  "iconEmoji",
  "channel",
  "timeoutSeconds",
]);

function fail(message: string): never {
  throw new ConfigError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkKeys(obj: Record<string, unknown>): void {
  for (const key of Object.keys(obj)) {
    if (!TOP_KEYS.has(key)) fail(`options: unknown option "${key}"`);
  }
}

function text(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") fail(`${where} must be a non-empty string`);
  return value.trim();
}

function optionalText(value: unknown, where: string): string | undefined {
  return value === undefined ? undefined : text(value, where);
}

export function isSupportedEvent(value: unknown): value is NotifyEventType {
  return typeof value === "string" && (SUPPORTED_EVENTS as readonly string[]).includes(value);
}

function normalizeEvents(raw: unknown): NotifyEventType[] {
  if (raw === undefined) return [...DEFAULT_EVENTS];
  if (!Array.isArray(raw) || raw.length === 0) {
    fail(`events must be a non-empty array of supported event names (${SUPPORTED_EVENTS.join(", ")})`);
  }

  const events: NotifyEventType[] = [];
  for (let index = 0; index < raw.length; index++) {
    const value = raw[index];
    if (!isSupportedEvent(value)) {
      fail(
        `events[${index}] is not a supported event (${JSON.stringify(value) ?? String(value)}); ` +
          `supported events: ${SUPPORTED_EVENTS.join(", ")}`,
      );
    }
    if (!events.includes(value)) events.push(value);
  }
  return events;
}

function normalizeSources(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) fail("sources must be an array of non-empty strings");

  const sources: string[] = [];
  for (let index = 0; index < raw.length; index++) {
    const source = text(raw[index], `sources[${index}]`);
    if (!sources.includes(source)) sources.push(source);
  }
  return sources;
}

function normalizeTimeout(raw: unknown): number {
  if (raw === undefined) return DEFAULT_TIMEOUT_SECONDS;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 60) {
    fail("timeoutSeconds must be a whole number from 1 to 60");
  }
  return raw;
}

export function normalizeConfig(raw: unknown = {}): Config {
  if (raw === undefined) raw = {};
  if (!isRecord(raw)) fail("options must be an object");

  checkKeys(raw);

  return {
    webhookEnv: raw.webhookEnv === undefined ? DEFAULT_WEBHOOK_ENV : text(raw.webhookEnv, "webhookEnv"),
    events: normalizeEvents(raw.events),
    sources: normalizeSources(raw.sources),
    username: optionalText(raw.username, "username"),
    iconEmoji: optionalText(raw.iconEmoji, "iconEmoji"),
    channel: optionalText(raw.channel, "channel"),
    timeoutSeconds: normalizeTimeout(raw.timeoutSeconds),
  };
}
