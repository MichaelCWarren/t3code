import { PREVIEW_URL_MAX_LENGTH } from "@t3tools/contracts/preview";

export const MAX_PORTS = 64;
const BIND_ADDRESSES = new Set(["0.0.0.0", "::", "[::]", "127.0.0.1", "::1", "[::1]", "localhost"]);
const DOCKER_PORT_LINE = /^\d+\/(\w+)\s*->\s*(.+):(\d+)$/;
const PORT_LINE = /^(\d+)(?:\s+(\S+))?$/;

export interface RuntimePublishedPort {
  readonly hostPort: number;
  readonly url?: string;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toPort = (value: unknown): number | undefined => {
  const port = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65_535
    ? port
    : undefined;
};

const linkOf = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.length > PREVIEW_URL_MAX_LENGTH) return undefined;
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
};

const entry = (hostPort: number | undefined, url?: string): RuntimePublishedPort[] =>
  hostPort === undefined ? [] : [{ hostPort, ...(url === undefined ? {} : { url }) }];

const fromRecord = (raw: Readonly<Record<string, unknown>>): RuntimePublishedPort[] => {
  if ("hostPort" in raw) return entry(toPort(raw.hostPort), linkOf(raw.url));
  if (!Array.isArray(raw.Publishers)) return [];
  return raw.Publishers.flatMap((publisher: unknown) => {
    if (!isRecord(publisher)) return [];
    const { Protocol: protocol, URL: bind } = publisher;
    const tcp = protocol === undefined || protocol === "" || protocol === "tcp";
    const local =
      bind === undefined || bind === "" || (typeof bind === "string" && BIND_ADDRESSES.has(bind));
    return tcp && local ? entry(toPort(publisher.PublishedPort)) : [];
  });
};

const fromJson = (value: unknown): RuntimePublishedPort[] =>
  Array.isArray(value)
    ? value.flatMap((item: unknown) => (isRecord(item) ? fromRecord(item) : []))
    : isRecord(value)
      ? fromRecord(value)
      : [];

const fromLine = (line: string): RuntimePublishedPort[] => {
  if (line.startsWith("{")) {
    try {
      return fromJson(JSON.parse(line));
    } catch {
      return [];
    }
  }
  const docker = DOCKER_PORT_LINE.exec(line);
  if (docker !== null) {
    return docker[1] === "tcp" && BIND_ADDRESSES.has(docker[2]!) ? entry(toPort(docker[3])) : [];
  }
  const plain = PORT_LINE.exec(line);
  return plain === null ? [] : entry(toPort(plain[1]), linkOf(plain[2]));
};

const parseWhole = (text: string): RuntimePublishedPort[] | undefined => {
  if (!text.startsWith("[") && !text.startsWith("{")) return undefined;
  try {
    return fromJson(JSON.parse(text));
  } catch {
    return undefined;
  }
};

/** Reads a runtime's `ports` command output; anything it can't read is skipped. */
export const parseRuntimePorts = (stdout: string): ReadonlyArray<RuntimePublishedPort> => {
  const text = stdout.trim();
  const found =
    parseWhole(text) ??
    text
      .split("\n")
      .map((line) => line.trim())
      .flatMap((line) => (line === "" ? [] : fromLine(line)));
  const urls = new Map<number, string | undefined>();
  for (const { hostPort, url } of found) {
    if (!urls.has(hostPort) || (urls.get(hostPort) === undefined && url !== undefined)) {
      urls.set(hostPort, url);
    }
  }
  return [...urls]
    .sort(([a], [b]) => a - b)
    .slice(0, MAX_PORTS)
    .map(([hostPort, url]) => ({ hostPort, ...(url === undefined ? {} : { url }) }));
};
