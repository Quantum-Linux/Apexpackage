/**
 * APEX PACKAGE dashboard client.
 * Every control talks to the real backend: no static demo buttons.
 */
const TOKEN_KEY = 'apex-package-token';

const state = {
  token: localStorage.getItem(TOKEN_KEY) ?? '',
  user: null,
  projectId: null,
  buildId: null,
  packageId: null,
  pollTimer: null,
  lastLogCount: 0,
  capabilities: null,
  busy: false,
};

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

async function api(path, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const isForm = options.body instanceof FormData;
  if (options.body && !isForm && typeof options.body !== 'string') {
    headers['content-type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, { ...options, headers });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    const error = new Error(body?.error?.message ?? `Request failed (${response.status})`);
    error.code = body?.error?.code ?? 'REQUEST_FAILED';
    error.status = response.status;
    error.details = body?.error;
    throw error;
  }
  return body;
}

/* ------------------------------------------------------------------ */
/* UI helpers                                                          */
/* ------------------------------------------------------------------ */

function toast(message, kind = '') {
  const root = $('toast-root');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), 5200);
}

function setBadge(el, text, kind = 'idle') {
  el.textContent = text;
  el.className = `badge badge-${kind}`;
}

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes)) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

function facts(el, rows) {
  el.innerHTML = '';
  for (const [key, value] of rows) {
    if (value === undefined || value === null || value === '') continue;
    const dt = document.createElement('dt');
    dt.textContent = key;
    const dd = document.createElement('dd');
    dd.textContent = String(value);
    el.append(dt, dd);
  }
}

function copy(text, label = 'Copied') {
  navigator.clipboard?.writeText(text).then(
    () => toast(label, 'ok'),
    () => toast('Clipboard unavailable', 'error')
  );
}

// Authenticated downloads: fetch with the bearer token, then save the blob.
async function saveFromApi(event, href, filename) {
  event.preventDefault();
  try {
    const response = await fetch(href, { headers: { authorization: `Bearer ${state.token}` } });
    if (!response.ok) throw new Error(`Download failed (${response.status})`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Auth                                                                */
/* ------------------------------------------------------------------ */

async function authenticate(mode) {
  const email = /** @type {HTMLInputElement} */ ($('auth-email')).value.trim();
  const password = /** @type {HTMLInputElement} */ ($('auth-password')).value;
  const button = /** @type {HTMLButtonElement} */ (mode === 'register' ? $('register-btn') : $('login-btn'));
  button.disabled = true;
  try {
    const result = await api(`/api/auth/${mode}`, { method: 'POST', body: { email, password } });
    state.token = result.token;
    localStorage.setItem(TOKEN_KEY, result.token);
    state.user = result.user;
    toast(mode === 'register' ? 'Account created' : `Signed in as ${result.user.email}`, 'ok');
    await enterApp();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function enterApp() {
  $('auth-view').hidden = true;
  $('app-view').hidden = false;
  $('signout-btn').hidden = false;
  $('user-chip').textContent = state.user?.email ?? 'signed in';
  $('user-chip').className = 'chip chip-ok';
  await Promise.all([loadCapabilities(), loadHistory(), loadVersions()]);
}

function signOut() {
  state.token = '';
  state.user = null;
  localStorage.removeItem(TOKEN_KEY);
  stopPolling();
  $('app-view').hidden = true;
  $('auth-view').hidden = false;
  $('signout-btn').hidden = true;
  $('user-chip').textContent = 'signed out';
  $('user-chip').className = 'chip chip-muted';
}

/* ------------------------------------------------------------------ */
/* System                                                              */
/* ------------------------------------------------------------------ */

async function loadCapabilities() {
  try {
    const caps = await api('/api/system/capabilities');
    state.capabilities = caps;
    const chip = $('cloud-chip');
    const cloud = caps.cloud;
    if (cloud.health) {
      chip.textContent = `APEX CLOUD · ${cloud.storageMode}`;
      chip.className = `chip ${cloud.storageMode === 'none' ? 'chip-warn' : 'chip-ok'}`;
      chip.title = [
        `base: ${cloud.baseUrl}`,
        `package API: ${cloud.packageApiState}`,
        `R2 storage: ${cloud.r2 ? 'yes' : 'no'}`,
        `authenticated: ${cloud.authenticated ? 'yes' : 'no'}`,
        ...cloud.notes,
      ].join('\n');
    } else {
      chip.textContent = 'APEX CLOUD unreachable';
      chip.className = 'chip chip-error';
      chip.title = cloud.notes.join('\n');
    }
    $('limit-upload').textContent = caps.limits.upload;

    const mcp = caps.mcp;
    if (mcp) {
      setBadge($('mcp-badge'), mcp.secretConfigured ? 'secret set' : 'secret not set', mcp.secretConfigured ? 'ok' : 'warn');
      const endpoint = `${location.origin}/mcp`;
      $('mcp-endpoint').textContent = endpoint;
      facts($('mcp-facts'), [
        ['endpoint', endpoint],
        ['transport', mcp.transport],
        ['auth', 'Authorization: Bearer <API secret or API key> · X-API-Key: <key>'],
        ['API secret', mcp.secretConfigured ? 'configured on the server (APEX_API_SECRET)' : 'not configured — set it in apex-menu → API settings, then restart the server'],
        ['stdio bridge', 'node bin/apex-mcp.js (for AI clients that use stdio)'],
      ]);
      const toolsList = $('mcp-tools');
      toolsList.innerHTML = '';
      for (const name of mcp.tools ?? []) {
        const li = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = name;
        const hint = document.createElement('span');
        hint.textContent = 'MCP tool';
        li.append(label, hint);
        toolsList.appendChild(li);
      }
      $('mcp-tools-count').textContent = `(${(mcp.tools ?? []).length})`;
    }

    const info = $('system-info');
    info.innerHTML = '';
    const add = (label, value) => {
      const row = document.createElement('div');
      row.className = 'kv';
      row.innerHTML = `<strong>${label}:</strong> <span></span>`;
      row.querySelector('span').textContent = value;
      info.appendChild(row);
    };
    add('APEX CLOUD', `${cloud.baseUrl} · package API ${cloud.packageApiState} · storage ${cloud.storageMode}`);
    add('Compilers', caps.compilers.map((c) => `${c.id}${c.available ? '' : ' (unavailable)'}`).join(', '));
    add('Limits', Object.entries(caps.limits).map(([k, v]) => `${k}=${v}`).join(' · '));
    add('Formats', `modules ${caps.formats.modules.join(' ')} · resources ${caps.formats.resources.join(' ')} · package ${caps.formats.packages.join(' ')}`);
    add('Signing', `${caps.signing.algorithm} · key ${caps.signing.keyId}`);
    add('Auth mode', caps.auth.mode);
    for (const note of cloud.notes) add('Cloud note', note);
    $('footer-version').textContent = `v${caps.version} · runtime ${caps.runtimeVersion}`;
  } catch (err) {
    toast(`Capabilities: ${err.message}`, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Upload + build                                                      */
/* ------------------------------------------------------------------ */

async function uploadProject(event) {
  event.preventDefault();
  const fileInput = /** @type {HTMLInputElement} */ ($('file-input'));
  const file = fileInput.files?.[0];
  if (!file) {
    toast('Choose a project ZIP first', 'error');
    return;
  }
  if (state.busy) return;
  state.busy = true;
  const button = /** @type {HTMLButtonElement} */ ($('upload-btn'));
  button.disabled = true;
  button.textContent = 'Uploading…';
  try {
    const form = new FormData();
    form.append('file', file, file.name);
    const name = /** @type {HTMLInputElement} */ ($('project-name')).value.trim();
    const appId = /** @type {HTMLInputElement} */ ($('app-id')).value.trim();
    if (name) form.append('projectName', name);
    if (appId) form.append('appId', appId);
    form.append('autoBuild', /** @type {HTMLInputElement} */ ($('auto-build')).checked ? 'true' : 'false');

    const result = await api('/api/uploads', { method: 'POST', body: form });
    state.projectId = result.project.id;
    toast(`Uploaded ${fmtBytes(result.upload.bytes)} · ${result.upload.cloudSync?.ok ? 'mirrored to APEX CLOUD' : 'stored locally'}`, 'ok');
    if (result.build) {
      state.buildId = result.build.id;
      state.lastLogCount = 0;
      startPolling(result.build.id);
    } else {
      await loadHistory();
    }
    await loadHistory();
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    state.busy = false;
    button.disabled = false;
    button.textContent = 'Upload & build';
  }
}

function startPolling(buildId) {
  stopPolling();
  $('build-empty').hidden = true;
  $('build-detail').hidden = false;
  $('build-log').textContent = '';
  $('build-error').hidden = true;
  setBadge($('build-status'), 'queued', 'running');
  $('build-progress').style.width = '4%';
  const tick = async () => {
    try {
      const result = await api(`/api/builds/${buildId}`);
      renderBuild(result.build);
      if (['completed', 'failed', 'cancelled'].includes(result.build.status)) {
        stopPolling();
        await Promise.all([loadHistory(), loadVersions()]);
        if (result.build.status === 'completed' && result.build.packageId) {
          await loadPackage(result.build.packageId);
        }
      }
    } catch (err) {
      stopPolling();
      toast(`Build poll failed: ${err.message}`, 'error');
    }
  };
  tick();
  state.pollTimer = setInterval(tick, 1200);
}

function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

const PROGRESS = { queued: 4, analyzing: 16, compiling: 38, transforming: 54, packaging: 70, signing: 82, uploading: 90, deploying: 96, completed: 100, failed: 100, cancelled: 100 };

function renderBuild(build) {
  state.buildId = build.id;
  const status = build.status;
  setBadge($('build-status'), status, status === 'completed' ? 'ok' : status === 'failed' ? 'error' : status === 'cancelled' ? 'warn' : 'running');
  $('build-progress').style.width = `${PROGRESS[status] ?? 30}%`;

  facts($('build-facts'), [
    ['build', build.id],
    ['language', build.language ?? build.detection?.language ?? 'detecting…'],
    ['compiler', build.compiler ?? '—'],
    ['created', fmtTime(build.createdAt)],
    ['completed', build.completedAt ? fmtTime(build.completedAt) : '—'],
    ['files', build.stats ? `${build.stats.files} production / ${build.stats.excluded} excluded` : '—'],
    ['package', build.packageId ?? '—'],
  ]);

  const log = $('build-log');
  const logs = build.logs ?? [];
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.innerHTML = '';
  for (const entry of logs) {
    const span = document.createElement('span');
    span.className = `l-${entry.level}`;
    span.textContent = `${entry.t.slice(11, 19)}  ${entry.message}\n`;
    log.appendChild(span);
  }
  if (atBottom) log.scrollTop = log.scrollHeight;

  if (build.error) {
    const box = $('build-error');
    box.hidden = false;
    box.className = 'alert alert-error';
    box.innerHTML = '';
    const title = document.createElement('strong');
    title.textContent = `${build.error.code}: `;
    const msg = document.createElement('span');
    msg.textContent = build.error.message;
    box.append(title, msg);
    if (build.error.hint) {
      const hint = document.createElement('div');
      hint.className = 'muted small';
      hint.textContent = build.error.hint;
      box.appendChild(hint);
    }
  } else {
    $('build-error').hidden = true;
  }

  $('cancel-build').hidden = ['completed', 'failed', 'cancelled'].includes(status);
  $('rebuild-btn').hidden = !['completed', 'failed', 'cancelled'].includes(status);
}

/* ------------------------------------------------------------------ */
/* Package                                                             */
/* ------------------------------------------------------------------ */

async function loadPackage(packageId) {
  try {
    const result = await api(`/api/packages/${packageId}`);
    const pkg = result.package;
    state.packageId = pkg.packageId;
    $('package-empty').hidden = true;
    $('package-detail').hidden = false;
    setBadge($('package-badge'), 'built', 'ok');

    facts($('package-facts'), [
      ['package id', pkg.packageId],
      ['app', `${pkg.appName} (${pkg.appId})`],
      ['version', pkg.version],
      ['runtime', pkg.runtimeVersion],
      ['entry', pkg.entry],
      ['size', fmtBytes(pkg.bytes)],
      ['entries', pkg.entries?.length ?? 0],
      ['digest', pkg.digest],
      ['signed', pkg.signed ? `ed25519 · ${pkg.keyId}` : 'unsigned'],
      ['source bundle', pkg.sourceBundleUrl ? 'available' : 'unavailable'],
      ['cloud', pkg.cloud?.provider ? `${pkg.cloud.provider}${pkg.cloud.url ? ' · stored' : ''}` : 'local only'],
      ['access', pkg.access],
      ['created', fmtTime(pkg.createdAt)],
    ]);

    const download = /** @type {HTMLAnchorElement} */ ($('download-link'));
    download.hidden = false;
    download.href = `/api/packages/${pkg.packageId}/download`;
    download.onclick = (event) => saveFromApi(event, download.href, `${pkg.appId}-${pkg.version}.apx`);

    const bundleLink = /** @type {HTMLAnchorElement} */ ($('download-bundle-link'));
    bundleLink.hidden = false;
    bundleLink.href = `/api/packages/${pkg.packageId}/source-bundle`;
    bundleLink.onclick = (event) => saveFromApi(event, bundleLink.href, `${pkg.appId}-${pkg.version}.source-bundle.json`);

    $('deploy-btn').hidden = false;
    const list = $('entries-list');
    list.innerHTML = '';
    for (const entry of pkg.entries ?? []) {
      const li = document.createElement('li');
      const name = document.createElement('span');
      name.textContent = entry.path;
      const size = document.createElement('span');
      size.textContent = `${entry.kind} · ${fmtBytes(entry.size)}`;
      li.append(name, size);
      list.appendChild(li);
    }
    $('entries-count').textContent = `(${pkg.entries?.length ?? 0})`;

    const deployment = (pkg.deployments ?? [])[0];
    if (deployment) renderDeployment(deployment);
  } catch (err) {
    toast(`Package: ${err.message}`, 'error');
  }
}

function renderDeployment(deployment) {
  const box = $('deployment-box');
  box.hidden = false;
  const url = deployment.entryUrl ?? deployment.localRuntimeUrl ?? deployment.url;
  $('deployment-url').textContent = url;
  const notes = [
    `provider: ${deployment.provider} · access: ${deployment.access} · status: ${deployment.status}`,
    deployment.runtimeToken ? 'private package: the runtime token in the URL expires in 30 days. Use POST /api/packages/:id/deploy to issue a new one.' : '',
    deployment.note ?? '',
    deployment.error ? `error: ${deployment.error}` : '',
  ].filter(Boolean);
  $('deployment-note').textContent = notes.join(' · ');
  $('copy-deployment').onclick = () => copy(url, 'Deployment URL copied');
}

async function deployPackage() {
  if (!state.packageId) return;
  const button = /** @type {HTMLButtonElement} */ ($('deploy-btn'));
  button.disabled = true;
  try {
    const result = await api(`/api/packages/${state.packageId}/deploy`, { method: 'POST', body: {} });
    renderDeployment(result.deployment);
    toast('Deployment created', 'ok');
    await Promise.all([loadHistory(), loadVersions()]);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    button.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* History / versions                                                  */
/* ------------------------------------------------------------------ */

async function loadHistory() {
  try {
    const result = await api('/api/builds?limit=25');
    const body = $('history-table').querySelector('tbody');
    body.innerHTML = '';
    if (!result.builds.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'muted';
      td.textContent = 'No builds yet';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (const build of result.builds) {
      const tr = document.createElement('tr');
      const cells = [build.id, build.projectId, build.language ?? '—', build.status, fmtTime(build.createdAt)];
      for (const value of cells) {
        const td = document.createElement('td');
        td.textContent = String(value);
        tr.appendChild(td);
      }
      tr.onclick = () => {
        state.lastLogCount = 0;
        startPolling(build.id);
      };
      body.appendChild(tr);
    }
  } catch (err) {
    if (err.status !== 401) toast(`History: ${err.message}`, 'error');
  }
}

async function loadVersions() {
  try {
    const result = await api('/api/packages');
    const body = $('versions-table').querySelector('tbody');
    body.innerHTML = '';
    if (!result.packages.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 5;
      td.className = 'muted';
      td.textContent = 'No packages yet';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    for (const pkg of result.packages) {
      const tr = document.createElement('tr');
      const cells = [`${pkg.appName} (${pkg.appId})`, pkg.version, fmtBytes(pkg.bytes), pkg.access, pkg.entryUrl ?? pkg.runtimeUrl ?? '—'];
      for (const value of cells) {
        const td = document.createElement('td');
        td.textContent = String(value);
        tr.appendChild(td);
      }
      tr.onclick = () => loadPackage(pkg.packageId);
      body.appendChild(tr);
    }
  } catch (err) {
    if (err.status !== 401) toast(`Packages: ${err.message}`, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

function wire() {
  $('auth-form').addEventListener('submit', (event) => {
    event.preventDefault();
    authenticate('login');
  });
  $('register-btn').addEventListener('click', () => authenticate('register'));
  $('signout-btn').addEventListener('click', signOut);
  $('upload-form').addEventListener('submit', uploadProject);
  $('refresh-btn').addEventListener('click', () => Promise.all([loadHistory(), loadVersions(), loadCapabilities()]));
  $('deploy-btn').addEventListener('click', deployPackage);
  $('cancel-build').addEventListener('click', async () => {
    if (!state.buildId) return;
    try {
      await api(`/api/builds/${state.buildId}/cancel`, { method: 'POST', body: {} });
      toast('Build cancelled', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('rebuild-btn').addEventListener('click', async () => {
    const build = state.buildId ? await api(`/api/builds/${state.buildId}`) : null;
    const uploadId = build?.build?.uploadId;
    if (!uploadId) {
      toast('No upload to rebuild', 'error');
      return;
    }
    try {
      const result = await api('/api/builds', { method: 'POST', body: { uploadId } });
      startPolling(result.build.id);
      toast('Build queued', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('copy-log').addEventListener('click', () => copy($('build-log').textContent ?? '', 'Log copied'));

  $('copy-mcp-endpoint').addEventListener('click', () => copy($('mcp-endpoint').textContent ?? '', 'MCP endpoint copied'));
  $('copy-mcp-config').addEventListener('click', () =>
    copy(
      JSON.stringify(
        {
          mcpServers: {
            'apex-package': {
              command: 'node',
              args: ['bin/apex-mcp.js'],
              env: {
                APEX_MCP_URL: `${location.origin}/mcp`,
                APEX_API_SECRET: '<API secret or API key>',
              },
            },
          },
        },
        null,
        2
      ),
      'MCP client config copied'
    )
  );
  $('create-key-btn').addEventListener('click', async () => {
    try {
      const created = await api('/api/auth/api-keys', { method: 'POST', body: { name: 'AI / MCP' } });
      $('mcp-key-box').hidden = false;
      $('mcp-key-value').textContent = created.key;
      toast('API key created. Copy it now.', 'ok');
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('copy-mcp-key').addEventListener('click', () => copy($('mcp-key-value').textContent ?? '', 'API key copied'));

  const dropzone = $('dropzone');
  const fileInput = /** @type {HTMLInputElement} */ ($('file-input'));
  fileInput.addEventListener('change', () => {
    const file = fileInput.files?.[0];
    $('file-name').textContent = file ? `${file.name} · ${fmtBytes(file.size)}` : 'No file selected';
    if (file && !/** @type {HTMLInputElement} */ ($('project-name')).value) {
      /** @type {HTMLInputElement} */ ($('project-name')).value = file.name.replace(/\.zip$/i, '').replace(/[-_]+/g, ' ');
    }
  });
  ['dragenter', 'dragover'].forEach((name) =>
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.add('dragover');
    })
  );
  ['dragleave', 'drop'].forEach((name) =>
    dropzone.addEventListener(name, (event) => {
      event.preventDefault();
      dropzone.classList.remove('dragover');
      if (name === 'drop' && event.dataTransfer?.files?.length) {
        fileInput.files = event.dataTransfer.files;
        fileInput.dispatchEvent(new Event('change'));
      }
    })
  );
}

async function boot() {
  wire();
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    });
  }
  await loadCapabilities();
  if (state.token) {
    try {
      const me = await api('/api/auth/me');
      state.user = me.user;
      await enterApp();
      return;
    } catch {
      state.token = '';
      localStorage.removeItem(TOKEN_KEY);
    }
  }
}

boot();
