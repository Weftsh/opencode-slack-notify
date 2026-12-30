export type LogLevel = "debug" | "info" | "warn" | "error";

export type Log = (level: LogLevel, message: string) => void;

export const LOG_PREFIX = "[slack-notify]";

export interface LoggerOptions {
  debug?: () => boolean;
  console?: Pick<Console, "log" | "error">;
}

/**
 * Create a prefixed logger. Debug lines are emitted only when SLACK_NOTIFY_DEBUG=1 (or the
 * injected debug predicate returns true). Warnings and errors go to stderr; everything else
 * goes to stdout.
 */
export function createLogger(options: LoggerOptions = {}): Log {
  const debug =
    options.debug ??
    (() => process.env.SLACK_NOTIFY_DEBUG === "1");
  const sink = options.console ?? console;

  return (level, message) => {
    if (level === "debug" && !debug()) return;
    const line = `${LOG_PREFIX}${level === "debug" ? " [debug]" : ""} ${message}`;
    if (level === "warn" || level === "error") sink.error(line);
    else sink.log(line);
  };
}
