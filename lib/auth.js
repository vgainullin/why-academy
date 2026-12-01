// Why Academy — accounts (passkeys)
//
// Accounts are passkeys: the browser's WebAuthn API creates and uses a key
// pair held by the device or password manager; the Worker verifies it and
// issues an HttpOnly session cookie (see worker/passkeys.js). No third-party
// identity provider and no external script, so pages stay bfcache-friendly.
// On load we ask /api/me whether a session exists.

(function () {
  'use strict';

  let user = null; // { id, displayName }
  let isAllowlisted = false;
  let hasPasskey = true; // false: signing out would lock the account out of this browser
  let authReadyCallbacks = [];
  let ready = false;

  window.WhyAuth = {
    init: init,
    signIn: signIn,
    signUp: signUp,
    addPasskey: addPasskey,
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
    document.getElementById('add-passkey-btn').addEventListener('click', addPasskey);
    document.getElementById('signout-btn').addEventListener('click', signOut);
    const codeNew = document.getElementById('code-new-btn');
    if (codeNew) codeNew.addEventListener('click', showSignInCode);

    // No PublicKeyCredential check: codes and passkey-less accounts work without WebAuthn.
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
  // Every ceremony runs in one in-page dialog, the same on every device. Safari
  // only shows the passkey sheet when create()/get() is called inside the user's
  // tap, and a window.prompt or a fetch between the tap and the call spends it.
  // So the options are fetched when the dialog opens and the button calls WebAuthn
  // directly. Failures are shown in the dialog, never swallowed.

  const PASSKEY_FAILED = 'The passkey prompt was cancelled, or this browser has no passkey to offer. Try again, or use the other way below.';

  function esc(s) {
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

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

  function signUp() {
    const dlg = openDialog('Create account',
      '<label>Name<input type="text" name="name" maxlength="64" autocomplete="nickname"></label>' +
      '<button type="button" data-act="passkey" data-passkey class="btn btn-primary">Create with a passkey</button>' +
      '<p class="auth-hint" data-passkey>Uses this device\'s fingerprint, face or PIN, a phone, or a security key.</p>' +
      '<button type="button" data-act="plain" class="btn btn-secondary">Create without a passkey</button>' +
      '<p class="auth-hint">You stay signed in on this browser. Later, add a passkey (⋯ → Add passkey) or sign in on other devices with a code (⋯ → Sign in another device).</p>');
    const name = () => dlg.querySelector('input').value.trim();
    armPasskey(dlg, '/api/auth/register/options', async options => {
      // The name is typed after the options were issued, so it is set here and sent again on verify.
      const n = name();
      if (n) options.user = Object.assign({}, options.user, { name: n, displayName: n });
      const credential = await createCredential(options);
      signedIn(await postJson('/api/auth/register/verify', { credential: credential, displayName: n }));
    });
    dlg.querySelector('[data-act="plain"]').addEventListener('click', () => attempt(dlg, async () => {
      signedIn(await postJson('/api/auth/register/nopasskey', { displayName: name() }));
    }));
  }

  function signIn() {
    const dlg = openDialog('Sign in',
      '<button type="button" data-act="passkey" data-passkey class="btn btn-primary">Sign in with a passkey</button>' +
      '<label>No passkey on this device? Type a code from a device where you are signed in (⋯ → Sign in another device)' +
      '<input type="text" name="code" maxlength="9" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false"></label>' +
      '<button type="button" data-act="code" class="btn btn-secondary">Sign in with a code</button>');
    armPasskey(dlg, '/api/auth/login/options', async options => {
      const credential = await getCredential(options);
      signedIn(await postJson('/api/auth/login/verify', { credential: credential }));
    });
    const input = dlg.querySelector('input');
    const codeBtn = dlg.querySelector('[data-act="code"]');
    codeBtn.addEventListener('click', () => attempt(dlg, async () => {
      signedIn(await postJson('/api/auth/code/redeem', { code: input.value }));
    }));
    input.addEventListener('keydown', e => { if (e.key === 'Enter') codeBtn.click(); });
  }

  // Register another passkey (this or another device) on the current account.
  function addPasskey() {
    const dlg = openDialog('Add a passkey',
      '<button type="button" data-act="passkey" class="btn btn-primary">Add a passkey</button>' +
      '<p class="auth-hint">Uses this device\'s fingerprint, face or PIN, a phone, or a security key.</p>');
    if (!window.PublicKeyCredential) return say(dlg, 'This browser does not support passkeys.', true);
    armPasskey(dlg, '/api/passkeys/options', async options => {
      const credential = await createCredential(options);
      await postJson('/api/passkeys/verify', { credential: credential });
      hasPasskey = true;
      flash('add-passkey-btn', 'Passkey added');
    });
  }

  // For a device with no passkey (a Linux PC, another address): a signed-in
  // device shows a one-time code, the other device types it.
  async function showSignInCode() {
    try {
      const { code } = await postJson('/api/auth/code', {});
      openDialog('Sign-in code',
        '<p class="auth-code">' + esc(code.slice(0, 4) + '-' + code.slice(4)) + '</p>' +
        '<p class="auth-hint">On the other device, tap Sign in and type it. Works once, for 5 minutes.</p>');
    } catch (e) {
      console.error(e);
      flash('code-new-btn', e.userMessage || 'Failed');
    }
  }

  async function signOut() {
    if (!hasPasskey && !window.confirm('This account has no passkey. After signing out you can only get back in with a code from another signed-in device.\n\nSign out anyway?')) return;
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

  async function createCredential(options) {
    const cred = await navigator.credentials.create({
      publicKey: Object.assign({}, options, {
        challenge: b64urlToBuffer(options.challenge),
        user: Object.assign({}, options.user, { id: b64urlToBuffer(options.user.id) }),
        excludeCredentials: descriptors(options.excludeCredentials)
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
        attestationObject: bufferToB64url(cred.response.attestationObject),
        transports: cred.response.getTransports ? cred.response.getTransports() : []
      }
    };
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
    hasPasskey = !data || data.hasPasskey !== false;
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
