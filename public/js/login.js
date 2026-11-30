import { api, $ } from './common.js';

const next = new URLSearchParams(location.search).get('next') || '/';
const safeNext = next.startsWith('/') && !next.startsWith('//') ? next : '/';

$('#login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#error');
  err.classList.add('hidden');
  const btn = $('#go');
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  try {
    await api('/api/auth/login', { method: 'POST', body: { email: $('#email').value, password: $('#password').value } });
    location.href = safeNext;
  } catch (ex) {
    err.textContent = ex.message;
    err.classList.remove('hidden');
    btn.disabled = false;
    btn.textContent = 'Sign in';
  }
});
