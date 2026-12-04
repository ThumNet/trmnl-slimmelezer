import type { CollectorConfig } from "./contract";

const DEFAULT_POLL_SEC = 60;
const DEFAULT_TZ_DISPLAY = "Europe/Amsterdam";
const DEFAULT_MAX_GAP_SEC = 300;
const DEFAULT_STALE_MIN = 10;
const DEFAULT_DB_PATH = "/data/slim.db";
const DEFAULT_PORT = 8080;

const DEFAULT_SENSORS = {
  inT1: "/sensor/Energy%20Consumed%20Tariff%201",
  inT2: "/sensor/Energy%20Consumed%20Tariff%202",
  outT1: "/sensor/Energy%20Produced%20Tariff%201",
  outT2: "/sensor/Energy%20Produced%20Tariff%202",
  gas: "/sensor/Gas%20Consumed",
} as const;

function parseSlimmelezerUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    throw new Error("SLIMMELEZER_URL is required");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "SLIMMELEZER_URL must be a valid http/https URL without embedded credentials",
    );
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("SLIMMELEZER_URL must use http or https protocol");
  }

  if (!parsed.hostname) {
    throw new Error("SLIMMELEZER_URL must include a hostname");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      "SLIMMELEZER_URL must not contain embedded credentials (username/password)",
    );
  }

  return parsed.toString().replace(/\/+$/, "");
}

function parseIntEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: number,
  min: number,
  max?: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }

  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`${name} must be an integer, got: "${trimmed}"`);
  }

  const value = Number(trimmed);
  if (
    !Number.isSafeInteger(value) ||
    value < min ||
    (max !== undefined && value > max)
  ) {
    const range = max !== undefined ? `${min}..${max}` : `>= ${min}`;
    throw new Error(
      `${name} must be an integer in range ${range}, got: ${trimmed}`,
    );
  }

  return value;
}

function parseTimeZone(raw: string | undefined): string {
  const tz = raw?.trim() || DEFAULT_TZ_DISPLAY;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
  } catch {
    throw new Error(`TZ_DISPLAY must be a valid IANA timezone, got: "${tz}"`);
  }
  return tz;
}

function parseSensorPath(
  env: Record<string, string | undefined>,
  name: string,
  defaultPath: string,
): string {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") {
    return defaultPath;
  }
  const trimmed = raw.trim();
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): CollectorConfig {
  const slimmelezerUrl = parseSlimmelezerUrl(env.SLIMMELEZER_URL);
  const pollSec = parseIntEnv(env, "POLL_SEC", DEFAULT_POLL_SEC, 10);
  const tzDisplay = parseTimeZone(env.TZ_DISPLAY);
  const maxGapSec = parseIntEnv(env, "MAX_GAP_SEC", DEFAULT_MAX_GAP_SEC, 60);
  const staleMin = parseIntEnv(env, "STALE_MIN", DEFAULT_STALE_MIN, 1);
  const dbPath = env.DB_PATH?.trim() || DEFAULT_DB_PATH;
  const port = parseIntEnv(env, "PORT", DEFAULT_PORT, 1, 65535);

  return {
    slimmelezerUrl,
    pollSec,
    tzDisplay,
    maxGapSec,
    staleMin,
    dbPath,
    port,
    sensors: {
      inT1: parseSensorPath(env, "SENSOR_IN_T1", DEFAULT_SENSORS.inT1),
      inT2: parseSensorPath(env, "SENSOR_IN_T2", DEFAULT_SENSORS.inT2),
      outT1: parseSensorPath(env, "SENSOR_OUT_T1", DEFAULT_SENSORS.outT1),
      outT2: parseSensorPath(env, "SENSOR_OUT_T2", DEFAULT_SENSORS.outT2),
      gas: parseSensorPath(env, "SENSOR_GAS", DEFAULT_SENSORS.gas),
    },
  };
}
