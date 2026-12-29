import type { FormatOption } from "@video-downloader/types";
import type { YtDlpFormat, YtDlpInfo } from "./yt-dlp";
import { FormatNotFoundError } from "./errors";


const VIDEO_HEIGHT_TIERS = [2160, 1080, 720, 480, 360, 240, 144];
const AUDIO_BITRATE_TIERS = [320, 192, 128];

export interface ResolvedVideoTarget {
  kind: "video";
  container: "mp4";
  videoFormatId: string;
  audioFormatId: string | null;
}

export interface ResolvedAudioTarget {
  kind: "audio";
  container: "mp3";
  audioFormatId: string;
  bitrateKbps: number;
}

export interface ResolvedGifTarget {
  kind: "gif";
  container: "gif";
  videoFormatId: string;
}

export interface ResolvedImageTarget {
  kind: "image";
  container: "jpg" | "png";
  imageFormatId: string;
  imageUrl?: string;
}

export type ResolvedTarget = ResolvedVideoTarget | ResolvedAudioTarget | ResolvedGifTarget | ResolvedImageTarget;

export function containerForFormatId(formatId: string): "mp4" | "mp3" | "gif" | "jpg" | "png" {
  const cleanId = /^slide\d+-(.+)$/.exec(formatId)?.[1] ?? formatId;
  if (cleanId.endsWith("-mp3")) return "mp3";
  if (cleanId.endsWith("-gif")) return "gif";
  if (cleanId.endsWith("-png")) return "png";
  if (
    cleanId.endsWith("-jpg") ||
    cleanId.endsWith("-image") ||
    cleanId === "best-image" ||
    cleanId === "image" ||
    cleanId.startsWith("image-")
  ) {
    return "jpg";
  }
  return "mp4";
}

export function outputFileName(formatId: string): string {
  return `output.${containerForFormatId(formatId)}`;
}


function bestAudioFormat(formats: YtDlpFormat[]): YtDlpFormat | undefined {
  const audioOnly = formats.filter((f) => f.acodec && f.acodec !== "none" && (!f.vcodec || f.vcodec === "none"));
  if (audioOnly.length === 0) return undefined;
  return audioOnly.reduce((best, f) => ((f.abr ?? 0) > (best.abr ?? 0) ? f : best));
}

function pickBestVideoFormat(candidates: YtDlpFormat[]): YtDlpFormat | undefined {
  if (candidates.length === 0) return undefined;
  return candidates.reduce((best, f) => {
    const bestIsAvc = best.vcodec?.startsWith("avc1") ?? false;
    const fIsAvc = f.vcodec?.startsWith("avc1") ?? false;
    if (fIsAvc && !bestIsAvc) return f;
    if (!fIsAvc && bestIsAvc) return best;
    return (f.tbr ?? 0) > (best.tbr ?? 0) ? f : best;
  });
}

function isAudioExtension(ext?: string): boolean {
  return ["m4a", "mp3", "aac", "opus", "ogg", "oga", "wav", "flac", "weba"].includes((ext ?? "").toLowerCase());
}

function isVideoCandidate(f: YtDlpFormat): boolean {
  if (f.vcodec === "none" || f.vcodec === "gif") return false;
  if (f.vcodec && f.vcodec !== "none") return true;
  if (!f.vcodec && isAudioExtension(f.ext)) return false;
  if (f.ext && isVideoExtension(f.ext)) return true;
  if ((f.height ?? 0) > 0) return true;
  if (f.format_id && /(\d{3,4})p?/i.test(f.format_id)) return true;
  return false;
}

function getFormatHeight(f: YtDlpFormat): number | undefined {
  if (typeof f.height === "number" && f.height > 0) return f.height;
  if (f.format_id) {
    const match = /(\d{3,4})p/i.exec(f.format_id);
    if (match) return Number(match[1]);
  }
  return undefined;
}

function bestVideoFormatForHeight(formats: YtDlpFormat[], height: number): YtDlpFormat | undefined {
  const TOLERANCE = 0.1; // allow 10% difference (e.g. 1072p matches 1080p)

  const candidates = formats.filter((f) => {
    if (!isVideoCandidate(f)) return false;

    const actualHeight = getFormatHeight(f) ?? 0;
    const actualWidth = (f as any).width ?? 0;

    if (actualHeight <= 0 && actualWidth <= 0) return false;

    const heightMatch = actualHeight > 0 && Math.abs(actualHeight - height) / height <= TOLERANCE;
    const widthMatch = actualWidth > 0 && Math.abs(actualWidth - height) / height <= TOLERANCE;

    return heightMatch || widthMatch;
  });

  return pickBestVideoFormat(candidates);
}

function isVideoExtension(ext: string): boolean {
  return ["mp4", "webm", "mkv", "flv", "avi", "mov", "wmv", "m4v", "3gp"].includes(ext.toLowerCase());
}

function bestOverallVideoFormat(formats: YtDlpFormat[]): YtDlpFormat | undefined {
  // 1. Try to find real video first (explicit codec)
  const videoCandidates = formats.filter((f) => f.vcodec && f.vcodec !== "none" && f.vcodec !== "gif");
  const bestVideo = pickBestVideoFormat(videoCandidates);
  if (bestVideo) return bestVideo;

  // 2. Try generic video extensions if codec is missing
  const genericCandidates = formats.filter((f) => (!f.vcodec || f.vcodec === "none") && isVideoExtension(f.ext));
  if (genericCandidates.length > 0) return genericCandidates[0];

  // 3. Fallback to GIF if that's all we have
  const gifCandidates = formats.filter((f) => f.vcodec === "gif" || f.ext === "gif");
  return gifCandidates[0];
}

function estimateSize(f: YtDlpFormat, durationSeconds?: number): number | undefined {
  if (f.filesize) return f.filesize;
  if (f.filesize_approx) return f.filesize_approx;
  if (f.tbr && durationSeconds) return Math.round((f.tbr * 1000 * durationSeconds) / 8);
  return undefined;
}

export function buildFormatOptions(info: YtDlpInfo): FormatOption[] {
  console.log(`[FormatMapper] Curating formats for: ${info.title}`);
  const rawFormats = info.formats ?? [];

  const topImageFormat = rawFormats.find(
    (f) =>
      f.format_id === "image" ||
      f.format_id?.startsWith("image-") ||
      ((!f.vcodec || f.vcodec === "none") &&
        (!f.acodec || f.acodec === "none") &&
        ["jpg", "jpeg", "png", "webp"].includes(f.ext?.toLowerCase() ?? "")),
  );

  if (topImageFormat && !hasVideoFormats(info)) {
    const ext = (topImageFormat.ext || "jpg").toLowerCase();
    const isPng = ext === "png" || (topImageFormat.url || "").toLowerCase().includes(".png");
    return [
      {
        id: isPng ? "best-png" : "best-image",
        type: "image",
        container: isPng ? "png" : "jpg",
        resolution: topImageFormat.height ? `${topImageFormat.height}p` : "HD",
      },
    ];
  }

  // Debug: Log all raw formats to understand why they might be filtered out
  rawFormats.forEach((f) => {
    console.log(
      `[FormatMapper] Raw Format: id=${f.format_id}, ext=${f.ext}, vcodec=${f.vcodec}, acodec=${f.acodec}, height=${f.height}, tbr=${f.tbr}, abr=${f.abr}`,
    );
  });

  const options: FormatOption[] = [];
  const audio = bestAudioFormat(rawFormats);

  for (const height of VIDEO_HEIGHT_TIERS) {
    const video = bestVideoFormatForHeight(rawFormats, height);
    if (!video) {
      console.log(`[FormatMapper] No source match for ${height}p`);
      continue;
    }

    console.log(`[FormatMapper] Matched ${height}p using source format ${video.format_id}`);
    const needsAudio = !video.acodec || video.acodec === "none";
    const combinedSize =
      estimateSize(video, info.duration) !== undefined
        ? (estimateSize(video, info.duration) ?? 0) +
        (needsAudio && audio ? (estimateSize(audio, info.duration) ?? 0) : 0)
        : undefined;

    options.push({
      id: `${height}p-mp4`,
      type: "video",
      container: "mp4",
      resolution: `${height}p`,
      estimatedSize: combinedSize,
    });
  }

  if (options.length === 0) {
    const best = bestOverallVideoFormat(rawFormats);
    if (best) {
      console.log(`[FormatMapper] No tiers matched. Using best available: ${best.format_id}`);
      const isGif = best.vcodec === "gif" || best.ext === "gif";
      const needsAudio = !isGif && (!best.acodec || best.acodec === "none");
      const combinedSize =
        estimateSize(best, info.duration) !== undefined
          ? (estimateSize(best, info.duration) ?? 0) +
          (needsAudio && audio ? (estimateSize(audio, info.duration) ?? 0) : 0)
          : undefined;

      options.push({
        id: isGif ? "best-gif" : "best-mp4",
        type: isGif ? "gif" : "video",
        container: isGif ? "gif" : "mp4",
        resolution: best.height ? `${best.height}p` : "Source",
        estimatedSize: combinedSize,
      });
    }
  }

  // Offer GIF conversion for short videos, or keep native GIF if it wasn't caught above
  if ((info.duration && info.duration > 0 && info.duration <= 60) || rawFormats.some(f => f.ext === 'gif')) {
    const nativeGif = rawFormats.find(f => f.ext === 'gif');
    const videoForGif =
      nativeGif ||
      bestVideoFormatForHeight(rawFormats, 480) ||
      bestVideoFormatForHeight(rawFormats, 360) ||
      rawFormats.find((f) => f.vcodec !== "none");

    if (videoForGif && !options.some(o => o.id === 'best-gif')) {
      options.push({
        id: nativeGif ? "best-gif" : `${videoForGif.height ?? 480}p-gif`,
        type: "gif",
        container: "gif",
        resolution: `${videoForGif.height ?? 480}p`,
      });
    }
  }

  if (audio) {
    for (const bitrate of AUDIO_BITRATE_TIERS) {
      if ((audio.abr ?? 0) < bitrate * 0.75) continue; // don't offer a tier the source can't really support
      const estimated = info.duration ? Math.round((bitrate * 1000 * info.duration) / 8) : undefined;
      options.push({
        id: `${bitrate}kbps-mp3`,
        type: "audio",
        container: "mp3",
        bitrateKbps: bitrate,
        estimatedSize: estimated,
      });
    }
  }

  const imageFormat = rawFormats.find(
    (f) =>
      f.format_id === "image" ||
      f.format_id.startsWith("image-") ||
      ((!f.vcodec || f.vcodec === "none") &&
        (!f.acodec || f.acodec === "none") &&
        ["jpg", "jpeg", "png", "webp"].includes(f.ext?.toLowerCase() ?? "")),
  );

  // A video whose `duration` is missing must NOT be classed as a photo (it used to get an
  // extra "image" download option and the "Photo" badge).
  const isImagePost =
    !hasVideoFormats(info) &&
    (imageFormat ||
    (rawFormats.length === 0 && info.url) ||
    (!info.duration && (info.thumbnail || (info.thumbnails && info.thumbnails.length > 0))));

  if (isImagePost) {
    options.push({
      id: "best-image",
      type: "image",
      container: "jpg",
      resolution: "1080p (Original)",
    });

    if (info.thumbnails && Array.isArray(info.thumbnails) && info.thumbnails.length > 1) {
      const hasMedium = info.thumbnails.some(
        (t) => (t.width && t.width <= 800 && t.width >= 400) || (t.height && t.height <= 800 && t.height >= 400),
      );
      if (hasMedium) {
        options.push({
          id: "medium-image",
          type: "image",
          container: "jpg",
          resolution: "640p (Medium)",
        });
      }

      const hasSmall = info.thumbnails.some(
        (t) => (t.width && t.width <= 480 && t.width >= 150) || (t.height && t.height <= 480 && t.height >= 150),
      );
      if (hasSmall) {
        options.push({
          id: "small-image",
          type: "image",
          container: "jpg",
          resolution: "320p (Small)",
        });
      }
    }
  }

  return options;
}

export function resolveFormatTarget(info: YtDlpInfo, formatId: string): ResolvedTarget {
  const slideMatch = /^slide(\d+)-(.+)$/.exec(formatId);
  if (slideMatch) {
    const slideIndex = Number(slideMatch[1]) - 1;
    const subFormatId = slideMatch[2];
    if (info.entries && Array.isArray(info.entries) && info.entries[slideIndex]) {
      return resolveFormatTarget(info.entries[slideIndex], subFormatId);
    }
    return resolveFormatTarget(info, subFormatId);
  }

  const formats = info.formats ?? [];

  if (
    formatId === "best-image" ||
    formatId === "best-jpg" ||
    formatId === "best-png" ||
    formatId === "image" ||
    formatId.startsWith("image-") ||
    formatId === "medium-image" ||
    formatId === "small-image"
  ) {
    let imageUrl = info.url || info.thumbnail;

    if (info.thumbnails && Array.isArray(info.thumbnails) && info.thumbnails.length > 0) {
      if (formatId === "medium-image") {
        const mediumThumb = [...info.thumbnails]
          .filter((t) => (t.width && t.width <= 800 && t.width >= 400) || (t.height && t.height <= 800 && t.height >= 400))
          .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))[0];
        if (mediumThumb?.url) imageUrl = mediumThumb.url;
      } else if (formatId === "small-image") {
        const smallThumb = [...info.thumbnails]
          .filter((t) => (t.width && t.width <= 480) || (t.height && t.height <= 480))
          .sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))[0];
        if (smallThumb?.url) imageUrl = smallThumb.url;
      } else if (!info.url) {
        const bestThumb = [...info.thumbnails].sort(
          (a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)),
        )[0];
        if (bestThumb?.url) imageUrl = bestThumb.url;
      }
    }

    const imageFormat = formats.find(
      (f) =>
        f.format_id === formatId ||
        f.format_id === "image" ||
        f.format_id.startsWith("image-") ||
        ((!f.vcodec || f.vcodec === "none") &&
          (!f.acodec || f.acodec === "none") &&
          ["jpg", "jpeg", "png", "webp"].includes(f.ext?.toLowerCase() ?? "")),
    );

    const imgExt = (imageFormat?.ext || "").toLowerCase();
    const isPng =
      formatId === "best-png" || imgExt === "png" || (imageUrl || "").toLowerCase().includes(".png");

    return {
      kind: "image",
      container: isPng ? "png" : "jpg",
      imageFormatId: imageFormat?.format_id ?? formatId,
      imageUrl,
    };
  }

  if (formatId === "best-mp4" || formatId === "best-gif") {
    const video = bestOverallVideoFormat(formats);
    if (!video) throw new FormatNotFoundError();

    if (formatId === "best-gif" || video.vcodec === "gif" || video.ext === "gif") {
      return {
        kind: "gif",
        container: "gif",
        videoFormatId: video.format_id,
      };
    }

    const needsAudio = !video.acodec || video.acodec === "none";
    const audio = needsAudio ? bestAudioFormat(formats) : undefined;

    return {
      kind: "video",
      container: "mp4",
      videoFormatId: video.format_id,
      audioFormatId: needsAudio ? (audio?.format_id ?? null) : null,
    };
  }

  const videoMatch = /^(\d+)p-mp4$/.exec(formatId);
  if (videoMatch) {
    const height = Number(videoMatch[1]);
    const video = bestVideoFormatForHeight(formats, height);
    if (!video) throw new FormatNotFoundError();

    const needsAudio = !video.acodec || video.acodec === "none";
    const audio = needsAudio ? bestAudioFormat(formats) : undefined;

    return {
      kind: "video",
      container: "mp4",
      videoFormatId: video.format_id,
      audioFormatId: needsAudio ? (audio?.format_id ?? null) : null,
    };
  }

  const audioMatch = /^(\d+)kbps-mp3$/.exec(formatId);
  if (audioMatch) {
    const audio = bestAudioFormat(formats);
    if (!audio) throw new FormatNotFoundError();

    return {
      kind: "audio",
      container: "mp3",
      audioFormatId: audio.format_id,
      bitrateKbps: Number(audioMatch[1]),
    };
  }

  const gifMatch = /^(\d+)p-gif$/.exec(formatId);
  if (gifMatch) {
    const height = Number(gifMatch[1]);
    const video = bestVideoFormatForHeight(formats, height);
    if (!video) throw new FormatNotFoundError();
    return {
      kind: "gif",
      container: "gif",
      videoFormatId: video.format_id,
    };
  }

  throw new FormatNotFoundError();
}

/** True when the item has at least one format that is (or very likely is) a video stream. */
export function hasVideoFormats(info: { formats?: YtDlpFormat[] | null }): boolean {
  return (info.formats ?? []).some((f) => isVideoCandidate(f));
}

const MANIFEST_RE = /\.(m3u8|mpd)(\?|$)/i;
const IMAGE_RE = /\.(jpg|jpeg|png|webp|gif|avif)(\?|$)/i;

function isHttpUrl(u?: string | null): u is string {
  return typeof u === "string" && /^https?:\/\//i.test(u);
}

function isStreamingManifest(f: YtDlpFormat): boolean {
  return /m3u8|dash|f4m|ism/i.test(f.protocol ?? "") || MANIFEST_RE.test(f.url ?? "");
}

function isBrowserPlayableExt(ext?: string): boolean {
  return ["mp4", "m4v", "mov", "webm"].includes((ext ?? "").toLowerCase());
}

export interface PreviewSource {
  url: string;
  /** "file": progressive mp4/webm for <video src>. "hls": m3u8 playlist (needs hls.js outside Safari). */
  kind: "file" | "hls";
}

function isHlsFormat(f: YtDlpFormat): boolean {
  return /m3u8/i.test(f.protocol ?? "") || /\.m3u8(\?|$)/i.test(f.url ?? "");
}

/**
 * Best playable source: a progressive file when one exists, otherwise an HLS rendition
 * (preferring audio+video, <=720p) that the frontend plays through hls.js.
 */
export function pickPreview(info: YtDlpInfo): PreviewSource | undefined {
  const file = pickPreviewUrl(info);
  if (file) return { url: file, kind: "file" };

  const hls = (info.formats ?? []).filter((f) => isHttpUrl(f.url) && isHlsFormat(f) && isVideoCandidate(f));
  if (hls.length === 0) return undefined;
  const muxed = hls.filter((f) => f.acodec && f.acodec !== "none");
  const pool = muxed.length > 0 ? muxed : hls;
  const score = (f: YtDlpFormat): number => {
    const h = getFormatHeight(f) ?? 0;
    return h === 0 ? 0 : h <= 720 ? 1_000 + h : 1_000 - h;
  };
  const best = pool.reduce((a, b) => (score(b) > score(a) ? b : a));
  return { url: best.url as string, kind: "hls" };
}

/**
 * Picks ONE URL a plain <video> element can actually play: a progressive (non-HLS/DASH)
 * mp4/webm, preferring audio+video in a single file, H.264 in MP4, and <=720p.
 * (The old logic took the first format with a video codec, i.e. yt-dlp's WORST format, often
 * video-only or an HLS playlist that Chrome/Firefox cannot play natively.)
 */
export function pickPreviewUrl(info: YtDlpInfo): string | undefined {
  const progressive = (info.formats ?? []).filter(
    (f) => isHttpUrl(f.url) && !isStreamingManifest(f) && isVideoCandidate(f) && isBrowserPlayableExt(f.ext),
  );

  if (progressive.length > 0) {
    const muxed = progressive.filter((f) => f.acodec && f.acodec !== "none");
    const pool = muxed.length > 0 ? muxed : progressive;
    const score = (f: YtDlpFormat): number => {
      const h = getFormatHeight(f) ?? 0;
      const mp4 = ["mp4", "m4v", "mov"].includes((f.ext ?? "").toLowerCase());
      const h264 = !f.vcodec || /^(avc1|h264)/i.test(f.vcodec);
      const safeCodec = mp4 && h264 ? 100_000 : 0;
      const hScore = h === 0 ? 0 : h <= 720 ? 1_000 + h : 1_000 - h;
      return safeCodec + hScore;
    };
    const best = pool.reduce((a, b) => (score(b) > score(a) ? b : a));
    return best.url;
  }

  // Single-file sources (generic direct links) expose the media at the top level.
  if (
    isHttpUrl(info.url) &&
    !IMAGE_RE.test(info.url) &&
    !MANIFEST_RE.test(info.url) &&
    isBrowserPlayableExt(info.ext) &&
    (info.formats?.length ?? 0) === 0
  ) {
    return info.url;
  }
  return undefined;
}