import { realpathSync } from "node:fs";
import { Plugin } from "@opencode/plugin";
import { normalizeConfig, type Config } from "./config.ts";
import { createLogger } from "./log.ts";
import { createNotifier, shouldNotify, type NotifyEvent } from "./notify.ts";
import { SlackSender } from "./sender.ts";

export { shouldNotify } from "./notify.ts";

const log = createLogger();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * OpenCode runs a plugin instance per location, including worktrees. Every instance receives the
 * same server-wide event stream, so only the canonical checkout subscribes; otherwise one
 * session would produce one Slack message per worktree plus the checkout.
 */
export function isCanonicalLocation(ctx: {
  location: { directory: string; project: { canonical: string } };
}): boolean {
  return real(ctx.location.directory) === real(ctx.location.project.canonical);
}

export default Plugin.define({
  id: "opencode-slack-notify",

  async setup(ctx) {
    if (!isCanonicalLocation(ctx)) return;

    let config: Config;
    try {
      config = normalizeConfig(ctx.options);
    } catch (error) {
      log("error", `invalid configuration: ${errorMessage(error)}`);
      return;
    }

    const webhookUrl = process.env[config.webhookEnv]?.trim();
    if (!webhookUrl) {
      log(
        "error",
        `environment variable ${config.webhookEnv} is missing or empty; Slack notifications are disabled`,
      );
      return;
    }

    const sender = new SlackSender({
      webhookUrl,
      timeoutSeconds: config.timeoutSeconds,
      log,
    });

    const notifier = createNotifier({
      config,
      getSession: (sessionID) => ctx.session.get({ sessionID }),
      send: (payload) => sender.send(payload),
      log,
      projectID: ctx.location.project.id,
    });

    const controller = new AbortController();
    let stream: AsyncIterable<unknown>;
    try {
      stream = ctx.event.subscribe({
        types: config.events,
        signal: controller.signal,
      });
    } catch (error) {
      log("warn", `could not subscribe to OpenCode events: ${errorMessage(error)}`);
      return () => {
        sender.stop();
      };
    }

    // Never await the event stream in setup: setup must resolve before the server can finish
    // loading plugins and start emitting events.
    void (async () => {
      try {
        for await (const event of stream) {
          if (controller.signal.aborted) break;
          await notifier(event as NotifyEvent);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          log("warn", `event subscription failed: ${errorMessage(error)}`);
        }
      }
    })();

    const sourceSummary =
      config.sources === undefined
        ? "all sessions"
        : config.sources.length === 0
          ? "no sources"
          : `sources: ${config.sources.join(", ")}`;
    log(
      "info",
      `notifying Slack for ${config.events.join(", ")} (${sourceSummary}); webhook from ${config.webhookEnv}`,
    );

    return () => {
      controller.abort();
      sender.stop();
    };
  },
});
