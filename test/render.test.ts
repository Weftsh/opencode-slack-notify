import { describe, expect, test } from "bun:test";
import type { NotifyEventType } from "../src/config.ts";
import {
  escapeSlackText,
  renderMessage,
  renderPayload,
  statusEmoji,
  type SessionLike,
} from "../src/render.ts";

const factoryMetadata = {
  source: "opencode-github-triggers",
  repo: "Weftsh/mill",
  rule: "issue-build",
  kind: "issue",
  number: 12,
  sha: "",
};

function factorySession(overrides: Partial<SessionLike> = {}): SessionLike {
  return {
    id: "ses_gh",
    agent: "builder",
    title: "[gh issue #12] builder: Some Title",
    metadata: { ...factoryMetadata },
    ...overrides,
  };
}

describe("escapeSlackText", () => {
  test("escapes &, <, > and collapses all whitespace", () => {
    expect(escapeSlackText("  a & <b>   c\n\td  ")).toBe("a &amp; &lt;b&gt; c d");
    expect(escapeSlackText("<!channel> <https://evil.example|click>")).toBe(
      "&lt;!channel&gt; &lt;https://evil.example|click&gt;",
    );
  });
});

describe("renderMessage", () => {
  test("renders every supported event with its emoji and verb", () => {
    const cases: Array<[NotifyEventType, string, string]> = [
      ["session.created", ":new:", "created"],
      ["session.execution.started", ":arrow_forward:", "started"],
      ["session.execution.succeeded", ":white_check_mark:", "succeeded"],
      ["session.execution.failed", ":x:", "failed"],
      ["session.execution.interrupted", ":warning:", "interrupted"],
    ];
    for (const [type, emoji, verb] of cases) {
      expect(statusEmoji(type)).toBe(emoji);
      const message = renderMessage({
        type,
        sessionID: "ses_1",
        session: { id: "ses_1", agent: "builder", title: "Do the work" },
        error: type === "session.execution.failed" ? { type: "Boom", message: "bad" } : undefined,
      });
      const [headline, ...rest] = message.split("\n");
      expect(headline).toBe(`${emoji} *builder* ${verb} — Do the work`);
      if (type === "session.execution.failed") {
        expect(rest).toEqual(["Error: Boom: bad", "Session: ses_1"]);
      } else {
        expect(rest).toEqual(["Session: ses_1"]);
      }
    }
  });

  test("renders a GitHub issue link from factory metadata and strips the factory title prefix", () => {
    const message = renderMessage({
      type: "session.execution.failed",
      sessionID: "ses_gh",
      session: factorySession({ title: "[gh issue #12] builder: Some <Title> & more" }),
      error: { type: "ProviderError", message: "rate limit exceeded" },
    });
    expect(message).toBe(
      [
        ":x: *builder* failed — <https://github.com/Weftsh/mill/issues/12|Weftsh/mill#12> issue: Some &lt;Title&gt; &amp; more",
        "Error: ProviderError: rate limit exceeded",
        "Session: ses_gh",
      ].join("\n"),
    );
  });

  test("renders a pull request link with a short sha only for pull requests", () => {
    const metadata = {
      ...factoryMetadata,
      kind: "pull_request",
      number: 34,
      sha: "abcdef1234567890abcdef1234567890abcdef12",
    };
    const pr = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_pr",
      session: factorySession({
        title: "[gh PR #34] builder: Improve docs",
        metadata,
      }),
    });
    expect(pr).toBe(
      [
        ":white_check_mark: *builder* succeeded — <https://github.com/Weftsh/mill/pull/34|Weftsh/mill#34> PR (abcdef1): Improve docs",
        "Session: ses_pr",
      ].join("\n"),
    );

    const noSha = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_pr",
      session: factorySession({
        title: "[gh PR #34] builder: Improve docs",
        metadata: { ...metadata, sha: "" },
      }),
    });
    expect(noSha).toContain("Weftsh/mill#34> PR: Improve docs");
    expect(noSha).not.toContain("()");

    const issueWithSha = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_issue",
      session: factorySession({ metadata: { ...metadata, kind: "issue", number: 12 } }),
    });
    expect(issueWithSha).toContain("issues/12|Weftsh/mill#12> issue: Some Title");
    expect(issueWithSha).not.toContain("abcdef1");
  });

  test("derives the agent from the factory title when session.agent is absent, then metadata.rule, then session", () => {
    const fromTitle = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_1",
      session: { title: "[gh PR #7] reviewer: Check | it" },
    });
    expect(fromTitle.split("\n")[0]).toBe(":white_check_mark: *reviewer* succeeded — Check | it");

    const fromRule = renderMessage({
      type: "session.created",
      sessionID: "ses_2",
      session: { metadata: { rule: "issue-check" } },
    });
    expect(fromRule.split("\n")[0]).toBe(":new: *issue-check* created — untitled session");

    const fallback = renderMessage({
      type: "session.created",
      sessionID: "ses_3",
      session: {},
    });
    expect(fallback.split("\n")[0]).toBe(":new: *session* created — untitled session");
  });

  test("uses the metadata-free format and session id line when metadata is absent", () => {
    const message = renderMessage({
      type: "session.execution.interrupted",
      sessionID: "ses_plain",
      session: { agent: "builder", title: "Plain session title" },
    });
    expect(message).toBe(
      ":warning: *builder* interrupted — Plain session title\nSession: ses_plain",
    );
  });

  test("escapes titles, agents and session ids and cannot inject links or extra lines", () => {
    const message = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_<&>",
      session: {
        agent: "builder\n<x>",
        title: "  Fix <https://evil.example|click> & <!here>\nsecond line  *bold* ",
      },
    });
    expect(message).toBe(
      [
        ":white_check_mark: *builder &lt;x&gt;* succeeded — Fix &lt;https://evil.example|click&gt; &amp; &lt;!here&gt; second line *bold*",
        "Session: ses_&lt;&amp;&gt;",
      ].join("\n"),
    );
    expect(message.match(/<https:\/\/github\.com/g)).toBeNull();
    expect(message.match(/<https:\/\/evil/g)).toBeNull();
    expect(message.match(/<!here>/)).toBeNull();
  });

  test("truncates long titles to about 200 characters before escaping", () => {
    const title = `${"a&b ".repeat(100)}`;
    const message = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_1",
      session: { agent: "builder", title },
    });
    const headline = message.split("\n")[0]!;
    const renderedTitle = headline.slice(headline.indexOf("— ") + 2);
    expect(renderedTitle.length).toBeLessThanOrEqual(200 * 4);
    expect(renderedTitle.endsWith("…")).toBe(true);
    expect(renderedTitle).toContain("&amp;");
    expect(renderedTitle).not.toContain("…".repeat(2));
    // Visible characters, ignoring entity expansion, stay at the 200 character cap.
    expect(renderedTitle.replace(/&amp;/g, "&").length).toBe(200);
  });

  test("includes and truncates a failed event's error to about 500 characters", () => {
    const message = renderMessage({
      type: "session.execution.failed",
      sessionID: "ses_1",
      session: { agent: "builder", title: "Work" },
      error: { type: "ProviderError", message: `${"x&y ".repeat(200)}` },
    });
    const lines = message.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]!.startsWith("Error: ProviderError: x&amp;y ")).toBe(true);
    expect(lines[1]!.endsWith("…")).toBe(true);
    expect(lines[1]!.replace(/&amp;/g, "&").length).toBe("Error: ".length + 500);
    expect(lines[2]).toBe("Session: ses_1");
  });

  test("uses safe error defaults when a failed event lacks error fields", () => {
    const message = renderMessage({
      type: "session.execution.failed",
      sessionID: "ses_1",
      session: { agent: "builder", title: "Work" },
    });
    expect(message).toContain("\nError: unknown: unknown error\n");
  });

  test("renders a fallback with just the event type, error and session id when the session is unavailable", () => {
    expect(
      renderMessage({ type: "session.execution.succeeded", sessionID: "ses_missing" }),
    ).toBe(":white_check_mark: session.execution.succeeded\nSession: ses_missing");

    expect(
      renderMessage({
        type: "session.execution.failed",
        sessionID: "ses_missing",
        error: { type: "ProviderError", message: "exploded" },
      }),
    ).toBe(
      ":x: session.execution.failed\nError: ProviderError: exploded\nSession: ses_missing",
    );
  });

  test("falls back when metadata is incomplete or unsafe instead of creating a link", () => {
    const baseSession = {
      agent: "builder",
      title: "[gh issue #12] builder: Some Title",
    };
    for (const metadata of [
      { ...factoryMetadata, repo: "evil.example/x>" },
      { ...factoryMetadata, repo: "no-slash" },
      { ...factoryMetadata, kind: "discussion" },
      { ...factoryMetadata, number: 0 },
      { ...factoryMetadata, number: "12" },
      { ...factoryMetadata, number: 1.5 },
      { ...factoryMetadata, repo: "<https://evil.example|click>" },
      { source: "opencode-github-triggers" },
    ]) {
      const message = renderMessage({
        type: "session.execution.succeeded",
        sessionID: "ses_1",
        session: { ...baseSession, metadata },
      });
      expect(message.split("\n")[0]).toBe(
        ":white_check_mark: *builder* succeeded — Some Title",
      );
      expect(message).not.toContain("https://");
      expect(message).not.toContain("&lt;https");
    }
  });

  test("only includes an issue/PR context when repo, kind and number are all valid", () => {
    const message = renderMessage({
      type: "session.execution.succeeded",
      sessionID: "ses_1",
      session: {
        agent: "builder",
        title: "[gh issue #12] builder: Some Title",
        metadata: { ...factoryMetadata, kind: "pull_request", sha: "1234567890" },
      },
    });
    expect(message).toContain(
      "<https://github.com/Weftsh/mill/pull/12|Weftsh/mill#12> PR (1234567): Some Title",
    );
  });

  test("ignores non-string error and source fields without throwing", () => {
    const message = renderMessage({
      type: "session.execution.failed",
      sessionID: "ses_1",
      session: { agent: "builder", title: "Work" },
      error: { type: "   ", message: "" },
    });
    expect(message.split("\n")[1]).toBe("Error: unknown: unknown error");
  });
});

describe("renderPayload", () => {
  test("includes only text when no Slack overrides are configured", () => {
    expect(renderPayload("hello", {})).toEqual({ text: "hello" });
  });

  test("passes username, icon_emoji and channel through when set", () => {
    expect(
      renderPayload("hello", {
        username: "OpenCode",
        iconEmoji: ":robot_face:",
        channel: "#factory",
      }),
    ).toEqual({
      text: "hello",
      username: "OpenCode",
      icon_emoji: ":robot_face:",
      channel: "#factory",
    });
  });
});
