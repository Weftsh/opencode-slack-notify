import { isSupportedEvent, type Config, type NotifyEventType } from "./config.ts";
import type { Log } from "./log.ts";
import {
  renderMessage,
  renderPayload,
  type RenderError,
  type SessionLike,
  type SlackPayload,
} from "./render.ts";

export interface NotifyEvent {
  readonly id?: unknown;
  readonly type: string;
  readonly data?: {
    readonly sessionID?: unknown;
    readonly error?: unknown;
    readonly reason?: unknown;
  } | null;
}

/** Process-wide claim of handled event ids, shared by every plugin instance in the server. */
export const SEEN_EVENTS = Symbol.for("opencode-slack-notify.seen");
export const MAX_SEEN_EVENTS = 1000;

function seenEvents(): Set<string> {
  const global = globalThis as Record<symbol, unknown>;
  let seen = global[SEEN_EVENTS] as Set<string> | undefined;
  if (!(seen instanceof Set)) {
    seen = new Set<string>();
    global[SEEN_EVENTS] = seen;
  }
  return seen;
}

export type GetSession = (sessionID: string) => Promise<SessionLike | undefined | null>;

export interface NotifierDeps {
  config: Config;
  getSession: GetSession;
  send: (payload: SlackPayload) => Promise<void> | void;
  log?: Log;
  /** Only sessions belonging to this project notify. */
  projectID: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function shouldNotify(
  type: string,
  metadata: Record<string, unknown> | undefined,
  config: Pick<Config, "events" | "sources">,
): boolean {
  if (!isSupportedEvent(type) || !config.events.includes(type)) return false;
  if (config.sources === undefined) return true;
  const source = metadata?.source;
  return typeof source === "string" && config.sources.includes(source);
}

export function extractError(error: unknown): RenderError {
  if (typeof error !== "object" || error === null || Array.isArray(error)) {
    return { type: "unknown", message: "unknown error" };
  }
  const obj = error as Record<string, unknown>;
  const type = typeof obj.type === "string" && obj.type.trim() !== "" ? obj.type : "unknown";
  const message =
    typeof obj.message === "string" && obj.message.trim() !== "" ? obj.message : "unknown error";
  return { type, message };
}

/**
 * Build the event handler. Events outside the configured list, events without a session id, and
 * events filtered out by `sources` never call `send`. Handler failures are logged, not thrown.
 */
export function createNotifier(deps: NotifierDeps): (event: NotifyEvent) => Promise<void> {
  const { config, getSession, send } = deps;
  const log: Log = deps.log ?? (() => {});

  return async (event) => {
    try {
      const type = event?.type;
      if (typeof type !== "string" || !isSupportedEvent(type) || !config.events.includes(type)) {
        log("debug", `ignoring event type ${String(type)}`);
        return;
      }

      const data = event.data;
      const rawSessionID = data?.sessionID;
      if (typeof rawSessionID !== "string" || rawSessionID.length === 0) {
        log("debug", `ignoring ${type} event without a session id`);
        return;
      }
      const sessionID = rawSessionID;

      let session: SessionLike | undefined;
      try {
        session = (await getSession(sessionID)) ?? undefined;
      } catch (error) {
        log("debug", `could not read session ${sessionID} for ${type}: ${errorMessage(error)}`);
        session = undefined;
      }

      if (!session) {
        log("debug", `skipping ${type} for session ${sessionID}: session could not be read`);
        return;
      }
      if (session.projectID !== deps.projectID) {
        log("debug", `skipping ${type} for session ${sessionID}: belongs to another project`);
        return;
      }

      if (config.sources !== undefined && !shouldNotify(type, session.metadata, config)) {
        log("debug", `skipping ${type} for session ${sessionID}: source does not match sources filter`);
        return;
      }

      // Every loaded instance sees every event; claim the event id only after the filters so a
      // skipped instance never consumes an event another instance should send, and claim it
      // right before sending so one event produces one Slack message.
      const eventID = event.id;
      if (typeof eventID === "string" && eventID !== "") {
        const seen = seenEvents();
        const key = `${config.webhookEnv}:${eventID}`;
        if (seen.has(key)) {
          log("debug", `skipping duplicate delivery of ${type} event ${eventID}`);
          return;
        }
        seen.add(key);
        if (seen.size > MAX_SEEN_EVENTS) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      }

      const error = type === "session.execution.failed" ? extractError(data?.error) : undefined;
      const message = renderMessage({ type: type as NotifyEventType, sessionID, session, error });
      const payload = renderPayload(message, config);

      try {
        await send(payload);
      } catch (error) {
        log("error", `could not send Slack notification for session ${sessionID}: ${errorMessage(error)}`);
      }
    } catch (error) {
      log("error", `failed to handle notification event: ${errorMessage(error)}`);
    }
  };
}
