import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts/preview";
import { assert, describe, it } from "@effect/vitest";

import { parseRuntimePorts } from "./runtimePorts.ts";

const cases: ReadonlyArray<{
  readonly name: string;
  readonly input: string;
  readonly expected: ReadonlyArray<{ readonly hostPort: number; readonly url?: string }>;
}> = [
  {
    name: "docker port keeps tcp lines bound to local addresses, without URLs",
    input: [
      "3000/tcp -> 0.0.0.0:3001",
      "3000/tcp -> [::]:3001",
      "5432/tcp -> 127.0.0.1:5433",
      "53/udp -> 0.0.0.0:5353",
      "8080/tcp -> 192.168.1.5:8081",
    ].join("\n"),
    expected: [{ hostPort: 3001 }, { hostPort: 5433 }],
  },
  {
    name: "compose NDJSON reads published tcp ports and ignores compose's URL",
    input: [
      JSON.stringify({
        Name: "app-1",
        Publishers: [
          { URL: "0.0.0.0", TargetPort: 3000, PublishedPort: 3001, Protocol: "tcp" },
          { URL: "0.0.0.0", TargetPort: 53, PublishedPort: 5353, Protocol: "udp" },
          { URL: "", TargetPort: 9000, PublishedPort: 0, Protocol: "tcp" },
        ],
      }),
      JSON.stringify({
        Name: "db-1",
        Publishers: [{ URL: "::", TargetPort: 5432, PublishedPort: 5433 }],
      }),
    ].join("\n"),
    expected: [{ hostPort: 3001 }, { hostPort: 5433 }],
  },
  {
    name: "compose JSON array reads published ports",
    input: JSON.stringify([
      { Publishers: [{ URL: "127.0.0.1", PublishedPort: 4000, Protocol: "tcp" }] },
      { Publishers: [{ URL: "10.0.0.2", PublishedPort: 4001, Protocol: "tcp" }] },
    ]),
    expected: [{ hostPort: 4000 }],
  },
  {
    name: "line form reads a port alone and with a URL",
    input: "3001\n3002 https://app.test\n",
    expected: [{ hostPort: 3001 }, { hostPort: 3002, url: "https://app.test" }],
  },
  {
    name: "JSON object form reads the URL",
    input: '{"hostPort":3001,"url":"https://app.test"}',
    expected: [{ hostPort: 3001, url: "https://app.test" }],
  },
  {
    name: "JSON object form reads an array",
    input: '[{"hostPort":3002},{"hostPort":3001,"url":"http://a.test"}]',
    expected: [{ hostPort: 3001, url: "http://a.test" }, { hostPort: 3002 }],
  },
  {
    name: "a javascript: URL drops the URL and keeps the port",
    input: "3001 javascript:alert(1)",
    expected: [{ hostPort: 3001 }],
  },
  {
    name: "an over-long URL drops the URL and keeps the port",
    input: `3001 https://${"a".repeat(PREVIEW_URL_MAX_LENGTH)}.test`,
    expected: [{ hostPort: 3001 }],
  },
  {
    name: "the first entry with a URL wins for a repeated port, and ports sort",
    input: "3002\n3001\n3002 https://app.test\n3002 https://other.test",
    expected: [{ hostPort: 3001 }, { hostPort: 3002, url: "https://app.test" }],
  },
  { name: "port 0 gives nothing", input: "0", expected: [] },
  { name: "port 70000 gives nothing", input: "70000", expected: [] },
  { name: "garbage gives nothing", input: "not ports\n{broken\n[1,2", expected: [] },
];

describe("parseRuntimePorts", () => {
  it.each(cases)("$name", ({ input, expected }) => {
    assert.deepEqual(parseRuntimePorts(input), expected);
  });

  it("caps the list at 64 ports", () => {
    const input = Array.from({ length: 100 }, (_, index) => String(3000 + index)).join("\n");
    const ports = parseRuntimePorts(input);
    assert.equal(ports.length, 64);
    assert.equal(ports[63]?.hostPort, 3063);
  });
});
