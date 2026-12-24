/**
 * Veilgate auth panel.
 *
 * Security invariants:
 *   - private keys are non-extractable CryptoKeys in IndexedDB, never
 *     web storage, and never sent anywhere;
 *   - no inline handlers, no element HTML injection, no dynamic code execution;
 *   - login is only triggered by a user click, and success never redirects
 *     automatically;
 *   - the URL `next` parameter is validated against the configured main origin.
 */

const CONFIG = globalThis.__VEILGATE_CONFIG__;
if (!CONFIG || typeof CONFIG !== 'object') {
  throw new Error('Veilgate panel configuration is missing');
}

const DB_NAME = 'veilgate-auth';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const IDB_PRIVATE_KEY = 'privateKey';
const IDB_CERTIFICATE = 'certificate';
const IDB_PUBLIC_KEY = 'publicKey';
const KEY_PROBE = 'veilgate-auth-key-probe';
const NEXT_MAX_LENGTH = 2048;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const state = {
  privateKey: null,
  certificate: null,
  certificatePayload: null,
  publicKey: null,
  publicKeySource: 'none',
  keyMatchesCertificate: null,
  nextTarget: CONFIG.mainRoot,
  busy: false,
  supported: true,
  dbAvailable: true
};

function $(id) { return document.getElementById(id); }
function setText(id, value) { const el = $(id); if (el) el.textContent = value; }
function setNotice(id, value) {
  const el = $(id);
  if (!el) return;
  el.textContent = value;
  el.hidden = value.length === 0;
}
function describeError(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  if (typeof error.message === 'string' && error.message) return error.message;
  return String(error);
}
function setBusy(busy, message) {
  state.busy = busy;
  const main = $('main');
  if (main) main.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (busy && message) setNotice('status-message', message);
  updateDisabledState();
}
function bytesToBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x2000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function base64ToBytes(text, label) {
  const cleaned = String(text ?? '').replace(/[\t\n\r ]+/g, '').replace(/=+$/, '');
  if (!cleaned) throw new Error(label + '为空');
  if (!/^[A-Za-z0-9+/_-]+$/.test(cleaned)) throw new Error(label + '包含非法字符');
  const standard = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(standard + '='.repeat((4 - (standard.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

let dbPromise = null;
function getDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') { reject(new Error('IndexedDB 不可用')); return; }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 打开失败'));
  }).catch((error) => { dbPromise = null; throw error; });
  return dbPromise;
}
async function kvGet(key) {
  const db = await getDatabase();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const request = tx.objectStore(STORE_NAME).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB 读取失败'));
  });
}
async function kvSet(key, value) {
  const db = await getDatabase();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 写入失败'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 写入中止'));
  });
}
async function kvDelete(keys) {
  const db = await getDatabase();
  return await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    for (const key of keys) store.delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 删除失败'));
  });
}

async function importPrivateKeyPem(text) {
  const raw = String(text ?? '').trim();
  if (!raw) throw new Error('私钥内容为空');
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(raw);
  let der;
  if (match) {
    if (match[1].trim() !== 'PRIVATE KEY') {
      throw new Error('只接受未加密的 Ed25519 PKCS#8 私钥（-----BEGIN PRIVATE KEY-----）');
    }
    der = base64ToBytes(match[2], '私钥 PEM');
  } else {
    der = base64ToBytes(raw, '私钥 base64');
  }
  try {
    return await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
  } catch (error) {
    throw new Error('无法导入私钥：' + describeError(error));
  } finally {
    der.fill(0);
  }
}

async function generateEd25519KeyPair() {
  try {
    const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign', 'verify']);
    const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
    return { privateKey: pair.privateKey, publicKeyRaw };
  } catch {
    // Some browsers apply extractable:false to both halves. Re-import the
    // private half as non-extractable before storing it.
  }
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicKeyRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  try {
    const privateKey = await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'Ed25519' }, false, ['sign']);
    return { privateKey, publicKeyRaw };
  } finally {
    pkcs8.fill(0);
  }
}

async function probeKeyMatchesCertificate(privateKey, pub) {
  try {
    const raw = base64ToBytes(pub, '证书公钥');
    if (raw.length !== 32) return null;
    const publicKey = await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']);
    const probe = textEncoder.encode(KEY_PROBE);
    const signature = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, probe);
    return await crypto.subtle.verify({ name: 'Ed25519' }, publicKey, signature, probe);
  } catch {
    return null;
  }
}

function parseCertificate(text) {
  const raw = String(text ?? '').trim().replace(/^["'`]+/, '').replace(/["'`]+$/, '');
  if (!raw) throw new Error('证书内容为空');
  const parts = raw.split('.');
  if (parts.length !== 3 || parts.some((part) => part.length === 0)) {
    throw new Error('不是合法的 Veilgate 证书（应为三段 base64url）');
  }
  let header;
  let payload;
  try {
    header = JSON.parse(textDecoder.decode(base64ToBytes(parts[0], '证书头部')));
    payload = JSON.parse(textDecoder.decode(base64ToBytes(parts[1], '证书载荷')));
  } catch (error) {
    throw new Error('证书解析失败：' + describeError(error));
  }
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object') {
    throw new Error('证书头或载荷不是 JSON 对象');
  }
  if (header.alg !== 'EdDSA' || header.typ !== 'VEILGATE-CERT') {
    throw new Error('证书算法或类型不符合 VEILGATE-CERT');
  }
  for (const field of ['sub', 'jti', 'pub']) {
    if (typeof payload[field] !== 'string' || payload[field].length === 0) {
      throw new Error('证书缺少 ' + field);
    }
  }
  if (!Number.isInteger(payload.iat) || !Number.isInteger(payload.exp)) {
    throw new Error('证书时间字段不是整数秒');
  }
  return { raw, header, payload };
}

function normalizeNext(raw) {
  if (typeof raw !== 'string') return CONFIG.mainRoot;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > NEXT_MAX_LENGTH) return CONFIG.mainRoot;
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return CONFIG.mainRoot;
  let parsed;
  try {
    parsed = new URL(trimmed, CONFIG.mainOrigin + '/');
  } catch {
    return CONFIG.mainRoot;
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== CONFIG.mainOrigin) return CONFIG.mainRoot;
  if (parsed.username || parsed.password) return CONFIG.mainRoot;
  const first = parsed.pathname.split('/').filter(Boolean)[0] ?? '';
  if (first === '_auth') return CONFIG.mainRoot;
  return parsed.toString();
}

function formatTime(seconds) {
  if (!Number.isInteger(seconds)) return '—';
  try { return new Date(seconds * 1000).toLocaleString('zh-CN'); } catch { return '—'; }
}
function updateDisabledState() {
  const supported = state.supported && !state.busy;
  const canLogin = supported && Boolean(state.privateKey) && Boolean(state.certificate);
  const disable = (id, value) => { const el = $(id); if (el) el.disabled = value; };
  disable('btn-import-key', !supported);
  disable('btn-generate', !supported);
  disable('btn-clear-key', state.busy);
  disable('btn-import-cert', !supported);
  disable('btn-clear-cert', state.busy);
  disable('btn-login', !canLogin);
  disable('btn-logout', state.busy);
  disable('btn-copy-public-key', state.busy || !state.publicKey);
  let hint = '';
  if (!state.supported) hint = '当前浏览器环境不支持 WebCrypto/IndexedDB，无法登录。';
  else if (!state.privateKey) hint = '请先导入私钥或生成新密钥对。';
  else if (!state.certificate) hint = '请导入管理员签发的证书。';
  else hint = '登录会使用本地私钥对 timestamp|' + CONFIG.authHost + ' 签名，并同源 POST 到 /_auth/verify。';
  setText('login-hint', hint);
}
function updateIdentity() {
  const payload = state.certificatePayload;
  setText('key-state', state.privateKey ? '已导入（不可导出的 CryptoKey，保存在 IndexedDB）' : '尚未导入');
  if (payload) {
    setText('identity-sub', payload.sub);
    setText('identity-jti', payload.jti);
    setText('identity-exp', formatTime(payload.exp));
  } else {
    setText('identity-sub', state.certificate ? '（无法解析）' : '—');
    setText('identity-jti', '—');
    setText('identity-exp', '—');
  }
  if (state.keyMatchesCertificate === true) setText('identity-match', '本地匹配检查通过');
  else if (state.keyMatchesCertificate === false) setText('identity-match', '不一致：证书不属于当前私钥');
  else setText('identity-match', '—');
  updateDisabledState();
}
function updatePublicKey() {
  setText('public-key-output', state.publicKey ?? '—');
}

async function handleImportKey() {
  setNotice('error-message', '');
  setNotice('status-message', '');
  const text = $('private-key-input')?.value ?? '';
  if (!text.trim()) { setNotice('error-message', '请先粘贴私钥。'); return; }
  setBusy(true, '正在导入私钥…');
  try {
    const key = await importPrivateKeyPem(text);
    await kvSet(IDB_PRIVATE_KEY, key).catch((error) => {
      throw new Error('无法把私钥写入 IndexedDB：' + describeError(error));
    });
    state.privateKey = key;
    $('private-key-input').value = '';
    if (state.certificatePayload?.pub) {
      state.keyMatchesCertificate = await probeKeyMatchesCertificate(key, state.certificatePayload.pub);
    }
    setNotice('status-message', '私钥已导入并存放在 IndexedDB 中。');
  } catch (error) {
    setNotice('error-message', describeError(error));
  } finally {
    setBusy(false);
    updateIdentity();
  }
}

async function handleGenerate() {
  setNotice('error-message', '');
  setNotice('status-message', '');
  setBusy(true, '正在生成 Ed25519 密钥对…');
  try {
    const { privateKey, publicKeyRaw } = await generateEd25519KeyPair();
    await kvSet(IDB_PRIVATE_KEY, privateKey).catch((error) => {
      throw new Error('无法把私钥写入 IndexedDB：' + describeError(error));
    });
    state.privateKey = privateKey;
    state.publicKey = bytesToBase64Url(publicKeyRaw);
    state.publicKeySource = 'generated';
    await kvSet(IDB_PUBLIC_KEY, state.publicKey).catch(() => {});
    if (state.certificatePayload?.pub) {
      state.keyMatchesCertificate = await probeKeyMatchesCertificate(privateKey, state.certificatePayload.pub);
    }
    setNotice('status-message', '已生成新的 Ed25519 密钥对。请把公钥发给管理员签发证书。');
  } catch (error) {
    setNotice('error-message', '生成失败：' + describeError(error));
  } finally {
    setBusy(false);
    updateIdentity();
    updatePublicKey();
  }
}

async function handleImportCertificate() {
  setNotice('error-message', '');
  setNotice('status-message', '');
  const text = $('certificate-input')?.value ?? '';
  if (!text.trim()) { setNotice('error-message', '请先粘贴证书。'); return; }
  setBusy(true, '正在导入证书…');
  try {
    const parsed = parseCertificate(text);
    await kvSet(IDB_CERTIFICATE, parsed.raw).catch((error) => {
      throw new Error('无法写入 IndexedDB：' + describeError(error));
    });
    state.certificate = parsed.raw;
    state.certificatePayload = parsed.payload;
    if (!state.publicKey) {
      state.publicKey = parsed.payload.pub;
      state.publicKeySource = 'certificate';
      await kvSet(IDB_PUBLIC_KEY, state.publicKey).catch(() => {});
    }
    if (state.privateKey) {
      state.keyMatchesCertificate = await probeKeyMatchesCertificate(state.privateKey, parsed.payload.pub);
    }
    $('certificate-input').value = '';
    setNotice('status-message', '证书已导入（仅本地解析，尚未向服务端验证）。');
  } catch (error) {
    setNotice('error-message', describeError(error));
  } finally {
    setBusy(false);
    updateIdentity();
    updatePublicKey();
  }
}

async function handleLogin() {
  setNotice('error-message', '');
  setNotice('status-message', '');
  if (!state.privateKey || !state.certificate) return;
  setBusy(true, '正在本地签名并提交到 /_auth/verify…');
  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const host = CONFIG.authHost;
    const message = timestamp + '|' + host;
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: 'Ed25519' }, state.privateKey, textEncoder.encode(message))
    );
    const response = await fetch('/_auth/verify', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        certificate: state.certificate,
        timestamp,
        host,
        signature: bytesToBase64Url(signature),
        next: state.nextTarget
      })
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!response.ok) {
      const reason = data && typeof data.error === 'string' ? data.error : '';
      const messageText = data && typeof data.message === 'string' ? data.message : '';
      throw new Error('认证失败（HTTP ' + response.status + '）' + (reason ? '：' + reason : '') + (messageText ? ' ' + messageText : ''));
    }
    if (data && typeof data.next === 'string') {
      state.nextTarget = normalizeNext(data.next);
      const back = $('back-to-site');
      if (back) back.href = state.nextTarget;
    }
    if (CONFIG.sessionHandoff === 'main-callback' && data && typeof data.loginCode === 'string') {
      const link = $('handoff-link');
      const box = $('handoff-box');
      if (link) link.href = CONFIG.mainOrigin + '/_auth/complete?code=' + encodeURIComponent(data.loginCode);
      if (box) box.hidden = false;
      setNotice('status-message', '登录凭证已验证。请点击“完成主站登录”链接设置主站会话（不会自动跳转）。');
    } else {
      setNotice('status-message', '登录成功。请点击“返回主站”继续（不会自动跳转）。');
    }
  } catch (error) {
    setNotice('error-message', describeError(error));
  } finally {
    setBusy(false);
    updateDisabledState();
  }
}

async function handleLogout() {
  setNotice('error-message', '');
  setNotice('status-message', '');
  setBusy(true, '正在注销认证服务…');
  try {
    const response = await fetch('/_auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers: { accept: 'application/json' }
    });
    if (!response.ok) throw new Error('注销失败（HTTP ' + response.status + '）');
    let data = null;
    try { data = await response.json(); } catch { data = null; }
    if (data && data.logout && typeof data.logout.url === 'string') {
      setNotice('status-message', '认证服务已注销。主站会话 Cookie 需要由主站会话桥清除：请到主站执行注销。');
    } else {
      setNotice('status-message', '已注销认证会话。');
    }
  } catch (error) {
    setNotice('error-message', describeError(error));
  } finally {
    setBusy(false);
  }
}

async function handleCopyPublicKey() {
  if (!state.publicKey) return;
  try {
    await navigator.clipboard.writeText(state.publicKey);
    setNotice('status-message', '公钥已复制到剪贴板。');
  } catch {
    setNotice('error-message', '无法访问剪贴板，请手动复制公钥。');
  }
}

async function init() {
  setText('auth-host-label', CONFIG.authOrigin);
  const unsupported = [];
  if (!window.isSecureContext) unsupported.push('当前页面不在安全上下文中。');
  if (!crypto?.subtle) unsupported.push('浏览器没有 WebCrypto。');
  if (typeof indexedDB === 'undefined') unsupported.push('浏览器没有 IndexedDB。');
  if (unsupported.length > 0) {
    state.supported = false;
    state.dbAvailable = false;
    setNotice('support-message', unsupported.join(' '));
  }
  const url = new URL(location.href);
  state.nextTarget = normalizeNext(url.searchParams.get('next'));
  const back = $('back-to-site');
  if (back) back.href = state.nextTarget;
  if (state.supported) {
    try {
      const [storedKey, storedCertificate, storedPublic] = await Promise.all([
        kvGet(IDB_PRIVATE_KEY),
        kvGet(IDB_CERTIFICATE),
        kvGet(IDB_PUBLIC_KEY)
      ]);
      if (storedKey && storedKey.type === 'private' && storedKey.algorithm?.name === 'Ed25519') {
        state.privateKey = storedKey;
      }
      if (typeof storedPublic === 'string' && storedPublic) {
        state.publicKey = storedPublic;
        state.publicKeySource = 'stored';
      }
      if (typeof storedCertificate === 'string' && storedCertificate) {
        state.certificate = storedCertificate;
        try {
          state.certificatePayload = parseCertificate(storedCertificate).payload;
        } catch {
          state.certificatePayload = null;
        }
      }
      if (state.privateKey && state.certificatePayload?.pub) {
        state.keyMatchesCertificate = await probeKeyMatchesCertificate(state.privateKey, state.certificatePayload.pub);
      }
    } catch {
      state.dbAvailable = false;
    }
  }
  $('btn-import-key')?.addEventListener('click', handleImportKey);
  $('btn-generate')?.addEventListener('click', handleGenerate);
  $('btn-clear-key')?.addEventListener('click', () => { const el = $('private-key-input'); if (el) el.value = ''; });
  $('btn-import-cert')?.addEventListener('click', handleImportCertificate);
  $('btn-clear-cert')?.addEventListener('click', () => { const el = $('certificate-input'); if (el) el.value = ''; });
  $('btn-login')?.addEventListener('click', handleLogin);
  $('btn-logout')?.addEventListener('click', handleLogout);
  $('btn-copy-public-key')?.addEventListener('click', handleCopyPublicKey);
  updateIdentity();
  updatePublicKey();
}

init().catch((error) => {
  setNotice('support-message', '面板初始化失败：' + describeError(error));
});
