import * as NodeUtil from "node:util";

const PROGRESS_LINE_MAX_LENGTH = 200;
// A command may write for minutes without a line ending; only its tail matters.
const PARTIAL_LINE_MAX_LENGTH = 4_096;

export function splitOutputLines(
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-PARTIAL_LINE_MAX_LENGTH), lines: parts };
}

/** One line of command output as plain text short enough to show, or null when it shows nothing. */
export function toProgressLine(line: string): string | null {
  if (/\x1b(?:\[[0-9]*)?$/.test(line)) {
    return null;
  }
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) {
    return null;
  }
  return text.length <= PROGRESS_LINE_MAX_LENGTH
    ? text
    : `${text.slice(0, PROGRESS_LINE_MAX_LENGTH - 1)}…`;
}

/** Reads one output stream's chunks and returns its newest progress line, if the chunk had one. */
export function makeProgressLineReader(): (chunk: Uint8Array) => string | null {
  const decoder = new TextDecoder();
  let partialLine = "";
  return (chunk) => {
    const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
    partialLine = split.partialLine;
    return (
      toProgressLine(split.partialLine) ??
      split.lines.map(toProgressLine).findLast((value) => value !== null) ??
      null
    );
  };
}
