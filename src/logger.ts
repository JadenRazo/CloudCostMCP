type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

let currentLevel: LogLevel = "info";

export function setLogLevel(level: LogLevel): void {
  currentLevel = level;
}

function shouldLog(level: LogLevel): boolean {
  return LEVEL_ORDER[level] >= LEVEL_ORDER[currentLevel];
}

function log(level: LogLevel, message: string, data?: unknown): void {
  if (!shouldLog(level)) return;
  const timestamp = new Date().toISOString();
  const entry = data
    ? `[${timestamp}] ${level.toUpperCase()}: ${message} ${JSON.stringify(data)}`
    : `[${timestamp}] ${level.toUpperCase()}: ${message}`;
  // MCP uses stdout for JSON-RPC, so all logs go to stderr
  process.stderr.write(redact(entry) + "\n");
}

export const logger = {
  debug: (msg: string, data?: unknown) => log("debug", msg, data),
  info: (msg: string, data?: unknown) => log("info", msg, data),
  warn: (msg: string, data?: unknown) => log("warn", msg, data),
  error: (msg: string, data?: unknown) => log("error", msg, data),
};

const MIN_KEY_LENGTH = 8;

export function redact(value: string) {
  const secret = process.env.GCP_PRICING_API_KEY;
  // The key is sent trimmed, so redact that form as well as the raw value.
  const trimmed = secret?.trim();
  // A value this short is not a key, and replacing it everywhere would corrupt
  // output, JSON included.
  if (!secret || !trimmed || trimmed.length < MIN_KEY_LENGTH) return value;
  return value.replaceAll(secret, "[redacted]").replaceAll(trimmed, "[redacted]");
}
