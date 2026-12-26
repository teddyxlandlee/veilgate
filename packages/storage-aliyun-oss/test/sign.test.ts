import { describe, expect, it } from 'vitest';
import {
  OSS_UNSIGNED_PAYLOAD,
  canonicalQueryString,
  canonicalHeaders,
  defaultEndpoint,
  encodeOssPath,
  encodeRfc3986,
  ossDateStamp,
  signAliyunOssV4Request,
  signingRegion,
  type AliyunOssCredentials
} from '../src/sign.js';

const CREDENTIALS: AliyunOssCredentials = {
  accessKeyId: 'test-key-id',
  accessKeySecret: 'test-key-secret'
};
const FIXED_DATE = new Date('2026-09-24T10:30:00Z');

describe('Aliyun OSS V4 signer', () => {
  it('builds the canonical request with the bucket in the URI and UNSIGNED-PAYLOAD', async () => {
    const signed = await signAliyunOssV4Request({
      method: 'GET',
      canonicalUri: '/test-bucket/cases/a.txt',
      credentials: CREDENTIALS,
      region: 'oss-cn-hangzhou',
      date: FIXED_DATE
    });

    expect(signed.headers['x-oss-date']).toBe('20260924T103000Z');
    expect(signed.headers['x-oss-content-sha256']).toBe(OSS_UNSIGNED_PAYLOAD);
    expect(signed.scope).toBe('20260924/cn-hangzhou/oss/aliyun_v4_request');
    expect(signed.headers.authorization).toMatch(
      /^OSS4-HMAC-SHA256 Credential=test-key-id\/20260924\/cn-hangzhou\/oss\/aliyun_v4_request,Signature=[0-9a-f]{64}$/
    );
    expect(signed.headers.authorization).not.toContain('AdditionalHeaders=');

    const lines = signed.canonicalRequest.split('\n');
    expect(lines[0]).toBe('GET');
    expect(lines[1]).toBe('/test-bucket/cases/a.txt');
    expect(lines[2]).toBe('');
    expect(lines).toContain(`x-oss-content-sha256:${OSS_UNSIGNED_PAYLOAD}`);
    expect(lines[lines.length - 1]).toBe(OSS_UNSIGNED_PAYLOAD);
    expect(signed.stringToSign.split('\n')[0]).toBe('OSS4-HMAC-SHA256');
  });

  it('matches a fixed V4 signature vector', async () => {
    const signed = await signAliyunOssV4Request({
      method: 'GET',
      canonicalUri: '/test-bucket/cases/a.txt',
      credentials: CREDENTIALS,
      region: 'oss-cn-hangzhou',
      date: FIXED_DATE
    });
    expect(signed.canonicalRequest).toBe(
      'GET\n/test-bucket/cases/a.txt\n\n' +
        'x-oss-content-sha256:UNSIGNED-PAYLOAD\n' +
        'x-oss-date:20260924T103000Z\n' +
        '\n\nUNSIGNED-PAYLOAD'
    );
    expect(signed.headers.authorization).toBe(
      'OSS4-HMAC-SHA256 Credential=test-key-id/20260924/cn-hangzhou/oss/aliyun_v4_request,' +
        'Signature=b004be6e72361f603b298f6858dbd1522205da73624b3b32aca0ab4afd00b696'
    );
  });

  it('binds the HTTP method into the canonical request and signature', async () => {
    const signatures = new Map<string, string>();
    for (const method of ['GET', 'HEAD', 'PUT', 'DELETE']) {
      const signed = await signAliyunOssV4Request({
        method,
        canonicalUri: '/test-bucket/cases/a.txt',
        credentials: CREDENTIALS,
        region: 'oss-cn-hangzhou',
        date: FIXED_DATE
      });
      expect(signed.canonicalRequest.split('\n')[0]).toBe(method);
      signatures.set(method, signed.headers.authorization as string);
    }
    expect(new Set(signatures.values()).size).toBe(4);
  });

  it('includes content-type and x-oss-* headers, lowercased and sorted', async () => {
    const signed = await signAliyunOssV4Request({
      method: 'PUT',
      canonicalUri: '/test-bucket/cases/a.txt',
      headers: {
        'Content-Type': 'text/plain',
        'X-Oss-Storage-Class': '  Standard  ',
        'Cache-Control': 'private, no-cache'
      },
      credentials: CREDENTIALS,
      region: 'oss-cn-hangzhou',
      date: FIXED_DATE
    });
    const lines = signed.canonicalRequest.split('\n');
    expect(lines).toContain('content-type:text/plain');
    expect(lines).toContain('x-oss-storage-class:Standard');
    expect(lines).toContain(`x-oss-content-sha256:${OSS_UNSIGNED_PAYLOAD}`);
    expect(lines).not.toContain('Cache-Control:private, no-cache');
    expect(signed.canonicalRequest).not.toContain('authorization:');
    const canonical = canonicalHeaders({
      'X-Oss-B': '2',
      'Content-Type': 'text/plain',
      'X-Oss-A': '1',
      Authorization: 'ignored'
    });
    expect(canonical).toBe('content-type:text/plain\nx-oss-a:1\nx-oss-b:2\n');
  });

  it('includes an STS security token in the signed headers', async () => {
    const signed = await signAliyunOssV4Request({
      method: 'GET',
      canonicalUri: '/test-bucket/cases/a.txt',
      credentials: { ...CREDENTIALS, securityToken: 'sts-token' },
      region: 'oss-cn-hangzhou',
      date: FIXED_DATE
    });
    expect(signed.headers['x-oss-security-token']).toBe('sts-token');
    expect(signed.canonicalRequest).toContain('x-oss-security-token:sts-token');
  });

  it('normalises endpoint labels to signing region IDs and rejects accelerate', async () => {
    expect(signingRegion('oss-cn-shanghai')).toBe('cn-shanghai');
    expect(signingRegion('oss-cn-hangzhou-internal')).toBe('cn-hangzhou');
    expect(signingRegion('oss-cn-shanghai.aliyuncs.com')).toBe('cn-shanghai');
    expect(signingRegion('cn-shanghai')).toBe('cn-shanghai');
    expect(() => signingRegion('oss-accelerate.aliyuncs.com')).toThrow(/accelerate/);
    for (const region of ['oss-cn-shanghai', 'cn-shanghai']) {
      const signed = await signAliyunOssV4Request({
        method: 'GET',
        canonicalUri: '/test-bucket/a',
        credentials: CREDENTIALS,
        region,
        date: FIXED_DATE
      });
      expect(signed.scope).toBe('20260924/cn-shanghai/oss/aliyun_v4_request');
    }
  });

  it('derives the virtual-hosted endpoint from either region spelling', () => {
    expect(defaultEndpoint('oss-cn-shanghai')).toBe('https://oss-cn-shanghai.aliyuncs.com');
    expect(defaultEndpoint('cn-shanghai')).toBe('https://oss-cn-shanghai.aliyuncs.com');
    expect(defaultEndpoint('oss-cn-hangzhou-internal')).toBe(
      'https://oss-cn-hangzhou-internal.aliyuncs.com'
    );
  });

  it('encodes paths and query strings with RFC 3986 rules', () => {
    expect(encodeRfc3986("!'()*")).toBe('%21%27%28%29%2A');
    expect(encodeOssPath('/a b/c')).toBe('/a%20b/c');
    expect(encodeOssPath('a/b')).toBe('/a/b');
    expect(canonicalQueryString({ 'list-type': 2, prefix: 'a b/', delimiter: '/' })).toBe(
      'delimiter=%2F&list-type=2&prefix=a%20b%2F'
    );
    expect(canonicalQueryString({ a: undefined, b: null, empty: '' })).toBe('empty');
    expect(canonicalQueryString(undefined)).toBe('');
  });

  it('formats the UTC timestamp expected by OSS', () => {
    expect(ossDateStamp(FIXED_DATE)).toBe('20260924T103000Z');
  });
});
