import { describe, expect, test } from "bun:test";
import { SUPPORTED_EVENTS, normalizeConfig } from "../src/config.ts";
import type { Log, LogLevel } from "../src/log.ts";
import {
  createNotifier,
  extractError,
  shouldNotify,
  type GetSession,
  type NotifyEvent,
} from "../src/notify.ts";
import type { SessionLike, SlackPayload } from "../src/render.ts";

function ghSession(overrides: Partial<SessionLike> = {}): SessionLike {
  return {
    id: "ses_gh",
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
    ...overrides,
  };
}

function captureLog() {
  const lines: Array<{ level: LogLevel; message: string }> = [];
  const log: Log = (level, message) => lines.push({ level, message });
  return { lines, log };
}

function event(type: string, data: Record<string, unknown> | undefined = { sessionID: "ses_gh" }): NotifyEvent {
  return { type, data: data ?? undefined };
}

describe("shouldNotify", () => {
  const config = normalizeConfig({ events: ["session.execution.succeeded"], sources: ["opencode-github-triggers"] });

  test("requires a configured event type and, when set, a matching source", () => {
    expect(shouldNotify("session.execution.succeeded", { source: "opencode-github-triggers" }, config)).toBe(true);
    expect(shouldNotify("session.execution.succeeded", { source: "other" }, config)).toBe(false);
    expect(shouldNotify("session.execution.succeeded", {}, config)).toBe(false);
    expect(shouldNotify("session.execution.succeeded", undefined, config)).toBe(false);
    expect(shouldNotify("session.execution.succeeded", { source: 42 }, config)).toBe(false);
    expect(shouldNotify("session.execution.failed", { source: "opencode-github-triggers" }, config)).toBe(false);
    expect(shouldNotify("session.deleted", { source: "opencode-github-triggers" }, config)).toBe(false);
  });

  test("allows every session and metadata when sources is absent", () => {
    const all = normalizeConfig({});
    expect(shouldNotify("session.execution.succeeded", undefined, all)).toBe(true);
    expect(shouldNotify("session.execution.failed", { source: "anything" }, all)).toBe(true);
    expect(shouldNotify("session.created", undefined, all)).toBe(false);
  });
});

describe("extractError", () => {
  test("keeps error type and message and supplies safe defaults", () => {
    expect(extractError({ type: "ProviderError", message: "rate limited" })).toEqual({
      type: "ProviderError",
      message: "rate limited",
    });
    expect(extractError({ type: "Boom", message: " " })).toEqual({ type: "Boom", message: "unknown error" });
    expect(extractError({ type: "", message: "bad" })).toEqual({ type: "unknown", message: "bad" });
    expect(extractError(null)).toEqual({ type: "unknown", message: "unknown error" });
    expect(extractError("string")).toEqual({ type: "unknown", message: "unknown error" });
  });
});

describe("createNotifier", () => {
  test("handles all five event types with the right emoji, verb, error line and payload overrides", async () => {
    const config = normalizeConfig({
      events: [...SUPPORTED_EVENTS],
      username: "OpenCode",
      iconEmoji: ":robot_face:",
      channel: "#factory",
    });
    const payloads: SlackPayload[] = [];
    const calls: string[] = [];
    const notifier = createNotifier({
      config,
      getSession: async (id) => {
        calls.push(id);
        return ghSession({ id });
      },
      send: (payload) => {
        payloads.push(payload);
      },
    });

    const expected = [
      ["session.created", ":new:", "created"],
      ["session.execution.started", ":arrow_forward:", "started"],
      ["session.execution.succeeded", ":white_check_mark:", "succeeded"],
      ["session.execution.failed", ":x:", "failed"],
      ["session.execution.interrupted", ":warning:", "interrupted"],
    ] as const;

    for (const [type] of expected) {
      await notifier(
        event(type, {
          sessionID: "ses_gh",
          error: type === "session.execution.failed" ? { type: "ProviderError", message: "boom" } : undefined,
        }),
      );
    }

    expect(calls).toEqual(Array(5).fill("ses_gh"));
    expect(payloads).toHaveLength(5);
    expected.forEach(([type, emoji, verb], index) => {
      expect(payloads[index]).toMatchObject({
        username: "OpenCode",
        icon_emoji: ":robot_face:",
        channel: "#factory",
      });
      const lines = payloads[index]!.text.split("\n");
      expect(lines[0]).toContain(emoji);
      expect(lines[0]).toContain(`*builder* ${verb}`);
      expect(lines.at(-1)).toBe("Session: ses_gh");
      if (type === "session.execution.failed") {
        expect(lines).toContain("Error: ProviderError: boom");
        expect(lines).toHaveLength(3);
      } else {
        expect(lines).toHaveLength(2);
      }
    });
  });

  test("does not fetch sessions or send for unconfigured, unsupported, or malformed events", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const calls: string[] = [];
    const { lines, log } = captureLog();
    const notifier = createNotifier({
      config,
      log,
      getSession: async (id) => {
        calls.push(id);
        return ghSession();
      },
      send: (payload) => {
        payloads.push(payload);
      },
    });

    await notifier(event("session.created"));
    await notifier(event("session.execution.started"));
    await notifier(event("session.deleted"));
    await notifier(event("something.else"));
    await notifier(event("session.execution.succeeded", {}));
    await notifier(event("session.execution.succeeded", { sessionID: 12 }));
    await notifier(event("session.execution.succeeded", { sessionID: "" }));
    await notifier({ type: "session.execution.succeeded", data: undefined });
    await notifier({ type: "session.execution.succeeded" });

    expect(calls).toEqual([]);
    expect(payloads).toEqual([]);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((entry) => entry.level === "debug")).toBe(true);
  });

  test("with sources set, notifies only sessions whose metadata.source matches", async () => {
    const config = normalizeConfig({ sources: ["opencode-github-triggers"] });
    const payloads: SlackPayload[] = [];
    const { lines, log } = captureLog();
    const sessions = new Map<string, SessionLike>([
      ["match", ghSession()],
      ["other", ghSession({ metadata: { source: "other-plugin" } })],
      ["none", ghSession({ metadata: undefined })],
      ["weird", ghSession({ metadata: { source: 7 } })],
    ]);
    const notifier = createNotifier({
      config,
      log,
      getSession: async (id) => sessions.get(id),
      send: (payload) => {
        payloads.push(payload);
      },
    });

    await notifier(event("session.execution.succeeded", { sessionID: "match" }));
    await notifier(event("session.execution.succeeded", { sessionID: "other" }));
    await notifier(event("session.execution.succeeded", { sessionID: "none" }));
    await notifier(event("session.execution.succeeded", { sessionID: "weird" }));
    await notifier(event("session.execution.succeeded", { sessionID: "missing" }));

    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.text).toContain("Weftsh/mill#12");
    expect(lines.filter((entry) => entry.message.includes("skipping"))).toHaveLength(4);
    expect(lines.every((entry) => entry.level === "debug")).toBe(true);
  });

  test("with sources set, skips when the session read throws", async () => {
    const config = normalizeConfig({ sources: ["opencode-github-triggers"] });
    const payloads: SlackPayload[] = [];
    const { lines, log } = captureLog();
    const notifier = createNotifier({
      config,
      log,
      getSession: async () => {
        throw new Error("Session not found: ses_gh");
      },
      send: (payload) => {
        payloads.push(payload);
      },
    });

    await notifier(event("session.execution.failed", { sessionID: "ses_gh", error: { type: "X", message: "Y" } }));
    expect(payloads).toEqual([]);
    expect(lines.some((entry) => entry.level === "debug" && entry.message.includes("could not read session"))).toBe(true);
    expect(lines.some((entry) => entry.level === "debug" && entry.message.includes("skipping"))).toBe(true);
  });

  test("without sources, a missing or unreadable session still sends a fallback using type and session id", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const { lines, log } = captureLog();
    const notifier = createNotifier({
      config,
      log,
      getSession: async (id) => {
        if (id === "throws") throw new Error("unavailable");
        return undefined;
      },
      send: (payload) => {
        payloads.push(payload);
      },
    });

    await notifier(event("session.execution.succeeded", { sessionID: "throws" }));
    await notifier(event("session.execution.failed", { sessionID: "missing", error: { type: "ProviderError", message: "exploded" } }));
    await notifier(event("session.execution.interrupted", { sessionID: "throws" }));

    expect(payloads.map((payload) => payload.text)).toEqual([
      ":white_check_mark: session.execution.succeeded\nSession: throws",
      ":x: session.execution.failed\nError: ProviderError: exploded\nSession: missing",
      ":warning: session.execution.interrupted\nSession: throws",
    ]);
    expect(lines.filter((entry) => entry.message.includes("fallback"))).toHaveLength(3);
    expect(lines.every((entry) => entry.level === "debug")).toBe(true);
  });

  test("with an empty sources array, no session notifications are sent", async () => {
    const config = normalizeConfig({ sources: [] });
    const payloads: SlackPayload[] = [];
    const notifier = createNotifier({
      config,
      getSession: async () => ghSession(),
      send: (payload) => {
        payloads.push(payload);
      },
    });
    await notifier(event("session.execution.succeeded"));
    expect(payloads).toEqual([]);
  });

  test("truncates and escapes failed event errors before sending", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const notifier = createNotifier({
      config,
      getSession: async () => ghSession(),
      send: (payload) => {
        payloads.push(payload);
      },
    });

    await notifier(
      event("session.execution.failed", {
        sessionID: "ses_gh",
        error: { type: "Provider<&>Error", message: `bad <thing> & ${"z".repeat(700)}` },
      }),
    );

    expect(payloads).toHaveLength(1);
    const lines = payloads[0]!.text.split("\n");
    expect(lines[1]!.startsWith("Error: Provider&lt;&amp;&gt;Error: bad &lt;thing&gt; &amp; zzz")).toBe(true);
    expect(lines[1]!.endsWith("…")).toBe(true);
    expect(lines[1]!.replace(/&(?:amp|lt|gt);/g, "x").length).toBe("Error: ".length + 500);
    expect(lines.at(-1)).toBe("Session: ses_gh");
  });

  test("failed event error extraction handles missing or malformed error data", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const notifier = createNotifier({
      config,
      getSession: async () => ghSession(),
      send: (payload) => {
        payloads.push(payload);
      },
    });
    await notifier(event("session.execution.failed", { sessionID: "ses_gh", error: null }));
    expect(payloads[0]!.text).toContain("\nError: unknown: unknown error\n");
  });

  test("succeeded events ignore stray error data", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const notifier = createNotifier({
      config,
      getSession: async () => ghSession(),
      send: (payload) => {
        payloads.push(payload);
      },
    });
    await notifier(event("session.execution.succeeded", { sessionID: "ses_gh", error: { type: "X", message: "Y" } }));
    expect(payloads[0]!.text).not.toContain("Error:");
  });

  test("logs a send error instead of rejecting the handler", async () => {
    const config = normalizeConfig({});
    const { lines, log } = captureLog();
    const notifier = createNotifier({
      config,
      log,
      getSession: async () => ghSession(),
      send: async () => {
        throw new Error("sender failed");
      },
    });
    await expect(notifier(event("session.execution.succeeded"))).resolves.toBeUndefined();
    expect(lines.some((entry) => entry.level === "error" && entry.message.includes("sender failed"))).toBe(true);
  });

  test("passes the event's session id to getSession", async () => {
    const config = normalizeConfig({ sources: ["opencode-github-triggers"] });
    const calls: string[] = [];
    const getSession: GetSession = async (id) => {
      calls.push(id);
      return ghSession({ id });
    };
    const notifier = createNotifier({ config, getSession, send: () => {} });
    await notifier(event("session.execution.succeeded", { sessionID: "ses_specific" }));
    expect(calls).toEqual(["ses_specific"]);
  });
});

describe("createNotifier project scoping", () => {
  test("with a projectID, only sessions of that project notify", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const sessions = new Map<string, SessionLike>([
      ["ses_mine", ghSession({ id: "ses_mine", projectID: "proj_1" })],
      ["ses_other", ghSession({ id: "ses_other", projectID: "proj_2" })],
      ["ses_unknown", ghSession({ id: "ses_unknown" })],
    ]);
    const { lines, log } = captureLog();
    const notifier = createNotifier({
      config,
      projectID: "proj_1",
      log,
      getSession: async (id) => sessions.get(id),
      send: (payload) => {
        payloads.push(payload);
      },
    });

    await notifier(event("session.execution.succeeded", { sessionID: "ses_mine" }));
    await notifier(event("session.execution.succeeded", { sessionID: "ses_other" }));
    await notifier(event("session.execution.succeeded", { sessionID: "ses_unknown" }));
    await notifier(event("session.execution.succeeded", { sessionID: "ses_missing" }));

    expect(payloads).toHaveLength(1);
    expect(payloads[0]!.text).toContain("Session: ses_mine");
    expect(
      lines.filter((entry) => entry.level === "debug" && entry.message.includes("skipping")).length,
    ).toBe(3);
  });

  test("with a projectID, an unreadable session is skipped even when no source filter is set", async () => {
    const config = normalizeConfig({});
    const payloads: SlackPayload[] = [];
    const { lines, log } = captureLog();
    const notifier = createNotifier({
      config,
      projectID: "proj_1",
      log,
      getSession: async () => {
        throw new Error("session gone");
      },
      send: (payload) => {
        payloads.push(payload);
      },
    });
    await notifier(event("session.execution.failed", { sessionID: "ses_gone", error: { type: "X", message: "y" } }));
    expect(payloads).toEqual([]);
    expect(lines.some((entry) => entry.message.includes("session could not be read"))).toBe(true);
  });
});
