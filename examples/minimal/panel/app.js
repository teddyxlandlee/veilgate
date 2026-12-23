/**
 * Minimal auth-panel client for the example password adapter.
 *
 * The panel is self-hosted at /_auth/. It uses textContent, no HTML injection,
 * no web storage, and never redirects automatically after login.
 */

const form = document.getElementById('login-form');
const passwordInput = document.getElementById('password');
const loginButton = document.getElementById('login-button');
const logoutButton = document.getElementById('logout-button');
const message = document.getElementById('message');
const success = document.getElementById('success');
const continueLink = document.getElementById('continue-link');

function setMessage(text) {
  if (!message) return;
  message.textContent = text;
  message.hidden = text.length === 0;
}

function setBusy(busy) {
  if (passwordInput) passwordInput.disabled = busy;
  if (loginButton) loginButton.disabled = busy;
  if (logoutButton) logoutButton.disabled = busy;
}

function safeNext(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return '/';
  try {
    const target = new URL(raw, location.origin);
    if (target.origin !== location.origin) return '/';
    if (target.username || target.password) return '/';
    if (target.pathname.split('/').filter(Boolean)[0] === '_auth') return '/';
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return '/';
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

if (form && passwordInput && loginButton) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    setMessage('');
    if (success) success.hidden = true;
    setBusy(true);
    try {
      const response = await fetch('/_auth/verify', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          password: passwordInput.value,
          next: safeNext(new URL(location.href).searchParams.get('next'))
        })
      });
      const data = await readJson(response);
      if (!response.ok) {
        const detail =
          data && typeof data.message === 'string'
            ? data.message
            : `HTTP ${response.status}`;
        setMessage(`登录失败：${detail}`);
        return;
      }
      const target = safeNext(data && data.next);
      if (continueLink) continueLink.href = target;
      if (success) success.hidden = false;
      passwordInput.value = '';
      setMessage('登录成功。');
    } catch (error) {
      setMessage(`登录失败：${error instanceof Error ? error.message : '网络错误'}`);
    } finally {
      setBusy(false);
    }
  });
}

if (logoutButton) {
  logoutButton.addEventListener('click', async () => {
    setMessage('');
    setBusy(true);
    try {
      const response = await fetch('/_auth/logout', {
        method: 'POST',
        credentials: 'same-origin'
      });
      if (!response.ok) {
        setMessage(`注销失败：HTTP ${response.status}`);
        return;
      }
      if (success) success.hidden = true;
      setMessage('已注销当前会话。');
    } catch (error) {
      setMessage(`注销失败：${error instanceof Error ? error.message : '网络错误'}`);
    } finally {
      setBusy(false);
    }
  });
}
