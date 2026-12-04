import type { CollectorConfig, Reading } from "./contract";

const DEFAULT_TIMEOUT_MS = 5000;

export interface FetchReadingOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  nowSec?: number;
}

export interface FetchReadingResult {
  reading: Reading;
  errors: string[];
}

type SensorKey = keyof CollectorConfig["sensors"];

const SENSOR_KEYS: readonly SensorKey[] = [
  "inT1",
  "inT2",
  "outT1",
  "outT2",
  "gas",
];

async function fetchSingleSensor(
  baseUrl: string,
  key: SensorKey,
  path: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<{ key: SensorKey; value: number | null; error?: string }> {
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${normalizedBase}${normalizedPath}`;

  let res: Response;
  try {
    res = await fetchFn(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { key, value: null, error: `${key}: ${message}` };
  }

  if (!res.ok) {
    return { key, value: null, error: `${key}: HTTP ${res.status}` };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { key, value: null, error: `${key}: invalid JSON (${message})` };
  }

  if (
    typeof body !== "object" ||
    body === null ||
    !("value" in body) ||
    typeof (body as { value: unknown }).value !== "number" ||
    !Number.isFinite((body as { value: number }).value)
  ) {
    return { key, value: null, error: `${key}: missing or non-finite value` };
  }

  return { key, value: (body as { value: number }).value };
}

export async function fetchReading(
  cfg: Pick<CollectorConfig, "slimmelezerUrl" | "sensors">,
  opts: FetchReadingOptions = {},
): Promise<FetchReadingResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const ts = opts.nowSec ?? Math.floor(Date.now() / 1000);

  const settled = await Promise.allSettled(
    SENSOR_KEYS.map((key) =>
      fetchSingleSensor(
        cfg.slimmelezerUrl,
        key,
        cfg.sensors[key],
        fetchFn,
        timeoutMs,
      ),
    ),
  );

  const values: Record<SensorKey, number | null> = {
    inT1: null,
    inT2: null,
    outT1: null,
    outT2: null,
    gas: null,
  };
  const errors: string[] = [];

  for (let i = 0; i < SENSOR_KEYS.length; i++) {
    const key = SENSOR_KEYS[i];
    const outcome = settled[i];
    if (!key || !outcome) continue;

    if (outcome.status === "fulfilled") {
      values[key] = outcome.value.value;
      if (outcome.value.error) {
        errors.push(outcome.value.error);
      }
    } else {
      const reason =
        outcome.reason instanceof Error
          ? outcome.reason.message
          : String(outcome.reason);
      errors.push(`${key}: ${reason}`);
    }
  }

  return {
    reading: {
      ts,
      e_in_t1: values.inT1,
      e_in_t2: values.inT2,
      e_out_t1: values.outT1,
      e_out_t2: values.outT2,
      gas: values.gas,
    },
    errors,
  };
}
