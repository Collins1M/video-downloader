import { Injectable, Logger } from "@nestjs/common";
import { UrlValidatorService } from "../common/security/url-validator.service";
import {
  InvalidUrlException,
  UnsupportedSourceException,
  VideoUnavailableException,
} from "../common/exceptions/app-exceptions";

const MAX_REDIRECTS = 3;
const HEADER_TIMEOUT_MS = 20_000;
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
// A single, simple byte range. Anything fancier (multi-range) is dropped.
const SIMPLE_RANGE_RE = /^bytes=\d*-\d*$/;
const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;
const MPEGURL_RE = /mpegurl/i;
const PASSTHROUGH_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

export interface PreviewStream {
  status: number;
  headers: Record<string, string>;
  /** Streamed media. Absent when `text` is set (rewritten HLS playlist). */
  body?: ReadableStream<Uint8Array>;
  /** A rewritten HLS playlist, already small enough to hold in memory. */
  text?: string;
  abort: () => void;
}

/**
 * Same-origin-friendly media proxy for the in-page preview <video>.
 *
 * Why it exists: the media URLs yt-dlp returns are CDN links that (a) refuse requests carrying
 * a foreign Referer / without the right one (Instagram, TikTok, X), and (b) for YouTube are
 * bound to the IP that extracted them - i.e. this server, not the visitor's browser. Playing
 * them directly from the browser therefore 403s and the modal fell back to the thumbnail.
 *
 * Safety: every hop (including redirects) goes through the same SSRF validator used for
 * analysis, only video/audio/octet-stream payloads are relayed, and redirects are capped.
 */
@Injectable()
export class MediaPreviewService {
  private readonly logger = new Logger("MediaPreviewService");

  constructor(private readonly urlValidator: UrlValidatorService) {}

  async open(rawUrl: string, range?: string): Promise<PreviewStream> {
    if (!rawUrl || rawUrl.length > 4096) throw new InvalidUrlException();

    const controller = new AbortController();
    let current = (await this.urlValidator.validate(rawUrl)).toString();

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const timer = setTimeout(() => controller.abort(), HEADER_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(current, {
          headers: this.buildHeaders(current, range),
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (err) {
        this.logger.warn(`Preview fetch failed for ${new URL(current).hostname}: ${String(err)}`);
        throw new VideoUnavailableException();
      } finally {
        clearTimeout(timer);
      }

      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        const next = new URL(res.headers.get("location") as string, current).toString();
        await res.body?.cancel().catch(() => undefined);
        current = (await this.urlValidator.validate(next)).toString();
        continue;
      }

      if (res.status !== 200 && res.status !== 206) {
        await res.body?.cancel().catch(() => undefined);
        this.logger.warn(`Preview upstream ${new URL(current).hostname} answered ${res.status}`);
        throw new VideoUnavailableException();
      }

      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const isPlaylist = MPEGURL_RE.test(contentType) || /\.m3u8(\?|$)/i.test(new URL(current).pathname + new URL(current).search);

      if (isPlaylist && res.body) {
        // HLS: segments/keys/variants are usually RELATIVE and CDN-protected, so the playlist is
        // rewritten to point back at this relay (hls.js then fetches everything through it).
        const raw = await this.readCapped(res, MAX_PLAYLIST_BYTES);
        if (!raw.trimStart().startsWith("#EXTM3U")) throw new UnsupportedSourceException();
        return {
          status: 200,
          headers: { "content-type": "application/vnd.apple.mpegurl" },
          text: this.rewritePlaylist(raw, current),
          abort: () => controller.abort(),
        };
      }

      const playable =
        /^(video|audio)\//.test(contentType) ||
        contentType.startsWith("application/octet-stream") ||
        contentType.startsWith("binary/octet-stream");
      if (!playable || !res.body) {
        await res.body?.cancel().catch(() => undefined);
        throw new UnsupportedSourceException();
      }

      const headers: Record<string, string> = {};
      for (const name of PASSTHROUGH_HEADERS) {
        const value = res.headers.get(name);
        if (value) headers[name] = value;
      }
      // Octet-stream is common for mp4 on CDNs; browsers refuse to play it in <video> otherwise.
      if (!/^(video|audio)\//.test(contentType)) headers["content-type"] = "video/mp4";

      return {
        status: res.status,
        headers,
        body: res.body as ReadableStream<Uint8Array>,
        abort: () => controller.abort(),
      };
    }

    throw new VideoUnavailableException();
  }

  private async readCapped(res: Response, maxBytes: number): Promise<string> {
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new UnsupportedSourceException();
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf-8");
  }

  /** Points every URI in an m3u8 (segment lines + URI="..." attributes) back at /video/preview. */
  private rewritePlaylist(playlist: string, baseUrl: string): string {
    // Relative to the playlist's own URL (/api/video/preview), so it works behind any prefix/origin.
    const toRelay = (uri: string) => {
      const absolute = new URL(uri, baseUrl).toString();
      return `preview?url=${encodeURIComponent(absolute)}`;
    };
    return playlist
      .split(/\r?\n/)
      .map((line) => {
        if (line.trim() === "") return line;
        if (line.startsWith("#")) {
          return line.replace(/URI="([^"]+)"/g, (_m, uri: string) => `URI="${toRelay(uri)}"`);
        }
        return toRelay(line.trim());
      })
      .join("\n");
  }

  private buildHeaders(url: string, range?: string): Record<string, string> {
    const headers: Record<string, string> = {
      "User-Agent": BROWSER_UA,
      Accept: "*/*",
      "Accept-Language": "en-US,en;q=0.9",
    };
    const referer = this.refererFor(url);
    if (referer) headers.Referer = referer;
    if (range && SIMPLE_RANGE_RE.test(range.trim())) headers.Range = range.trim();
    return headers;
  }

  private refererFor(url: string): string | undefined {
    try {
      const { hostname, origin } = new URL(url);
      if (/instagram|cdninstagram|fbcdn/i.test(hostname)) return "https://www.instagram.com/";
      if (/tiktok|byteoversea|ibytedtos/i.test(hostname)) return "https://www.tiktok.com/";
      if (/twimg/i.test(hostname)) return "https://x.com/";
      return `${origin}/`;
    } catch {
      return undefined;
    }
  }
}