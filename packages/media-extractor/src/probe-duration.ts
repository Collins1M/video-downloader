import { execFile } from "node:child_process";

const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

/** CDNs that reject requests without a matching Referer. */
function refererFor(url: string): string | undefined {
  try {
    const host = new URL(url).hostname;
    if (/instagram|cdninstagram|fbcdn/i.test(host)) return "https://www.instagram.com/";
    if (/tiktok|byteoversea|ibytedtos/i.test(host)) return "https://www.tiktok.com/";
    if (/twimg/i.test(host)) return "https://x.com/";
    return `${new URL(url).origin}/`;
  } catch {
    return undefined;
  }
}

/**
 * Last-resort duration lookup for sources that never report one (Instagram embed/OG
 * fallbacks, bare CDN links...). Uses ffprobe when it is installed; resolves to
 * undefined (never throws) when ffprobe is missing, slow, or the URL isn't probe-able.
 */
export function probeDuration(url: string, timeoutMs = 12_000): Promise<number | undefined> {
  if (!/^https?:\/\//i.test(url)) return Promise.resolve(undefined);

  const referer = refererFor(url);
  const args = [
    "-v",
    "error",
    // Never let a crafted playlist make ffprobe open file:/concat:/etc.
    "-protocol_whitelist",
    "http,https,tcp,tls,crypto",
    "-user_agent",
    BROWSER_UA,
    ...(referer ? ["-headers", `Referer: ${referer}\r\n`] : []),
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    url,
  ];

  return new Promise<number | undefined>((resolve) => {
    try {
      execFile("ffprobe", args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout) => {
        if (error) {
          resolve(undefined);
          return;
        }
        const seconds = Number.parseFloat(String(stdout).trim());
        resolve(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : undefined);
      });
    } catch {
      resolve(undefined);
    }
  });
}