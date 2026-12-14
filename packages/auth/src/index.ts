export { SessionManager, probeSession } from "./session-manager.js";
export type { CacheCheck, ProbeVerdict } from "./session-manager.js";
export {
  createAuthenticatedFetch,
  createBasicAuthFetch,
  isSessionExpired,
  setCookieHeader,
} from "./http-client.js";
export {
  TokenBucket,
  CircuitBreaker,
  HostLimiter,
  RateLimitError,
  getHostLimiter,
  parseRetryAfter,
  wrapFetchWithLimits,
  wrapSshExecWithLimits,
  atlassianLimiterOpts,
  sshLimiterOpts,
} from "./rate-limit.js";
export type {
  LimiterOpts,
  FetchLimitsOpts,
  SshLimitsOpts,
  BreakerState,
  SshLikeResult,
} from "./rate-limit.js";
export {
  readCachedSession,
  writeCachedSession,
  clearCachedSession,
  clearCachedSessionIf,
  isUsableSmsession,
} from "./cookie-cache.js";
export { PiScrubber } from "./pi-scrubber.js";
export {
  createHostVerifier,
  preferKnownHostKeyAlgorithms,
  verifyHostKey,
  parseKnownHosts,
  knownHostsPath,
  INSECURE_HOST_KEYS_ENV,
} from "./known-hosts.js";
export type { HostKeyVerdict, KnownHostsEntry } from "./known-hosts.js";
export {
  shellEscape,
  hasShellControlChars,
  assertNoShellControlChars,
  assertSafeServerBasePath,
  assertSafeServerIdentifier,
  SHELL_CONTROL_CHARS,
} from "./shell.js";
export {
  loadEnv,
  loadEnvVar,
  loadDpapi,
  readDpapiRecord,
  writeDpapiRecord,
  updateDpapiRecord,
  clearDpapiRecord,
  DpapiReadError,
  readLegacyEnvFile,
  findUnquotedHashKeys,
  credentialSetupCommand,
  credentialSetupHint,
  loadKeychain,
  encodeKeychainBlob,
  decodeKeychainBlob,
  keychainService,
  readKeychainRecord,
  writeKeychainRecord,
  updateKeychainRecord,
  clearKeychainRecord,
  KEYCHAIN_KEY_PATTERN,
  KEYCHAIN_ACCOUNT,
  setKeychainEntry,
  deleteKeychainEntry,
  KeychainReadError,
} from "./load-env.js";
export type { KeychainExec, DpapiExec, LoadEnvOptions, LegacyEnvFile, WarnFn } from "./load-env.js";
export { authCliPath } from "./auth-cli-path.js";
export {
  loadServerConfig,
  getServerNames,
  getServerConfig,
  getServerDescription,
  reloadServerConfig,
} from "./server-config.js";
export type { ServerEntry } from "./server-config.js";
export type {
  SessionData,
  AuthConfig,
  AuthenticatedFetch,
  AuthenticateOptions,
  BasicAuthConfig,
} from "./types.js";
export {
  sanitizeFilename,
  classifyAttachment,
  decodeUtf8,
  extractPdfText,
  disambiguateFilename,
  buildAttachmentContent,
} from "./content-blocks.js";
export type { AttachmentKind, McpContentBlock } from "./content-blocks.js";
export { SpoSessionManager } from "./spo-session-manager.js";
export {
  authLockPath,
  authProfileDir,
  buildCaptureScript,
  ensureProfileDir,
  isEnvFlagOn,
  isLoginRedirect,
  LOGIN_HOST_PATTERN,
  LOGIN_PATH_PATTERN,
  LOGIN_QUERY_PATTERN,
  resolveAutofillCredentials,
  siteMinderProbeUrl,
  siteMinderWebUrl,
} from "./capture-script.js";
export type { AutofillCredentials, CaptureResult, CaptureScriptOptions } from "./capture-script.js";
export { withAuthLock } from "./auth-lock.js";
export type { AuthLockOptions } from "./auth-lock.js";
export { createSpoFetch, isSpoSessionExpired } from "./spo-http-client.js";
export { spoLimiterOpts } from "./rate-limit.js";
export {
  isUsableSpoPair,
  readCachedSpoSession,
  writeCachedSpoSession,
  clearCachedSpoSession,
  clearCachedSpoSessionIf,
} from "./spo-cookie-cache.js";
export type {
  SpoCookies,
  SpoSessionData,
  SpoAuthConfig,
} from "./types.js";
export {
  AuditLog,
  GENESIS_HASH,
  canonicalJson,
  hashRecord,
  newAuditId,
  listAuditFiles,
  verifyAuditFile,
} from "./audit-log.js";
export type {
  AuditLogOptions,
  AuditRecord,
  AuditVerifyResult,
  AuditTailResult,
} from "./audit-log.js";
