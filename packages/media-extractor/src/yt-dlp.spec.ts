import { describe, it, expect, vi, beforeEach } from "vitest";

const execFileMock = vi.fn();

vi.mock("node:child_process", () => ({
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

const { runYtDlp, fetchYtDlpInfo, classifyYtDlpFailure, resolveDuration, resetImpersonationProbe } = await import("./yt-dlp");
const {
  UnsupportedSourceError,
  VideoUnavailableError,
  ExtractionTimeoutError,
  ExtractionFailedError,
  AgeConsentRequiredError,
  AuthenticationRequiredError,
  SourceBlockedError,
} = await import("./errors");

function mockExecResult(error: (Error & { killed?: boolean; signal?: string }) | null, stdout = "", stderr = "") {
  execFileMock.mockImplementation((_cmd, _args, _opts, callback) => {
    callback(error, stdout, stderr);
  });
}

describe("runYtDlp error classification", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("resolves with stdout on success", async () => {
    mockExecResult(null, '{"title":"ok"}', "");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).resolves.toBe('{"title":"ok"}');
  });

  it("classifies a killed/timed-out process as ExtractionTimeoutError", async () => {
    const err = Object.assign(new Error("killed"), { killed: true });
    mockExecResult(err, "", "");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(ExtractionTimeoutError);
  });

  it("classifies SIGTERM as ExtractionTimeoutError", async () => {
    const err = Object.assign(new Error("terminated"), { signal: "SIGTERM" });
    mockExecResult(err, "", "");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(ExtractionTimeoutError);
  });

  it("classifies 'Unsupported URL' stderr as UnsupportedSourceError", async () => {
    const err = new Error("exit 1");
    mockExecResult(err, "", "ERROR: Unsupported URL: https://example.com/x");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(UnsupportedSourceError);
  });

  it("classifies 'Video unavailable' stderr as VideoUnavailableError", async () => {
    const err = new Error("exit 1");
    mockExecResult(err, "", "ERROR: Video unavailable");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(VideoUnavailableError);
  });

  it("classifies 'Private video' stderr as VideoUnavailableError", async () => {
    const err = new Error("exit 1");
    mockExecResult(err, "", "ERROR: Private video. Sign in if you've been granted access");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(VideoUnavailableError);
  });

  it("falls back to ExtractionFailedError for unrecognized stderr", async () => {
    const err = new Error("exit 1");
    mockExecResult(err, "", "ERROR: something totally unexpected happened");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(ExtractionFailedError);
  });

  it("is case-insensitive when matching stderr patterns", async () => {
    const err = new Error("exit 1");
    mockExecResult(err, "", "error: UNSUPPORTED URL provided");
    await expect(runYtDlp(["--dump-single-json"], { timeoutMs: 1000 })).rejects.toThrow(UnsupportedSourceError);
  });
});

describe("fetchYtDlpInfo", () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it("parses valid JSON output", async () => {
    mockExecResult(null, JSON.stringify({ id: "x", title: "Video", formats: [] }), "");
    const info = await fetchYtDlpInfo("https://example.com/video", 5000);
    expect(info.title).toBe("Video");
  });

  it("uses a randomized title for direct Instagram image URLs", async () => {
    const info = await fetchYtDlpInfo("https://cdninstagram.com/image.jpg", 5000);

    expect(info.title).toMatch(/^photo-[0-9a-f]{16}$/);
    expect(info.title).not.toBe("Instagram Photo");
  });

  it("throws ExtractionFailedError for non-JSON stdout", async () => {
    mockExecResult(null, "not json at all", "");
    await expect(fetchYtDlpInfo("https://example.com/video", 5000)).rejects.toThrow(ExtractionFailedError);
  });

  it("passes the URL as a single argv element after `--`, never shell-concatenated", async () => {
    mockExecResult(null, JSON.stringify({ id: "x", title: "t", formats: [] }), "");
    await fetchYtDlpInfo("https://example.com/video?x=1&y=2", 5000);

    const call = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("--dump-single-json"));
    expect(call).toBeDefined();
    const [command, args] = call as [string, string[]];
    expect(command).toBe("yt-dlp");
    expect(args).toContain("--");
    // The URL is its own argv entry, not merged into another flag —
    // this is what prevents flag/shell injection via a crafted URL.
    expect(args[args.length - 1]).toBe("https://example.com/video?x=1&y=2");
  });
});

describe("classifyYtDlpFailure", () => {
  it("treats YouTube's bot check as SourceBlocked, not as a login wall", () => {
    const e = classifyYtDlpFailure("ERROR: Sign in to confirm you\u2019re not a bot", {});
    expect(e).toBeInstanceOf(SourceBlockedError);
  });

  it("asks for age consent first, then reports auth if consent was already given", () => {
    const msg = "ERROR: Sign in to confirm your age";
    expect(classifyYtDlpFailure(msg, { ageConsent: false })).toBeInstanceOf(AgeConsentRequiredError);
    expect(classifyYtDlpFailure(msg, { ageConsent: true })).toBeInstanceOf(AuthenticationRequiredError);
  });

  it("only treats 'redirection detected' as an age gate on adult hosts", () => {
    const msg = "WARNING: Redirection detected";
    expect(classifyYtDlpFailure(msg, { url: "https://www.pornhub.com/view_video.php?viewkey=x" })).toBeInstanceOf(
      AgeConsentRequiredError,
    );
    expect(classifyYtDlpFailure(msg, { url: "https://example.com/v/1" })).toBeInstanceOf(ExtractionFailedError);
  });

  it("reports a repeated adult-site redirect (after consent) as a blocked source, not a login", () => {
    const msg = "Deprecated Feature: Passing cookies as a header\nERROR: [PornHub] x: Redirection detected; the video may be deleted or require login";
    const err = classifyYtDlpFailure(msg, { url: "https://www.pornhub.com/view_video.php?viewkey=x", ageConsent: true });
    expect(err).toBeInstanceOf(SourceBlockedError);
    expect((err as Error & { detail?: string }).detail).not.toMatch(/deprecated feature/i);
  });

  it("reports real login walls as AuthenticationRequired", () => {
    expect(classifyYtDlpFailure("ERROR: login required; use --cookies", {})).toBeInstanceOf(AuthenticationRequiredError);
  });

  it("does not turn an unrecognised failure into a login error", () => {
    expect(classifyYtDlpFailure("ERROR: Unable to extract video data", {})).toBeInstanceOf(ExtractionFailedError);
  });
});

describe("runYtDlp impersonation", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    resetImpersonationProbe();
  });

  it("does NOT pass --impersonate when curl-cffi support is missing (it broke every request)", async () => {
    execFileMock.mockImplementation((_cmd, args: string[], _opts, cb) => {
      if (args.includes("--list-impersonate-targets")) cb(null, "Chrome  -  curl_cffi (unavailable)", "");
      else cb(null, "{}", "");
    });
    await runYtDlp(["--dump-single-json", "--", "https://example.com/v"], { timeoutMs: 1000 });
    const real = execFileMock.mock.calls.find((c) => !(c[1] as string[]).includes("--list-impersonate-targets"));
    expect(real![1]).not.toContain("--impersonate");
  });

  it("passes --impersonate when it is available", async () => {
    execFileMock.mockImplementation((_cmd, args: string[], _opts, cb) => {
      if (args.includes("--list-impersonate-targets")) cb(null, "Chrome  -  curl_cffi", "");
      else cb(null, "{}", "");
    });
    await runYtDlp(["--dump-single-json", "--", "https://example.com/v"], { timeoutMs: 1000 });
    const real = execFileMock.mock.calls.find((c) => !(c[1] as string[]).includes("--list-impersonate-targets"));
    expect(real![1]).toContain("--impersonate");
  });

  it("retries once without custom headers when the first attempt fails unclassified", async () => {
    let extractionCalls = 0;
    execFileMock.mockImplementation((_cmd, args: string[], _opts, cb) => {
      if (args.includes("--list-impersonate-targets")) return cb(new Error("no"), "", "");
      extractionCalls += 1;
      if (extractionCalls === 1) return cb(new Error("exit 1"), "", "ERROR: weird failure");
      return cb(null, '{"ok":true}', "");
    });
    await expect(runYtDlp(["--dump-single-json", "--", "https://example.com/v"], { timeoutMs: 60_000 })).resolves.toBe(
      '{"ok":true}',
    );
    expect(extractionCalls).toBe(2);
  });
});

describe("resolveDuration", () => {
  it("prefers explicit duration, then duration_string, then format/fragment durations", () => {
    expect(resolveDuration({ id: "a", title: "t", duration: 42 })).toBe(42);
    expect(resolveDuration({ id: "a", title: "t", duration: undefined, duration_string: "1:02:03" })).toBe(3723);
    expect(
      resolveDuration({ id: "a", title: "t", formats: [{ format_id: "x", ext: "mp4", duration: 90.4 }] }),
    ).toBe(90);
    expect(
      resolveDuration({
        id: "a",
        title: "t",
        formats: [{ format_id: "hls", ext: "mp4", fragments: [{ duration: 10 }, { duration: 5.5 }] }],
      }),
    ).toBe(16);
    expect(resolveDuration({ id: "a", title: "t" })).toBeUndefined();
  });

  it("fetchYtDlpInfo fills in a missing duration from duration_string", async () => {
    execFileMock.mockReset();
    mockExecResult(null, JSON.stringify({ id: "x", title: "T", duration: null, duration_string: "2:05", formats: [] }), "");
    const info = await fetchYtDlpInfo("https://example.com/video", 5000);
    expect(info.duration).toBe(125);
  });
});

describe("TLS verification", () => {
  beforeEach(() => {
    execFileMock.mockReset();
    resetImpersonationProbe();
    vi.unstubAllEnvs();
  });

  it("verifies certificates by default", async () => {
    mockExecResult(null, JSON.stringify({ id: "x", title: "t", formats: [] }), "");
    await fetchYtDlpInfo("https://example.com/video", 5000);
    const call = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("--dump-single-json"));
    expect(call![1]).not.toContain("--no-check-certificates");
  });

  it("only disables verification when YT_DLP_INSECURE_TLS=1", async () => {
    vi.stubEnv("YT_DLP_INSECURE_TLS", "1");
    mockExecResult(null, JSON.stringify({ id: "x", title: "t", formats: [] }), "");
    await fetchYtDlpInfo("https://example.com/video", 5000);
    const call = execFileMock.mock.calls.find((c) => (c[1] as string[]).includes("--dump-single-json"));
    expect(call![1]).toContain("--no-check-certificates");
    vi.unstubAllEnvs();
  });
});