const NUMBERED_TERMINAL_ID =
  /^term(?:inal)?-(\d+)(-host)?(?:-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})?$/i;

export function terminalNumber(terminalId: string): string | undefined {
  return NUMBERED_TERMINAL_ID.exec(terminalId)?.[1];
}

export function isHostTerminalId(terminalId: string): boolean {
  return NUMBERED_TERMINAL_ID.exec(terminalId)?.[2] !== undefined;
}

export function getTerminalLabel(terminalId: string): string {
  const numericSuffix = terminalNumber(terminalId);
  if (numericSuffix) {
    return `Terminal ${numericSuffix}`;
  }

  return terminalId;
}

/** Append a UUID when metadata is unavailable to avoid reusing unseen host sessions. */
export function nextTerminalId(
  existingTerminalIds: ReadonlyArray<string>,
  uniqueSuffix?: string,
  host?: boolean,
): string {
  const usedNumbers = new Set(existingTerminalIds.map(terminalNumber));
  let nextIndex = 1;
  while (usedNumbers.has(String(nextIndex))) {
    nextIndex += 1;
  }

  return `term-${nextIndex}${host ? "-host" : ""}${uniqueSuffix === undefined ? "" : `-${uniqueSuffix}`}`;
}
