export const APP_DEFAULTS = {
  maxVideoSizeMb: 2048,
  maxProcessingTimeSeconds: 900,
  maxConcurrentJobsPerIp: 2,
  rateLimitPerMinute: 1000,
  rateLimitDownloadPerMinute: 1500,
  rateLimitPollingPerMinute: 150,
  tempFileTtlMinutes: 30,
} as const;
