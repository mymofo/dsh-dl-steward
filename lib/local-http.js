'use strict';

/**
 * steward_local_http — 只读访问本机回环 HTTP(S) API 的专用通道。
 *
 * 这不是下载器：不走任务队列、不落盘、不携带代理；只接受 GET，且只跟随仍在回环内的安全重定向。
 * 它让 Agent 在终端被守卫拦下时仍有一条可审计、目标可证明的本机查询路径。
 * 远程下载依然只走 steward_download。
 */

import http from 'node:http';
import https from 'node:https';

const LOCAL_HTTP_TOOL_NAME = 'steward_local_http';
const LOOPBACK_HOSTS = new Set(['localhost', 'localhost.', '127.0.0.1', '[::1]', '::1']);
const DEFAULT_TIMEOUT_MS = 15000;
const MIN_TIMEOUT_MS = 500;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_MAX_BYTES = 262144;
const MIN_MAX_BYTES = 256;
const MAX_MAX_BYTES = 1048576;
const MAX_REDIRECT_HOPS = 8;

const TEXTUAL_CONTENT_TYPE = /^(?:text\/|application\/(?:json|[\w.+-]+\+json|xml|[\w.+-]+\+xml|javascript|x-ndjson|ndjson|yaml|toml|x-www-form-urlencoded|problem\+json))/i;
const BINARY_CONTENT_TYPE = /^(?:image\/|audio\/|video\/|font\/|application\/(?:pdf|zip|gzip|x-tar|octet-stream|msdownload|vnd\.))/i;

class LocalHttpError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'LocalHttpError';
    this.code = code;
    this.details = details;
  }
}

function parseRequestUrl(raw) {
  let url;
  try {
    url = new URL(String(raw ?? '').trim());
  } catch {
    throw new LocalHttpError('STEWARD_LOCAL_HTTP_INVALID_URL', 'url 不是合法的 HTTP(S) 地址。');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LocalHttpError('STEWARD_LOCAL_HTTP_INVALID_URL', '只支持 http:// 或 https:// 地址。');
  }
  if (url.username || url.password) {
    throw new LocalHttpError('STEWARD_LOCAL_HTTP_INVALID_URL', 'URL 不允许内嵌用户名或密码，请勿在地址中传递凭据。');
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new LocalHttpError(
      'STEWARD_LOCAL_HTTP_NOT_LOOPBACK',
      'steward_local_http 只接受本机回环地址（127.0.0.1、localhost、::1），不访问任何远程主机。远程下载请用 steward_download。',
    );
  }
  return url;
}

function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname || '').toLowerCase());
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function headersFromInput(raw) {
  const out = {};
  if (!raw) return out;
  const pairs = Array.isArray(raw)
    ? raw.map((line) => {
        const i = String(line).indexOf(':');
        if (i <= 0) throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_HEADER', 'headers 必须是 "Name: value" 形式的字符串数组。');
        return [line.slice(0, i).trim(), line.slice(i + 1).trim()];
      })
    : Object.entries(raw);
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/i.test(name)) {
      throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_HEADER', `请求头名称不合法：${name}`);
    }
    if (/[\r\n]/.test(String(value))) {
      throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_HEADER', `请求头 ${name} 的值包含换行。`);
    }
    if (['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'proxy-authorization'].includes(lower)) {
      throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_HEADER', `请求头 ${name} 由工具管理，不能覆写。`);
    }
    out[name] = String(value);
  }
  return out;
}

function requestOnce(url, { method, headers, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    const req = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || undefined,
        path: `${url.pathname}${url.search}`,
        method,
        headers,
        agent: false,
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (location && status >= 300 && status < 400) {
          res.resume();
          finish(resolve, { redirect: location, status, headers: res.headers });
          return;
        }
        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        const contentEncoding = String(res.headers['content-encoding'] || '').toLowerCase();
        const textual = TEXTUAL_CONTENT_TYPE.test(contentType);
        if (res.headers['content-disposition'] || (!textual && BINARY_CONTENT_TYPE.test(contentType))) {
          finish(reject, new LocalHttpError(
            'STEWARD_LOCAL_HTTP_NOT_TEXT',
            '这个响应是文件、二进制或附件，不是本机只读文本查询；下载或保存文件请交给 steward_download。',
          ));
          res.destroy();
          return;
        }
        if (contentEncoding && contentEncoding !== 'identity') {
          finish(reject, new LocalHttpError(
            'STEWARD_LOCAL_HTTP_ENCODING_UNSUPPORTED',
            `响应使用了未请求的压缩编码 ${contentEncoding}；工具只读取未压缩的文本，请让本机服务返回 identity 或关闭压缩。`,
          ));
          res.destroy();
          return;
        }
        const chunks = [];
        let received = 0;
        let truncated = false;
        res.on('data', (chunk) => {
          if (settled) return;
          const room = maxBytes - received;
          if (chunk.length > room) {
            if (room > 0) chunks.push(chunk.subarray(0, room));
            received = maxBytes;
            truncated = true;
            finish(resolve, { status, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), truncated, bytes: received });
            res.destroy();
            return;
          }
          chunks.push(chunk);
          received += chunk.length;
        });
        res.on('end', () => finish(resolve, {
          status,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          truncated,
          bytes: received,
        }));
        res.on('error', (err) => finish(reject, translateError(err)));
        res.on('aborted', () => finish(reject, new LocalHttpError('STEWARD_LOCAL_HTTP_ABORTED', '响应在读取完成前被中断。')));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new LocalHttpError('STEWARD_LOCAL_HTTP_TIMEOUT', `本机请求超过 ${timeoutMs} ms 未完成，已取消。`));
    });
    req.on('error', (err) => finish(reject, translateError(err)));
    req.end();
  });
}

function translateError(err) {
  if (err instanceof LocalHttpError) return err;
  const code = err && err.code ? String(err.code) : '';
  if (code === 'ECONNREFUSED') return new LocalHttpError('STEWARD_LOCAL_HTTP_CONNECTION_REFUSED', '目标端口没有服务在监听（ECONNREFUSED）。');
  if (code === 'ENOTFOUND') return new LocalHttpError('STEWARD_LOCAL_HTTP_HOST_NOT_FOUND', '无法解析本机主机名。');
  if (code === 'ECONNRESET' || code === 'EPIPE') return new LocalHttpError('STEWARD_LOCAL_HTTP_ABORTED', '本机连接被对端提前关闭。');
  if (code === 'DEPTH_ZERO_SELF_SIGNED_CERT' || code === 'SELF_SIGNED_CERT_IN_CHAIN' || code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return new LocalHttpError('STEWARD_LOCAL_HTTP_TLS', '本机 HTTPS 证书校验失败。');
  }
  return new LocalHttpError('STEWARD_LOCAL_HTTP_NETWORK', `本机请求失败：${err && err.message ? err.message : String(err)}`);
}

async function localHttpRequest(input = {}) {
  const method = String(input.method || 'GET').toUpperCase();
  if (method !== 'GET') {
    throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_METHOD', 'steward_local_http 只读，只支持 GET；不发送请求体，也不会修改本机服务状态。');
  }
  const timeoutMs = clampInt(input.timeoutMs, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxBytes = clampInt(input.maxBytes, DEFAULT_MAX_BYTES, MIN_MAX_BYTES, MAX_MAX_BYTES);
  let headers = headersFromInput(input.headers);
  const lowerNames = new Set(Object.keys(headers).map((n) => n.toLowerCase()));
  if (!lowerNames.has('accept')) headers.Accept = 'application/json, text/plain, */*;q=0.5';
  if (input.body !== undefined && input.body !== null && input.body !== '') {
    throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_METHOD', 'steward_local_http 只读，不接受请求体；请用 GET 查询本机 API。');
  }

  let url = parseRequestUrl(input.url);
  const startedAt = Date.now();
  const visited = [url.origin + url.pathname];
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const result = await requestOnce(url, { method, headers, timeoutMs: Math.max(MIN_TIMEOUT_MS, timeoutMs - (Date.now() - startedAt)), maxBytes });
    if (result.redirect !== undefined) {
      if (hop === MAX_REDIRECT_HOPS) {
        throw new LocalHttpError('STEWARD_LOCAL_HTTP_TOO_MANY_REDIRECTS', `重定向超过 ${MAX_REDIRECT_HOPS} 次，已停止。`);
      }
      let next;
      try { next = new URL(result.redirect, url); } catch { throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_REDIRECT', '本机响应给出了无法解析的重定向地址。'); }
      if (next.username || next.password) {
        throw new LocalHttpError('STEWARD_LOCAL_HTTP_BAD_REDIRECT', '重定向地址不允许内嵌用户名或密码。');
      }
      if (!['http:', 'https:'].includes(next.protocol) || !isLoopbackHostname(next.hostname)) {
        throw new LocalHttpError(
          'STEWARD_LOCAL_HTTP_REDIRECT_BLOCKED',
          '重定向离开了本机回环地址，已拒绝跟随；这个目标若需要下载请改用 steward_download，远程 API 请由用户明确授权后再访问。',
        );
      }
      if (url.protocol === 'https:' && next.protocol === 'http:') {
        throw new LocalHttpError('STEWARD_LOCAL_HTTP_REDIRECT_BLOCKED', '拒绝从 HTTPS 降级重定向到明文 HTTP。');
      }
      if (next.origin !== url.origin) {
        // 跨端口/跨回环别名属于不同信任边界：不把调用方的凭据带给新来源。
        const safe = ['accept', 'user-agent', 'accept-language', 'content-type'];
        headers = Object.fromEntries(Object.entries(headers).filter(([n]) => safe.includes(n.toLowerCase())));
      }
      url = next;
      visited.push(next.origin + next.pathname);
      continue;
    }
    const headersOut = {};
    for (const key of ['content-type', 'content-length', 'cache-control', 'etag', 'last-modified', 'location']) {
      if (result.headers[key] !== undefined) headersOut[key] = String(result.headers[key]);
    }
    return {
      ok: true,
      status: result.status,
      httpOk: result.status >= 200 && result.status < 300,
      method,
      url: url.origin + url.pathname,
      redirected: visited.length > 1,
      contentType: headersOut['content-type'] || '',
      headers: headersOut,
      body: result.body,
      bytes: result.bytes,
      truncated: result.truncated,
      elapsedMs: Date.now() - startedAt,
    };
  }
  throw new LocalHttpError('STEWARD_LOCAL_HTTP_TOO_MANY_REDIRECTS', '重定向次数过多。');
}

function localHttpOutputSchema() {
  return {
    type: 'object',
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'integer' },
      httpOk: { type: 'boolean' },
      method: { type: 'string' },
      url: { type: 'string' },
      redirected: { type: 'boolean' },
      contentType: { type: 'string' },
      // DSH's enforced output-schema subset allows only a boolean here.
      // Header values are still validated as strings by localHttpRequest().
      headers: { type: 'object', additionalProperties: true },
      body: { type: 'string' },
      bytes: { type: 'integer' },
      truncated: { type: 'boolean' },
      elapsedMs: { type: 'integer' },
      errorCode: { type: 'string' },
      error: { type: 'string' },
      errorAction: { type: 'string' },
    },
  };
}

function createLocalHttpTool() {
  return {
    name: LOCAL_HTTP_TOOL_NAME,
    description:
      '只读访问本机回环地址（127.0.0.1 / localhost / ::1）上的 HTTP(S) API 与页面，例如 .NET HttpClient、PowerShell Invoke-RestMethod 或 curl 被守卫拦下后的本机接口排查。' +
      '直接发请求，不经过代理、不跟随出回环的重定向、不执行 JavaScript、不写文件，返回状态与文本响应体。' +
      '这不是下载工具：响应是二进制/附件时会拒绝；远程下载仍必须用 steward_download。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: { type: 'string', description: '必须是回环地址的 http:// 或 https:// URL，例如 http://127.0.0.1:2538/api/health。' },
        headers: { type: 'object', additionalProperties: true, description: '额外请求头（值为字符串）。禁止覆写 Host/Content-Length 等连接头；跨回环来源重定向时会剥离 Authorization/Cookie。' },
        timeoutMs: { type: 'integer', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: '总超时毫秒，默认 15000。' },
        maxBytes: { type: 'integer', minimum: MIN_MAX_BYTES, maximum: MAX_MAX_BYTES, description: '响应体最多读取字节数，默认 262144，超出会截断并标记 truncated。' },
      },
    },
    output: {
      schema: localHttpOutputSchema(),
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(input) {
      try {
        return await localHttpRequest(input);
      } catch (err) {
        const e = err instanceof LocalHttpError ? err : new LocalHttpError('STEWARD_LOCAL_HTTP_FAILED', `本机请求失败：${err && err.message ? err.message : String(err)}`);
        return {
          ok: false,
          errorCode: e.code,
          error: e.message,
          errorAction: e.code === 'STEWARD_LOCAL_HTTP_NOT_LOOPBACK'
            ? '只允许回环地址；远程下载请使用 steward_download。'
            : e.code === 'STEWARD_LOCAL_HTTP_NOT_TEXT'
              ? '该响应是文件、附件或二进制内容，不能按文本查询读取；需要获取文件时请把原始链接交给 steward_download。'
              : e.code === 'STEWARD_LOCAL_HTTP_REDIRECT_BLOCKED'
                ? '重定向离开回环地址或降级 HTTPS，已拒绝。'
                : '请确认本机服务已启动、端口正确、请求是只读文本查询。',
        };
      }
    },
  };
}

export {
  LOCAL_HTTP_TOOL_NAME,
  LocalHttpError,
  isLoopbackHostname,
  parseRequestUrl,
  localHttpRequest,
  createLocalHttpTool,
};
