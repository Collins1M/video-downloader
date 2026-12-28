import type { AnalyzeResponse, AnalyzedVideoItem, PlatformType, VideoInfo } from "@video-downloader/types";
import { fetchYtDlpInfo, type YtDlpInfo } from "./yt-dlp";
import { buildFormatOptions, hasVideoFormats, pickPreview } from "./format-mapper";
import { probeDuration } from "./probe-duration";
import { VideoUnavailableError } from "./errors";

export interface AnalyzeOptions {
  timeoutMs?: number;
  cookiesPath?: string;
  ageConsent?: boolean;
}

const DEFAULT_TIMEOUT_MS = 60_000;

export function detectPlatform(url: string, extractorKey?: string): PlatformType {
  const lowerUrl = url.toLowerCase();
  const lowerKey = extractorKey?.toLowerCase() ?? "";

  if (lowerUrl.includes("instagram.com") || lowerUrl.includes("instagr.am") || lowerKey.includes("instagram")) {
    return "instagram";
  }
  if (lowerUrl.includes("tiktok.com") || lowerKey.includes("tiktok")) {
    return "tiktok";
  }
  if (lowerUrl.includes("youtube.com") || lowerUrl.includes("youtu.be") || lowerKey.includes("youtube")) {
    return "youtube";
  }
  if (lowerUrl.includes("pornhub") || lowerKey.includes("pornhub")) {
    return "pornhub";
  }
  return "generic";
}

export function sanitizeUrl(inputUrl: string): string {
  const match = /https?:\/\/[^\s]+/i.exec(inputUrl.trim());
  return match ? match[0] : inputUrl.trim();
}

/** A photo = no video-ish format AND no duration. Never judge by duration alone. */
function isImageItem(item: YtDlpInfo): boolean {
  return !hasVideoFormats(item) && !((item.duration ?? 0) > 0);
}

/**
 * Duration (seconds) for an item that is a video. Falls back to ffprobe when yt-dlp and
 * the site-specific fallbacks gave us nothing. 0 means "unknown", never "photo".
 */
async function durationFor(item: YtDlpInfo, playableUrl?: string): Promise<number> {
  if ((item.duration ?? 0) > 0) return item.duration as number;
  if (!playableUrl) return 0;
  return (await probeDuration(playableUrl)) ?? 0;
}

export async function analyzeUrl(
  rawUrl: string,
  options: AnalyzeOptions = {},
): Promise<{ response: AnalyzeResponse; raw: YtDlpInfo }> {
  const url = sanitizeUrl(rawUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  console.log(`[Extractor] Fetching raw info for ${url} (timeout: ${timeoutMs}ms, ageConsent: ${Boolean(options.ageConsent)})`);
  const info = await fetchYtDlpInfo(url, timeoutMs, options.cookiesPath, true, options.ageConsent);

  const mainSource = safeHostname(info.webpage_url) ?? safeHostname(url) ?? "unknown";
  const mainPlatform = detectPlatform(info.webpage_url ?? url, info.extractor_key);

  if (info.entries && Array.isArray(info.entries) && info.entries.length > 0) {
    console.log(`[Extractor] Multi-video/playlist detected. Processing ${info.entries.length} entries.`);

    const analyzedAll = await Promise.all(
      info.entries.map(async (entry, index): Promise<AnalyzedVideoItem> => {
        const entrySource = safeHostname(entry.webpage_url) ?? mainSource;
        const entryPlatform = detectPlatform(entry.webpage_url ?? url, entry.extractor_key ?? info.extractor_key);
        const isImage = isImageItem(entry);

        // Only a URL a <video> tag can really play; never a page URL or a photo URL.
        const entryPreview = isImage ? undefined : pickPreview(entry);
        const entryDuration = isImage ? 0 : await durationFor(entry, entryPreview?.kind === "file" ? entryPreview.url : undefined);

        const entryVideoInfo: VideoInfo = {
          title: entry.title || (isImage ? `Photo ${index + 1}` : `Video ${index + 1}`),
          thumbnail: entry.thumbnail ?? entry.url ?? info.thumbnail ?? "",
          duration: entryDuration,
          source: entrySource,
          platform: entryPlatform,
          videoUrl: entryPreview?.url || (isImage ? entry.url : undefined),
          previewKind: entryPreview?.kind,
        };

        const slideUrl =
          entry.webpage_url && entry.webpage_url !== url && entry.webpage_url !== info.webpage_url
            ? entry.webpage_url
            : entry.url && entry.url.startsWith("http")
              ? entry.url
              : entry.webpage_url || url;

        const rawFormats = buildFormatOptions(entry);
        const formats = rawFormats.map((f) => ({
          ...f,
          id: `slide${index + 1}-${f.id}`,
        }));

        return {
          id: entry.id || `${info.id || "playlist"}-${index + 1}`,
          url: slideUrl,
          video: entryVideoInfo,
          formats: formats.length > 0 ? formats : rawFormats,
        };
      }),
    );

    // Entries with nothing downloadable (deleted/private members of a playlist) are dropped
    // rather than rendered as empty cards.
    const analyzedItems = analyzedAll.filter((item) => item.formats.length > 0);
    if (analyzedItems.length === 0) {
      throw new VideoUnavailableError("No downloadable media found in this playlist/gallery");
    }

    const firstItem = analyzedItems[0];

    const response: AnalyzeResponse = {
      success: true,
      isPlaylist: true,
      playlistTitle: info.title ?? "Multi-Video Playlist",
      totalVideos: analyzedItems.length,
      video: firstItem.video,
      formats: firstItem.formats,
      videos: analyzedItems,
    };

    return { response, raw: info };
  }

  const rawFormatsCount = info.formats?.length ?? 0;
  console.log(`[Extractor] Raw info received: ${rawFormatsCount} raw formats found.`);
  console.log(`[Extractor] Detected: "${info.title}" | Duration: ${info.duration ?? "unknown"}s`);

  const formats = buildFormatOptions(info);
  if (formats.length === 0) {
    // `--ignore-no-formats-error` turns "nothing to download" into a 200 with no formats,
    // which the UI rendered as an empty card. Report it as what it is.
    throw new VideoUnavailableError("yt-dlp returned no downloadable formats");
  }

  const isImage = isImageItem(info);
  const preview = isImage ? undefined : pickPreview(info);
  const duration = isImage ? 0 : await durationFor(info, preview?.kind === "file" ? preview.url : undefined);

  const videoInfo: VideoInfo = {
    title: info.title,
    thumbnail: info.thumbnail ?? info.url ?? "",
    duration,
    source: mainSource,
    platform: mainPlatform,
    videoUrl: preview?.url || (isImage ? info.url : undefined),
    previewKind: preview?.kind,
  };

  const response: AnalyzeResponse = {
    success: true,
    video: videoInfo,
    formats,
  };

  return { response, raw: info };
}

function safeHostname(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}