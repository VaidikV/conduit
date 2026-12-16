// Conduit control plane. Vanilla JS, no build step. Polls the API.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

const state = {
  workflows: [], selectedWf: null, runs: [], selectedRun: null,
  replayingAll: false, deadWf: '',
  // Workflow search/filter. state.workflows always holds the full list
  // (the dead-letter filter, duplicate-name labels, and the selected
  // workflow read it), and the filtered slice is only what the list
  // renders. wfSeq drops a slower earlier fetch resolving after a
  // newer keystroke, so the list never shows a stale search.
  wfSearch: '', wfTrigger: '', wfSeq: 0,
  // Run status filter. The filter applies in SQL before the LIMIT, so
  // it reaches failures older than the 20 newest runs. runSeq drops a
  // slower earlier fetch (a tick, or the previous workflow) resolving
  // after the filter or selection changed.
  runStatus: '', runSeq: 0, secretSeq: 0, metricsSeq: 0,
  // Last rendered metrics rows and selection, so an unchanged tick
  // skips the rebuild: rebuilding under a finger or a held Space key
  // destroys the pressed button before release and eats the tap.
  metricsRowsKey: null, metricsSelected: undefined,
  metricsPressed: false, metricsPending: false,
  // Run ids with a cancel or re-run request in flight. The 5s tick
  // rebuilds the list and detail, so disabling only the clicked button
  // would hand back a fresh enabled one mid-request, and the list and
  // detail buttons for the same run are two surfaces for one action.
  // Re-run is not idempotent, so the guard lives in state, like
  // replayingAll, and both surfaces render from it.
  cancelling: new Set(), rerunning: new Set(),
  detailKey: null,
};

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

// Trigger kinds read as labels, not raw enum values: rerun is Re-run,
// matching the button and the detail line.
function triggerLabel(trigger) {
  return { manual: 'Manual', cron: 'Cron', webhook: 'Webhook', rerun: 'Re-run' }[trigger] ?? trigger;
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

// Dead-letter rows are narrow: "Dec 13, 3:50 AM" fits one line where the
// full numeric date wraps and strands the AM on its own line.
function fmtTimeShort(s) {
  if (!s) return '';
  return new Date(s).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
}

// Run durations read at a glance: 850ms, 1.2s, 45s, 3m 5s, 2h 10m.
// The API computes duration_ms on the database clock (elapsed so far
// for a running run), so this only formats. Null hides the segment.
function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.min(999, Math.round(ms))}ms`;
  const s = ms / 1000;
  if (s < 9.95) return `${s.toFixed(1)}s`;
  // Round once to whole seconds, so 59.6s reads 1m 0s, never 60s or
  // 1m 60s from rounding each unit on its own.
  const total = Math.round(s);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m}m ${total - m * 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m - h * 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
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
  const seq = ++state.wfSeq;
  // The input caps at 200 characters (maxlength), matching the API.
  // Clamp here too: a longer search would 400, the tick would swallow
  // it, and the list would silently freeze on a stale slice.
  const search = [...state.wfSearch.trim()].slice(0, 200).join('');
  const trigger = state.wfTrigger;
  const filtering = search.length > 0 || trigger !== '';
  const qs = new URLSearchParams();
  if (search) qs.set('search', search);
  if (trigger) qs.set('trigger', trigger);
  const [all, shown] = filtering
    ? await Promise.all([api('/workflows'), api(`/workflows?${qs}`)])
    : [await api('/workflows'), null];
  if (seq !== state.wfSeq) return;
  // The full and filtered lists are two requests: a workflow created
  // between them can be in the slice but not the full list, which would
  // render an impossible count like "2 of 1" and hide that row from the
  // dead-letter filter. Merge by id so the full list is always a
  // superset of what is shown.
  if (shown) {
    const known = new Set(all.map((w) => w.id));
    const merged = shown.filter((w) => !known.has(w.id));
    if (merged.length > 0) {
      all.push(...merged);
      // Match the API order (Postgres name collation, then id), not
      // localeCompare: locale order would flip the dead-letter filter
      // options while a search is active and flip them back after.
      const byCodePoint = (x, y) => {
        const xi = [...x], yi = [...y];
        for (let i = 0; i < Math.min(xi.length, yi.length); i++) {
          const d = xi[i].codePointAt(0) - yi[i].codePointAt(0);
          if (d !== 0) return d;
        }
        return xi.length - yi.length;
      };
      all.sort((x, y) => byCodePoint(x.name, y.name) || byCodePoint(x.id, y.id));
    }
  }
  state.workflows = all;
  // A rename (API-only today) must reach the Runs title too, or it
  // keeps the name the workflow had when it was selected.
  const selected = all.find((w) => w.id === state.selectedWf);
  if (selected) $('runsTitle').textContent = `Runs: ${wfLabel(selected)}`;
  const wfs = shown ?? all;
  const el = $('workflowList');
  if (all.length === 0) {
    el.innerHTML = '<p class="empty">No workflows yet. Create one below.</p>';
    return;
  }
  if (wfs.length === 0) {
    const what = trigger ? `${trigger} workflows` : 'workflows';
    el.innerHTML = `<p class="empty">No ${esc(what)}${search ? ` match &ldquo;${esc(search)}&rdquo;` : ''}.</p>`;
    return;
  }
  const count = filtering
    ? `<p class="wf-count">${wfs.length} of ${all.length}</p>`
    : '';
  el.innerHTML = count + wfs
    .map((w) => {
      const trigger = w.definition?.trigger;
      const type = typeof trigger?.type === 'string' ? trigger.type : null;
      const label =
        type === 'cron'
          ? 'cron' + (typeof trigger.cron === 'string' && trigger.cron ? ' ' + esc(trigger.cron) : '') + (typeof trigger.timezone === 'string' && trigger.timezone ? ' (' + esc(tzLabel(trigger.timezone)) + ')' : '')
          : type === 'webhook'
            ? 'webhook'
            : 'manual';
      return `<div class="row ${state.selectedWf === w.id ? 'selected' : ''}" data-wf="${esc(w.id)}">
        <div class="grow">
          <div class="name">${esc(w.name)}</div>
          <div class="sub">${label}${w.next_run_at ? ' <span class="keep">next ' + fmtTime(w.next_run_at, typeof trigger?.timezone === 'string' ? trigger.timezone : undefined) + '</span>' : ''}</div>
        </div>
        <button class="runBtn" data-wf="${esc(w.id)}">Run</button>
      </div>`;
    })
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
        clearRunStatus();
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
  state.detailKey = null;
  $('detailCard').hidden = true;
  const wf = state.workflows.find((w) => w.id === wfId);
  // wfLabel, not the bare name: two same-named workflows must not land
  // on identical Runs titles.
  $('runsTitle').textContent = wf ? `Runs: ${wfLabel(wf)}` : 'Runs';
  // Move the Metrics highlight now, not at the next tick: selection
  // from the list, dead letters, or create would otherwise leave
  // Metrics pointing at the previous workflow for up to 5s.
  document.querySelectorAll('#metricsList tr[data-wf]').forEach((tr) => {
    tr.classList.toggle('selected', tr.dataset.wf === wfId);
  });
  state.metricsSelected = wfId;
  $('runStatus').disabled = false;
  $('secretsCard').hidden = false;
  // Clear the previous workflow's secrets at once: leaving them up
  // during the load keeps live Delete buttons under the new title.
  $('secretList').innerHTML = '';
  $('secretError').textContent = '';
  // Secrets and runs load independently: a secrets failure must not
  // leave the previous workflow's runs under the new title.
  await Promise.all([
    refreshSecrets().catch(() => {}),
    refreshRuns().catch(() => {}),
  ]);
  refreshWorkflows().catch(() => {});
}

async function refreshSecrets() {
  if (!state.selectedWf) return;
  // Capture the workflow: a slow fetch for the previous selection must
  // not render its secrets (with live Delete buttons) under the new
  // one, where the delete would act on the wrong workflow.
  const wfId = state.selectedWf;
  // Sequence too, not just the workflow: switching away and back
  // starts a second fetch for the same workflow, and the first slow
  // one must not overwrite the fresh list (or its error) when it lands.
  const seq = ++state.secretSeq;
  $('secretError').textContent = '';
  let secrets;
  try {
    secrets = await api(`/workflows/${wfId}/secrets`);
  } catch (err) {
    if (seq === state.secretSeq && state.selectedWf === wfId) {
      $('secretError').textContent = err.message;
    }
    throw err;
  }
  if (seq !== state.secretSeq || state.selectedWf !== wfId) return;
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
        await api(`/workflows/${wfId}/secrets/${encodeURIComponent(btn.dataset.name)}`, { method: 'DELETE' });
        await refreshSecrets();
      } catch (err) {
        // A slow delete failing after a switch must not error under
        // the workflow now selected.
        if (state.selectedWf === wfId) $('secretError').textContent = err.message;
        btn.disabled = false;
      }
    });
  });
}

async function saveSecret() {
  // Capture the workflow, like the delete handler: a slow save landing
  // after a switch must not clear inputs typed for the new workflow,
  // refresh its list, or error under its title.
  const wfId = state.selectedWf;
  $('secretError').textContent = '';
  const name = $('secretName').value.trim();
  const value = $('secretValue').value;
  try {
    await api(`/workflows/${wfId}/secrets`, {
      method: 'POST',
      body: JSON.stringify({ name, value }),
    });
    if (state.selectedWf !== wfId) return;
    // Clear only what was submitted: inputs typed while the save was
    // in flight (or after hopping away and back) are the next secret,
    // not this one, and must survive the save landing.
    if ($('secretName').value.trim() === name) $('secretName').value = '';
    if ($('secretValue').value === value) $('secretValue').value = '';
    await refreshSecrets();
  } catch (err) {
    if (state.selectedWf === wfId) $('secretError').textContent = err.message;
  }
}

// Disable every surface for one run action at once: the list button and
// the detail button are the same action, and a tick rebuild renders
// from the in-flight sets in state.
function setActionDisabled(kind, runId, disabled) {
  document
    .querySelectorAll(`.${kind}Btn[data-run="${runId}"]`)
    .forEach((b) => { b.disabled = disabled; });
  const detailBtn = $(kind === 'cancel' ? 'cancelRunBtn' : 'rerunRunBtn');
  if (detailBtn && state.selectedRun === runId) detailBtn.disabled = disabled;
}

async function cancelRun(runId, btn) {
  if (state.cancelling.has(runId)) return;
  if (!confirm('Cancel this run? Steps that already finished stay finished.')) return;
  state.cancelling.add(runId);
  setActionDisabled('cancel', runId, true);
  let cancelled = false;
  try {
    await api(`/runs/${runId}/cancel`, { method: 'POST', body: '{}' });
    cancelled = true;
  } catch (err) {
    alert(err.message);
  } finally {
    state.cancelling.delete(runId);
    if (!cancelled) setActionDisabled('cancel', runId, false);
  }
  // Refresh errors are not cancel errors: the run is cancelled either
  // way, and an alert here would invite a second click for nothing.
  if (cancelled) {
    await refreshRuns().catch(() => {});
    if (state.selectedRun === runId) await refreshRunDetail().catch(() => {});
  }
}

async function rerunRun(runId, btn) {
  if (state.rerunning.has(runId)) return;
  if (!confirm('Re-run this run? A fresh run starts with the same input, and every step fires again.')) return;
  state.rerunning.add(runId);
  setActionDisabled('rerun', runId, true);
  let created = null;
  try {
    created = await api(`/runs/${runId}/rerun`, { method: 'POST', body: '{}' });
  } catch (err) {
    alert(err.message);
  } finally {
    state.rerunning.delete(runId);
    if (!created) setActionDisabled('rerun', runId, false);
  }
  // Refresh errors are not re-run errors: the fresh run exists either
  // way, and an alert here would invite a duplicate re-run.
  if (created) {
    clearRunStatus();
    await refreshRuns().catch(() => {});
    await selectRun(created.runId).catch(() => {});
  }
}

// Pretty JSON for the detail view, capped: a poison huge input or
// output must not make the page render megabytes. The full value stays
// on the run, this is display only.
function cappedJson(value) {
  const text = JSON.stringify(value, null, 2);
  return text.length > 20000
    ? text.slice(0, 20000) + '\n... truncated for display'
    : text;
}

// Starting a run, re-running, or opening a specific run from the dead
// letters must land on a list that can show that run: a filter set to
// Failed would hide the fresh running run the operator just asked for.
function clearRunStatus() {
  state.runStatus = '';
  $('runStatus').value = '';
}

async function refreshRuns() {
  if (!state.selectedWf) return;
  const seq = ++state.runSeq;
  const wfId = state.selectedWf;
  const status = state.runStatus;
  let runs;
  try {
    runs = await api(
      `/workflows/${wfId}/runs${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    );
  } catch (err) {
    // A failed fetch must not leave the previous slice under the new
    // filter or workflow title, reading as if it matched. Say so; the
    // tick retries every 5s.
    if (seq === state.runSeq && state.selectedWf === wfId && state.runStatus === status) {
      $('runList').innerHTML = '<p class="empty">Could not load runs. Retrying.</p>';
    }
    throw err;
  }
  if (seq !== state.runSeq || state.selectedWf !== wfId || state.runStatus !== status) return;
  state.runs = runs;
  const el = $('runList');
  if (runs.length === 0) {
    el.innerHTML = status
      ? `<p class="empty">No ${esc(status)} runs.</p>`
      : '<p class="empty">No runs yet. Press Run on the workflow.</p>';
    return;
  }
  el.innerHTML = runs
    .map(
      (r) => `<div class="row ${state.selectedRun === r.id ? 'selected' : ''}" data-run="${esc(r.id)}">
        <div class="grow">
          <div class="sub segs"><span class="seg">${esc(triggerLabel(r.trigger))}</span><span class="seg">${fmtTimeShort(r.started_at)}</span>${fmtDuration(r.duration_ms) ? '<span class="seg">' + fmtDuration(r.duration_ms) + '</span>' : ''}${r.deadline_at ? '<span class="seg seg-deadline">deadline ' + fmtTimeShort(r.deadline_at) + '</span>' : ''}</div>
        </div>
        ${pill(r.status)}
        <span class="cancel-slot">${r.status === 'running' ? `<button class="ghost danger cancelBtn" data-run="${esc(r.id)}"${state.cancelling.has(r.id) ? ' disabled' : ''}>Cancel</button>` : `<button class="ghost rerunBtn" data-run="${esc(r.id)}"${state.rerunning.has(r.id) ? ' disabled' : ''}>Re-run</button>`}</span>
      </div>`,
    )
    .join('');
  el.querySelectorAll('.row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.cancelBtn, .rerunBtn')) return;
      selectRun(row.dataset.run);
    });
  });
  el.querySelectorAll('.cancelBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      cancelRun(btn.dataset.run, btn);
    });
  });
  el.querySelectorAll('.rerunBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      rerunRun(btn.dataset.run, btn);
    });
  });
}

async function selectRun(runId) {
  state.selectedRun = runId;
  $('detailCard').hidden = false;
  await refreshRunDetail();
  refreshRuns().catch(() => {});
}

async function refreshRunDetail() {
  if (!state.selectedRun) return;
  const runId = state.selectedRun;
  const run = await api(`/runs/${runId}`);
  // A slower fetch for a previously selected run must not overwrite the
  // detail (and its action button) for the run now selected.
  if (state.selectedRun !== runId) return;
  // The tick rebuilds this card every 5s. When nothing about the run
  // changed, skip the rebuild: it would close an open Input or Output
  // and drop any text selection, so a finished run could not be read
  // at leisure.
  const detailKey = JSON.stringify(run);
  if (state.detailKey === detailKey) return run.status;
  state.detailKey = detailKey;
  const openKeys = new Set(
    [...document.querySelectorAll('#runDetail details[open]')].map((d) => d.dataset.dkey),
  );
  $('detailTitle').innerHTML = `Run ${pill(run.status)}`;
  $('actionSlot').innerHTML =
    run.status === 'running'
      ? `<button class="ghost danger" id="cancelRunBtn"${state.cancelling.has(run.id) ? ' disabled' : ''}>Cancel run</button>`
      : `<button class="ghost" id="rerunRunBtn"${state.rerunning.has(run.id) ? ' disabled' : ''}>Re-run</button>`;
  const steps = run.steps ?? [];
  const hasInput =
    run.input !== undefined &&
    run.input !== null &&
    !(typeof run.input === 'object' && !Array.isArray(run.input) && Object.keys(run.input).length === 0);
  const meta =
    (run.rerun_of ? `<p class="sub">Re-run of <button class="linklike" id="rerunOfLink">${esc(run.rerun_of.slice(0, 8))}</button></p>` : '') +
    (hasInput
      ? `<details data-dkey="input"><summary>Input</summary><pre>${esc(cappedJson(run.input))}</pre></details>`
      : '');
  $('runDetail').innerHTML =
    meta +
    (steps.length === 0
      ? '<p class="empty">No steps yet.</p>'
      : `<div class="table-wrap"><table class="steps-table">
        <tr><th>Step</th><th>Status</th><th>Try</th><th>Detail</th></tr>
        ${steps
          .map(
            (s) => `<tr>
              <td class="mono">${esc(s.step_id)}</td>
              <td>${pill(s.status)}</td>
              <td>${esc(s.attempt)}</td>
              <td>${s.error ? `<span class="error">${esc(s.error)}</span>` : ''}
                ${s.output ? `<details data-dkey="output-${esc(s.step_id)}"><summary>Output</summary><pre>${esc(cappedJson(s.output))}</pre></details>` : ''}
              </td>
            </tr>`,
          )
          .join('')}
      </table></div>`);
  const cancelBtn = $('cancelRunBtn');
  if (cancelBtn) {
    cancelBtn.addEventListener('click', () => cancelRun(run.id, cancelBtn));
  }
  const rerunBtn = $('rerunRunBtn');
  if (rerunBtn) {
    rerunBtn.addEventListener('click', () => rerunRun(run.id, rerunBtn));
  }
  const rerunOfLink = $('rerunOfLink');
  if (rerunOfLink) {
    rerunOfLink.addEventListener('click', () => selectRun(run.rerun_of));
  }
  document.querySelectorAll('#runDetail details').forEach((d) => {
    if (openKeys.has(d.dataset.dkey)) d.open = true;
  });
  return run.status;
}

// Workflow names are not unique. When two share a name, the label gains
// a short id so the filter, the rows, and the confirm can never point at
// the wrong pile while reading identically.
function wfLabel(w) {
  const dup = state.workflows.some((o) => o.id !== w.id && o.name === w.name);
  return dup ? `${w.name} (${w.id.slice(0, 8)})` : w.name;
}

function wireDeadFilter(el) {
  const sel = el.querySelector('#deadWfFilter');
  if (!sel) return;
  sel.addEventListener('change', () => {
    if (state.replayingAll) {
      sel.value = state.deadWf;
      return;
    }
    state.deadWf = sel.value;
    // Force: the select keeps focus after a change, and the focus guard
    // exists for the tick, not for the operator's own change.
    refreshDead(true).catch(() => {});
  });
}

async function refreshDead(force = false) {
  // While a Replay all drain runs, the 5s tick must not rebuild the list
  // with a fresh enabled button and let a second drain start.
  if (state.replayingAll) return;
  // The tick rebuild would destroy the filter select mid-use: skip while
  // it has focus, the next tick after blur refreshes the list.
  if (!force && document.activeElement?.id === 'deadWfFilter') return;
  const deadWf = state.deadWf;
  const jobs = await api(
    deadWf ? `/jobs?status=dead&workflowId=${encodeURIComponent(deadWf)}` : '/jobs?status=dead',
  );
  // A tick fetch already in flight when the drain started, or when the
  // filter changed, resolves here: do not rebuild with stale scope.
  if (state.replayingAll || state.deadWf !== deadWf) return;
  if (!force && document.activeElement?.id === 'deadWfFilter') return;
  const el = $('deadList');
  const selectedWf = state.workflows.find((w) => w.id === deadWf);
  const wfName = selectedWf?.name;
  // The filter select shows whenever there is a pile to scope, and stays
  // while a filter is active so an empty filtered pile can be unscoped.
  const filterHtml =
    jobs.length > 0 || deadWf
      ? `<select id="deadWfFilter" class="dead-filter" aria-label="Filter dead jobs by workflow">
           <option value="">All workflows</option>
           ${state.workflows
             .map(
               (w) =>
                 `<option value="${esc(w.id)}"${w.id === deadWf ? ' selected' : ''}>${esc(wfLabel(w))}</option>`,
             )
             .join('')}
           ${deadWf && !wfName ? `<option value="${esc(deadWf)}" selected>${esc(deadWf.slice(0, 8))}</option>` : ''}
         </select>`
      : '';
  if (jobs.length === 0) {
    el.innerHTML =
      (filterHtml ? `<div class="row" style="padding:0 8px 10px 0">${filterHtml}</div>` : '') +
      `<p class="empty">${deadWf ? 'No dead jobs for this workflow.' : 'No dead jobs.'}</p>`;
    wireDeadFilter(el);
    return;
  }
  const countLabel =
    jobs.length >= 100 ? '100+ dead jobs' : `${jobs.length} dead ${jobs.length === 1 ? 'job' : 'jobs'}`;
  el.innerHTML =
    `<div class="row" style="padding:0 8px 10px 0">
       <div class="sub keep">${countLabel}</div>
       ${filterHtml}
       <button class="ghost" id="replayAllBtn">Replay all (${jobs.length >= 100 ? '100+' : jobs.length})</button>
     </div>` +
    jobs
      .map((j) => {
        const runId = typeof j.payload?.runId === 'string' ? j.payload.runId : '';
        const openable = j.workflow_id && /^[0-9a-f-]{36}$/i.test(runId);
        return `<div class="row"${openable ? ` data-wf="${esc(j.workflow_id)}" data-run="${esc(runId)}" title="Open run"` : ''}>
        <div class="grow">
          <div class="name mono">${esc(j.id.slice(0, 8))}${j.kind !== 'workflow_run' ? ` &middot; ${esc(j.kind)}` : ''}</div>
          <div class="sub">${!deadWf && j.workflow_name ? `${esc(wfLabel({ id: j.workflow_id, name: j.workflow_name }))} &middot; ` : ''}${esc(j.attempts)} attempts &middot; <span class="keep">${fmtTimeShort(j.updated_at)}</span></div>
          ${j.last_error ? `<div class="sub" title="${esc(j.last_error)}">${esc(j.last_error)}</div>` : ''}
        </div>
        <button class="ghost replayBtn" data-job="${esc(j.id)}">Replay</button>
      </div>`;
      })
      .join('');
  wireDeadFilter(el);
  // A dead row opens its run, so why it died is one tap away. Rows with
  // no workflow (poison payload) have no run to open.
  el.querySelectorAll('.row[data-run]').forEach((row) => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('.replayBtn')) return;
      clearRunStatus();
      clearWfFilter();
      await selectWorkflow(row.dataset.wf);
      await selectRun(row.dataset.run);
      $('detailCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  });
  $('replayAllBtn').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    const scope = deadWf ? ` for ${selectedWf ? wfLabel(selectedWf) : 'this workflow'}` : '';
    if (!confirm(`Replay ${countLabel}${scope}?`)) return;
    btn.disabled = true;
    state.replayingAll = true;
    // Scope is fixed for the drain: lock the filter and row buttons so
    // the card cannot claim a different scope than the one replaying.
    const sel = el.querySelector('#deadWfFilter');
    if (sel) sel.disabled = true;
    el.querySelectorAll('.replayBtn').forEach((b) => { b.disabled = true; });
    try {
      // Drain in bounded batches of 100 until the pile is empty. Stop if
      // a batch replays nothing (the rest are locked by another replay),
      // so this can never spin. The filter scope is fixed at click time:
      // remaining counts only this workflow's pile.
      const qs = deadWf
        ? `/jobs/replay?status=dead&workflowId=${encodeURIComponent(deadWf)}`
        : '/jobs/replay?status=dead';
      for (let i = 0; i < 100; i++) {
        const r = await api(qs, { method: 'POST', body: '{}' });
        if (r.remaining === 0 || r.replayed === 0) break;
      }
    } catch (err) {
      alert(err.message);
    } finally {
      state.replayingAll = false;
      btn.disabled = false;
      await refreshDead(true).catch(() => {});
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

// Metrics is where a bad night is spotted, so every number there is a
// door to the runs behind it: the name and the Runs count open the
// workflow unfiltered, Failed and Cancelled land with that status
// filter preset (the SQL filter from ADR-021 reaches failures buried
// under newer successes). A zero count is plain text, not a door to an
// empty list.
async function openMetricsRuns(wfId, status) {
  state.runStatus = status;
  $('runStatus').value = status;
  clearWfFilter();
  await selectWorkflow(wfId);
  // On a phone Metrics sits far below Runs, so the tap would otherwise
  // change a list the operator cannot see. Scroll unless the Runs
  // header (title plus filter) is fully in view: a sliver of card at
  // the edge still hides the list the tap just changed. On desktop the
  // header is in view and a jump would lose the operator's place.
  const card = $('runsCard');
  const head = card.querySelector('.runs-head').getBoundingClientRect();
  // 62px is the sticky page header: a Runs header tucked under it is
  // not in view even though its coordinates are on screen.
  if (head.top < 62 || head.bottom > window.innerHeight) {
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
    // Focus follows the scroll: leaving it on the Metrics door means
    // the next Tab yanks the viewport back to Metrics, and a screen
    // reader never arrives at the list it asked for.
    $('runsTitle').focus({ preventScroll: true });
  }
}

async function refreshMetrics() {
  const seq = ++state.metricsSeq;
  const metrics = await api('/metrics');
  if (seq !== state.metricsSeq) return;
  const el = $('metricsList');
  const fmtMs = (ms) => fmtDuration(ms) || '-';
  const rows = metrics.workflows.filter((w) => w.runs > 0);
  // Skip an unchanged rebuild, the detailKey pattern from the run
  // detail: the tick rebuilding under a finger or a held Space key
  // destroys the pressed button before release and the tap is lost.
  // The label is in the key because duplicate-name labels depend on
  // the workflow list, not just the metrics payload.
  const rowsKey = JSON.stringify(rows.map((w) => [
    w.workflowId, wfLabel({ id: w.workflowId, name: w.workflowName }),
    w.runs, w.failed, w.cancelled ?? 0,
    Number.isFinite(w.failureRate) ? Math.round(w.failureRate * 100) : 0,
    fmtMs(w.avgDurationMs), fmtMs(w.p95DurationMs),
  ]));
  if (rowsKey === state.metricsRowsKey && state.selectedWf === state.metricsSelected) return;
  // A rebuild mid-press destroys the pressed door before release and
  // eats the tap, the same defect the unchanged-skip fixed for quiet
  // ticks. On a busy system numbers move on many ticks, so defer the
  // rebuild until the pointer or Space key comes up.
  if (state.metricsPressed) {
    state.metricsPending = true;
    return;
  }
  state.metricsRowsKey = rowsKey;
  state.metricsSelected = state.selectedWf;
  // The tick rebuilds this table when numbers move. If keyboard focus
  // sits on a metrics button, remember which one and hand focus back
  // after the rebuild, or tabbing through Metrics resets to the top
  // of the page. If that door is gone (count fell to zero, row left),
  // fall back to the same workflow's name door.
  const focused = document.activeElement;
  const focusKey =
    focused && el.contains(focused) ? focused.dataset.metricsKey : null;
  const countBtn = (w, status, text, label, cls = '') =>
    `<button class="metric-link metric-count ${cls}" data-metrics-key="${esc(w.workflowId)}:${status || 'all'}" data-wf="${esc(w.workflowId)}" data-status="${status}" aria-label="${esc(label)}">${esc(text)}</button>`;
  el.innerHTML =
    rows.length === 0
      ? '<p class="empty">No runs yet.</p>'
      : `<table class="metrics-table">
        <tr><th>Workflow</th><th class="num">Runs</th><th class="num">Failed</th><th class="num"><span class="col-full">Cancelled</span><span class="col-short">Canc.</span></th><th class="num col-avg">Avg</th><th class="num">p95</th></tr>
        ${rows
          .map((w) => {
            // Names are not unique: the same short-id label the
            // dead-letter filter uses, so two same-named rows never
            // read identically while opening different workflows.
            const label = wfLabel({ id: w.workflowId, name: w.workflowName });
            const cancelled = w.cancelled ?? 0;
            const rate = Number.isFinite(w.failureRate) ? Math.round(w.failureRate * 100) : 0;
            return `<tr data-wf="${esc(w.workflowId)}"${state.selectedWf === w.workflowId ? ' class="selected"' : ''}>
              <td><button class="metric-link metric-name" data-metrics-key="${esc(w.workflowId)}:name" data-wf="${esc(w.workflowId)}" data-status="" aria-label="${esc(`Show runs for ${label}`)}">${esc(label)}</button></td>
              <td class="num">${countBtn(w, '', w.runs, `Show all ${w.runs} runs for ${label}`)}</td>
              <td class="num col-failed">${w.failed > 0 ? countBtn(w, 'failed', `${w.failed} (${rate}%)`, `Show ${w.failed} failed runs for ${label}`, 'metric-failed') : `${esc(w.failed)} (${rate}%)`}</td>
              <td class="num">${cancelled > 0 ? countBtn(w, 'cancelled', cancelled, `Show ${cancelled} cancelled runs for ${label}`) : esc(cancelled)}</td>
              <td class="num col-avg">${fmtMs(w.avgDurationMs)}</td>
              <td class="num">${fmtMs(w.p95DurationMs)}</td>
            </tr>`;
          })
          .join('')}
      </table>`;
  el.querySelectorAll('.metric-link').forEach((btn) => {
    btn.addEventListener('click', () => {
      openMetricsRuns(btn.dataset.wf, btn.dataset.status).catch(() => {});
    });
  });
  if (focusKey) {
    const target =
      el.querySelector(`[data-metrics-key="${CSS.escape(focusKey)}"]`) ??
      el.querySelector(`[data-metrics-key="${CSS.escape(focusKey.split(':')[0] + ':name')}"]`);
    target?.focus({ preventScroll: true });
  }
}

// Landing on a workflow (create, metrics door, dead-letter row) must
// show it selected in the list: a search or trigger filter that hides
// it would leave the Runs card pointing at a workflow the list does
// not show.
function clearWfFilter() {
  state.wfSearch = '';
  state.wfTrigger = '';
  $('wfSearch').value = '';
  $('wfTrigger').value = '';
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
    clearWfFilter();
    // Same for the run filter: a new workflow has no runs, and "No
    // failed runs" is the wrong first thing to read about it.
    clearRunStatus();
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

let wfSearchTimer = null;
$('wfSearch').addEventListener('input', (e) => {
  state.wfSearch = e.target.value;
  clearTimeout(wfSearchTimer);
  wfSearchTimer = setTimeout(() => refreshWorkflows().catch(() => {}), 150);
});
$('wfSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && e.target.value) {
    e.target.value = '';
    state.wfSearch = '';
    clearTimeout(wfSearchTimer);
    refreshWorkflows().catch(() => {});
  }
});
$('wfTrigger').addEventListener('change', (e) => {
  state.wfTrigger = e.target.value;
  refreshWorkflows().catch(() => {});
});
$('runStatus').addEventListener('change', (e) => {
  state.runStatus = e.target.value;
  refreshRuns().catch(() => {});
});
// Track a press on a metrics door so refreshMetrics can defer a
// rebuild until release. Release re-runs the refresh; the fetch
// resolves after the click dispatch, so the tap lands first.
{
  const el = $('metricsList');
  const release = () => {
    if (!state.metricsPressed) return;
    state.metricsPressed = false;
    if (state.metricsPending) {
      state.metricsPending = false;
      refreshMetrics().catch(() => {});
    }
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.metric-link')) state.metricsPressed = true;
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === ' ' && e.target.closest?.('.metric-link')) state.metricsPressed = true;
  });
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('keyup', (e) => { if (e.key === ' ') release(); });
  window.addEventListener('blur', release);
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
