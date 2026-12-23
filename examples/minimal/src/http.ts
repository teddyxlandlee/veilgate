/**
 * The only Node-specific piece: translate node:http requests to Web Requests
 * and Web Responses back. A platform deployment replaces this file with the
 * Netlify or Cloudflare adapter.
 */

import {
  createServer,
  type IncomingMessage,
  type Server
} from 'node:http';
import type { ExampleApp } from './app.js';

function requestHeaders(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    } else {
      headers.set(name, value);
    }
  }
  return headers;
}

async function requestBody(
  request: IncomingMessage,
  method: string
): Promise<ArrayBuffer | undefined> {
  if (method === 'GET' || method === 'HEAD') return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const body = Buffer.concat(chunks);
  if (body.length === 0) return undefined;
  // Copy into a plain ArrayBuffer so the Web Request body type is satisfied.
  const bytes = new Uint8Array(body.byteLength);
  bytes.set(body);
  return bytes.buffer;
}

export function createDemoHttpServer(app: ExampleApp): Server {
  return createServer(async (request, response) => {
    try {
      const method = (request.method ?? 'GET').toUpperCase();
      const body = await requestBody(request, method);
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const webRequest = new Request(url, {
        method,
        headers: requestHeaders(request),
        ...(body === undefined ? {} : { body })
      });
      const webResponse = await app.handleRequest(webRequest);

      response.statusCode = webResponse.status;
      const setCookies = (
        webResponse.headers as Headers & { getSetCookie?: () => string[] }
      ).getSetCookie?.();
      if (setCookies && setCookies.length > 0) {
        response.setHeader('set-cookie', setCookies);
      }
      webResponse.headers.forEach((value, name) => {
        if (name.toLowerCase() !== 'set-cookie') response.setHeader(name, value);
      });
      response.end(Buffer.from(await webResponse.arrayBuffer()));
    } catch (error) {
      console.error(
        '[veilgate-example] unhandled request error:',
        error instanceof Error ? error.name : 'unknown'
      );
      if (!response.headersSent) {
        response.statusCode = 500;
        response.setHeader('content-type', 'text/plain; charset=utf-8');
        response.end('Internal server error');
      } else {
        response.end();
      }
    }
  });
}
