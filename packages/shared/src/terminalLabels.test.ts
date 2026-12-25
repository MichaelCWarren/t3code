import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";

import { isHostTerminalId, nextTerminalId, terminalNumber } from "./terminalLabels.ts";

describe("nextTerminalId", () => {
  it("skips over taken term-N slots", () => {
    expect(nextTerminalId([DEFAULT_TERMINAL_ID, "term-2", "term-3"])).toBe("term-4");
    expect(nextTerminalId([DEFAULT_TERMINAL_ID, "term-3"])).toBe("term-2");
    expect(nextTerminalId(["term-2", "term-3"])).toBe("term-1");
  });
});

describe("host terminal ids", () => {
  const uuid = "1a2b3c4d-1a2b-1a2b-1a2b-1a2b3c4d5e6f";

  it("marks host ids before the uuid suffix", () => {
    expect(nextTerminalId(["term-1"], undefined, true)).toBe("term-2-host");
    expect(nextTerminalId(["term-1"], uuid, true)).toBe(`term-2-host-${uuid}`);
  });

  it("shares numbering with plain terminals", () => {
    expect(terminalNumber("term-2-host")).toBe("2");
    expect(nextTerminalId(["term-1", "term-2-host"])).toBe("term-3");
  });

  it("recognises only host ids", () => {
    expect(isHostTerminalId("term-2-host")).toBe(true);
    expect(isHostTerminalId(`term-2-host-${uuid}`)).toBe(true);
    expect(isHostTerminalId("term-2")).toBe(false);
    expect(isHostTerminalId(`term-2-${uuid}`)).toBe(false);
    expect(isHostTerminalId("setup-dev")).toBe(false);
  });
});
