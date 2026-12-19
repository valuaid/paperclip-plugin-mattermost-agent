import { describe, expect, it } from "vitest";
import { normalizeMattermostMarkdown, splitMattermostMessage } from "../src/mattermost-format.js";

describe("mattermost-format", () => {
  it("preserves GitHub-Flavored Markdown without Slack mrkdwn mangling", () => {
    const input = [
      "# Heading",
      "",
      "**Bold** and [ValuAid](https://valuaid.app) with `inline`.",
      "",
      "- item 1",
      "- item 2",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");

    const normalized = normalizeMattermostMarkdown(input);
    expect(normalized).toBe(input);
    expect(normalized).toContain("**Bold**");
    expect(normalized).toContain("[ValuAid](https://valuaid.app)");
    expect(normalized).toContain("- item 1");
  });

  it("normalizes CRLF and collapses 3+ blank lines outside code fences", () => {
    const input = "Hello\r\n\r\n\r\n\r\nWorld\r\n\r\n```txt\r\na\r\n\r\n\r\nb\r\n```";
    const normalized = normalizeMattermostMarkdown(input);
    expect(normalized).toBe("Hello\n\nWorld\n\n```txt\na\n\n\nb\n```");
  });

  it("returns a single chunk when within maxLength", () => {
    const chunks = splitMattermostMessage("Short message", 1000);
    expect(chunks).toEqual(["Short message"]);
  });

  it("splits long messages across paragraph boundaries", () => {
    const p1 = "A".repeat(80);
    const p2 = "B".repeat(80);
    const p3 = "C".repeat(80);
    const chunks = splitMattermostMessage(`${p1}\n\n${p2}\n\n${p3}`, 140);
    expect(chunks.length).toBe(3);
    expect(chunks[0]).toBe(p1);
    expect(chunks[1]).toBe(p2);
    expect(chunks[2]).toBe(p3);
  });

  it("closes and reopens fenced code blocks across chunk splits", () => {
    const lines = Array.from({ length: 12 }, (_, i) => `const line${i} = ${i};`).join("\n");
    const input = "```ts\n" + lines + "\n```";
    const chunks = splitMattermostMessage(input, 130);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
    }
  });
});
