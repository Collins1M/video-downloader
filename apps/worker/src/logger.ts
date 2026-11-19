import pino from "pino";

const isProd = process.env.NODE_ENV === "production";
const isTest = process.env.NODE_ENV === "test";
const usePretty = process.env.LOG_FORMAT === "pretty" || (!isProd && !isTest);

export const logger = pino({
  level: process.env.LOG_LEVEL ?? (isTest ? "silent" : "info"),
  base: { service: "worker" },
  transport: usePretty
    ? {
        target: "pino-pretty",
        options: { colorize: true, translateTime: "SYS:standard", ignore: "pid,hostname" },
      }
    : undefined,
});

/** Child logger that stamps every line with the job id and the originating API request id. */
export function jobLogger(downloadJobId: string, requestId?: string) {
  return logger.child({ jobId: downloadJobId, ...(requestId ? { requestId } : {}) });
}