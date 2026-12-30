import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ConfigError,
  DEFAULT_EVENTS,
  SUPPORTED_EVENTS,
  isSupportedEvent,
  normalizeConfig,
} from "../src/config.ts";

function configError(raw: unknown): ConfigError {
  try {
    normalizeConfig(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).name).toBe("ConfigError");
    return error as ConfigError;
  }
  throw new Error("expected normalizeConfig to throw");
}

describe("normalizeConfig", () => {
  test("applies documented defaults, including for an empty or undefined options object", () => {
    for (const input of [{}, undefined]) {
      const config = normalizeConfig(input);
      expect(config.webhookEnv).toBe("SLACK_WEBHOOK_URL");
      expect(config.events).toEqual([
        "session.execution.succeeded",
        "session.execution.failed",
        "session.execution.interrupted",
      ]);
      expect(config.sources).toBeUndefined();
      expect(config.username).toBeUndefined();
      expect(config.iconEmoji).toBeUndefined();
      expect(config.channel).toBeUndefined();
      expect(config.timeoutSeconds).toBe(10);
    }
    expect(DEFAULT_EVENTS).toEqual([
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
    ]);
  });

  test("accepts and trims every documented option", () => {
    const config = normalizeConfig({
      webhookEnv: "  FACTORY_SLACK_URL ",
      events: [
        "session.created",
        "session.execution.failed",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.execution.started",
        "session.execution.succeeded",
      ],
      sources: [" opencode-github-triggers ", "opencode-github-triggers", "other"],
      username: " OpenCode ",
      iconEmoji: " :robot_face: ",
      channel: " #factory ",
      timeoutSeconds: 60,
    });

    expect(config).toEqual({
      webhookEnv: "FACTORY_SLACK_URL",
      events: [
        "session.created",
        "session.execution.failed",
        "session.execution.interrupted",
        "session.execution.started",
        "session.execution.succeeded",
      ],
      sources: ["opencode-github-triggers", "other"],
      username: "OpenCode",
      iconEmoji: ":robot_face:",
      channel: "#factory",
      timeoutSeconds: 60,
    });
  });

  test("accepts an empty sources array as matching no sessions and an empty-string sha is rendered later", () => {
    expect(normalizeConfig({ sources: [] }).sources).toEqual([]);
    expect(normalizeConfig({ timeoutSeconds: 1 }).timeoutSeconds).toBe(1);
  });

  test("rejects unknown options and non-object options with clear messages", () => {
    expect(configError({ bogus: true }).message).toBe('options: unknown option "bogus"');
    expect(configError({ webhook: "https://hooks.slack.com/..." }).message).toBe(
      'options: unknown option "webhook"',
    );
    expect(configError(null).message).toBe("options must be an object");
    expect(configError([]).message).toBe("options must be an object");
    expect(configError("options").message).toBe("options must be an object");
    expect(configError(42).message).toBe("options must be an object");
  });

  test("validates webhookEnv and string overrides", () => {
    expect(configError({ webhookEnv: "" }).message).toBe("webhookEnv must be a non-empty string");
    expect(configError({ webhookEnv: 3 }).message).toBe("webhookEnv must be a non-empty string");
    expect(configError({ username: "   " }).message).toBe("username must be a non-empty string");
    expect(configError({ iconEmoji: null }).message).toBe("iconEmoji must be a non-empty string");
    expect(configError({ channel: 5 }).message).toBe("channel must be a non-empty string");
  });

  test("requires a non-empty events array of supported names", () => {
    expect(configError({ events: [] }).message).toContain("events must be a non-empty array");
    expect(configError({ events: "session.created" }).message).toContain("events must be a non-empty array");
    expect(configError({ events: ["session.created", "session.deleted"] }).message).toBe(
      `events[1] is not a supported event ("session.deleted"); supported events: ${SUPPORTED_EVENTS.join(", ")}`,
    );
    expect(configError({ events: [null] }).message).toContain("events[0] is not a supported event");
    for (const event of SUPPORTED_EVENTS) expect(isSupportedEvent(event)).toBe(true);
    expect(isSupportedEvent("session.deleted")).toBe(false);
    expect(isSupportedEvent(1)).toBe(false);
  });

  test("validates sources elements", () => {
    expect(configError({ sources: "opencode-github-triggers" }).message).toBe(
      "sources must be an array of non-empty strings",
    );
    expect(configError({ sources: ["ok", ""] }).message).toBe("sources[1] must be a non-empty string");
    expect(configError({ sources: ["ok", 2] }).message).toBe("sources[1] must be a non-empty string");
  });

  test("requires timeoutSeconds to be a whole number from 1 to 60", () => {
    for (const value of [0, 61, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10", null]) {
      expect(configError({ timeoutSeconds: value }).message).toBe(
        "timeoutSeconds must be a whole number from 1 to 60",
      );
    }
  });

  test("both bundled examples are valid configurations", () => {
    for (const file of ["factory.json", "all-sessions.json"]) {
      const raw = JSON.parse(readFileSync(join(import.meta.dir, "..", "examples", file), "utf8"));
      const options = raw.plugins[0].options;
      const config = normalizeConfig(options);
      expect(config.webhookEnv).toBe("SLACK_WEBHOOK_URL");
    }
    const factory = JSON.parse(
      readFileSync(join(import.meta.dir, "..", "examples", "factory.json"), "utf8"),
    );
    const normalized = normalizeConfig(factory.plugins[0].options);
    expect(normalized.events).toEqual([
      "session.execution.succeeded",
      "session.execution.failed",
      "session.execution.interrupted",
    ]);
    expect(normalized.sources).toEqual(["opencode-github-triggers"]);
    const all = normalizeConfig(
      JSON.parse(readFileSync(join(import.meta.dir, "..", "examples", "all-sessions.json"), "utf8"))
        .plugins[0].options,
    );
    expect(all.sources).toBeUndefined();
    expect(all.events).toEqual([...SUPPORTED_EVENTS]);
  });
});
