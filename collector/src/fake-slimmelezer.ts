const port = Number(process.env.PORT ?? "8081");
const startedAtMs = Date.now();

interface SensorSpec {
  id: string;
  base: number;
  ratePerHour: number;
  unit: string;
}

const SENSORS: Record<string, SensorSpec> = {
  "/sensor/Energy Consumed Tariff 1": {
    id: "sensor-energy_consumed_tariff_1",
    base: 4120.5,
    ratePerHour: 0.35,
    unit: "kWh",
  },
  "/sensor/Energy Consumed Tariff 2": {
    id: "sensor-energy_consumed_tariff_2",
    base: 5890.2,
    ratePerHour: 0.65,
    unit: "kWh",
  },
  "/sensor/Energy Produced Tariff 1": {
    id: "sensor-energy_produced_tariff_1",
    base: 1230.1,
    ratePerHour: 0.25,
    unit: "kWh",
  },
  "/sensor/Energy Produced Tariff 2": {
    id: "sensor-energy_produced_tariff_2",
    base: 2450.8,
    ratePerHour: 0.55,
    unit: "kWh",
  },
  "/sensor/Gas Consumed": {
    id: "sensor-gas_consumed",
    base: 3210.4,
    ratePerHour: 0.2,
    unit: "m³",
  },
};

function currentValue(spec: SensorSpec): number {
  const elapsedHours = (Date.now() - startedAtMs) / 3_600_000;
  return Number((spec.base + elapsedHours * spec.ratePerHour).toFixed(3));
}

const server = Bun.serve({
  port,
  fetch(req) {
    const url = new URL(req.url);
    const decodedPath = decodeURIComponent(url.pathname);

    if (
      req.method === "GET" &&
      (decodedPath === "/" || decodedPath === "/health")
    ) {
      return Response.json({ ok: true, sensors: Object.keys(SENSORS) });
    }

    const spec = SENSORS[decodedPath];
    if (req.method === "GET" && spec) {
      const value = currentValue(spec);
      return Response.json({
        id: spec.id,
        value,
        state: `${value} ${spec.unit}`,
      });
    }

    return Response.json({ error: "Sensor not found" }, { status: 404 });
  },
});

console.log(`fake-slimmelezer listening on :${server.port}`);

const shutdown = () => {
  server.stop(true);
  process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
