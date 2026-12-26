/** @veilgate/ops-cli — operator tooling for keys, certificates, env, and OSS uploads. */

export { run, parseArgs, HELP_TEXT, type ParsedArgs } from './commands.js';
export {
  DEFAULT_STATE_DIRNAME,
  REVOKED_KEY,
  statePaths,
  resolveStateDir,
  ensureStateRoot,
  ensureStateSubdir,
  readSecretFile,
  writeSecretFile,
  loadOrCreateKeyPair,
  derivePublicPem,
  caFingerprint,
  readRevokedList,
  writeRevokedList,
  randomCredential,
  toPem,
  type StatePaths,
  type RevokedList
} from './state.js';
export {
  DEFAULT_ISSUER,
  toEnvKeyMaterial,
  issueUserCertificate,
  verifyCertificateText,
  type IssuedUserMaterial
} from './crypto.js';
export {
  DEFAULT_SITE_KEY_PREFIX,
  CONTENT_TYPES,
  contentTypeFor,
  parseEnvFile,
  resolveOssConfig,
  createOssStore,
  collectLocalFiles,
  uploadDirectory,
  publishRevokedList,
  type OssConfig,
  type UploadOptions,
  type UploadSummary
} from './oss.js';
export { exportDeploymentEnv, type ExportEnvOptions, type ExportedEnvFiles } from './env.js';
export { OpsCliError, type CliIO, type OssEnvInput, type StateOptions } from './types.js';
