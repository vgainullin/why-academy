// Why Academy — accounts
//
// Sign-in is email + password, the same on every device and address; the
// Worker verifies it and issues an HttpOnly session cookie (worker/passwords.js).
// Accounts made earlier with a passkey sign in with it once at the old address
// and set a password. No third-party identity provider and no external script.
// On load we ask /api/me whether a session exists.

(function () {
  'use strict';

  let user = null; // { id, displayName }
  let isAllowlisted = false;
  let hasPassword = true; // false: an older passkey account that has not set one yet
  let authReadyCallbacks = [];
  let ready = false;

  window.WhyAuth = {
    init: init,
    signIn: signIn,
    signUp: signUp,
    signOut: signOut,
    getUser: () => user,
    isAuthenticated: () => !!user,
    isAllowlisted: () => isAllowlisted,
    onReady: cb => {
      if (ready) cb();
      else authReadyCallbacks.push(cb);
    }
  };

  // ── Init ──
  async function init() {
    const signinBtn = document.getElementById('signin-btn');
    if (!signinBtn) return;
    signinBtn.addEventListener('click', signIn);
    document.getElementById('signup-btn').addEventListener('click', signUp);
    document.getElementById('password-btn').addEventListener('click', accountPassword);
    document.getElementById('signout-btn').addEventListener('click', signOut);

    if (await restoreSession()) updateUI();

    ready = true;
    authReadyCallbacks.forEach(cb => cb());
    authReadyCallbacks = [];
    if (user) notifyAuthChange();
  }

  // Returns false when the API is unreachable (e.g. a plain static server).
  async function restoreSession() {
    let resp;
    try {
      resp = await fetch('/api/me', { credentials: 'same-origin' });
    } catch (e) {
      console.warn('Accounts unavailable:', e);
      return false;
    }
    if (resp.status === 404) {
      console.info('Accounts unavailable: no /api on this host');
      return false;
    }
    if (resp.ok) setUser(await resp.json());
    else if (resp.status !== 401) console.error('/api/me returned', resp.status);
    return true;
  }

  // ── Ceremonies ──

  //
  // Everything runs in one in-page dialog; failures are shown in it, never swallowed.
  // Safari only shows the passkey sheet when get() is called inside the user's tap,
  // so passkey options are fetched when the dialog opens.

  const PASSKEY_FAILED = 'The passkey prompt was cancelled, or this browser has no passkey to offer. Try again.';

  function openDialog(title, html) {
    const dlg = document.createElement('dialog');
    dlg.className = 'auth-dialog';
    dlg.innerHTML = '<h3>' + title + '</h3>' + html +
      '<p class="auth-status" role="status"></p>' +
      '<button type="button" data-close class="btn btn-secondary">Close</button>';
    document.body.appendChild(dlg);
    dlg.querySelector('[data-close]').addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => dlg.remove());
    dlg.showModal();
    return dlg;
  }

  function say(dlg, message, isError) {
    const status = dlg.querySelector('.auth-status');
    status.textContent = message;
    status.classList.toggle('error', !!isError);
  }

  // Runs fn (called synchronously, so it may open a passkey prompt) with the
  // dialog's buttons locked. Closes the dialog on success; resolves to success.
  async function attempt(dlg, fn) {
    const buttons = Array.from(dlg.querySelectorAll('button[data-act]'));
    const was = buttons.map(b => b.disabled);
    buttons.forEach(b => { b.disabled = true; });
    say(dlg, 'Working…');
    let ok = false;
    try {
      await fn();
      ok = true;
      dlg.close();
    } catch (e) {
      console.error(e);
      say(dlg, e && e.name === 'NotAllowedError' ? PASSKEY_FAILED : (e && (e.userMessage || e.message)) || 'Failed', true);
    }
    buttons.forEach((b, i) => { b.disabled = was[i]; });
    return ok;
  }

  // Wires the dialog's passkey button: options are loaded ahead of the tap, and
  // again after a failed try (a challenge works once).
  // shortcut: a dialog left open past the 5 minute challenge fails once, then works; refresh on a timer if that bites.
  function armPasskey(dlg, optionsUrl, onTap) {
    const btn = dlg.querySelector('[data-act="passkey"]');
    if (!window.PublicKeyCredential) {
      dlg.querySelectorAll('[data-passkey]').forEach(el => { el.hidden = true; });
      return;
    }
    let options = null;
    function load() {
      options = null;
      btn.disabled = true;
      postJson(optionsUrl, {}).then(o => { options = o; btn.disabled = false; }, e => say(dlg, e.userMessage || 'Failed', true));
    }
    btn.addEventListener('click', async () => {
      const current = options;
      if (!await attempt(dlg, () => onTap(current)) && dlg.isConnected) load();
    });
    load();
  }

  // Accounts made before passwords have a passkey that only works at this address.
  const OLD_HOST = location.hostname === 'why-academy.gainullin.workers.dev';
  const EMAIL = '<label>Email<input type="email" name="email" autocomplete="username" required></label>';

  function passwordField(label, name, autocomplete) {
    return '<label>' + label + '<input type="password" name="' + name + '" autocomplete="' + autocomplete + '" required' +
      (autocomplete === 'new-password' ? ' minlength="8"' : '') + '></label>';
  }

  // A real form, so Enter submits and password managers offer to fill and save.
  function passwordDialog(title, action, fields, submit, extra) {
    const dlg = openDialog(title, '<form>' + fields + '<button data-act="submit" class="btn btn-primary">' + action + '</button></form>' + (extra || ''));
    const form = dlg.querySelector('form');
    form.addEventListener('submit', e => {
      e.preventDefault();
      attempt(dlg, () => submit(Object.fromEntries(new FormData(form))));
    });
    return dlg;
  }

  function signUp() {
    passwordDialog('Create account', 'Create account', EMAIL + passwordField('Password (8 characters or more)', 'password', 'new-password'),
      async fields => signedIn(await postJson('/api/auth/register', fields)));
  }

  function signIn() {
    const dlg = passwordDialog('Sign in', 'Sign in', EMAIL + passwordField('Password', 'password', 'current-password'),
      async fields => signedIn(await postJson('/api/auth/login', fields)),
      OLD_HOST ? '<button type="button" data-act="passkey" data-passkey class="btn btn-secondary">Sign in with a passkey</button>' +
        '<p class="auth-hint" data-passkey>For an account made with a passkey. You then set an email and password, and use those everywhere.</p>' : '');
    if (!OLD_HOST) return;
    armPasskey(dlg, '/api/auth/login/options', async options => {
      const credential = await getCredential(options);
      signedIn(await postJson('/api/auth/login/verify', { credential: credential }));
      if (!hasPassword) accountPassword();
    });
  }

  // Set or change the signed-in account's email and password.
  function accountPassword() {
    const dlg = passwordDialog('Email and password', 'Save',
      EMAIL + (hasPassword ? passwordField('Current password', 'currentPassword', 'current-password') : '') +
        passwordField('New password (8 characters or more)', 'password', 'new-password'),
      async fields => {
        setUser(await postJson('/api/account/password', fields));
        updateUI();
        flash('password-btn', 'Saved');
      });
    dlg.querySelector('[name="email"]').value = user.email || '';
  }

  async function signOut() {
    if (!hasPassword && !window.confirm('This account has no email and password yet, so you could only get back in with its passkey. Set them first: ⋯ → Email and password.\n\nSign out anyway?')) return;
    try {
      const resp = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
      if (!resp.ok) console.error('Logout returned', resp.status);
    } catch (e) {
      console.error('Logout request failed:', e);
    }
    if (window.WhySync) WhySync.stop();
    setUser(null);
    updateUI();
    notifyAuthChange();
  }

  function signedIn(data) {
    setUser(data);
    updateUI();
    notifyAuthChange();
    if (window.WhySync) WhySync.start();
  }

  async function postJson(url, body) {
    const resp = await fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      const err = new Error(url + ' returned ' + resp.status + ': ' + (data.error || ''));
      err.userMessage = data.error || 'Failed';
      throw err;
    }
    return data;
  }

  // ── WebAuthn JSON <-> ArrayBuffer ──

  function b64urlToBuffer(s) {
    let b64 = s.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4) b64 += '=';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  }

  function bufferToB64url(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function descriptors(list) {
    return (list || []).map(d => Object.assign({}, d, { id: b64urlToBuffer(d.id) }));
  }

  async function getCredential(options) {
    const cred = await navigator.credentials.get({
      publicKey: Object.assign({}, options, {
        challenge: b64urlToBuffer(options.challenge),
        allowCredentials: descriptors(options.allowCredentials)
      })
    });
    return {
      id: cred.id,
      rawId: bufferToB64url(cred.rawId),
      type: cred.type,
      authenticatorAttachment: cred.authenticatorAttachment || undefined,
      clientExtensionResults: cred.getClientExtensionResults(),
      response: {
        clientDataJSON: bufferToB64url(cred.response.clientDataJSON),
        authenticatorData: bufferToB64url(cred.response.authenticatorData),
        signature: bufferToB64url(cred.response.signature),
        userHandle: cred.response.userHandle ? bufferToB64url(cred.response.userHandle) : undefined
      }
    };
  }

  // ── State / UI ──

  function setUser(data) {
    user = data ? data.user : null;
    isAllowlisted = !!(data && data.isAllowlisted);
    hasPassword = !data || data.hasPassword !== false;
  }

  function updateUI() {
    const signedOut = ['signin-btn', 'signup-btn'].map(id => document.getElementById(id)).filter(Boolean);
    const userInfo = document.getElementById('user-info');

    if (user) {
      signedOut.forEach(el => el.classList.add('hidden'));
      userInfo.classList.remove('hidden');
      const nameEl = document.getElementById('user-name');
      nameEl.textContent = user.displayName;
      nameEl.title = 'Account id: ' + user.id;
    } else {
      signedOut.forEach(el => el.classList.remove('hidden'));
      userInfo.classList.add('hidden');
    }
  }

  function flash(buttonId, message) {
    const btn = document.getElementById(buttonId);
    if (!btn) return;
    const original = btn.dataset.label || btn.textContent;
    btn.dataset.label = original;
    btn.textContent = message;
    setTimeout(() => { btn.textContent = original; }, 3000);
  }

  function notifyAuthChange() {
    document.dispatchEvent(new CustomEvent('whyauth:change', {
      detail: { user: user, isAllowlisted: isAllowlisted }
    }));
  }
})();
