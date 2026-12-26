import { describe, expect, it } from "vitest";
import { AxiError } from "axi-sdk-js";
import { at, world } from "./fixtures.js";
import {
  buildLines,
  cursorOf,
  findCursor,
  mergeTurns,
  passages,
  queryWords,
  renderMarkdown,
  speakerRows,
  windowLines,
} from "./lines.js";
import { SpeakerBook } from "./shared.js";

function midLines() {
  const w = world();
  const rec = "conferenceRecords/rec-mid";
  const book = new SpeakerBook(w.participants[rec]);
  // Fed out of order on purpose: the timeline is sorted by start time.
  const sources = [...w.transcripts[rec]].reverse().map((transcript) => ({
    transcript,
    entries: w.entries[transcript.name ?? ""],
  }));
  return { lines: buildLines(sources, book), book };
}

describe("lines", () => {
  it("merges every transcript into one timeline by start time", () => {
    const { lines } = midLines();
    expect(lines.map(cursorOf)).toEqual([
      "t-01/e-1",
      "t-01/e-2",
      "t-01/e-3",
      "t-01/e-4",
      "t-01/e-5",
      "t-01/e-6",
      "t-02/e-1",
      "t-02/e-2",
    ]);
  });

  it("joins consecutive entries by one speaker into a turn", () => {
    const turns = mergeTurns(midLines().lines);
    expect(turns.map((t) => [t.speaker.label, t.text])).toEqual([
      ["Alex Rivera", "Okay, let's start with the feed outage. Sam, what happened?"],
      ["Sam Okafor (1)", "It came back around noon. The parser choked on a new field, budget too."],
      ["Sam Okafor (2)", "Which field?"],
      ["Alex Rivera", "Let's look at the budget after."],
      ["+1 ***-***-0199", "Sorry, joining by phone."],
      ["participants/p-9", "Welcome."],
    ]);
  });

  it("never merges two different participants who share a name", () => {
    const turns = mergeTurns(midLines().lines);
    expect(turns[1].speaker.id).toBe("p-2");
    expect(turns[2].speaker.id).toBe("p-3");
  });

  it("finds a cursor by <transcript>/<entry>, full name, or bare id", () => {
    const { lines } = midLines();
    expect(findCursor(lines, "t-02/e-1")).toBe(6);
    expect(findCursor(lines, "conferenceRecords/rec-mid/transcripts/t-01/entries/e-3")).toBe(2);
    expect(findCursor(lines, "e-5")).toBe(4);
  });

  it("refuses an entry that is not there", () => {
    let code = "";
    try {
      findCursor(midLines().lines, "t-01/e-99");
    } catch (err) {
      code = (err as AxiError).code;
    }
    expect(code).toBe("ENTRY_NOT_FOUND");
  });

  it("windows by start time, half-open", () => {
    const { lines } = midLines();
    const kept = windowLines(lines, at(4, 14, 2, 20), at(4, 14, 3, 0));
    expect(kept.map(cursorOf)).toEqual(["t-01/e-3", "t-01/e-4"]);
  });

  it("counts words per speaker in the legend", () => {
    const rows = speakerRows(midLines().lines);
    expect(rows[0]).toMatchObject({
      participant: "p-1",
      name: "Alex Rivera",
      kind: "signed_in",
      words: 16,
    });
    expect(rows.find((r) => r.participant === "p-9")).toMatchObject({ kind: "unknown" });
  });
});

describe("search passages", () => {
  it("splits query words", () => {
    expect(queryWords("  Budget  Parser ")).toEqual(["budget", "parser"]);
  });

  it("merges passages that touch or overlap", () => {
    const ps = passages(20, [3, 5, 15], 2);
    expect(ps.map((p) => [p.from, p.to, [...p.hits]])).toEqual([
      [1, 7, [3, 5]],
      [13, 17, [15]],
    ]);
  });

  it("clips context at both ends", () => {
    const ps = passages(4, [0, 3], 1);
    expect(ps.map((p) => [p.from, p.to])).toEqual([[0, 3]]);
  });
});

describe("the Markdown file", () => {
  it("carries the header, a paragraph per turn with times, and the partial flag", () => {
    const { lines } = midLines();
    const md = renderMarkdown(
      {
        code: "abc-mnop-xyz",
        record: "rec-mid",
        start: at(4, 14, 1, 40),
        end: "",
        transcripts: [{ id: "t-01", state: "file_generated", doc: "doc-123abc" }],
        live: true,
      },
      mergeTurns(lines),
      lines,
    );
    expect(md).toContain("# Meeting transcript: abc-mnop-xyz");
    expect(md).toContain("- Ended: in progress");
    expect(md).toContain("Docs transcript `doc-123abc`");
    expect(md).toContain("- Last entry: `t-02/e-2`");
    expect(md).toContain("> **Partial:**");
    expect(md).toContain(
      "**Alex Rivera** (14:02:11)\nOkay, let's start with the feed outage. Sam, what happened?",
    );
    expect(md.endsWith("Welcome.\n")).toBe(true);
  });
});
