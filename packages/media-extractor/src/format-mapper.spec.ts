import { describe, it, expect } from "vitest";
import {
  buildFormatOptions,
  resolveFormatTarget,
  containerForFormatId,
  outputFileName,
  hasVideoFormats,
  pickPreviewUrl,
  pickPreview,
} from "./format-mapper";
import { FormatNotFoundError } from "./errors";
import type { YtDlpInfo } from "./yt-dlp";

const info: YtDlpInfo = {
  id: "abc123",
  title: "Test Video",
  duration: 272,
  formats: [
    { format_id: "18", ext: "mp4", height: 360, vcodec: "avc1.42001E", acodec: "mp4a.40.2", filesize: 9_000_000, tbr: 500 },
    { format_id: "137", ext: "mp4", height: 1080, vcodec: "avc1.640028", acodec: "none", filesize: 45_000_000, tbr: 4500 },
    { format_id: "247", ext: "webm", height: 720, vcodec: "vp9", acodec: "none", filesize: 20_000_000, tbr: 2000 },
    { format_id: "135", ext: "mp4", height: 480, vcodec: "avc1.4d401f", acodec: "none", filesize: 12_000_000, tbr: 1200 },
    { format_id: "140", ext: "m4a", height: null, vcodec: "none", acodec: "mp4a.40.2", filesize: 4_000_000, abr: 128 },
  ],
};

describe("buildFormatOptions", () => {
  const options = buildFormatOptions(info);

  it("includes an option for every available video height tier", () => {
    const heights = options.filter((o) => o.type === "video").map((o) => o.resolution);
    expect(heights).toEqual(expect.arrayContaining(["1080p", "720p", "480p", "360p"]));
  });

  it("only offers audio bitrate tiers the source can actually support", () => {
    const audio = options.filter((o) => o.type === "audio");
    expect(audio.map((o) => o.bitrateKbps)).toEqual([128]);
  });

  it("estimates a combined size (video + paired audio) for video-only source tracks", () => {
    const opt1080 = options.find((o) => o.id === "1080p-mp4");
    expect(opt1080?.estimatedSize).toBeGreaterThan(45_000_000); // video alone is 45MB; should include audio too
  });

  it("does not pad size for an already-muxed format", () => {
    const opt360 = options.find((o) => o.id === "360p-mp4");
    expect(opt360?.estimatedSize).toBe(9_000_000); // 360p (format 18) already includes audio
  });

  it("skips a height tier the source doesn't offer", () => {
    const opt2160 = options.find((o) => o.id === "2160p-mp4");
    expect(opt2160).toBeUndefined();
  });

  it("matches a tier using fuzzy resolution matching (e.g. 1072p matches 1080p)", () => {
    const fuzzyInfo: YtDlpInfo = {
      ...info,
      formats: [
        { format_id: "fuzzy", ext: "mp4", height: 1072, vcodec: "avc1", acodec: "none", tbr: 4000 }
      ]
    };
    const fuzzyOptions = buildFormatOptions(fuzzyInfo);
    expect(fuzzyOptions.find(o => o.id === "1080p-mp4")).toBeDefined();
  });

  it("offers 'Source Quality' when no resolution tiers match", () => {
    const weirdInfo: YtDlpInfo = {
      ...info,
      formats: [
        { format_id: "weird", ext: "mp4", height: 600, vcodec: "avc1", acodec: "none", tbr: 1000 }
      ]
    };
    const options = buildFormatOptions(weirdInfo);
    expect(options.find(o => o.id === "best-mp4")).toBeDefined();
    expect(options.find(o => o.id === "best-mp4")?.resolution).toBe("600p");
  });

  it("handles native GIF sources correctly", () => {
    const gifInfo: YtDlpInfo = {
      ...info,
      duration: 0,
      formats: [
        { format_id: "gif-src", ext: "gif", height: 480, vcodec: "gif", acodec: "none" }
      ]
    };
    const options = buildFormatOptions(gifInfo);
    expect(options.find(o => o.id === "best-gif")).toBeDefined();
    expect(options.find(o => o.id === "best-gif")?.container).toBe("gif");
  });

  it("handles generic video URLs with missing codec metadata", () => {
    const genericInfo: YtDlpInfo = {
      ...info,
      formats: [
        { format_id: "video_url", ext: "mp4", vcodec: undefined as any, acodec: undefined as any, height: undefined as any, tbr: null as any, abr: null as any }
      ]
    };
    const options = buildFormatOptions(genericInfo);
    expect(options.find(o => o.id === "best-mp4")).toBeDefined();
    expect(options.find(o => o.id === "best-mp4")?.resolution).toBe("Source");
  });

  it("correctly matches resolution tiers when formats have height but undefined vcodec", () => {
    const xxbritsInfo: YtDlpInfo = {
      ...info,
      formats: [
        { format_id: "480p", ext: "mp4", height: 480, vcodec: undefined as any, acodec: undefined as any },
        { format_id: "720p", ext: "mp4", height: 720, vcodec: undefined as any, acodec: undefined as any }
      ]
    };
    const options = buildFormatOptions(xxbritsInfo);
    const videoResolutions = options.filter(o => o.type === "video").map(o => o.resolution);
    expect(videoResolutions).toContain("720p");
    expect(videoResolutions).toContain("480p");
  });

  it("returns no formats for a source with nothing usable", () => {
    const empty = buildFormatOptions({ ...info, formats: [] });
    expect(empty).toEqual([]);
  });
});

describe("resolveFormatTarget", () => {
  it("resolves a video-only tier to its video format plus the best paired audio", () => {
    const target = resolveFormatTarget(info, "1080p-mp4");
    expect(target).toEqual({
      kind: "video",
      container: "mp4",
      videoFormatId: "137",
      audioFormatId: "140",
    });
  });

  it("resolves an already-muxed tier with no separate audio needed", () => {
    const target = resolveFormatTarget(info, "360p-mp4");
    expect(target).toEqual({
      kind: "video",
      container: "mp4",
      videoFormatId: "18",
      audioFormatId: null,
    });
  });

  it("prefers avc1 (widely compatible) over vp9 at the same height when both exist", () => {
    const infoWithBothCodecsAt720: YtDlpInfo = {
      ...info,
      formats: [
        ...(info.formats ?? []),
        { format_id: "999", ext: "mp4", height: 720, vcodec: "avc1.4d401f", acodec: "none", tbr: 1800 },
      ],
    };
    const target = resolveFormatTarget(infoWithBothCodecsAt720, "720p-mp4");
    expect(target.kind === "video" && target.videoFormatId).toBe("999");
  });

  it("resolves an audio tier to the best available audio track", () => {
    const target = resolveFormatTarget(info, "128kbps-mp3");
    expect(target).toEqual({
      kind: "audio",
      container: "mp3",
      audioFormatId: "140",
      bitrateKbps: 128,
    });
  });

  it("throws FormatNotFoundError for a height the source never offered", () => {
    expect(() => resolveFormatTarget(info, "2160p-mp4")).toThrow(FormatNotFoundError);
  });

  it("throws FormatNotFoundError for a malformed formatId", () => {
    expect(() => resolveFormatTarget(info, "not-a-real-format")).toThrow(FormatNotFoundError);
  });

  it("throws FormatNotFoundError for audio when the source has no audio track", () => {
    const noAudio: YtDlpInfo = { ...info, formats: (info.formats ?? []).filter((f) => f.format_id !== "140") };
    expect(() => resolveFormatTarget(noAudio, "128kbps-mp3")).toThrow(FormatNotFoundError);
  });

  it("is deterministic across repeated calls (same input -> same output)", () => {
    const a = resolveFormatTarget(info, "1080p-mp4");
    const b = resolveFormatTarget(info, "1080p-mp4");
    expect(a).toEqual(b);
  });
});

describe("containerForFormatId / outputFileName", () => {
  it("infers mp4 for video tier ids", () => {
    expect(containerForFormatId("1080p-mp4")).toBe("mp4");
    expect(outputFileName("1080p-mp4")).toBe("output.mp4");
  });

  it("infers mp3 for audio tier ids", () => {
    expect(containerForFormatId("128kbps-mp3")).toBe("mp3");
    expect(outputFileName("128kbps-mp3")).toBe("output.mp3");
  });

  it("infers png and jpg for image format ids (including slide prefixes)", () => {
    expect(containerForFormatId("best-png")).toBe("png");
    expect(containerForFormatId("slide1-best-png")).toBe("png");
    expect(containerForFormatId("best-image")).toBe("jpg");
    expect(containerForFormatId("slide2-best-image")).toBe("jpg");
    expect(containerForFormatId("image")).toBe("jpg");
    expect(containerForFormatId("image-3")).toBe("jpg");
  });

  it("resolves best-png and slideN-best-png image targets without throwing", () => {
    const pngInfo: YtDlpInfo = {
      id: "image",
      title: "PNG photo",
      url: "https://cdn.example.com/photo.png?token=abc",
      thumbnail: "https://cdn.example.com/photo.png?token=abc",
      formats: [
        {
          format_id: "image",
          ext: "jpg",
          vcodec: "none",
          acodec: "none",
          url: "https://cdn.example.com/photo.png?token=abc",
        },
      ],
    };
    expect(resolveFormatTarget(pngInfo, "best-png")).toMatchObject({
      kind: "image",
      container: "png",
      imageUrl: "https://cdn.example.com/photo.png?token=abc",
    });
    expect(resolveFormatTarget(pngInfo, "slide5-best-png")).toMatchObject({
      kind: "image",
      container: "png",
      imageUrl: "https://cdn.example.com/photo.png?token=abc",
    });
  });
});

describe("video without a duration", () => {
  const noDuration: YtDlpInfo = {
    id: "n",
    title: "No duration",
    thumbnail: "https://cdn.example.com/t.jpg",
    duration: undefined,
    formats: [
      { format_id: "hd", ext: "mp4", height: 720, vcodec: "avc1.64001f", acodec: "mp4a.40.2", tbr: 1500, url: "https://cdn.example.com/v.mp4" },
    ],
  };

  it("is not offered an image download just because duration is missing", () => {
    const options = buildFormatOptions(noDuration);
    expect(options.some((o) => o.type === "image")).toBe(false);
    expect(options.some((o) => o.type === "video")).toBe(true);
  });

  it("is still detected as an image when there are no video formats", () => {
    const photo: YtDlpInfo = {
      id: "p",
      title: "Photo",
      thumbnail: "https://cdn.example.com/p.jpg",
      formats: [{ format_id: "image", ext: "jpg", vcodec: "none", acodec: "none", url: "https://cdn.example.com/p.jpg" }],
    };
    expect(hasVideoFormats(photo)).toBe(false);
    expect(buildFormatOptions(photo).some((o) => o.type === "image")).toBe(true);
  });

  it("does not mistake audio-only generic formats for video", () => {
    expect(hasVideoFormats({ formats: [{ format_id: "audio-128", ext: "m4a", acodec: "mp4a" }] })).toBe(false);
  });
});

describe("pickPreviewUrl", () => {
  it("prefers a muxed H.264 mp4 at <=720p over video-only, HLS and higher resolutions", () => {
    const url = pickPreviewUrl({
      id: "y",
      title: "t",
      formats: [
        { format_id: "hls", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1", acodec: "mp4a", height: 720, url: "https://c/x.m3u8" },
        { format_id: "137", ext: "mp4", vcodec: "avc1", acodec: "none", height: 1080, url: "https://c/video-only-1080.mp4" },
        { format_id: "22", ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 720, url: "https://c/muxed-720.mp4" },
        { format_id: "18", ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 360, url: "https://c/muxed-360.mp4" },
        { format_id: "37", ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 1080, url: "https://c/muxed-1080.mp4" },
      ],
    });
    expect(url).toBe("https://c/muxed-720.mp4");
  });

  it("falls back to a video-only progressive file rather than nothing", () => {
    const url = pickPreviewUrl({
      id: "y",
      title: "t",
      formats: [{ format_id: "135", ext: "mp4", vcodec: "avc1", acodec: "none", height: 480, url: "https://c/v480.mp4" }],
    });
    expect(url).toBe("https://c/v480.mp4");
  });

  it("returns undefined when only HLS/DASH or images exist (never a page or thumbnail URL)", () => {
    expect(
      pickPreviewUrl({
        id: "h",
        title: "t",
        url: "https://example.com/watch?v=1",
        formats: [{ format_id: "hls", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1", acodec: "mp4a", url: "https://c/a.m3u8" }],
      }),
    ).toBeUndefined();
    expect(
      pickPreviewUrl({
        id: "i",
        title: "t",
        url: "https://c/photo.jpg",
        formats: [{ format_id: "image", ext: "jpg", vcodec: "none", acodec: "none", url: "https://c/photo.jpg" }],
      }),
    ).toBeUndefined();
  });
});

describe("pickPreview (HLS fallback)", () => {
  const hlsOnly: YtDlpInfo = {
    id: "h",
    title: "t",
    formats: [
      { format_id: "hls-360", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1", acodec: "mp4a", height: 360, url: "https://c/360.m3u8" },
      { format_id: "hls-720", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1", acodec: "mp4a", height: 720, url: "https://c/720.m3u8" },
      { format_id: "hls-1080", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1", acodec: "mp4a", height: 1080, url: "https://c/1080.m3u8" },
    ],
  };

  it("uses an HLS rendition (<=720p) only when no progressive file exists", () => {
    expect(pickPreview(hlsOnly)).toEqual({ url: "https://c/720.m3u8", kind: "hls" });
  });

  it("prefers a progressive file over HLS", () => {
    const withFile: YtDlpInfo = {
      ...hlsOnly,
      formats: [...(hlsOnly.formats ?? []), { format_id: "18", ext: "mp4", vcodec: "avc1", acodec: "mp4a", height: 360, url: "https://c/f.mp4" }],
    };
    expect(pickPreview(withFile)).toEqual({ url: "https://c/f.mp4", kind: "file" });
  });

  it("never returns a preview for photos", () => {
    expect(pickPreview({ id: "i", title: "t", formats: [{ format_id: "image", ext: "jpg", vcodec: "none", acodec: "none", url: "https://c/p.jpg" }] })).toBeUndefined();
  });
});