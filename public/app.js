// Conduit control plane. Vanilla JS, no build step. Polls the API.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

const state = { workflows: [], selectedWf: null, runs: [], selectedRun: null, replayingAll: false };

const EXAMPLE_DEF = {
  version: 1,
  trigger: { type: 'manual' },
  steps: [
    {
      id: 'ping',
      type: 'http_request',
      config: { method: 'GET', url: 'http://localhost:3000/health' },
    },
    {
      id: 'report',
      type: 'http_request',
      config: { method: 'GET', url: 'http://localhost:3000/health' },
      if: { step: 'ping', path: 'status', op: 'eq', value: 200 },
    },
  ],
};

async function api(path, opts) {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(opts?.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `request failed: ${res.status}`);
  return data;
}

function pill(status) {
  return `<span class="pill ${esc(status)}">${esc(status)}</span>`;
}

function fmtTime(s, timeZone) {
  if (!s) return '';
  try {
    return new Date(s).toLocaleString(undefined, {
      year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: '2-digit',
      ...(timeZone ? { timeZone } : {}),
    });
  } catch {
    // Stored zone the browser does not know: fall back to local time.
    return fmtTime(s);
  }
}

// "America/Los_Angeles" reads like raw config in the UI; show the city.
function tzLabel(timezone) {
  return String(timezone).split('/').pop().replaceAll('_', ' ');
}

async function refreshHealth() {
  try {
    const h = await api('/health');
    $('healthDot').className = 'dot ' + (h.ok ? 'ok' : 'down');
    $('healthText').textContent = h.ok ? 'api up' : 'api down';
  } catch {
    $('healthDot').className = 'dot down';
    $('healthText').textContent = 'api down';
  }
}

async function refreshWorkflows() {
  const wfs = await api('/workflows');
  state.workflows = wfs;
  const el = $('workflowList');
  if (wfs.length === 0) {
    el.innerHTML = '<p class="empty">No workflows yet. Create one below.</p>';
    return;
  }
  el.innerHTML = wfs
    .map(
      (w) => `<div class="row ${state.selectedWf === w.id ? 'selected' : ''}" data-wf="${esc(w.id)}">
        <div class="grow">
          <div class="name">${esc(w.name)}</div>
          <div class="sub">${w.definition?.trigger?.type === 'cron' ? 'cron ' + esc(w.definition.trigger.cron ?? '') + (w.definition.trigger.timezone ? ' (' + esc(tzLabel(w.definition.trigger.timezone)) + ')' : '') : 'manual'}${w.next_run_at ? ' <span class="keep">next ' + fmtTime(w.next_run_at, w.definition?.trigger?.timezone) + '</span>' : ''}</div>
        </div>
        <button class="runBtn" data-wf="${esc(w.id)}">Run</button>
      </div>`,
    )
    .join('');
  el.querySelectorAll('.row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.runBtn')) return;
      selectWorkflow(row.dataset.wf);
    });
  });
  el.querySelectorAll('.runBtn').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      btn.disabled = true;
      try {
        await api(`/workflows/${btn.dataset.wf}/run`, { method: 'POST', body: '{}' });
        selectWorkflow(btn.dataset.wf);
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function selectWorkflow(wfId) {
  state.selectedWf = wfId;
  state.selectedRun = null;
  $('detailCard').hidden = true;
  const wf = state.workflows.find((w) => w.id === wfId);
  $('runsTitle').textContent = wf ? `Runs: ${wf.name}` : 'Runs';
  $('secretsCard').hidden = false;
  await refreshSecrets();
  await refreshRuns();
  refreshWorkflows();
}

async function refreshSecrets() {
  if (!state.selectedWf) return;
  $('secretError').textContent = '';
  const secrets = await api(`/workflows/${state.selectedWf}/secrets`);
  const el = $('secretList');
  el.innerHTML =
    secrets.length === 0
      ? '<p class="empty">No secrets yet.</p>'
      : secrets
          .map(
            (s) => `<div class="row">
              <div class="grow"><div class="name mono">${esc(s.name)}</div></div>
              <button class="ghost deleteSecretBtn" data-name="${esc(s.name)}">Delete</button>
            </div>`,
          )
          .join('');
  el.querySelectorAll('.deleteSecretBtn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/workflows/${state.selectedWf}/secrets/${encodeURIComponent(btn.dataset.name)}`, { method: 'DELETE' });
        await refreshSecrets();
      } catch (err) {
        $('secretError').textContent = err.message;
      }
    });
  });
}

async function saveSecret() {
  $('secretError').textContent = '';
  const name = $('secretName').value.trim();
  const value = $('secretValue').value;
  try {
    await api(`/workflows/${state.selectedWf}/secrets`, {
      method: 'POST',
      body: JSON.stringify({ name, value }),
    });
    $('secretName').value = '';
    $('secretValue').value = '';
    await refreshSecrets();
  } catch (err) {
    $('secretError').textContent = err.message;
  }
}

async function refreshRuns() {
  if (!state.selectedWf) return;
  const runs = await api(`/workflows/${state.selectedWf}/runs`);
  state.runs = runs;
  const el = $('runList');
  if (runs.length === 0) {
    el.innerHTML = '<p class="empty">No runs yet. Press Run on the workflow.</p>';
    return;
  }
  el.innerHTML = runs
    .map(
      (r) => `<div class="row ${state.selectedRun === r.id ? 'selected' : ''}" data-run="${esc(r.id)}">
        <div class="grow">
          <div class="sub">${esc(r.trigger)} &middot; ${fmtTime(r.started_at)}${r.deadline_at ? ' &middot; deadline ' + fmtTime(r.deadline_at) : ''}</div>
        </div>
        ${pill(r.status)}
      </div>`,
    )
    .join('');
  el.querySelectorAll('.row').forEach((row) => {
    row.addEventListener('click', () => selectRun(row.dataset.run));
  });
}

async function selectRun(runId) {
  state.selectedRun = runId;
  $('detailCard').hidden = false;
  await refreshRunDetail();
  refreshRuns();
}

async function refreshRunDetail() {
  if (!state.selectedRun) return;
  const run = await api(`/runs/${state.selectedRun}`);
  $('detailTitle').textContent = `Run ${run.status}`;
  const steps = run.steps ?? [];
  $('runDetail').innerHTML =
    steps.length === 0
      ? '<p class="empty">No steps yet.</p>'
      : `<table>
        <tr><th>Step</th><th>Status</th><th>Try</th><th>Detail</th></tr>
        ${steps
          .map(
            (s) => `<tr>
              <td class="mono">${esc(s.step_id)}</td>
              <td>${pill(s.status)}</td>
              <td>${esc(s.attempt)}</td>
              <td>${s.error ? `<span class="error">${esc(s.error)}</span>` : ''}
                ${s.output ? `<details><summary>output</summary><pre>${esc(JSON.stringify(s.output, null, 2))}</pre></details>` : ''}
              </td>
            </tr>`,
          )
          .join('')}
      </table>`;
  return run.status;
}

async function refreshDead() {
  // While a Replay all drain runs, the 5s tick must not rebuild the list
  // with a fresh enabled button and let a second drain start.
  if (state.replayingAll) return;
  const jobs = await api('/jobs?status=dead');
  // A tick fetch already in flight when the drain started resolves here:
  // do not rebuild the list mid-drain.
  if (state.replayingAll) return;
  const el = $('deadList');
  if (jobs.length === 0) {
    el.innerHTML = '<p class="empty">No dead jobs.</p>';
    return;
  }
  const countLabel =
    jobs.length >= 100 ? '100+ dead jobs' : `${jobs.length} dead ${jobs.length === 1 ? 'job' : 'jobs'}`;
  el.innerHTML =
    `<div class="row" style="padding:0 8px 10px 0">
       <div class="grow"><div class="sub">${countLabel}</div></div>
       <button class="ghost" id="replayAllBtn">Replay all</button>
     </div>` +
    jobs
      .map(
        (j) => `<div class="row">
        <div class="grow">
          <div class="name mono">${esc(j.id.slice(0, 8))} &middot; ${esc(j.kind)}</div>
          <div class="sub">${esc(j.attempts)} attempts &middot; ${fmtTime(j.updated_at)}</div>
          ${j.last_error ? `<div class="sub" title="${esc(j.last_error)}">${esc(j.last_error)}</div>` : ''}
        </div>
        <button class="ghost replayBtn" data-job="${esc(j.id)}">Replay</button>
      </div>`,
      )
      .join('');
  $('replayAllBtn').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    if (!confirm(`Replay ${countLabel}?`)) return;
    btn.disabled = true;
    state.replayingAll = true;
    try {
      // Drain in bounded batches of 100 until the pile is empty. Stop if
      // a batch replays nothing (the rest are locked by another replay),
      // so this can never spin.
      for (let i = 0; i < 100; i++) {
        const r = await api('/jobs/replay?status=dead', { method: 'POST', body: '{}' });
        if (r.remaining === 0 || r.replayed === 0) break;
      }
    } catch (err) {
      alert(err.message);
    } finally {
      state.replayingAll = false;
      btn.disabled = false;
      await refreshDead().catch(() => {});
    }
  });
  el.querySelectorAll('.replayBtn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/jobs/${btn.dataset.job}/replay`, { method: 'POST', body: '{}' });
        await refreshDead();
      } catch (err) {
        alert(err.message);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

async function refreshMetrics() {
  const metrics = await api('/metrics');
  const el = $('metricsList');
  const fmtMs = (ms) => (ms === null || ms === undefined ? '-' : `${ms}ms`);
  const rows = metrics.workflows.filter((w) => w.runs > 0);
  el.innerHTML =
    rows.length === 0
      ? '<p class="empty">No runs yet.</p>'
      : `<table>
        <tr><th>Workflow</th><th>Runs</th><th>Failed</th><th>Avg</th><th>p95</th></tr>
        ${rows
          .map(
            (w) => `<tr>
              <td>${esc(w.workflowName)}</td>
              <td>${esc(w.runs)}</td>
              <td>${esc(w.failed)} (${Math.round(w.failureRate * 100)}%)</td>
              <td>${fmtMs(w.avgDurationMs)}</td>
              <td>${fmtMs(w.p95DurationMs)}</td>
            </tr>`,
          )
          .join('')}
      </table>`;
}

async function createWorkflow() {
  const name = $('wfName').value.trim();
  $('createError').textContent = '';
  let definition;
  try {
    definition = JSON.parse($('wfDef').value);
  } catch {
    $('createError').textContent = 'Definition is not valid JSON.';
    return;
  }
  try {
    const wf = await api('/workflows', {
      method: 'POST',
      body: JSON.stringify({ name, definition }),
    });
    $('wfName').value = '';
    $('wfDef').value = JSON.stringify(EXAMPLE_DEF, null, 2);
    // A webhook workflow's secret is shown once, at creation.
    if (wf.webhook_secret) {
      $('webhookUrl').textContent = `${location.origin}/workflows/${wf.id}/trigger`;
      $('webhookSecret').textContent = wf.webhook_secret;
      $('webhookSecretBox').hidden = false;
    } else {
      $('webhookSecretBox').hidden = true;
    }
    await refreshWorkflows();
    selectWorkflow(wf.id);
  } catch (err) {
    $('createError').textContent = err.message;
  }
}

$('createBtn').addEventListener('click', createWorkflow);
$('saveSecretBtn').addEventListener('click', saveSecret);
$('wfDef').value = JSON.stringify(EXAMPLE_DEF, null, 2);

async function tick() {
  await refreshHealth();
  await refreshWorkflows().catch(() => {});
  await refreshRuns().catch(() => {});
  await refreshDead().catch(() => {});
  await refreshMetrics().catch(() => {});
  if (state.selectedRun) {
    const status = await refreshRunDetail().catch(() => null);
    if (status === 'running') setTimeout(() => refreshRunDetail().catch(() => {}), 2000);
  }
}

tick();
setInterval(tick, 5000);
