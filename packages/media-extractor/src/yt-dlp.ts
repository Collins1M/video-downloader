import { execFile, spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as crypto from "node:crypto";
import { hasVideoFormats } from "./format-mapper";
import {
  UnsupportedSourceError,
  VideoUnavailableError,
  ExtractionTimeoutError,
  ExtractionFailedError,
  AuthenticationRequiredError,
  AgeConsentRequiredError,
  SourceBlockedError,
} from "./errors";

export interface RunYtDlpOptions {
  timeoutMs: number;
  maxBufferBytes?: number;
  cookiesPath?: string;
  ageConsent?: boolean;
}


const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

function randomizedInstagramPhotoTitle(): string {
  return `photo-${crypto.randomBytes(8).toString("hex")}`;
}

function instagramTitleOrRandom(title: unknown): string {
  if (typeof title !== "string") return randomizedInstagramPhotoTitle();

  const cleaned = decodeHtmlEntities(title).trim();
  return cleaned && !/^instagram(?:\s+(?:photo|post))?$/i.test(cleaned)
    ? cleaned
    : randomizedInstagramPhotoTitle();
}

/**
 * Browser impersonation (`--impersonate chrome`) needs yt-dlp's optional `curl-cffi`
 * dependency. Passing the flag WITHOUT it makes yt-dlp abort on every single request
 * ("Impersonate target ... is not available"), which used to surface as a 500 for
 * every site, login-free ones included. So we probe once and only use it when it works.
 * Set YT_DLP_IMPERSONATE=off to disable it explicitly.
 */
let impersonationSupport: Promise<boolean> | undefined;

export function isImpersonationAvailable(): Promise<boolean> {
  if (process.env.YT_DLP_IMPERSONATE?.toLowerCase() === "off") return Promise.resolve(false);
  impersonationSupport ??= new Promise<boolean>((resolve) => {
    try {
      execFile("yt-dlp", ["--list-impersonate-targets"], { timeout: 15_000 }, (error, stdout, stderr) => {
        if (error) {
          console.warn(`[YtDlp] Could not list impersonate targets (${error.message}); impersonation disabled.`);
          resolve(false);
          return;
        }
        const rows = `${stdout ?? ""}\n${stderr ?? ""}`.toLowerCase().split("\n");
        const usable = rows.some((row) => row.includes("chrome") && !row.includes("unavailable"));
        console.log(`[YtDlp] Browser impersonation ${usable ? "available" : "unavailable (install curl-cffi to enable)"}`);
        resolve(usable);
      });
    } catch {
      resolve(false);
    }
  });
  return impersonationSupport;
}

/** Test hook: forget the cached impersonation probe. */
export function resetImpersonationProbe(): void {
  impersonationSupport = undefined;
}

export function sanitizeUrl(inputUrl: string): string {
  const match = /https?:\/\/[^\s]+/i.exec(inputUrl.trim());
  return match ? match[0] : inputUrl.trim();
}

/**
 * TLS certificates are verified by default. Set YT_DLP_INSECURE_TLS=1 only for a network that
 * intercepts HTTPS with its own CA (corporate proxy) - it disables verification for ALL requests.
 */
export function tlsArgs(): string[] {
  return process.env.YT_DLP_INSECURE_TLS === "1" ? ["--no-check-certificates"] : [];
}

type StealthMode = "impersonate" | "headers" | "plain";

/**
 * Builds the final yt-dlp argv.
 *  - impersonate: real-browser TLS fingerprint (the UA/headers come from the impersonation).
 *  - headers:     plain yt-dlp with a desktop UA (no curl-cffi available).
 *  - plain:       yt-dlp defaults only. Last-resort retry: some sites choke on spoofed headers.
 * We deliberately do NOT send Sec-Fetch-* headers: they describe a top-level navigation and
 * break the XHR/media requests yt-dlp makes after the first page load.
 */
function buildYtDlpArgs(
  args: string[],
  url: string,
  mode: StealthMode,
  opts: { ageConsent?: boolean; cookiesFile?: string },
): string[] {
  const finalArgs: string[] = [];

  if (mode === "impersonate") {
    finalArgs.push("--impersonate", "chrome");
  } else if (mode === "headers") {
    finalArgs.push("--user-agent", BROWSER_UA);
  }
  if (mode !== "plain") {
    finalArgs.push("--add-header", "Accept-Language: en-US,en;q=0.9", ...tlsArgs());
  }

  if (opts.ageConsent) {
    finalArgs.push("--age-limit", "99");
  }

  // Instagram Web API headers
  if (url && (url.includes("instagram.com") || url.includes("instagr.am"))) {
    finalArgs.push("--add-header", "X-IG-App-ID: 936619743392459");
    finalArgs.push("--add-header", "X-ASBD-ID: 198387");
    finalArgs.push("--add-header", "X-IG-WWW-Claim: 0");
  }

  // PornHub's age cookies are written to the Netscape cookie file (ensureCookieFile); passing
  // them as a Cookie header is deprecated in yt-dlp and unscoped, so it is intentionally not used.

  finalArgs.push(...args);

  // Use the URL (usually the last arg) as the referer to bypass some 403 blocks
  if (url?.startsWith("http")) {
    finalArgs.unshift("--referer", url);
  }
  if (opts.cookiesFile) {
    finalArgs.unshift("--cookies", opts.cookiesFile);
  }
  return finalArgs;
}

const ADULT_HOST_RE = /pornhub|xvideos|xhamster|redtube|youporn|xnxx/i;

/**
 * Maps yt-dlp's stderr to one of our typed errors. Shared by the info and the
 * download code paths so they can never disagree again (previously only the
 * download path could ever raise AuthenticationRequiredError, and generic
 * phrases like "redirection detected" were treated as an age gate on every site).
 *
 * ORDER MATTERS: bot-checks must be matched before the generic "sign in" login rule.
 */
export function classifyYtDlpFailure(stderr: string, ctx: { url?: string; ageConsent?: boolean } = {}): Error {
  // yt-dlp's "Deprecated Feature" notices are noise, not the failure reason.
  const detail = (stderr ?? "")
    .split("\n")
    .filter((line) => !/^deprecated feature:/i.test(line.trim()))
    .join("\n")
    .trim();
  const lower = detail.toLowerCase();
  const has = (...needles: string[]) => needles.some((n) => lower.includes(n));

  if (has("unsupported url")) return new UnsupportedSourceError(detail);

  // Anti-bot / rate limiting / datacenter-IP blocks: the content is public, WE are blocked.
  if (
    has(
      "not a bot",
      "http error 429",
      "too many requests",
      "captcha",
      "http error 403",
      "403: forbidden",
      "cloudflare",
      "rate-limit",
      "rate limit",
    )
  ) {
    return new SourceBlockedError(detail);
  }

  // Age gates
  const explicitAgeGate =
    has("sign in to confirm your age", "confirm your age", "age-restricted", "age restricted", "age verification") ||
    has("isn't available to everyone", "can't be seen by certain audiences", "certain audiences");
  const adultRedirect = has("redirection detected") && ADULT_HOST_RE.test(ctx.url ?? "");

  // Consent was already given and the adult site STILL redirects: that is a region/IP block,
  // a removed video or bot protection - not a login. Say so instead of asking for a login.
  if (adultRedirect && !explicitAgeGate && ctx.ageConsent) {
    return new SourceBlockedError(detail);
  }
  const ageGate = explicitAgeGate || adultRedirect;
  if (ageGate) {
    // First pass: ask the user for consent. If consent was already given and it still
    // fails, the platform really wants an authenticated session.
    return ctx.ageConsent ? new AuthenticationRequiredError(detail) : new AgeConsentRequiredError(detail);
  }

  if (has("private video")) return new VideoUnavailableError(detail);

  // Genuine login walls
  if (
    has(
      "login required",
      "log in to",
      "you need to log in",
      "need to log in",
      "sign in to",
      "use --cookies",
      "--cookies-from-browser",
      "requires authentication",
      "authentication required",
      "require login",
      "requires login",
    )
  ) {
    return new AuthenticationRequiredError(detail);
  }

  if (
    has(
      "video unavailable",
      "this video is unavailable",
      "this video is not available",
      "content isn't available",
      "content is not available",
      "model is in a private show",
      "room is currently offline",
      "no video could be found in this tweet",
      "http error 404",
      "has been removed",
      "has been deleted",
      "does not exist",
      "not available in your country",
      "geo restrict",
      "geo-restrict",
      "blocked it in your country",
    )
  ) {
    return new VideoUnavailableError(detail);
  }

  return new ExtractionFailedError(detail);
}

function execYtDlpOnce(
  finalArgs: string[],
  options: { timeoutMs: number; maxBufferBytes?: number },
  ctx: { url: string; ageConsent?: boolean },
): Promise<string> {
  const startTime = Date.now();
  console.log(`[YtDlp] Executing: yt-dlp ${finalArgs.join(" ")}`);

  return new Promise<string>((resolvePromise, reject) => {
    execFile(
      "yt-dlp",
      finalArgs,
      {
        timeout: options.timeoutMs,
        maxBuffer: options.maxBufferBytes ?? 20 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const duration = Date.now() - startTime;
        console.log(`[YtDlp] Finished in ${duration}ms`);

        if (!error) {
          resolvePromise(stdout);
          return;
        }

        console.error(`[YtDlp] Command failed after ${duration}ms:`, stderr);

        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          console.error("[YtDlp] The yt-dlp binary was not found on PATH. Install it (pip install yt-dlp).");
          reject(new ExtractionFailedError("yt-dlp is not installed or not on PATH"));
          return;
        }

        if ((error as { killed?: boolean }).killed || error.signal === "SIGTERM") {
          reject(new ExtractionTimeoutError(stderr));
          return;
        }

        reject(classifyYtDlpFailure(stderr, ctx));
      },
    );
  });
}

export async function runYtDlp(args: string[], options: RunYtDlpOptions): Promise<string> {
  const rawUrl = args[args.length - 1];
  const url = sanitizeUrl(rawUrl);
  args[args.length - 1] = url;

  const tempCookiesPath = await ensureCookieFile(url, options.cookiesPath, options.ageConsent);
  const startedAt = Date.now();
  const ctx = { url, ageConsent: options.ageConsent };

  try {
    const mode: StealthMode = (await isImpersonationAvailable()) ? "impersonate" : "headers";
    const firstArgs = buildYtDlpArgs(args, url, mode, { ageConsent: options.ageConsent, cookiesFile: tempCookiesPath });
    try {
      return await execYtDlpOnce(firstArgs, options, ctx);
    } catch (err) {
      // An unclassified failure may be caused by our spoofed headers/impersonation
      // itself (the site works fine with stock yt-dlp). Retry once, plain, if there is
      // enough of the time budget left.
      const remaining = options.timeoutMs - (Date.now() - startedAt);
      if (err instanceof ExtractionFailedError && remaining > 10_000) {
        console.warn("[YtDlp] Unclassified failure; retrying once without custom headers/impersonation");
        const plainArgs = buildYtDlpArgs(args, url, "plain", { ageConsent: options.ageConsent, cookiesFile: tempCookiesPath });
        return await execYtDlpOnce(plainArgs, { ...options, timeoutMs: remaining }, ctx);
      }
      throw err;
    }
  } finally {
    if (tempCookiesPath) {
      await fs.unlink(tempCookiesPath).catch((err) => {
        console.warn(`[YtDlp] Failed to delete temp cookies file ${tempCookiesPath}: ${err}`);
      });
    }
  }
}

async function ensureCookieFile(url: string, userCookiesPath?: string, ageConsent?: boolean): Promise<string | undefined> {
  const isPornhub = url && url.includes("pornhub");
  if (!isPornhub && !userCookiesPath && !ageConsent) return undefined;

  let content = "# Netscape HTTP Cookie File\n";

  if (userCookiesPath) {
    try {
      const userContent = await fs.readFile(userCookiesPath, "utf-8");
      content += userContent.replace("# Netscape HTTP Cookie File\n", "") + "\n";
    } catch (err) {
      console.warn(`[YtDlp] Failed to read user cookies at ${userCookiesPath}: ${err}`);
    }
  }

  if (isPornhub || ageConsent) {
    content += ".pornhub.com\tTRUE\t/\tFALSE\t2147483647\tage_verified\t1\n";
    content += ".pornhub.com\tTRUE\t/\tFALSE\t2147483647\taccessType\t1\n";
    content += ".pornhub.com\tTRUE\t/\tFALSE\t2147483647\thasVisited\t1\n";
    content += ".pornhub.org\tTRUE\t/\tFALSE\t2147483647\tage_verified\t1\n";
    content += ".pornhub.org\tTRUE\t/\tFALSE\t2147483647\taccessType\t1\n";
    content += ".pornhub.org\tTRUE\t/\tFALSE\t2147483647\thasVisited\t1\n";
    content += ".youtube.com\tTRUE\t/\tFALSE\t2147483647\tST-1393685324\t1\n";
  }

  const tempPath = path.join(os.tmpdir(), `ytdlp-cookies-${crypto.randomBytes(8).toString("hex")}.txt`);
  await fs.writeFile(tempPath, content);
  return tempPath;
}

export async function fetchYtDlpInfo(
  url: string,
  timeoutMs: number,
  cookiesPath?: string,
  allowPlaylist: boolean = true,
  ageConsent: boolean = false,
): Promise<YtDlpInfo> {
  // If the URL is already a direct image URL (e.g. from an Instagram CDN or image file), handle directly
  if (/\.(jpg|jpeg|png|webp)($|\?)/i.test(url) || (url.includes("cdninstagram.com") && !url.includes(".mp4"))) {
    return {
      id: "image",
      title: randomizedInstagramPhotoTitle(),
      thumbnail: url,
      url,
      formats: [
        {
          format_id: "image",
          ext: "jpg",
          height: 1440,
          width: 1080,
          vcodec: "none",
          acodec: "none",
          protocol: "https",
          url,
        },
      ],
    };
  }

  const args = ["--dump-single-json", "--no-warnings", ...tlsArgs(), "--ignore-no-formats-error"];
  if (!allowPlaylist) {
    args.push("--no-playlist");
  }

  args.push("--", url);

  try {
    const stdout = await runYtDlp(args, { timeoutMs, cookiesPath, ageConsent });
    let info: YtDlpInfo;
    try {
      info = JSON.parse(stdout) as YtDlpInfo;
    } catch (err) {
      throw new ExtractionFailedError("yt-dlp returned non-JSON output");
    }
    console.log(`[YtDlp] Successfully parsed JSON for ${info.id || info.title}. Type: ${info._type ?? 'single'}`);

    // yt-dlp often leaves `duration` null (HLS, some CDNs...). Recover it from the other
    // fields it provides so the UI doesn't show "--:--" / treat the video as a photo.
    const applyDuration = (e: YtDlpInfo) => {
      const d = resolveDuration(e);
      if (d !== undefined) e.duration = d;
    };
    applyDuration(info);
    info.entries?.forEach(applyDuration);

    // Normalize Instagram playlist/carousel entries so photo slides don't inherit parent video formats
    if (info.entries && Array.isArray(info.entries)) {
      const isInstagram = /instagram/i.test(`${info.extractor || ""} ${info.extractor_key || ""}`);
      info.entries.forEach((e, idx) => {
        const entry = e as any;
        const isVideoNode = Boolean(
          entry.is_video ||
          entry.video_url ||
          (entry.video_versions && entry.video_versions.length > 0) ||
          (entry.duration && entry.duration > 0)
        );

        if (isInstagram && !isVideoNode) {
          entry.duration = 0;
          if (entry.title && entry.title.startsWith("Video by")) {
            entry.title = entry.title.replace(/^Video by/i, "Photo by");
          }
          const imgUrl = getFullSizeInstagramImageUrl(entry.url || entry.thumbnail || "");
          if (imgUrl) {
            entry.url = imgUrl;
            entry.thumbnail = imgUrl;
            const h = entry.height || entry.dimensions?.height || 1440;
            const w = entry.width || entry.dimensions?.width || 1080;
            entry.formats = [
              {
                format_id: `image-${idx + 1}`,
                ext: "jpg",
                height: h,
                width: w,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
                url: imgUrl,
              },
            ];
          }
        }
      });
    }

    const normalizeImageEntry = (entry: YtDlpInfo, index?: number) => {
      const isVideoPlatform = /youtube|youtu\.be|vimeo|dailymotion|twitch/i.test(`${entry.extractor || ""} ${entry.extractor_key || ""} ${entry.webpage_url || ""} ${info.webpage_url || ""}`);
      const looksLikeVideo = isVideoPlatform || hasVideoFormats(entry) || (entry.duration ?? 0) > 0;
      if (!looksLikeVideo) {
        let bestThumbUrl = entry.thumbnail;
        let bestWidth = 1080;
        let bestHeight = 1440;
        if (entry.thumbnails && Array.isArray(entry.thumbnails) && entry.thumbnails.length > 0) {
          const sorted = [...entry.thumbnails].sort(
            (a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)),
          );
          if (sorted[0]?.url) {
            bestThumbUrl = sorted[0].url;
            bestWidth = sorted[0].width || 1080;
            bestHeight = sorted[0].height || 1080;
          }
        }
        if (bestThumbUrl) {
          entry.url = bestThumbUrl;
          entry.thumbnail = bestThumbUrl;
          const formatId = index !== undefined ? `image-${index + 1}` : "image";
          if (!entry.formats || entry.formats.length === 0) {
            entry.formats = [
              {
                format_id: formatId,
                ext: "jpg",
                height: bestHeight,
                width: bestWidth,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
                url: bestThumbUrl,
              },
            ];
          }
        }
      }
    };

    if (info.entries && Array.isArray(info.entries) && info.entries.length > 0) {
      info.entries.forEach((entry, idx) => normalizeImageEntry(entry, idx));
      if (!info.thumbnail && info.entries[0]?.thumbnail) {
        info.thumbnail = info.entries[0].thumbnail;
      }
    } else {
      normalizeImageEntry(info);
    }

    return info;
  } catch (err) {
    // Instagram story / highlight fallback
    if (url.includes("instagram.com") && (url.includes("story_media_id") || url.includes("/stories/") || url.includes("/s/"))) {
      console.log(`[YtDlp] Attempting Instagram story/highlight extraction for ${url}...`);
      const storyInfo = await fetchInstagramStoryMedia(url);
      if (storyInfo) {
        console.log(`[YtDlp] Instagram story/highlight extraction successful for ${storyInfo.id}`);
        return storyInfo;
      }
    }

    // Instagram image post extraction fallback
    const instagramMatch = /instagram\.com\/(?:reel|p)\/([a-zA-Z0-9_-]+)/i.exec(url);
    if (instagramMatch) {
      console.log(`[YtDlp] Attempting Instagram image post extraction for ${url}...`);
      const imgInfo = await fetchInstagramImagePost(url);
      if (imgInfo) {
        console.log(`[YtDlp] Instagram image extraction successful for ${imgInfo.id}`);
        return imgInfo;
      }
    }

    // Twitter / X image post extraction fallback
    const twitterMatch = /(?:twitter\.com|x\.com)\/[^/]+\/status\/(\d+)/i.exec(url);
    if (twitterMatch) {
      console.log(`[YtDlp] Attempting Twitter/X image post extraction for ${url}...`);
      const twImgInfo = await fetchTwitterImagePost(url);
      if (twImgInfo) {
        console.log(`[YtDlp] Twitter image extraction successful for ${twImgInfo.id}`);
        return twImgInfo;
      }
    }

    // TikTok photo post extraction fallback
    const errorText = err instanceof Error ? err.message : String(err);
    const photoUrlMatch =
      /https:\/\/[^\s]+tiktok\.com\/@[^/]+\/photo\/(\d+)[^\s]*/i.exec(url) ||
      /https:\/\/[^\s]+tiktok\.com\/@[^/]+\/photo\/(\d+)[^\s]*/i.exec(errorText);
    if (photoUrlMatch) {
      const targetPhotoUrl = photoUrlMatch[0];
      console.log(`[YtDlp] Attempting TikTok photo post extraction for ${targetPhotoUrl}...`);
      const tkPhotoInfo = await fetchTikTokPhotoPost(targetPhotoUrl);
      if (tkPhotoInfo) {
        console.log(`[YtDlp] TikTok photo extraction successful for ${tkPhotoInfo.id}`);
        return tkPhotoInfo;
      }
    }
    throw err;
  }
}

export function shortcodeToMediaId(shortcode: string): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let id = BigInt(0);
  for (let i = 0; i < shortcode.length; i++) {
    const char = shortcode[i];
    const index = BigInt(alphabet.indexOf(char));
    if (index === BigInt(-1)) continue;
    id = id * BigInt(64) + index;
  }
  return id.toString();
}

function parseInstagramMediaItem(media: any, shortcode: string): YtDlpInfo | null {
  if (!media) return null;

  const title = instagramTitleOrRandom(
    media.title || media.caption?.text || media.edge_media_to_caption?.edges?.[0]?.node?.text,
  );

  // Check for carousel: carousel_media or edge_sidecar_to_children
  const sidecarEdges = media.edge_sidecar_to_children?.edges || media.carousel_media;
  if (sidecarEdges && Array.isArray(sidecarEdges) && sidecarEdges.length > 0) {
    const entries: YtDlpInfo[] = sidecarEdges.map((edge: any, index: number) => {
      const node = edge.node || edge;
      const isVideo = Boolean(node.is_video || (node.video_versions && node.video_versions.length > 0));

      let mediaUrl = "";
      if (isVideo) {
        mediaUrl = node.video_versions?.[0]?.url || node.video_url || "";
      } else {
        if (node.image_versions2?.candidates && Array.isArray(node.image_versions2.candidates) && node.image_versions2.candidates.length > 0) {
          const sorted = [...node.image_versions2.candidates].sort((a: any, b: any) => ((b.height || 0) * (b.width || 0)) - ((a.height || 0) * (a.width || 0)));
          mediaUrl = sorted[0].url;
        } else if (node.display_url) {
          mediaUrl = node.display_url;
        } else if (node.display_resources && node.display_resources.length > 0) {
          const sorted = [...node.display_resources].sort((a: any, b: any) => ((b.config_height || 0) * (b.config_width || 0)) - ((a.config_height || 0) * (a.config_width || 0)));
          mediaUrl = sorted[0].src;
        }
      }

      mediaUrl = getFullSizeInstagramImageUrl(mediaUrl);
      console.log(`[InstagramImageExtractor] Slide ${index + 1} dimensions:`, {
        dimensions: node.dimensions,
        candidates: node.image_versions2?.candidates?.map((c: any) => `${c.width}x${c.height}`),
        mediaUrl,
      });

      const itemThumb =
        node.image_versions2?.candidates?.[0]?.url ||
        node.display_resources?.[node.display_resources.length - 1]?.src ||
        node.display_url ||
        mediaUrl;

      const height =
        node.dimensions?.height ||
        node.image_versions2?.candidates?.[0]?.height ||
        1080;

      return {
        id: `${shortcode}-${index + 1}`,
        title: `${title} (Slide ${index + 1}/${sidecarEdges.length})`,
        thumbnail: itemThumb,
        duration: node.video_duration || 0,
        webpage_url: `https://www.instagram.com/p/${shortcode}/`,
        url: mediaUrl,
        extractor_key: "Instagram",
        extractor: "instagram",
        formats: isVideo
          ? [
              {
                format_id: `video-${index + 1}`,
                ext: "mp4",
                height,
                vcodec: "h264",
                acodec: "aac",
                protocol: "https",
                url: mediaUrl,
              },
            ]
          : [
              {
                format_id: `image-${index + 1}`,
                ext: "jpg",
                height,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
                url: mediaUrl,
              },
            ],
      };
    });

    return {
      id: shortcode,
      title,
      thumbnail: entries[0].thumbnail,
      duration: 0,
      webpage_url: `https://www.instagram.com/p/${shortcode}/`,
      url: entries[0].url,
      extractor_key: "Instagram",
      extractor: "instagram",
      _type: "playlist",
      entries,
      formats: entries[0].formats,
    };
  }

  // Single media item
  const isVideo = Boolean(media.is_video || (media.video_versions && media.video_versions.length > 0));
  let mediaUrl = "";
  if (isVideo) {
    mediaUrl = media.video_versions?.[0]?.url || media.video_url || "";
  } else {
    if (media.image_versions2?.candidates && media.image_versions2.candidates.length > 0) {
      mediaUrl = media.image_versions2.candidates[0].url;
    } else if (media.display_resources && media.display_resources.length > 0) {
      const sorted = [...media.display_resources].sort((a, b) => (b.config_width || 0) - (a.config_width || 0));
      mediaUrl = sorted[0].src;
    } else {
      mediaUrl = media.display_url || "";
    }
  }

  mediaUrl = getFullSizeInstagramImageUrl(mediaUrl);

  const thumbUrl =
    media.image_versions2?.candidates?.[0]?.url ||
    media.display_resources?.[media.display_resources.length - 1]?.src ||
    media.display_url ||
    mediaUrl;

  const height =
    media.dimensions?.height ||
    media.image_versions2?.candidates?.[0]?.height ||
    1080;

  return {
    id: shortcode,
    title,
    thumbnail: thumbUrl,
    duration: media.video_duration || 0,
    webpage_url: `https://www.instagram.com/p/${shortcode}/`,
    url: mediaUrl,
    extractor_key: "Instagram",
    extractor: "instagram",
    formats: isVideo
      ? [
          {
            format_id: "best-mp4",
            ext: "mp4",
            height,
            vcodec: "h264",
            acodec: "aac",
            protocol: "https",
            url: mediaUrl,
          },
        ]
      : [
          {
            format_id: "image",
            ext: "jpg",
            height,
            vcodec: "none",
            acodec: "none",
            protocol: "https",
            url: mediaUrl,
          },
        ],
  };
}

export async function fetchInstagramGraphQLMedia(shortcode: string): Promise<YtDlpInfo | null> {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "X-IG-App-ID": "936619743392459",
    "X-ASBD-ID": "198387",
    "X-IG-WWW-Claim": "0",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  };

  // Try 1: Instagram Web GraphQL with known doc_ids
  const docIds = ["27128499623469141", "8845758582119845"];
  for (const docId of docIds) {
    try {
      const params = new URLSearchParams({
        doc_id: docId,
        variables: JSON.stringify({ shortcode }),
      });
      const res = await fetch(`https://www.instagram.com/graphql/query/?${params.toString()}`, { headers });
      if (res.ok) {
        const data = (await res.json()) as any;
        const media =
          data?.data?.xdt_api__v1__media__shortcode__web_info?.items?.[0] ||
          data?.data?.shortcode_media ||
          data?.graphql?.shortcode_media;
        const parsed = parseInstagramMediaItem(media, shortcode);
        if (parsed) return parsed;
      }
    } catch {
      // try next
    }
  }

  // Try 2: Instagram internal media info API
  try {
    const mediaId = shortcodeToMediaId(shortcode);
    const apiUrl = `https://www.instagram.com/api/v1/media/${mediaId}/info/`;
    const res = await fetch(apiUrl, { headers });
    if (res.ok) {
      const data = (await res.json()) as any;
      const media = data?.items?.[0];
      const parsed = parseInstagramMediaItem(media, shortcode);
      if (parsed) return parsed;
    }
  } catch {
    // try next
  }

  // Try 3: Legacy ?__a=1&__d=dis
  try {
    const postUrl = `https://www.instagram.com/p/${shortcode}/?__a=1&__d=dis`;
    const res = await fetch(postUrl, { headers });
    if (res.ok) {
      const data = (await res.json()) as any;
      const media = data?.graphql?.shortcode_media || data?.items?.[0];
      const parsed = parseInstagramMediaItem(media, shortcode);
      if (parsed) return parsed;
    }
  } catch {
    // ignore
  }

  return null;
}

export async function fetchInstagramEmbedMedia(shortcode: string): Promise<YtDlpInfo | null> {
  const embedUrl = `https://www.instagram.com/p/${shortcode}/embed/captioned/`;
  try {
    const res = await fetch(embedUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    if (!res.ok) return null;

    const html = await res.text();
    let mediaObj: any = null;

    const jsonMatch =
      html.match(/window\.__additionalDataLoaded\s*\(\s*['"][^'"]+['"]\s*,\s*(\{.*?\})\s*\)\s*;/s) ||
      html.match(/["']shortcode_media["']\s*:\s*(\{.*?\})\s*,\s*["']/s) ||
      html.match(/["']items["']\s*:\s*(\[\s*\{.*?\}\s*\])/s);

    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[1]);
        mediaObj =
          parsed?.graphql?.shortcode_media ||
          parsed?.shortcode_media ||
          (Array.isArray(parsed) ? parsed[0] : parsed);
      } catch {
        // ignore parse error
      }
    }

    if (mediaObj) {
      const parsed = parseInstagramMediaItem(mediaObj, shortcode);
      if (parsed) return parsed;
    }

    const embedImageUrls: string[] = [];
    const imgMatches = [...html.matchAll(/<img[^>]+class="EmbeddedMediaImage"[^>]+src="([^"]+)"/gi)];
    for (const m of imgMatches) {
      const img = getFullSizeInstagramImageUrl(decodeHtmlEntities(m[1]));
      if (img && !embedImageUrls.includes(img)) {
        embedImageUrls.push(img);
      }
    }

    if (embedImageUrls.length > 0) {
      const isVideo = html.includes("EmbeddedMediaVideo") || html.includes("video_url");
      const videoMatch = html.match(
        /src="(https:\/\/[^"]+?cdninstagram\.com\/v\/[^"]+?\.mp4[^"]*)"/i,
      );
      const mediaUrl =
        isVideo && videoMatch ? videoMatch[1].replace(/&amp;/g, "&") : embedImageUrls[0];

      return {
        id: shortcode,
        title: randomizedInstagramPhotoTitle(),
        thumbnail: embedImageUrls[0],
        duration: 0,
        webpage_url: `https://www.instagram.com/p/${shortcode}/`,
        url: mediaUrl,
        extractor_key: "Instagram",
        extractor: "instagram",
        formats: isVideo
          ? [
              {
                format_id: "best-mp4",
                ext: "mp4",
                height: 1080,
                vcodec: "h264",
                acodec: "aac",
                protocol: "https",
                url: mediaUrl,
              },
            ]
          : [
              {
                format_id: "image",
                ext: "jpg",
                height: 1080,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
                url: mediaUrl,
              },
            ],
      };
    }

    return null;
  } catch (err) {
    console.warn(`[InstagramEmbed] Failed for ${shortcode}: ${err}`);
    return null;
  }
}

function getFullSizeInstagramImageUrl(url: string): string {
  if (!url) return "";
  let cleanUrl = url.replace(/\\u0026/g, "&").replace(/\\/g, "").replace(/&amp;/g, "&");

  // Replace square grid thumbnail host path (t51.71878-15) with uncropped feed image path (t51.2885-15)
  cleanUrl = cleanUrl.replace(/t51\.71878-15/gi, "t51.2885-15");

  cleanUrl = cleanUrl
    .replace(/([\?&])stp=[^&]*&?/gi, "$1")
    .replace(/[\?&]$/, "");

  return cleanUrl
    .replace(/c\d+\.\d+\.\d+\.\d+a_/gi, "")
    .replace(/s\d+x\d+_/gi, "")
    .replace(/p\d+x\d+_/gi, "");
}

export async function fetchInstagramStoryMedia(url: string): Promise<YtDlpInfo | null> {
  const storyMatch = /story_media_id=([0-9]+)/i.exec(url) || /instagram\.com\/stories\/[^/]+\/([0-9]+)/i.exec(url);
  if (!storyMatch) return null;

  const mediaId = storyMatch[1];
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    "Accept": "*/*",
    "Accept-Language": "en-US,en;q=0.9",
    "X-IG-App-ID": "936619743392459",
    "X-ASBD-ID": "198387",
    "X-IG-WWW-Claim": "0",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
  };

  try {
    const apiUrl = `https://www.instagram.com/api/v1/media/${mediaId}/info/`;
    const res = await fetch(apiUrl, { headers });
    if (res.ok) {
      const data = (await res.json()) as any;
      const media = data?.items?.[0];
      if (media) {
        const parsed = parseInstagramMediaItem(media, mediaId);
        if (parsed) return parsed;
      }
    }
  } catch {
    // ignore
  }

  return null;
}

export async function fetchTikTokPhotoPost(url: string): Promise<YtDlpInfo | null> {
  const match = /tiktok\.com\/@[^/]+\/photo\/(\d+)/i.exec(url);
  if (!match) return null;

  const photoId = match[1];
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });
    if (!res.ok) return null;
    const html = await res.text();

    let title = "TikTok Photo Post";
    const ogTitleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);
    if (ogTitleMatch) {
      title = decodeHtmlEntities(ogTitleMatch[1]);
    }

    const imageUrls: string[] = [];
    const imgRegex = /https:\/\/[^"'\s]+?\.(?:jpeg|jpg|webp|png)[^"'\s]*/gi;
    let m;
    while ((m = imgRegex.exec(html)) !== null) {
      const imgUrl = m[0];
      if ((imgUrl.includes("tiktokcdn") || imgUrl.includes("byteoversea")) && !imageUrls.includes(imgUrl) && !imgUrl.includes("avatar")) {
        imageUrls.push(imgUrl);
      }
    }

    if (imageUrls.length === 0) {
      const ogImgMatch = html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i);
      if (ogImgMatch) {
        imageUrls.push(decodeHtmlEntities(ogImgMatch[1]));
      }
    }

    if (imageUrls.length === 0) return null;

    const entries: YtDlpInfo[] = imageUrls.map((imgUrl, index) => ({
      id: `${photoId}-${index + 1}`,
      title: `${title} (Slide ${index + 1}/${imageUrls.length})`,
      thumbnail: imgUrl,
      url: imgUrl,
      duration: 0,
      webpage_url: url,
      extractor_key: "TikTok",
      extractor: "tiktok",
      formats: [
        {
          format_id: `image-${index + 1}`,
          ext: "jpg",
          height: 1080,
          width: 1080,
          vcodec: "none",
          acodec: "none",
          protocol: "https",
          url: imgUrl,
        },
      ],
    }));

    return {
      id: photoId,
      title,
      thumbnail: entries[0].thumbnail,
      url: entries[0].url,
      duration: 0,
      webpage_url: url,
      extractor_key: "TikTok",
      extractor: "tiktok",
      _type: "playlist",
      entries,
      formats: entries[0].formats,
    };
  } catch {
    return null;
  }
}

export async function fetchInstagramImagePost(url: string): Promise<YtDlpInfo | null> {
  const match = /instagram\.com\/(?:p|reel)\/([a-zA-Z0-9_-]+)/i.exec(url);
  if (!match) return null;

  const shortcode = match[1];

  const gqlInfo = await fetchInstagramGraphQLMedia(shortcode);
  if (gqlInfo) {
    console.log(`[InstagramGraphQL] Successfully resolved media for ${shortcode}`);
    return gqlInfo;
  }

  const embedInfo = await fetchInstagramEmbedMedia(shortcode);
  if (embedInfo) {
    console.log(`[InstagramEmbed] Successfully resolved media for ${shortcode}`);
    return embedInfo;
  }

  const postUrl = `https://www.instagram.com/p/${shortcode}/`;

  const userAgents = [
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "Twitterbot/1.0",
    "Googlebot/2.1 (+http://www.google.com/bot.html)",
  ];
  let title = randomizedInstagramPhotoTitle();

  for (const ua of userAgents) {
    try {
      const res = await fetch(postUrl, {
        headers: {
          "User-Agent": ua,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });

      if (!res.ok) continue;

      const html = await res.text();

      const ogTitleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);
      if (ogTitleMatch) {
        title = instagramTitleOrRandom(ogTitleMatch[1]);
      }

      // 1. Check for carousel slides in script tags matching this post's shortcode specifically
      let mediaObj: any = null;
      const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
      let matchScript;
      while ((matchScript = scriptRegex.exec(html)) !== null) {
        const sc = matchScript[1];
        if (sc.includes(shortcode) && (sc.includes("edge_sidecar_to_children") || sc.includes("carousel_media") || sc.includes("shortcode_media"))) {
          try {
            const sm = sc.match(/"shortcode_media"\s*:\s*(\{[\s\S]*?\})/);
            if (sm) {
              const parsed = JSON.parse(sm[1]);
              if (parsed && (parsed.edge_sidecar_to_children || parsed.carousel_media)) {
                mediaObj = parsed;
                break;
              }
            }
          } catch {
            // continue
          }
        }
      }

      if (mediaObj) {
        const parsedInfo = parseInstagramMediaItem(mediaObj, shortcode);
        if (parsedInfo && parsedInfo.entries && parsedInfo.entries.length > 0) {
          console.log(`[InstagramImageExtractor] Extracted exact ${parsedInfo.entries.length} media item(s) for ${shortcode}`);
          return parsedInfo;
        }
      }

      let edges: any[] | null = null;
      while ((matchScript = scriptRegex.exec(html)) !== null) {
        const sc = matchScript[1];
        if (sc.includes("edge_sidecar_to_children") || sc.includes("carousel_media")) {
          try {
            const m = sc.match(/"edges"\s*:\s*(\[\s*\{[\s\S]*?\}\s*\])/) || sc.match(/"carousel_media"\s*:\s*(\[\s*\{[\s\S]*?\}\s*\])/);
            if (m) {
              const parsedEdges = JSON.parse(m[1]);
              if (Array.isArray(parsedEdges) && parsedEdges.length > 0) {
                edges = parsedEdges;
                break;
              }
            }
          } catch {
            // continue
          }
        }
      }

      if (!edges) {
        const sidecarMatch = /"edge_sidecar_to_children"\s*:\s*\{\s*"edges"\s*:\s*(\[\s*\{[\s\S]*?\}\s*\])\s*\}/.exec(html) || /"carousel_media"\s*:\s*(\[\s*\{[\s\S]*?\}\s*\])/.exec(html);
        if (sidecarMatch) {
          try {
            edges = JSON.parse(sidecarMatch[1]);
          } catch {
            // ignore
          }
        }
      }

      if (edges && Array.isArray(edges) && edges.length > 0) {
        const entries: YtDlpInfo[] = edges.map((edge: any, index: number) => {
          const node = edge.node || edge;
          let mediaUrl = "";
          const isVideo = Boolean(node.is_video || node.video_url);
          if (isVideo && node.video_url) {
            mediaUrl = node.video_url;
          } else {
            if (node.image_versions2?.candidates && Array.isArray(node.image_versions2.candidates) && node.image_versions2.candidates.length > 0) {
              const sorted = [...node.image_versions2.candidates].sort((a: any, b: any) => ((b.height || 0) * (b.width || 0)) - ((a.height || 0) * (a.width || 0)));
              mediaUrl = sorted[0].url;
            } else if (node.display_url) {
              mediaUrl = node.display_url;
            } else if (node.display_resources && Array.isArray(node.display_resources) && node.display_resources.length > 0) {
              const sorted = [...node.display_resources].sort((a: any, b: any) => ((b.config_height || 0) * (b.config_width || 0)) - ((a.config_height || 0) * (a.config_width || 0)));
              mediaUrl = sorted[0].src;
            }
          }
          mediaUrl = getFullSizeInstagramImageUrl(mediaUrl);
          console.log(`[InstagramImageExtractor] Slide ${index + 1} mediaUrl:`, mediaUrl);

          return {
            id: `${shortcode}-${index + 1}`,
            title: `${title} (Slide ${index + 1}/${edges.length})`,
            thumbnail: mediaUrl,
            duration: 0,
            webpage_url: postUrl,
            url: mediaUrl,
            extractor_key: "Instagram",
            extractor: "instagram",
            formats: [
              {
                format_id: isVideo ? `video-${index + 1}` : `image-${index + 1}`,
                ext: isVideo ? "mp4" : "jpg",
                height: 1080,
                vcodec: isVideo ? "h264" : "none",
                acodec: isVideo ? "aac" : "none",
                protocol: "https",
                url: mediaUrl,
              },
            ],
          };
        });

        console.log(`[InstagramImageExtractor] Extracted ${entries.length} carousel slide(s) for ${shortcode}`);
        return {
          id: shortcode,
          title,
          thumbnail: entries[0].thumbnail,
          duration: 0,
          webpage_url: postUrl,
          url: entries[0].url,
          extractor_key: "Instagram",
          extractor: "instagram",
          _type: "playlist",
          entries,
          formats: entries[0].formats,
        };
      }

      // 2. If not a carousel, extract ONLY this post's media from OpenGraph tags
      const ogImgMatch =
        html.match(/<meta[^>]+property="og:image"[^>]+content="([^"]+)"/i) ||
        html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:image"/i);
      if (ogImgMatch) {
        const imageUrl = getFullSizeInstagramImageUrl(decodeHtmlEntities(ogImgMatch[1]));
        const ogVideoMatch =
          html.match(/<meta[^>]+property="og:video"[^>]+content="([^"]+)"/i) ||
          html.match(/<meta[^>]+content="([^"]+)"[^>]+property="og:video"/i);
        const isVideo = Boolean(ogVideoMatch);
        const mediaUrl = isVideo ? ogVideoMatch![1] : imageUrl;

        console.log(`[InstagramImageExtractor] Extracted single post image for ${shortcode}`);
        return {
          id: shortcode,
          title,
          thumbnail: imageUrl,
          duration: 0,
          webpage_url: postUrl,
          url: mediaUrl,
          extractor_key: "Instagram",
          extractor: "instagram",
          formats: isVideo
            ? [
                {
                  format_id: "best-mp4",
                  ext: "mp4",
                  height: 1080,
                  vcodec: "h264",
                  acodec: "aac",
                  protocol: "https",
                  url: mediaUrl,
                },
              ]
            : [
                {
                  format_id: "image",
                  ext: "jpg",
                  height: 1080,
                  vcodec: "none",
                  acodec: "none",
                  protocol: "https",
                  url: mediaUrl,
                },
              ],
        };
      }
    } catch (err) {
      console.warn(`[InstagramImageExtractor] Failed with UA ${ua}: ${err}`);
    }
  }

  return null;
}

function getFullSizeTwitterImageUrl(url: string): string {
  if (!url) return "";
  return url.replace(/\\u0026/g, "&").replace(/\\/g, "").replace(/&amp;/g, "&");
}

export async function fetchTwitterImagePost(url: string): Promise<YtDlpInfo | null> {
  const match = /(?:twitter\.com|x\.com)\/([^/]+)\/status\/(\d+)/i.exec(url);
  if (!match) return null;

  const username = match[1];
  const tweetId = match[2];

  // Try fxtwitter / vxtwitter API or HTML which provides public open graph image data
  const fxUrl = `https://api.fxtwitter.com/${username}/status/${tweetId}`;
  try {
    const res = await fetch(fxUrl, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      },
    });

    if (res.ok) {
      const data = await res.json() as any;
      const tweet = data?.tweet;
      if (tweet) {
        const media = tweet.media?.photos || [];
        const imageUrls: string[] = media.map((p: any) => p.url).filter(Boolean);
        const title = tweet.text || `${tweet.author?.name || username} on X`;

        if (imageUrls.length > 1) {
          const entries: YtDlpInfo[] = imageUrls.map((imgUrl, index) => ({
            id: `${tweetId}-${index + 1}`,
            title: `${title} (Image ${index + 1}/${imageUrls.length})`,
            thumbnail: imgUrl,
            duration: 0,
            webpage_url: url,
            url: imgUrl,
            extractor_key: "Twitter",
            extractor: "twitter",
            formats: [
              {
                format_id: `image-${index + 1}`,
                ext: "jpg",
                height: 1080,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
              },
            ],
          }));

          return {
            id: tweetId,
            title,
            thumbnail: imageUrls[0],
            duration: 0,
            webpage_url: url,
            url: imageUrls[0],
            extractor_key: "Twitter",
            extractor: "twitter",
            _type: "playlist",
            entries,
            formats: [
              {
                format_id: "image-1",
                ext: "jpg",
                height: 1080,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
              },
            ],
          };
        } else if (imageUrls.length === 1) {
          return {
            id: tweetId,
            title,
            thumbnail: imageUrls[0],
            duration: 0,
            webpage_url: url,
            url: imageUrls[0],
            extractor_key: "Twitter",
            extractor: "twitter",
            formats: [
              {
                format_id: "image",
                ext: "jpg",
                height: 1080,
                vcodec: "none",
                acodec: "none",
                protocol: "https",
              },
            ],
          };
        }
      }
    }
  } catch (err) {
    console.warn(`[TwitterImageExtractor] FXTwitter lookup failed: ${err}`);
  }

  return null;
}


export async function runYtDlpWithProgress(
  args: string[],
  options: RunYtDlpOptions,
  onProgress?: (percent: number) => void,
): Promise<string> {
  const url = sanitizeUrl(args[args.length - 1]);
  args[args.length - 1] = url;

  const tempCookiesPath = await ensureCookieFile(url, options.cookiesPath, options.ageConsent);
  const mode: StealthMode = (await isImpersonationAvailable()) ? "impersonate" : "headers";
  const finalArgs = buildYtDlpArgs(args, url, mode, { ageConsent: options.ageConsent, cookiesFile: tempCookiesPath });

  const startTime = Date.now();
  console.log(`[YtDlp] Executing with progress: yt-dlp ${finalArgs.join(" ")}`);

  try {
    return await new Promise<string>((resolvePromise, reject) => {
      const child = spawn("yt-dlp", finalArgs, {
        timeout: options.timeoutMs,
      });

      let stdoutData = "";
      let stderrData = "";

      child.stdout.on("data", (chunk: Buffer) => {
        const text = chunk.toString("utf-8");
        stdoutData += text;

        if (onProgress) {
          const lines = text.split(/[\r\n]+/);
          for (const line of lines) {
            const match = /\[download\]\s+([\d.]+)/i.exec(line);
            if (match) {
              const parsed = parseFloat(match[1]);
              if (!isNaN(parsed)) {
                onProgress(parsed);
              }
            }
          }
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrData += chunk.toString("utf-8");
      });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, options.timeoutMs);

      child.on("error", (err) => {
        clearTimeout(timer);
        reject(new ExtractionFailedError(err.message));
      });

      child.on("close", (code, signal) => {
        clearTimeout(timer);
        const duration = Date.now() - startTime;
        console.log(`[YtDlp] Finished in ${duration}ms (code ${code})`);

        if (code === 0) {
          resolvePromise(stdoutData);
          return;
        }

        console.error(`[YtDlp] Command failed after ${duration}ms:`, stderrData);

        if (timedOut || signal === "SIGTERM") {
          reject(new ExtractionTimeoutError(stderrData));
          return;
        }

        reject(classifyYtDlpFailure(stderrData, { url, ageConsent: options.ageConsent }));
      });
    });
  } finally {
    if (tempCookiesPath) {
      await fs.unlink(tempCookiesPath).catch((err) => {
        console.warn(`[YtDlp] Failed to delete temp cookies file ${tempCookiesPath}: ${err}`);
      });
    }
  }
}

export async function fetchYtDlpFormat(
  url: string,
  ytDlpFormatId: string,
  outputPath: string,
  timeoutMs: number,
  cookiesPath?: string,
  ageConsent?: boolean,
  onProgress?: (percent: number) => void,
): Promise<void> {
  const formatSpec =
    ytDlpFormatId.includes("/") || ytDlpFormatId === "best" || ytDlpFormatId === "b"
      ? ytDlpFormatId
      : `${ytDlpFormatId}/best`;

  const args = [
    "-f",
    formatSpec,
    "-o",
    outputPath,
    "--newline",
    "--no-warnings",
    "--no-playlist",
    ...tlsArgs(),
    "--no-part",
    "--retries",
    "10",
    "--fragment-retries",
    "10",
    "--concurrent-fragments",
    "5",
    "--",
    url,
  ];

  if (onProgress) {
    await runYtDlpWithProgress(args, { timeoutMs, cookiesPath, ageConsent }, onProgress);
  } else {
    args.unshift("--no-progress");
    await runYtDlp(args, { timeoutMs, cookiesPath, ageConsent });
  }
}



export interface YtDlpFormat {
  format_id: string;
  ext: string;
  duration?: number | null;
  fragments?: Array<{ url?: string; path?: string; duration?: number }> | null;
  manifest_url?: string;
  format_note?: string;
  height?: number | null;
  width?: number | null;
  vcodec?: string;
  acodec?: string;
  filesize?: number | null;
  filesize_approx?: number | null;
  tbr?: number | null;
  abr?: number | null;
  protocol?: string;
  url?: string;
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .trim();
}

export interface YtDlpInfo {
  id: string;
  title: string;
  thumbnail?: string;
  thumbnails?: Array<{ url: string; width?: number; height?: number; id?: string }>;
  duration?: number;
  webpage_url?: string;
  url?: string;
  extractor_key?: string;
  extractor?: string;
  uploader?: string;
  duration_string?: string;
  is_live?: boolean | null;
  live_status?: string | null;
  ext?: string;
  requested_formats?: YtDlpFormat[] | null;
  _type?: string;
  entries?: YtDlpInfo[];
  formats?: YtDlpFormat[];
  age_limit?: number;
}

function parseClockString(value: string): number | undefined {
  const parts = value.trim().split(":").map(Number);
  if (parts.length === 0 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  const seconds = parts.reduce((acc, n) => acc * 60 + n, 0);
  return seconds > 0 ? seconds : undefined;
}

/**
 * Best-effort media duration in seconds. Order: explicit `duration`, `duration_string`,
 * per-format `duration`, then the sum of HLS/DASH fragment durations.
 */
export function resolveDuration(info: YtDlpInfo): number | undefined {
  if (typeof info.duration === "number" && Number.isFinite(info.duration) && info.duration > 0) {
    return info.duration;
  }
  if (typeof info.duration_string === "string") {
    const parsed = parseClockString(info.duration_string);
    if (parsed) return parsed;
  }
  let best = 0;
  for (const f of [...(info.formats ?? []), ...(info.requested_formats ?? [])]) {
    if (typeof f.duration === "number" && f.duration > best) best = f.duration;
    if (Array.isArray(f.fragments)) {
      const sum = f.fragments.reduce((acc, fr) => acc + (typeof fr.duration === "number" ? fr.duration : 0), 0);
      if (sum > best) best = sum;
    }
  }
  return best > 0 ? Math.round(best) : undefined;
}