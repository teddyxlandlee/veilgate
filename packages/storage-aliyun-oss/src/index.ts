/** @veilgate/storage-aliyun-oss — Aliyun OSS object storage adapter. */

export { createAliyunOssObjectStore } from './store.js';
export type {
  AliyunOssObjectStoreOptions,
  AliyunOssStoreError
} from './store.js';
export type { AliyunOssCredentials } from './sign.js';
export {
  ObjectNotFoundError,
  ObjectStoreUnavailableError
} from '@veilgate/core';
