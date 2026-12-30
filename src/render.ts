import type { Config, NotifyEventType } from "./config.ts";

export interface SlackPayload {
  text: string;
  username?: string;
  icon_emoji?: string;
  channel?: string;
}

export interface SessionLike {
  id?: string;
  projectID?: string;
  title?: string;
  agent?: string;
  metadata?: Record<string, unknown>;
}

export interface RenderError {
  type: string;
  message: string;
}

export interface RenderInput {
  type: NotifyEventType;
  sessionID: string;
  session?: SessionLike;
  error?: RenderError;
}

const MAX_TITLE_CHARS = 200;
const MAX_ERROR_CHARS = 500;

const STATUS: Record<NotifyEventType, { emoji: string; verb: string }> = {
  "session.created": { emoji: ":new:", verb: "created" },
  "session.execution.started": { emoji: ":arrow_forward:", verb: "started" },
  "session.execution.succeeded": { emoji: ":white_check_mark:", verb: "succeeded" },
  "session.execution.failed": { emoji: ":x:", verb: "failed" },
  "session.execution.interrupted": { emoji: ":warning:", verb: "interrupted" },
};

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FACTORY_TITLE_RE = /^\[gh (?:issue|PR) #\d+\]\s+([^:]+):\s*(.*)$/i;

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Collapse whitespace, escape Slack control characters, and trim. */
export function escapeSlackText(text: string): string {
  return collapse(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function clip(text: string, max: number): string {
  const oneLine = collapse(text);
  if (oneLine.length <= max) return oneLine;
  return `${oneLine.slice(0, Math.max(0, max - 1))}…`;
}

/** Collapse whitespace, truncate to max characters, then escape for Slack. */
function formatText(text: string, max: number): string {
  return escapeSlackText(clip(text, max));
}

export function statusEmoji(type: NotifyEventType): string {
  return STATUS[type].emoji;
}

function metadataOf(session: SessionLike | undefined): Record<string, unknown> | undefined {
  const metadata = session?.metadata;
  return typeof metadata === "object" && metadata !== null && !Array.isArray(metadata)
    ? metadata
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function parseTitle(session: SessionLike | undefined): { agent?: string; title?: string } {
  const raw = nonEmptyString(session?.title);
  if (!raw) return {};
  const match = FACTORY_TITLE_RE.exec(raw);
  if (!match) return { title: raw };
  return {
    agent: nonEmptyString(match[1]),
    title: nonEmptyString(match[2]),
  };
}

interface IssueContext {
  link: string;
  kindLabel: string;
  sha?: string;
}

function issueContext(metadata: Record<string, unknown> | undefined): IssueContext | undefined {
  if (!metadata) return undefined;

  const repo = nonEmptyString(metadata.repo);
  const kind = metadata.kind;
  const number = metadata.number;
  if (!repo || !REPO_RE.test(repo)) return undefined;
  if (kind !== "issue" && kind !== "pull_request") return undefined;
  if (typeof number !== "number" || !Number.isInteger(number) || number < 1) return undefined;

  const path = kind === "issue" ? "issues" : "pull";
  const url = `https://github.com/${repo}/${path}/${number}`;
  const label = escapeSlackText(`${repo}#${number}`);

  let sha: string | undefined;
  if (kind === "pull_request") {
    const rawSha = nonEmptyString(metadata.sha);
    if (rawSha) sha = escapeSlackText(rawSha.slice(0, 7));
  }

  return {
    link: `<${url}|${label}>`,
    kindLabel: kind === "issue" ? "issue" : "PR",
    sha,
  };
}

function renderErrorLine(error: RenderError | undefined): string {
  const type = nonEmptyString(error?.type) ?? "unknown";
  const message = nonEmptyString(error?.message) ?? "unknown error";
  return `Error: ${formatText(`${type}: ${message}`, MAX_ERROR_CHARS)}`;
}

export function renderMessage(input: RenderInput): string {
  const { type, sessionID, session, error } = input;
  const { emoji, verb } = STATUS[type];
  const sessionLine = `Session: ${escapeSlackText(sessionID)}`;

  // With no readable session, keep the fallback to the event type and session id (plus the
  // error for failed executions) rather than inventing a title or agent.
  if (!session) {
    const lines = [`${emoji} ${type}`];
    if (type === "session.execution.failed") lines.push(renderErrorLine(error));
    lines.push(sessionLine);
    return lines.join("\n");
  }

  const metadata = metadataOf(session);
  const parsed = parseTitle(session);
  const agentRaw =
    nonEmptyString(session.agent) ??
    parsed.agent ??
    nonEmptyString(metadata?.rule) ??
    "session";
  const agent = formatText(agentRaw, 100);
  const title = parsed.title ? formatText(parsed.title, MAX_TITLE_CHARS) : undefined;
  const context = issueContext(metadata);

  let headline: string;
  if (context) {
    const sha = context.sha ? ` (${context.sha})` : "";
    const titleSuffix = title ? `: ${title}` : "";
    headline = `${emoji} *${agent}* ${verb} — ${context.link} ${context.kindLabel}${sha}${titleSuffix}`;
  } else {
    headline = `${emoji} *${agent}* ${verb} — ${title ?? "untitled session"}`;
  }

  const lines = [headline];
  if (type === "session.execution.failed") lines.push(renderErrorLine(error));
  lines.push(sessionLine);
  return lines.join("\n");
}

export function renderPayload(
  message: string,
  config: Pick<Config, "username" | "iconEmoji" | "channel">,
): SlackPayload {
  const payload: SlackPayload = { text: message };
  if (config.username !== undefined) payload.username = config.username;
  if (config.iconEmoji !== undefined) payload.icon_emoji = config.iconEmoji;
  if (config.channel !== undefined) payload.channel = config.channel;
  return payload;
}
