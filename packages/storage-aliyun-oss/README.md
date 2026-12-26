# @veilgate/storage-aliyun-oss

Aliyun OSS adapter for Veilgate's `ObjectStore` port. It implements
`ObjectReader` and `ObjectWriter` with `fetch` and Web Crypto only; it does not
depend on `ali-oss`, platform globals, or Node built-ins.

## Usage

```ts
import { createAliyunOssObjectStore } from '@veilgate/storage-aliyun-oss';

const store = createAliyunOssObjectStore({
  region: 'oss-cn-shanghai',
  bucket: 'my-bucket',
  credentials: {
    accessKeyId: env.OSS_ACCESS_KEY_ID,
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET,
    ...(env.OSS_SECURITY_TOKEN ? { securityToken: env.OSS_SECURITY_TOKEN } : {})
  }
});
```

`region` accepts either the endpoint label (`oss-cn-shanghai`) or the region
ID (`cn-shanghai`). The signing scope always uses the region ID. For an
accelerate endpoint, keep the bucket's real region and override only the
endpoint:

```ts
createAliyunOssObjectStore({
  region: 'oss-cn-shanghai',
  bucket: 'my-bucket',
  credentials,
  endpoint: 'https://oss-accelerate.aliyuncs.com'
});
```

## Options

| Option | Description |
|---|---|
| `region` | Required. Region ID or endpoint label. |
| `bucket` | Required. OSS bucket name. |
| `credentials` | Required. `accessKeyId`, `accessKeySecret`, optional `securityToken`. |
| `endpoint` | Optional https origin override. Defaults to the regional OSS endpoint. |
| `fetchImpl` | Optional `fetch` implementation for tests or non-standard runtimes. |
| `timeoutMs` | Optional per-request timeout in milliseconds. Defaults to `30000`. |
| `now` | Optional clock, mainly for deterministic signature tests. |

## Signing and method binding

The adapter implements OSS Signature Version 4 (`OSS4-HMAC-SHA256`) only:

- `x-oss-content-sha256` is always `UNSIGNED-PAYLOAD`.
- The canonical URI includes `/<bucket>/<key>`, even though the bucket is also
  in the virtual-hosted hostname.
- The signing region is the region ID; the endpoint label's `oss-` prefix is
  removed.
- `x-oss-*` headers, `content-type`, and `content-md5` are lowercased, sorted,
  and signed. The required `x-oss-content-sha256` is not repeated in
  `AdditionalHeaders`, and an empty `AdditionalHeaders` component is omitted
  from `Authorization`.
- STS credentials include the signed `x-oss-security-token` header.

Every request is signed immediately before it is sent, using the same method
value passed to `fetch`. `head()` sends `HEAD`; `get()` and `stream()` send
`GET`; `put()` and `delete()` send `PUT` and `DELETE`. No signed request is
reused for another method.

The adapter sends `cache: 'no-store'` and `redirect: 'manual'`. This opts out
of platform caches that share GET/HEAD entries and of redirects that could
change the method after signing. Do not point signed requests at a CDN or proxy
that rewrites HTTP methods; use the OSS endpoint (or the accelerate endpoint).

## Listing and errors

`list(prefix)` follows `ListObjectsV2` continuation tokens internally and
returns a sorted `ObjectListItem[]`. `404` and `NoSuchKey` become
`ObjectNotFoundError`; all other failures become
`ObjectStoreUnavailableError`. Error messages retain only a status, an OSS
error code, or an error name — never credentials, signatures, or response
bodies.

## ETag and the `stored` mode

`head()`, `get()` and `list()` pass through the ETag returned by OSS. The gate's
`etag: 'stored'` mode trusts that value (after normalization) to answer `304`
or `HEAD` without reading the object body; see
[缓存、ETag 与条件请求](../../README.md#缓存etag-与条件请求) for the exact
request paths and fallback rules.

OSS ETag is an opaque validator: for an object uploaded with a single
`PutObject` it is typically the MD5 of the object, but for multipart uploads
(and some server-side encryption or copy scenarios) it is not a hash of the
full object. This adapter does not recompute or rewrite ETags, so only enable
`etag: 'stored'` when the bucket's write path guarantees that its ETag
identifies the exact bytes served; otherwise keep the default `etag: 'content'`.

## References

- [Include a V4 signature in the Authorization header](https://help.aliyun.com/en/oss/developer-reference/recommend-to-use-signature-version-4)
- [ListObjectsV2 (GetBucketV2)](https://help.aliyun.com/zh/oss/developer-reference/listobjectsv2)
- [PutObject](https://help.aliyun.com/zh/oss/developer-reference/putobject)
