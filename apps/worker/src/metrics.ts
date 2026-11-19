import { createServer, type Server } from "node:http";
import * as client from "@prometheus-io/client";
import { logger } from "./logger";

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, prefix: "worker_" });

export const jobsProcessedTotal = new client.Counter({
  name: "worker_jobs_processed_total",
  help: "Download jobs completed successfully",
  registers: [registry],
});

export const jobsFailedTotal = new client.Counter({
  name: "worker_jobs_failed_total",
  help: "Download jobs that failed permanently (no retries left)",
  registers: [registry],
});

export const jobsRetriedTotal = new client.Counter({
  name: "worker_jobs_retried_total",
  help: "Download job attempts that failed and were re-queued",
  registers: [registry],
});

export const jobProcessingDuration = new client.Histogram({
  name: "worker_job_processing_duration_seconds",
  help: "Wall-clock time spent on a job, from start to success/final failure",
  buckets: [1, 5, 15, 30, 60, 120, 300, 600, 900],
  registers: [registry],
});

/** Tiny dedicated HTTP server: the worker has no other HTTP surface for Prometheus to scrape. */
export function startMetricsServer(port: number): Server {
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/metrics") {
      try {
        res.writeHead(200, { "Content-Type": registry.contentType });
        res.end(await registry.metrics());
      } catch (err) {
        logger.error({ err }, "Failed to render metrics");
        res.writeHead(500).end();
      }
      return;
    }
    res.writeHead(404).end();
  });

  server.on("error", (err) => logger.error({ err, port }, "Metrics server error"));
  server.listen(port, () => logger.info({ port }, "Worker metrics server listening"));
  return server;
}