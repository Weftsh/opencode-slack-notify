import { describe, expect, test } from "bun:test";
import { LOG_PREFIX, createLogger } from "../src/log.ts";

describe("createLogger", () => {
  test("prefixes lines, sends warn/error to stderr and info/debug to stdout", () => {
    const out: string[] = [];
    const err: string[] = [];
    const log = createLogger({
      debug: () => true,
      console: {
        log: (line: string) => out.push(line),
        error: (line: string) => err.push(line),
      },
    });

    log("debug", "details");
    log("info", "started");
    log("warn", "careful");
    log("error", "broken");

    expect(out).toEqual([`${LOG_PREFIX} [debug] details`, `${LOG_PREFIX} started`]);
    expect(err).toEqual([`${LOG_PREFIX} careful`, `${LOG_PREFIX} broken`]);
  });

  test("suppresses debug lines unless debug is enabled", () => {
    const out: string[] = [];
    const err: string[] = [];
    const log = createLogger({
      debug: () => false,
      console: {
        log: (line: string) => out.push(line),
        error: (line: string) => err.push(line),
      },
    });

    log("debug", "hidden");
    log("info", "shown");
    expect(out).toEqual([`${LOG_PREFIX} shown`]);
    expect(err).toEqual([]);
  });

  test("debug predicate defaults to SLACK_NOTIFY_DEBUG=1, evaluated per call", () => {
    const out: string[] = [];
    const previous = process.env.SLACK_NOTIFY_DEBUG;
    try {
      delete process.env.SLACK_NOTIFY_DEBUG;
      const log = createLogger({
        console: {
          log: (line: string) => out.push(line),
          error: () => {},
        },
      });
      log("debug", "one");
      process.env.SLACK_NOTIFY_DEBUG = "true";
      log("debug", "two");
      process.env.SLACK_NOTIFY_DEBUG = "1";
      log("debug", "three");
      expect(out).toEqual([`${LOG_PREFIX} [debug] three`]);
    } finally {
      if (previous === undefined) delete process.env.SLACK_NOTIFY_DEBUG;
      else process.env.SLACK_NOTIFY_DEBUG = previous;
    }
  });
});
