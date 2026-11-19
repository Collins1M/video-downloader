import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { InjectQueue } from "@nestjs/bullmq";
import type { Queue } from "bullmq";
import type { Observable } from "rxjs";
import type { MessageEvent } from "@nestjs/common";
import { promises as fs } from "node:fs";
import { extname } from "node:path";
import {
  VIDEO_PROCESSING_QUEUE,
  type AnalyzeResponse,
  type CreateDownloadResponse,
  type JobStatus,
  type JobStatusResponse,
  type VideoProcessingJobData,
} from "@video-downloader/types";
import { safeTempFilePath } from "@video-downloader/security";
import { outputFileName } from "@video-downloader/media-extractor";
import { PrismaService } from "../prisma/prisma.service";
import { MediaAnalyzer } from "./media-analyzer.interface";
import { UrlValidatorService } from "../common/security/url-validator.service";
import { QueueEventsService, type JobEventPayload } from "../queue/queue-events.service";
import { withTimeout } from "../common/with-timeout";
import {
  FileExpiredException,
  JobNotFoundException,
  JobNotReadyException,
  ProcessingFailedException,
} from "../common/exceptions/app-exceptions";

const ENQUEUE_TIMEOUT_MS = 5_000;
const ACTIVE_STATUSES: JobStatus[] = ["queued", "processing"];

@Injectable()
export class VideoService {
  private readonly logger = new Logger(VideoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly analyzer: MediaAnalyzer,
    private readonly urlValidator: UrlValidatorService,
    private readonly queueEvents: QueueEventsService,
    private readonly config: ConfigService,
    @InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly queue: Queue<VideoProcessingJobData>,
  ) {}

  async analyze(url: string, ageConsent?: boolean): Promise<AnalyzeResponse> {
    await this.urlValidator.validate(url);
    const timeoutMs = Number(this.config.get("ANALYZE_TIMEOUT_MS") ?? 60_000);
    return this.analyzer.analyze(url, timeoutMs, ageConsent);
  }

  async createDownload(
    url: string,
    formatId: string,
    ip: string,
    sessionId: string,
    requestId?: string,
    ageConsent?: boolean,
  ): Promise<CreateDownloadResponse> {
    await this.urlValidator.validate(url);

    const job = await this.prisma.downloadJob.create({
      data: {
        sourceUrl: url,
        format: formatId,
        status: "queued",
        ipAddress: ip,
        sessionId,
        requestId,
        ageConsent: Boolean(ageConsent),
      },
    });

    const attempts = Number(this.config.get("JOB_RETRY_ATTEMPTS") ?? 3);
    const backoffDelay = Number(this.config.get("JOB_RETRY_BACKOFF_MS") ?? 5_000);

    try {
      await withTimeout(
        this.queue.add(
          "process",
          { downloadJobId: job.id, sourceUrl: url, formatId, requestId, ageConsent: Boolean(ageConsent) },
          {
            jobId: job.id,
            attempts,
            backoff: { type: "exponential", delay: backoffDelay },
            removeOnComplete: { age: 3600 },
            removeOnFail: { age: 3600 },
          },
        ),
        ENQUEUE_TIMEOUT_MS,
        "enqueue download job",
      );
    } catch (err) {
      // Never leave a row stuck in "queued" with nothing that will ever process it.
      this.logger.error(`Failed to enqueue job ${job.id}: ${String(err)}`);
      await this.prisma.downloadJob
        .update({
          where: { id: job.id },
          data: { status: "failed", error: "Could not enqueue the job", completedAt: new Date() },
        })
        .catch(() => undefined);
      throw new ProcessingFailedException();
    }

    return { jobId: job.id };
  }

  async getJobStatus(id: string): Promise<JobStatusResponse> {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id },
      select: { id: true, status: true, progress: true, error: true },
    });
    if (!job) throw new JobNotFoundException();
    return { id: job.id, status: job.status, progress: job.progress, ...(job.error ? { error: job.error } : {}) };
  }

  async cancelJob(id: string): Promise<JobStatusResponse> {
    const job = await this.prisma.downloadJob.findUnique({ where: { id } });
    if (!job) throw new JobNotFoundException();

    if (!ACTIVE_STATUSES.includes(job.status)) {
      return { id: job.id, status: job.status, progress: job.progress, ...(job.error ? { error: job.error } : {}) };
    }

    const updated = await this.prisma.downloadJob.update({
      where: { id },
      data: { status: "cancelled", completedAt: new Date(), expiresAt: new Date(Date.now() + 5 * 60_000) },
    });

    // Best effort: a job that is currently locked by a worker can't be removed; the worker
    // re-checks the DB status and stops on "cancelled".
    await this.queue
      .getJob(id)
      .then((bullJob) => bullJob?.remove())
      .catch(() => undefined);

    return { id: updated.id, status: updated.status, progress: updated.progress };
  }

  async streamJobEvents(id: string): Promise<Observable<MessageEvent>> {
    const job = await this.prisma.downloadJob.findUnique({
      where: { id },
      select: { id: true, status: true, progress: true, error: true },
    });
    if (!job) throw new JobNotFoundException();

    const initial: JobEventPayload = {
      jobId: job.id,
      status: job.status,
      progress: job.progress,
      ...(job.error ? { error: job.error } : {}),
    };
    return this.queueEvents.streamJobEvents(id, initial);
  }

  async getJobFilePath(id: string): Promise<{ path: string; filename: string }> {
    const job = await this.prisma.downloadJob.findUnique({ where: { id } });
    if (!job) throw new JobNotFoundException();

    if (ACTIVE_STATUSES.includes(job.status)) throw new JobNotReadyException();
    if (job.status !== "completed") throw new FileExpiredException();

    const tempDir = this.config.get<string>("TEMP_DIR") ?? "/var/tmp/video-downloader";
    const path = safeTempFilePath(tempDir, job.id, outputFileName(job.format));

    try {
      await fs.access(path);
    } catch {
      throw new FileExpiredException();
    }

    // ASCII-only, header-safe file name derived from the media title.
    const base =
      (job.title ?? "")
        .replace(/[^\w\s.-]+/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 100) || "download";
    return { path, filename: `${base}${extname(path)}` };
  }
}