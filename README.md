# opencode-slack-notify

An OpenCode V2 server plugin that posts Slack notifications when OpenCode sessions start or finish executing. It sends messages through a Slack incoming webhook URL read from an environment variable.

It is designed for a software-factory setup where sessions are started by [`opencode-github-triggers`](https://github.com/Weftsh/opencode-github-triggers). Those sessions carry metadata such as `{ source: "opencode-github-triggers", repo: "owner/name", kind: "issue", number: 12 }` and titles like `[gh issue #12] builder: Some title`, which this plugin turns into linked Slack messages. It also works for ordinary sessions that have no metadata.

## How it works

- OpenCode runs a plugin instance for every location (the canonical checkout, linked worktrees, subdirectories) and delivers every session event to every loaded instance. Every instance validates its options, reads the webhook URL from the environment variable named by `webhookEnv`, and subscribes to the configured OpenCode event types with `ctx.event.subscribe({ types, signal })`. The subscription runs in the background; setup returns a cleanup function that aborts the subscription and stops the sender.
- For each event it ignores unconfigured event types, requires a string `data.sessionID`, and fetches the session with `ctx.session.get`.
- Only sessions belonging to the plugin instance's project (`session.projectID`) notify; sessions from other projects on the same server, and sessions whose lookup fails, are skipped. Worktree sessions and subdirectory sessions share the project id, so any loaded instance of that project can notify for them.
- When `sources` is set, sessions whose `metadata.source` is not in the list are also skipped.
- After those filters and right before sending, the event's `id` is claimed in a process-wide set keyed by `webhookEnv` and event id (bounded to 1000 entries). The first instance to claim an event sends it; the other instances loaded for the same project, worktree or clone skip it, so one session event produces one Slack message. Events without a string `id` are not de-duplicated.
- A pure renderer turns the event and session into one Slack `mrkdwn` message: a status emoji, the agent or short label, what happened, a linked GitHub issue or pull request when metadata has `repo`, `kind` and `number`, an error line for failed runs, and a final `Session:` line.
- The agent name comes from `session.agent`, or from the title prefix (`[gh issue #12] builder: Title`), or from `metadata.rule`, or falls back to `session`.
- Dynamic text is whitespace-collapsed and escaped for Slack (`&` → `&amp;`, `<` → `&lt;`, `>` → `&gt;`). Titles are truncated to about 200 characters and error details to about 500 characters.
- For factory sessions, the GitHub URL is `https://github.com/<repo>/<issues|pull>/<number>` and is rendered as `<url|repo#number>`. Pull requests include the first 7 characters of `metadata.sha` when present.
- Stream errors are logged as warnings unless the subscription was aborted by cleanup.
- The event stream is server-wide, not location-scoped, and the server may load only a worktree or subdirectory instance (never the checkout). Two clones of one repository can also share a project id. That is why every instance subscribes, filters by `projectID`, and claims each event id once process-wide before sending.

Supported event names:

- `session.created`
- `session.execution.started`
- `session.execution.succeeded`
- `session.execution.failed`
- `session.execution.interrupted`

## Requirements

- OpenCode 2.7 or newer (uses `@opencode/plugin` 2.7.0).
- A Slack incoming webhook URL available in the server environment.

## Install

Add the plugin to the `plugins` array in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:Weftsh/opencode-slack-notify#<commit>",
      "options": {
        "webhookEnv": "SLACK_WEBHOOK_URL",
        "events": [
          "session.execution.succeeded",
          "session.execution.failed",
          "session.execution.interrupted"
        ],
        "sources": ["opencode-github-triggers"]
      }
    }
  ]
}
```

The package is not on npm, so use a git specifier with a pinned commit, or an absolute path to a local checkout:

```json
{ "package": "/absolute/path/to/opencode-slack-notify", "options": { "...": "..." } }
```

The first time OpenCode loads a git-specifier package it installs it (a few seconds). To pre-install it, run `opencode plugin add github:Weftsh/opencode-slack-notify#<commit>`. That command adds a string entry to your global configuration, so use the object form above only in one config file to avoid listing the plugin twice. `opencode plugin add` also accepts an npm package name once the package is published. Plugin options always go in the config object shown above.

Set the webhook URL in the environment of the OpenCode server process:

```sh
export SLACK_WEBHOOK_URL='<paste the incoming webhook URL from Slack here>'
```

See [`examples/factory.json`](examples/factory.json) for the factory setup and [`examples/all-sessions.json`](examples/all-sessions.json) for all sessions and all five events.

## Configuration

All options go under the plugin's `options` object. Unknown options are rejected with a `ConfigError` message so typos do not fail silently; when OpenCode runs the plugin, an invalid config logs an error and disables notifications instead of throwing from setup.

| Option | Default | Meaning |
| --- | --- | --- |
| `webhookEnv` | `"SLACK_WEBHOOK_URL"` | Environment variable holding the Slack incoming webhook URL. If it is missing or empty, the plugin logs an error naming the variable and disables notifications. |
| `events` | all execution outcomes | Non-empty array of event names to notify on. Supported: `session.created`, `session.execution.started`, `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`. Unknown names are rejected; duplicates are ignored. Default: `session.execution.succeeded`, `session.execution.failed`, `session.execution.interrupted`. |
| `sources` | absent | Optional array of non-empty strings. When present, only sessions whose `metadata.source` equals one of these notify. When absent, all sessions notify. An empty array matches no sessions; when set, unreadable sessions are skipped. Example: `["opencode-github-triggers"]`. |
| `username` | none | Optional Slack payload `username` override. |
| `iconEmoji` | none | Optional Slack payload `icon_emoji` override, for example `":robot_face:"`. |
| `channel` | none | Optional Slack payload `channel` override. Slack incoming webhooks may ignore it; it is passed through when set. |
| `timeoutSeconds` | `10` | Whole number from 1 to 60. HTTP timeout for each Slack POST. |

## Message examples

Failed GitHub issue run:

```text
:x: *builder* failed — <https://github.com/Weftsh/mill/issues/12|Weftsh/mill#12> issue: Add retry budget
Error: ProviderError: rate limit exceeded
Session: ses_abc123
```

Succeeded pull request run with a short head sha:

```text
:white_check_mark: *reviewer* succeeded — <https://github.com/Weftsh/mill/pull/34|Weftsh/mill#34> PR (a1b2c3d): Review checkout flow
Session: ses_def456
```

Interrupted pull request run:

```text
:warning: *qa* interrupted — <https://github.com/Weftsh/mill/pull/35|Weftsh/mill#35> PR (9f8e7d6): Run browser checks
Session: ses_ghi789
```

Session created or execution started:

```text
:new: *builder* created — <https://github.com/Weftsh/mill/issues/12|Weftsh/mill#12> issue: Add retry budget
Session: ses_abc123
```

```text
:arrow_forward: *builder* started — <https://github.com/Weftsh/mill/issues/12|Weftsh/mill#12> issue: Add retry budget
Session: ses_abc123
```

Ordinary session without GitHub metadata:

```text
:white_check_mark: *builder* succeeded — Fix flaky test
Session: ses_plain
```

Status emojis: `session.created` → `:new:`, `session.execution.started` → `:arrow_forward:`, `session.execution.succeeded` → `:white_check_mark:`, `session.execution.failed` → `:x:`, `session.execution.interrupted` → `:warning:`.

## Slack setup

1. Create a Slack app at [api.slack.com/apps](https://api.slack.com/apps) (for example **From scratch**) and choose the workspace.
2. Open **Incoming Webhooks**, turn it on, and click **Add New Webhook to Workspace**.
3. Choose the channel that should receive notifications and authorize the app.
4. Copy the generated webhook URL.
5. Put it in the OpenCode server environment as `SLACK_WEBHOOK_URL` (or the variable named by `webhookEnv`). Use your process manager's secret store or shell environment.
6. Never put the webhook URL in git, `opencode.json`, prompts, issues or chat. Treat it as a credential and rotate it in Slack if it leaks.

If the webhook was created for a specific channel, that channel is the one Slack posts to; the optional `channel` override may be ignored by Slack incoming webhooks.

## Limits

- **One-way only.** The plugin posts notifications and never reads Slack. It cannot reply, create threads, accept Slack commands or approvals, or react to messages.
- **Two-way needs something else.** Interactive Slack features require a Slack app bot token with the Events API or Socket Mode, or an MCP server. This plugin intentionally uses only an incoming webhook.
- **Best effort, in memory.** The send queue (per webhook URL) and the event-id claim set are in-process, shared by all loaded plugin instances. Pending notifications are lost if the OpenCode server restarts; messages already sent are not stored or retried after a restart. If two separate OpenCode servers post to the same webhook, each server queues and de-duplicates on its own.
- **Plain text messages.** Messages use Slack `mrkdwn` text plus optional `username`, `icon_emoji` and `channel` payload fields; there are no Block Kit blocks or attachments.
- **One message per event for this project.** Every loaded plugin instance receives every session event; instances of other projects skip it by `projectID`, and the process-wide event-id claim lets exactly one of a project's instances send it. This covers worktree and subdirectory instances, and two clones of one repository sharing a project id.

## Delivery and retry behaviour

- Messages are serialized through one queue per webhook URL, shared process-wide by every loaded plugin instance, and at least 1000 ms is kept between POST requests so bursts do not exceed Slack's incoming-webhook rate limit.
- Each POST sends JSON with `content-type: application/json`, `redirect: "error"` (redirects are not followed), and a timeout signal from `AbortSignal.timeout(timeoutSeconds * 1000)`.
- Any 2xx response is success.
- HTTP 429 and 5xx responses are retried up to 2 times (at most 3 attempts total). The wait is the `Retry-After` header in seconds when present, capped at 30 seconds, otherwise 1 second. The 1000 ms spacing still applies between attempts.
- Other statuses, redirects and network errors are not retried.
- Final failures log an error with the HTTP status and a short Slack response-body snippet (about 200 characters). The webhook URL is redacted from error messages and response bodies and is never logged.
- Sending never rejects unhandled: failures are logged instead, and one failed message does not block later queued messages.
- Logging uses the prefix `[slack-notify]`. Info goes to `console.log`; warnings and errors go to `console.error`. Set `SLACK_NOTIFY_DEBUG=1` in the server environment to also log debug lines (to `console.log`).

## Security notes

- The webhook URL stays in the server environment variable named by `webhookEnv`. It is never written to config, storage, logs, prompts or errors, and the sender redacts it from caught error text. Do not commit it or pass it in plugin options.
- Message content is sent to the configured Slack channel and includes repository names, issue or pull request titles, agent names, session ids, and error type/message text. Point the webhook at a channel whose members are allowed to see that information.
- The plugin stores nothing on disk and persists no notification content or secrets.
- Anyone who obtains an incoming webhook URL can post to that Slack channel. Keep it in a secret store and rotate it if it leaks.

## Development

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # bun test (or: bun test)
```

Layout:

- `src/config.ts` — strict option parsing, defaults and `ConfigError`.
- `src/render.ts` — pure Slack payload and `mrkdwn` message rendering, escaping and truncation.
- `src/sender.ts` — queued HTTP sender with spacing, timeout, retry and URL redaction; accepts injected `fetch`, clock, sleep and log.
- `src/notify.ts` — event filtering, session lookup, source filtering and dispatch; accepts injected dependencies.
- `src/log.ts` — prefixed logger with `SLACK_NOTIFY_DEBUG=1` gating.
- `src/index.ts` — `Plugin.define` wiring for `ctx.event.subscribe`, `ctx.session.get`, sender and cleanup.

Tests use injected clocks, sleeps and fake fetch functions; no live OpenCode server or real Slack webhook is needed.

## License

MIT. See [LICENSE](LICENSE).
