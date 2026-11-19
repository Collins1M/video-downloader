export { analyzeUrl, detectPlatform } from "./extractor";
export { probeDuration } from "./probe-duration";
export { fetchYtDlpInfo, fetchYtDlpFormat, runYtDlp, classifyYtDlpFailure, resolveDuration } from "./yt-dlp";
export type { YtDlpInfo, YtDlpFormat } from "./yt-dlp";
export {
  buildFormatOptions,
  resolveFormatTarget,
  containerForFormatId,
  outputFileName,
  hasVideoFormats,
  pickPreviewUrl,
  pickPreview,
} from "./format-mapper";
export type { ResolvedTarget, ResolvedVideoTarget, ResolvedAudioTarget } from "./format-mapper";
export {
  UnsupportedSourceError,
  VideoUnavailableError,
  ExtractionTimeoutError,
  ExtractionFailedError,
  AuthenticationRequiredError,
  AgeConsentRequiredError,
  SourceBlockedError,
  FormatNotFoundError,
  FileTooLargeError,
} from "./errors";