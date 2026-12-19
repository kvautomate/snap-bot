// SNAP v2 dashboard — API client. All runtime admin calls go through the
// control plane proxy (the dashboard never sees client tokens or admin tokens).

export async function api(path, opts = {}) {
  const r = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let j = {};
  try { j = await r.json(); } catch { /* empty body */ }
  if (!r.ok) {
    const err = new Error(j.error || ('HTTP ' + r.status));
    err.status = r.status;
    err.detail = j.detail;
    throw err;
  }
  return j;
}

// runtime proxy path builder
export function rp(workspaceId, deploymentId, sub) {
  return `/api/workspaces/${workspaceId}/deployments/${deploymentId}/runtime/${sub}`;
}

// runtime admin call via the control proxy
export async function rapi(workspaceId, deploymentId, sub, opts = {}) {
  return api(rp(workspaceId, deploymentId, sub), opts);
}

// raw file upload (streams through the proxy → runtime → R2)
export async function uploadFile(workspaceId, deploymentId, botId, file, onProgress) {
  const url = rp(workspaceId, deploymentId, `bots/${botId}/files?name=${encodeURIComponent(file.name)}&mime=${encodeURIComponent(file.type || 'application/octet-stream')}`);
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('X-File-Type', file.type || 'application/octet-stream');
    xhr.upload.onprogress = (e) => { if (onProgress && e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)); };
    xhr.onload = () => {
      let j = {};
      try { j = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300 && j.ok) resolve(j);
      else reject(new Error(j.error || ('Upload failed: HTTP ' + xhr.status)));
    };
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.send(file);
  });
}

// small hash router
export function navigate(hash) {
  location.hash = hash;
}

export function parseHash() {
  const h = (location.hash || '#/').slice(1);
  return h.startsWith('/') ? h : '/' + h;
}
