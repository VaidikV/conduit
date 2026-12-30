// Conduit control plane. Vanilla JS, no build step. Polls the API.
const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));

// The metrics view (sort plus window) is a presentation preference,
// so it persists in localStorage across reloads: an operator who
// chose All time and Name should not re-choose them after every
// refresh. Only these two controls persist. The search, trigger,
// run-status, and dead-letter filters hide things and carry clearing
// rules when landing on a workflow, so silently restoring them could
// hide the very row the operator came for. Stored values are
// validated field by field against the same allowlists the API
// enforces, so a corrupt or hand-edited value falls back to the
// default for that field instead of sending a query the API 400s.
// Storage itself can throw (private mode, quota, denied access):
// reads fall back to defaults and writes are best effort, so the
// card always loads and the session view always switches.
const METRICS_VIEW_KEY = 'conduit.metricsView';
const METRICS_SORTS = ['failures', 'name'];
const METRICS_WINDOWS = ['24h', '7d', '30d', 'all'];
function parseMetricsView(raw) {
  const view = { sort: 'failures', window: '7d' };
  try {
    const saved = JSON.parse(raw);
    if (saved && typeof saved === 'object') {
      if (METRICS_SORTS.includes(saved.sort)) view.sort = saved.sort;
      if (METRICS_WINDOWS.includes(saved.window)) view.window = saved.window;
    }
  } catch { /* corrupt value: defaults */ }
  return view;
}
// Null when storage itself is unreadable, so callers that already
// hold a session view keep it instead of resetting to defaults they
// cannot prove are saved. A missing key is defaults, not null.
function readMetricsView() {
  try {
    return parseMetricsView(localStorage.getItem(METRICS_VIEW_KEY));
  } catch {
    return null;
  }
}
function loadMetricsView() {
  return readMetricsView() ?? { sort: 'failures', window: '7d' };
}
let metricsViewUnsaved = false;
function saveMetricsView() {
  try {
    localStorage.setItem(METRICS_VIEW_KEY, JSON.stringify({
      sort: state.metricsSort, window: state.metricsWindow,
    }));
    metricsViewUnsaved = false;
  } catch {
    // Best effort: the session view still switched. The flag stops
    // the pageshow re-read from reverting it to the older saved view.
    metricsViewUnsaved = true;
  }
}
const savedMetricsView = loadMetricsView();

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
  // Run list pagination. runDepth is how many runs the list asks for:
  // 20 at first, 20 more per Show older tap, up to the API limit of
  // 500. The tick refetches the whole depth in one request, so loaded
  // older runs survive the 5s refresh with fresh statuses instead of
  // being wiped back to the first page. runHasMore mirrors the
  // X-Next-Cursor header: present means older runs exist.
  runDepth: 20, runHasMore: false, runLoadingMore: false, runMoreError: false,
  // Lens (workflow plus status) and HTML of the list on screen, so a
  // failed tick keeps rows that still match the lens instead of
  // wiping up to 500 loaded runs, and an unchanged tick skips the
  // rebuild that would eat a tap or drop keyboard focus, the same
  // treatment Metrics doors got in ADR-022. runLoadSeq owns the
  // loading flag: only the newest Show older load may clear it.
  runsLens: null, runHtml: null, runPressed: false, runPending: false,
  runLoadSeq: 0,
  // Focus intent captured before an action disables its own button
  // (disabling the focused button blurs to BODY, so the render that
  // follows would see no focus to hand back): 'more' for Show older,
  // a run id for Cancel and Re-run.
  runFocusIntent: null, detailFocusIntent: null,
  // Dead-letter pagination, same window scheme as runs: 100 at first
  // (the old hard cap), 100 more per Show older tap, up to 500. The
  // tick refetches the whole depth so loaded older jobs survive the
  // 5s refresh. deadSeq drops a slower earlier fetch, deadHtml skips
  // an unchanged rebuild, and a press defers the rebuild so a tap on
  // Replay is never eaten, the ADR-022 treatment the run list got.
  deadDepth: 100, deadHasMore: false, deadLoadingMore: false,
  deadMoreError: false, deadSeq: 0, deadLoadSeq: 0, deadCount: 0,
  deadLens: null, deadHtml: null, deadPressed: false, deadPending: false,
  deadFocusIntent: null, deadShown: 0,
  // Dead-letter grouping is the default view: one row per workflow
  // plus error with a count, because after an outage the pile is one
  // failure repeated, and the flat list makes the operator read it
  // hundreds of times. All jobs stays one tap away and pages every
  // job. One group expands at a time; its key survives the tick, so
  // the expanded jobs refresh in place instead of collapsing.
  deadView: 'grouped', deadGroupDepth: 100, deadGroupKey: null, deadGroupJobDepth: 10,
  // Last rendered metrics rows and selection, so an unchanged tick
  // skips the rebuild: rebuilding under a finger or a held Space key
  // destroys the pressed button before release and eats the tap.
  metricsRowsKey: null, metricsSelected: undefined,
  metricsPressed: false, metricsPending: false,
  // Metrics order. Failures first is the default: Metrics is where a
  // bad night is spotted, so the workflows that are failing sit on
  // top instead of wherever their name falls. Name is one tap away
  // for finding a known workflow. The sort lives in the API query,
  // so the order on screen is the order the server computed.
  metricsSort: savedMetricsView.sort,
  // Metrics window. The last 7 days is the default: all-time numbers
  // let a workflow that failed last month and has been clean since
  // rank as failing forever. All time is one tap away. Like the sort,
  // the window lives in the API query, so the numbers on screen are
  // the numbers the server aggregated.
  metricsWindow: savedMetricsView.window,
  // Run ids with a cancel or re-run request in flight. The 5s tick
  // rebuilds the list and detail, so disabling only the clicked button
  // would hand back a fresh enabled one mid-request, and the list and
  // detail buttons for the same run are two surfaces for one action.
  // Re-run is not idempotent, so the guard lives in state, like
  // replayingAll, and both surfaces render from it.
  cancelling: new Set(), rerunning: new Set(),
  // The re-run confirm is a dialog with the input editable (phase 4,
  // item 25). rerunOpening names the run whose input is being fetched
  // to prefill it, so a double tap cannot open it twice; rerunDialog
  // holds the open dialog's run, its original input, and whether the
  // confirm request is in flight, so Cancel and Esc cannot orphan a
  // request or lose an edit to a failed one.
  rerunOpening: null, rerunDialog: null,
  // The manual Run dialog (phase 4, item 26) mirrors the re-run
  // confirm: runDialog holds the open dialog's workflow, whether
  // the confirm request is in flight, and the created run, so the
  // close handler can land focus deterministically even though the
  // tick rebuilds the workflow list meanwhile.
  runDialog: null, runOpening: null, pausing: new Set(),
  // Duplicate, edit, and delete dialogs (phase 4, items 29 to 31)
  // follow the Run dialog rules: one dialog at a time across all
  // five, confirm failures stay inline, and a fresh webhook
  // secret is shown inside the dialog because shown-once text below
  // the fold is shown-never. wfOpening names the workflow whose
  // fresh row is being fetched to prefill, so a double tap cannot
  // open either dialog twice.
  dupDialog: null, editDialog: null, deleteDialog: null, wfOpening: null,
  // Workflow ids with an export download in flight, so a double
  // tap cannot save the file twice.
  exporting: new Set(),
  // Import (phase 4, item 33): importing guards the file picker
  // flow, importDialog holds the created workflow while its fresh
  // webhook secret or paused-cron note is on screen.
  importing: false, importDialog: null, importHeld: null,
  exportingAll: false, creating: false,
  // Operator token (phase 4, item 34): sessionStorage only, so it
  // survives a reload in this tab and dies with the tab. authKnown
  // turns true once the server asks for a token or one is stored,
  // which is when the Lock button earns its place in the header.
  apiToken: null, authKnown: false, lockChecking: false, locked: false,
  // A press down on a workflow row or Run button defers the tick
  // rebuild until release, the run list rule: rebuilding under a
  // finger or a held Space key destroys the pressed element before
  // release and eats the tap.
  wfPressed: false, wfPending: false,
  detailKey: null,
};

// Show the restored view in the selects before the first tick, so
// the labels never claim a view the numbers are not using.
$('metricsSort').value = state.metricsSort;
$('metricsWindow').value = state.metricsWindow;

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

// Operator token (phase 4, item 34). The server only asks when
// CONDUIT_API_TOKEN is set; until a 401 says so, the UI sends no
// header and shows no Lock button, so a local instance looks exactly
// as it did before auth existed. A 401 from any call opens the lock
// dialog, deferred while another dialog is open because the tick
// retries every five seconds and stacking modals loses focus. The
// candidate token is verified against the API before it is stored,
// so a wrong token never sits in storage failing every tick.
const API_TOKEN_KEY = 'conduit.apiToken';
function loadApiToken() {
  try {
    return sessionStorage.getItem(API_TOKEN_KEY);
  } catch {
    return null;
  }
}
function storeApiToken(token) {
  try {
    if (token) sessionStorage.setItem(API_TOKEN_KEY, token);
    else sessionStorage.removeItem(API_TOKEN_KEY);
  } catch { /* storage denied: the session token still works */ }
}
function authHeaders() {
  return state.apiToken
    ? { authorization: `Bearer ${state.apiToken}` }
    : {};
}
function noteAuthKnown() {
  state.authKnown = true;
  // While the lock dialog is open the Lock button makes no sense.
  $('lockBtn').hidden = $('lockDialog').open;
}
function noteUnauthorized() {
  noteAuthKnown();
  state.locked = true;
  if ($('lockDialog').open || anyWfDialogOpen()) return;
  // Clean background: a locked page shows no rows, no Loading, and
  // no load errors behind the dialog. The tick stays quiet while
  // locked, and unlocking refills everything.
  $('lockBtn').hidden = true;
  for (const id of ['workflowList', 'deadList', 'metricsList', 'runList']) {
    $(id).innerHTML = '';
  }
  $('detailCard').hidden = true;
  $('secretsCard').hidden = true;
  $('webhookSecretBox').hidden = true;
  $('webhookUrl').textContent = '';
  $('webhookSecret').textContent = '';
  $('importError').textContent = '';
  $('createError').textContent = '';
  $('secretError').textContent = '';
  document.body.classList.add('locked');
  state.deadHtml = null;
  state.runHtml = null;
  state.metricsRowsKey = null;
  $('lockError').textContent = '';
  $('lockDialog').showModal();
  $('lockToken').focus();
}
function syncLockBtn() {
  // Lock reloads the page, so it must not fire while a request
  // whose response carries shown-once secrets is in flight.
  $('lockBtn').disabled = state.importing || state.exportingAll ||
    state.creating || state.exporting.size > 0;
}
async function confirmLock() {
  if (state.lockChecking) return;
  // Copy-paste whitespace is the common shape, so trim before
  // checking. A token with non-ASCII characters can never match a
  // header the server accepts, so name that instead of a network
  // error from the fetch header encoding.
  const candidate = $('lockToken').value.trim();
  if (!candidate) {
    $('lockError').textContent = 'Enter the operator token.';
    $('lockToken').focus();
    return;
  }
  if (/[^\x20-\x7e]/.test(candidate)) {
    $('lockError').textContent = 'That token was not accepted. Try again.';
    $('lockToken').select();
    return;
  }
  state.lockChecking = true;
  $('lockConfirmBtn').disabled = true;
  try {
    const res = await fetch('/workflows', {
      headers: { authorization: `Bearer ${candidate}` },
    });
    if (res.status === 401) {
      $('lockError').textContent = 'That token was not accepted. Try again.';
      $('lockToken').select();
      return;
    }
    if (!res.ok) {
      $('lockError').textContent = `Could not check the token (request failed: ${res.status}).`;
      return;
    }
    state.apiToken = candidate;
    storeApiToken(candidate);
    state.locked = false;
    document.body.classList.remove('locked');
    noteAuthKnown();
    $('lockBtn').hidden = false;
    $('lockToken').value = '';
    $('lockError').textContent = '';
    // Errors the stale token caused no longer apply.
    $('importError').textContent = '';
    $('createError').textContent = '';
    $('secretError').textContent = '';
    $('lockDialog').close();
    tick();
  } catch {
    $('lockError').textContent = 'Could not reach the API to check the token.';
  } finally {
    state.lockChecking = false;
    $('lockConfirmBtn').disabled = false;
  }
}
async function api(path, opts) {
  const res = await fetch(path, {
    ...opts,
    headers: {
      'content-type': 'application/json', ...authHeaders(),
      ...(opts?.headers ?? {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) noteUnauthorized();
  if (!res.ok) {
    const err = new Error(data.error || `request failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Like api(), but also returns the X-Next-Cursor header: paged list
// bodies are bare arrays, and whether older rows exist rides the header.
async function apiPage(path) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json', ...authHeaders() },
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) noteUnauthorized();
  if (!res.ok) {
    const err = new Error(data.error || `request failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return {
    data,
    nextCursor: res.headers.get('x-next-cursor'),
    truncated: res.headers.get('x-truncated') === 'true',
    totalCount: res.headers.get('x-total-count'),
    replayableCount: res.headers.get('x-replayable-count'),
  };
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

// A workflow that no longer exists (deleted here, in another tab,
// or behind a lost response) must let go of every surface at once:
// selection, runs, detail, secrets with live Delete buttons, the
// dead-letter filter, the Metrics row, and the one-time webhook
// secret box. Local pruning first, so a failed refresh cannot leave
// a ghost workflow selectable.
function forgetWorkflow(wfId) {
  state.workflows = state.workflows.filter((w) => w.id !== wfId);
  document.querySelectorAll('#workflowList .row[data-wf]').forEach((row) => {
    if (row.dataset.wf === wfId) row.remove();
  });
  document.querySelectorAll('#metricsList tr[data-wf]').forEach((tr) => {
    if (tr.dataset.wf === wfId) tr.remove();
  });
  if (!document.querySelector('#metricsList tr[data-wf]') &&
      document.querySelector('#metricsList table')) {
    $('metricsList').innerHTML =
      `<p class="empty">${state.metricsWindow === 'all' ? 'No runs yet.' : 'No runs in this window.'}</p>`;
  }
  let deadPruned = false;
  document.querySelectorAll('#deadList [data-wf]').forEach((row) => {
    if (row.dataset.wf === wfId) { row.remove(); deadPruned = true; }
  });
  if (deadPruned) {
    // Header counts and Replay all named the pruned rows; rather
    // than decrement arithmetic that can drift, show the refreshing
    // state until the next dead refresh lands. A failed refresh
    // leaves this honest placeholder, never a ghost group with a
    // live Replay button.
    state.deadHtml = null;
    $('deadList').innerHTML = '<p class="empty">Dead letters are refreshing.</p>';
  }
  const wfCount = document.querySelector('#workflowList .wf-count');
  if (wfCount) {
    const m = wfCount.textContent.match(/^(\d+) of (\d+)$/);
    if (m) wfCount.textContent = `${Math.max(0, +m[1] - 1)} of ${Math.max(0, +m[2] - 1)}`;
  }
  if (!document.querySelector('#workflowList .row[data-wf]') &&
      !$('workflowList').querySelector('.empty')) {
    $('workflowList').insertAdjacentHTML('beforeend',
      '<p class="empty">No workflows match.</p>');
  }
  if ($('webhookUrl').textContent.includes(`/workflows/${wfId}/trigger`)) {
    $('webhookSecretBox').hidden = true;
    $('webhookUrl').textContent = '';
    $('webhookSecret').textContent = '';
  }
  if (state.selectedWf === wfId) {
    state.selectedWf = null;
    state.selectedRun = null;
    state.runs = [];
    state.detailKey = null;
    state.detailFocusIntent = null;
    resetRunDepth();
    setRunsTitle(null);
    $('runList').innerHTML =
      '<p class="empty">Select a workflow to see its runs.</p>';
    state.runHtml = null;
    state.runsLens = null;
    $('runStatus').disabled = true;
    $('detailCard').hidden = true;
    $('runDetail').innerHTML = '';
    $('secretsCard').hidden = true;
    $('secretList').innerHTML = '';
    $('secretError').textContent = '';
    $('secretName').value = '';
    $('secretValue').value = '';
  }
  if (state.deadWf === wfId) {
    state.deadWf = '';
    state.deadGroupKey = null;
    resetDeadDepth();
  }
  if (state.metricsSelected === wfId) state.metricsSelected = null;
}

async function refreshWorkflows() {
  if (state.wfPressed) {
    state.wfPending = true;
    return;
  }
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
  // A press that landed while this fetch was in flight gets the
  // same protection as one down at tick start, the refreshRuns
  // rule: rebuilding now would detach the pressed row or Run
  // button and eat the tap, so defer to the release handler.
  if (state.wfPressed) {
    state.wfPending = true;
    return;
  }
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
  // Deleted in another tab: the full list no longer names the
  // selection, so every surface lets go instead of naming a ghost.
  if (state.selectedWf && !all.some((w) => w.id === state.selectedWf)) {
    forgetWorkflow(state.selectedWf);
    refreshDead(true).catch(() => {});
    refreshMetrics().catch(() => {});
  }
  // A rename (API-only today) must reach the Runs title too, or it
  // keeps the name the workflow had when it was selected.
  const selected = all.find((w) => w.id === state.selectedWf);
  if (selected) setRunsTitle(selected);
  const wfs = shown ?? all;
  const el = $('workflowList');
  // The rebuild detaches the focused Run button, and the Run dialog
  // cancel path lands focus there on purpose: capture it now and
  // hand it to the rebuilt button, or to the search box when the
  // row left the list, instead of dropping to BODY at the next
  // tick. Focus inside the open dialog is the textarea, never a
  // Run button, so this cannot steal from the dialog.
  const active = document.activeElement;
  const rowBtnCls = ['runBtn', 'pauseBtn', 'editBtn', 'dupBtn', 'exportBtn', 'deleteBtn']
    .find((cls) => active?.classList?.contains(cls));
  const focusedBtn = rowBtnCls && el.contains(active)
    ? { cls: rowBtnCls, wf: active.dataset.wf }
    : null;
  const restoreRunFocus = () => {
    if (focusedBtn === null) return;
    const target = el.querySelector(
      `.${focusedBtn.cls}[data-wf="${focusedBtn.wf}"]`);
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else $('wfSearch').focus({ preventScroll: true });
  };
  if (all.length === 0) {
    el.innerHTML = '<p class="empty">No workflows yet. Create one below.</p>';
    restoreRunFocus();
    return;
  }
  if (wfs.length === 0) {
    const what = trigger ? `${trigger} workflows` : 'workflows';
    el.innerHTML = `<p class="empty">No ${esc(what)}${search ? ` match &ldquo;${esc(search)}&rdquo;` : ''}.</p>`;
    restoreRunFocus();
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
      const paused = type === 'cron' && w.schedule_paused === true;
      return `<div class="row wf-row ${state.selectedWf === w.id ? 'selected' : ''}" data-wf="${esc(w.id)}">
        <div class="grow">
          <div class="name" title="${esc(w.name)}">${esc(w.name)}</div>
          <div class="sub">${label}${paused ? ' <span class="keep">paused</span>' : w.next_run_at ? ' <span class="keep">next ' + fmtTime(w.next_run_at, typeof trigger?.timezone === 'string' ? trigger.timezone : undefined) + '</span>' : ''}</div>
        </div>
        ${type === 'cron' ? `<button class="ghost pauseBtn" data-wf="${esc(w.id)}"${state.pausing.has(w.id) ? ' disabled' : ''}>${paused ? 'Resume' : 'Pause'}</button>` : ''}
        <button class="runBtn" data-wf="${esc(w.id)}">Run</button>
        ${state.selectedWf === w.id ? `<div class="wf-actions">
          <button class="ghost editBtn" data-wf="${esc(w.id)}">Edit</button>
          <button class="ghost dupBtn" data-wf="${esc(w.id)}">Duplicate</button>
          <button class="ghost exportBtn" data-wf="${esc(w.id)}">Export</button>
          <button class="ghost danger deleteBtn" data-wf="${esc(w.id)}">Delete</button>
        </div>` : ''}
      </div>`;
    })
    .join('');
  el.querySelectorAll('.row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.runBtn, .pauseBtn, .editBtn, .dupBtn, .exportBtn, .deleteBtn')) return;
      selectWorkflow(row.dataset.wf);
    });
  });
  el.querySelectorAll('.runBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openRunDialog(btn.dataset.wf);
    });
  });
  el.querySelectorAll('.pauseBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePause(btn.dataset.wf);
    });
  });
  el.querySelectorAll('.editBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openEditDialog(btn.dataset.wf);
    });
  });
  el.querySelectorAll('.dupBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDupDialog(btn.dataset.wf);
    });
  });
  el.querySelectorAll('.exportBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      exportWorkflow(btn.dataset.wf);
    });
  });
  el.querySelectorAll('.deleteBtn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openDeleteDialog(btn.dataset.wf);
    });
  });
  restoreRunFocus();
}

async function selectWorkflow(wfId) {
  // Focus inside the old run list, or already lost by a disabled
  // button, lands on the Runs title after the switch instead of
  // dropping to BODY. Focus elsewhere deliberate stays put.
  const focusWasInRuns = !document.activeElement ||
    document.activeElement === document.body ||
    $('runList').contains(document.activeElement);
  state.selectedWf = wfId;
  state.selectedRun = null;
  state.detailFocusIntent = null;
  resetRunDepth();
  state.detailKey = null;
  $('detailCard').hidden = true;
  const wf = state.workflows.find((w) => w.id === wfId);
  // wfLabel, not the bare name: two same-named workflows must not land
  // on identical Runs titles.
  setRunsTitle(wf ?? null);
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
  if (focusWasInRuns && state.selectedWf === wfId &&
      (!document.activeElement || document.activeElement === document.body)) {
    $('runsTitle').focus({ preventScroll: true });
  }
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
    if (err.status !== 401 && seq === state.secretSeq &&
        state.selectedWf === wfId) {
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
        if (err.status !== 401 && state.selectedWf === wfId) $('secretError').textContent = err.message;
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
    if (err.status !== 401 && state.selectedWf === wfId) $('secretError').textContent = err.message;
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

// Capture where focus should land after an action rebuilds its
// button: the list button for this run, or the detail card button.
function captureActionFocus(runId) {
  const active = document.activeElement;
  if (active?.dataset?.run === runId) state.runFocusIntent = runId;
  else if (active?.id === 'cancelRunBtn' || active?.id === 'rerunRunBtn') {
    state.detailFocusIntent = runId;
  }
}

// A failed action never renders, so its focus intent must not
// survive to yank focus on a later tick. Hand focus back to the
// re-enabled button now if it was lost, then clear the intent. When
// the button is gone or still disabled (the row left the list
// mid-flight), land on the Runs title instead of BODY, the same
// fallback the re-run dialog close uses, so the next Tab does not
// restart at the top of the page.
function clearActionFocus(runId, listClass, detailId) {
  const lost = !document.activeElement || document.activeElement === document.body;
  const wanted = state.runFocusIntent === runId ||
    state.detailFocusIntent === runId;
  let target = null;
  if (state.runFocusIntent === runId) {
    target = document.querySelector(`#runList .${listClass}[data-run="${runId}"]`);
  } else if (state.detailFocusIntent === runId) {
    target = $(detailId);
  }
  if (lost && wanted) {
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else $('runsTitle').focus({ preventScroll: true });
  }
  if (state.runFocusIntent === runId) state.runFocusIntent = null;
  if (state.detailFocusIntent === runId) state.detailFocusIntent = null;
}

async function cancelRun(runId, btn) {
  if (state.cancelling.has(runId)) return;
  if (!confirm('Cancel this run? Steps that already finished stay finished.')) return;
  captureActionFocus(runId);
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
    if (!cancelled) {
      setActionDisabled('cancel', runId, false);
      clearActionFocus(runId, 'cancelBtn', 'cancelRunBtn');
    }
  }
  // Refresh errors are not cancel errors: the run is cancelled either
  // way, and an alert here would invite a second click for nothing.
  if (cancelled) {
    await refreshRuns().catch(() => {});
    if (state.selectedRun === runId) await refreshRunDetail().catch(() => {});
  }
}

// Canonical JSON for comparing the edited input with the original:
// key order and whitespace are not an edit, so an untouched or merely
// reformatted input sends no override and the server copies the
// original row exactly, numbers and all.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// The edited input gets the server's input rules before canonicalJson
// recurses over it: nesting past 100 levels would overflow the stack
// in the compare and the click would silently do nothing, a number
// past the double range (1e999) parses to Infinity and would store
// as null, and a lone surrogate or NUL cannot store in jsonb at all.
// Iterative, because the whole point is surviving deep input. The
// messages match the API's, so the inline error reads the same
// whichever side catches it.
function editedInputError(value) {
  const stack = [[value, 0]];
  while (stack.length > 0) {
    const [v, depth] = stack.pop();
    if (depth > 100) return 'input is nested too deeply (over 100 levels)';
    if (typeof v === 'number' && !Number.isFinite(v)) {
      return 'input numbers must be finite';
    }
    if (typeof v === 'string') {
      for (let i = 0; i < v.length; i++) {
        const c = v.charCodeAt(i);
        if (c === 0) return 'input strings cannot contain NUL';
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = v.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) {
            return 'input strings cannot contain lone surrogates';
          }
          i++;
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return 'input strings cannot contain lone surrogates';
        }
      }
    }
    if (Array.isArray(v)) {
      for (const x of v) stack.push([x, depth + 1]);
    } else if (v !== null && typeof v === 'object') {
      for (const k of Object.keys(v)) stack.push([k, depth + 1]);
      for (const x of Object.values(v)) stack.push([x, depth + 1]);
    }
  }
  return null;
}

// Re-run opens a dialog prefilled with the run's input (phase 4,
// item 25), fetched fresh so the editor shows what the run actually
// ran with, not a stale list row. A running run is refused here with
// the server's own words instead of opening an editor for a re-run
// that cannot start; the server still has the final say at confirm.
async function rerunRun(runId, btn) {
  if (state.rerunning.has(runId) || state.rerunOpening !== null ||
      state.rerunDialog !== null || state.runDialog !== null ||
      state.runOpening !== null || state.dupDialog !== null ||
      state.editDialog !== null || state.deleteDialog !== null ||
      state.importDialog !== null ||
      state.wfOpening !== null) return;
  captureActionFocus(runId);
  state.rerunOpening = runId;
  let run = null;
  try {
    run = await api(`/runs/${runId}`);
  } catch (err) {
    alert(err.message);
  } finally {
    state.rerunOpening = null;
  }
  if (!run) {
    clearActionFocus(runId, 'rerunBtn', 'rerunRunBtn');
    surfaceHeldImport();
    return;
  }
  if (run.status === 'running') {
    alert('run is still running, cancel it or wait for it to finish before re-running');
    clearActionFocus(runId, 'rerunBtn', 'rerunRunBtn');
    surfaceHeldImport();
    return;
  }
  const input = Object.prototype.hasOwnProperty.call(run, 'input') ? run.input : {};
  // Snapshot where focus came from now: the 5s tick consumes and
  // clears both focus intents on any rebuild while the dialog is
  // open (focus inside the dialog reads as not lost), so by close
  // time the intents no longer say where focus should land.
  const focusSurface = state.detailFocusIntent === runId ? 'detail'
    : state.runFocusIntent === runId ? 'list' : null;
  state.rerunDialog = {
    runId, original: input, submitting: false, created: null, focusSurface,
  };
  $('rerunInput').value = JSON.stringify(input, null, 2);
  $('rerunInput').disabled = false;
  $('rerunError').textContent = '';
  $('rerunCancelBtn').disabled = false;
  $('rerunConfirmBtn').disabled = false;
  $('rerunDialog').showModal();
  $('rerunInput').focus();
  // Focus alone lands the cursor at the end and scrolls the first
  // lines out of view: the operator reads the input from the top.
  $('rerunInput').setSelectionRange(0, 0);
  $('rerunInput').scrollTop = 0;
}

// Confirm stays in the dialog while the request is in flight: a
// failure (the run started again, the input is nested too deeply)
// shows inline with the edit intact, instead of an alert after the
// dialog closed and the edit lost. Invalid JSON never leaves the
// page. Only a created run closes the dialog.
async function confirmRerun() {
  const ctx = state.rerunDialog;
  if (!ctx || ctx.submitting) return;
  let body = '{}';
  let edited;
  try {
    edited = JSON.parse($('rerunInput').value);
  } catch {
    $('rerunError').textContent =
      'Input is not valid JSON. Fix it, or cancel to keep the original.';
    $('rerunInput').focus();
    return;
  }
  const inputError = editedInputError(edited);
  if (inputError) {
    $('rerunError').textContent = inputError;
    $('rerunInput').focus();
    return;
  }
  if (canonicalJson(edited) !== canonicalJson(ctx.original)) {
    body = JSON.stringify({ input: edited });
  }
  ctx.submitting = true;
  state.rerunning.add(ctx.runId);
  setActionDisabled('rerun', ctx.runId, true);
  $('rerunInput').disabled = true;
  $('rerunCancelBtn').disabled = true;
  $('rerunConfirmBtn').disabled = true;
  $('rerunError').textContent = '';
  try {
    ctx.created = await api(`/runs/${ctx.runId}/rerun`, { method: 'POST', body });
  } catch (err) {
    ctx.submitting = false;
    state.rerunning.delete(ctx.runId);
    setActionDisabled('rerun', ctx.runId, false);
    $('rerunInput').disabled = false;
    $('rerunCancelBtn').disabled = false;
    $('rerunConfirmBtn').disabled = false;
    $('rerunError').textContent = err.message;
    $('rerunConfirmBtn').focus();
    return;
  }
  state.rerunning.delete(ctx.runId);
  $('rerunDialog').close();
}

// The dialog closing is where focus and the successor run land,
// however it closed. Cancel and Esc hand focus back to the Re-run
// button the operator came from, which a tick may have rebuilt while
// the dialog was open. A created run follows the old path: focus
// intent moves to the successor, the status filter clears so the
// fresh run is visible, and refresh errors stay silent because the
// run exists either way and an alert would invite a duplicate.
async function rerunDialogClosed() {
  const ctx = state.rerunDialog;
  state.rerunDialog = null;
  if (!ctx) return;
  if (!ctx.created) {
    // Hand focus back explicitly from the snapshot: the tick may
    // have rebuilt the button (or flipped it to Cancel when the run
    // went back to running) and eaten the intents, and the native
    // dialog return target is the detached old button.
    if (state.runFocusIntent === ctx.runId) state.runFocusIntent = null;
    if (state.detailFocusIntent === ctx.runId) state.detailFocusIntent = null;
    const target = ctx.focusSurface === 'detail'
      ? (state.selectedRun === ctx.runId
        ? $('cancelRunBtn') ?? $('rerunRunBtn') : null)
      : ctx.focusSurface === 'list'
        ? document.querySelector(
          `#runList .cancelBtn[data-run="${ctx.runId}"], #runList .rerunBtn[data-run="${ctx.runId}"]`)
        : null;
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else if (ctx.focusSurface !== null ||
        !document.activeElement || document.activeElement === document.body ||
        $('rerunDialog').contains(document.activeElement)) {
      // No snapshot surface means the tap never focused a button
      // (Safari, iOS): if the tick detached whatever focus had,
      // land on the Runs title instead of BODY, the Run dialog rule.
      $('runsTitle').focus({ preventScroll: true });
    }
    return;
  }
  const hadFocus = ctx.focusSurface !== null ||
    !document.activeElement || document.activeElement === document.body ||
    $('rerunDialog').contains(document.activeElement);
  clearRunStatus();
  if (hadFocus) state.detailFocusIntent = ctx.created.runId;
  await refreshRuns().catch(() => {});
  await selectRun(ctx.created.runId).catch(() => {});
}

// Pause or resume a cron schedule (phase 4, item 28). The flag lives
// on the workflow, the scheduler claim checks it, and the row reads
// paused instead of a next time that will not fire. The in-flight
// guard lives in state because the tick rebuilds the row mid-request
// and would hand back a fresh enabled button.
async function togglePause(wfId) {
  if (state.pausing.has(wfId)) return;
  const wf = state.workflows.find((w) => w.id === wfId);
  if (!wf) return;
  state.pausing.add(wfId);
  const btn = document.querySelector(
    `#workflowList .pauseBtn[data-wf="${wfId}"]`);
  if (btn) btn.disabled = true;
  try {
    const updated = await api(`/workflows/${wfId}`, {
      method: 'PATCH',
      body: JSON.stringify({ schedulePaused: wf.schedule_paused !== true }),
    });
    wf.schedule_paused = updated.schedule_paused;
    wf.next_run_at = updated.next_run_at;
  } catch (err) {
    alert(err.message);
  } finally {
    state.pausing.delete(wfId);
    await refreshWorkflows().catch(() => {});
    if (!document.activeElement || document.activeElement === document.body) {
      const target = document.querySelector(
        `#workflowList .pauseBtn[data-wf="${wfId}"]`);
      if (target && !target.disabled) target.focus({ preventScroll: true });
    }
  }
}

// Duplicate, edit, and delete (phase 4, items 29 to 31): the
// selected row carries all three actions, so the list stays one Run
// button per row. The dialogs prefill from a fresh list fetch, the
// re-run rule: the editor shows what is stored now, not a tick-old
// row. A fresh
// webhook secret (a webhook clone, or an edit that becomes webhook)
// is shown inside the dialog with a Done button, because the
// shown-once box in the New workflow card can sit below the fold.
function anyWfDialogOpen() {
  return state.runDialog !== null || state.runOpening !== null ||
    state.rerunDialog !== null || state.rerunOpening !== null ||
    state.dupDialog !== null || state.editDialog !== null ||
    state.deleteDialog !== null || state.importDialog !== null ||
    state.wfOpening !== null || $('lockDialog').open;
}

async function fetchWorkflowFresh(wfId) {
  const all = await api('/workflows');
  return all.find((w) => w.id === wfId) ?? null;
}

function dialogFocusLost(dialogId) {
  const active = document.activeElement;
  return !active || active === document.body || $(dialogId).contains(active);
}

function landOnRowButton(cls, wfId) {
  const target = document.querySelector(
    `#workflowList .${cls}[data-wf="${wfId}"]`);
  if (target && !target.disabled) target.focus({ preventScroll: true });
  else $('wfSearch').focus({ preventScroll: true });
}

// Export (phase 4, item 32) downloads the portable envelope the
// API builds: name and definition, no secrets, no id. The fetch
// goes through a blob instead of a plain link so a failure (the
// workflow deleted in another tab) reports here instead of
// navigating the control plane to an error page, and the filename
// is the server's slug from Content-Disposition.
async function exportWorkflow(wfId) {
  if (anyWfDialogOpen() || state.exporting.has(wfId)) return;
  state.exporting.add(wfId);
  syncLockBtn();
  try {
    const res = await fetch(`/workflows/${wfId}/export`, {
      headers: { accept: 'application/json', ...authHeaders() },
    });
    if (res.status === 401) noteUnauthorized();
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data.error || `request failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') ?? '';
    const filename = disposition.match(/filename="([^"]+)"/)?.[1] ??
      'workflow.conduit.json';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Revoking at once can cancel the download in some browsers;
    // a few seconds is past every save dialog's decision point.
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } catch (err) {
    if (err.status === 401) {
      // The lock dialog is the report; an alert over it is noise.
    } else if (err.status === 404) {
      forgetWorkflow(wfId);
      alert('workflow not found');
      refreshWorkflows().catch(() => {});
      refreshDead(true).catch(() => {});
      refreshMetrics().catch(() => {});
    } else {
      alert(err.message);
    }
  } finally {
    state.exporting.delete(wfId);
    syncLockBtn();
  }
}

// Export all (phase 4, item 35) downloads the bundle file: every
// workflow's name and definition in one dated file, the backup an
// operator carries to a new instance. Same blob download as export
// one, so a failure reports here instead of navigating away.
async function exportAllWorkflows() {
  if (anyWfDialogOpen() || state.exportingAll) return;
  state.exportingAll = true;
  syncLockBtn();
  $('exportAllBtn').disabled = true;
  $('importError').textContent = '';
  try {
    const res = await fetch('/workflows/export-all', {
      headers: { accept: 'application/json', ...authHeaders() },
    });
    if (res.status === 401) noteUnauthorized();
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(data.error || `request failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') ?? '';
    const filename = disposition.match(/filename="([^"]+)"/)?.[1] ??
      'conduit-export.conduit.json';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } catch (err) {
    if (err.status !== 401) {
      $('importError').textContent = `Export failed: ${err.message}`;
      $('exportAllBtn').focus({ preventScroll: true });
    }
    $('exportAllBtn').disabled = false;
  } finally {
    state.exportingAll = false;
    syncLockBtn();
    $('exportAllBtn').disabled = false;
  }
}

// Import (phase 4, item 33) reads a conduit export file and posts
// it verbatim: re-serializing the parsed object would turn a
// non-finite number into null before the server's store-as-sent
// guard could reject it. The parse here is only an early, clear
// error for a file that is not JSON at all; the server validates
// the envelope, name, and definition exactly like creation. A
// rejected file creates nothing and says so inline under the
// Workflows header. A webhook import shows its fresh secret in a
// dialog, the duplicate rule, and a cron import gets the same
// dialog for its paused note, because a schedule that silently
// does not fire is the surprise import must not spring. A manual
// import needs neither and lands straight on the new workflow.
const IMPORT_MAX_BYTES = 10 * 1024 * 1024;
// An import can finish while another dialog is open: the operator
// picked a file, then opened Edit while the request was in flight.
// Stacking a second modal, or focusing an error behind the first,
// loses the result. The result or error is held and surfaced when
// the open dialog closes, the one-dialog rule applied to timing.
function surfaceHeldImport() {
  if (state.importHeld === null || anyWfDialogOpen()) return;
  const held = state.importHeld;
  state.importHeld = null;
  if (held.error) importFailed(held.error);
  else showImportResult(held.created);
}
function importFailed(message) {
  if (anyWfDialogOpen()) {
    state.importHeld = { error: message };
    return;
  }
  $('importError').textContent = message;
  // Enable before focusing: focus() on the disabled button the
  // in-flight import left behind is a no-op, and the error would
  // land with focus on BODY.
  $('importBtn').disabled = false;
  $('importBtn').focus({ preventScroll: true });
}

async function importFileChosen(file) {
  if (!file || state.importing || state.importHeld !== null) return;
  state.importing = true;
  syncLockBtn();
  $('importBtn').disabled = true;
  $('importError').textContent = '';
  try {
    if (file.size > IMPORT_MAX_BYTES) {
      importFailed('That file is over 10 MB. Nothing was imported.');
      return;
    }
    let text;
    try {
      const bytes = await file.arrayBuffer();
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      importFailed('That file is not UTF-8 text. Nothing was imported.');
      return;
    }
    try {
      JSON.parse(text);
    } catch {
      importFailed('That file is not valid JSON. Nothing was imported.');
      return;
    }
    let created;
    try {
      created = await api('/workflows/import', { method: 'POST', body: text });
    } catch (err) {
      if (err.status === 401) return;
      // A 400 is the server refusing the file, so nothing was
      // created and the message can promise that. A lost response
      // cannot promise it, so it carries the server words alone.
      importFailed(err.status === 400
        ? `${err.message}. Nothing was imported.`
        : err.message);
      return;
    }
    showImportResult(created);
  } finally {
    state.importing = false;
    syncLockBtn();
    $('importBtn').disabled = false;
  }
}

function showImportResult(created) {
  if (anyWfDialogOpen()) {
    state.importHeld = { created };
    return;
  }
  // A bundle import (item 35) always gets the summary dialog: the
  // count is the confirmation, paused cron names say what will not
  // fire yet, and each fresh webhook secret is shown once in its
  // own box. Done lands on the first imported workflow.
  if (Array.isArray(created.imported)) {
    const imported = created.imported;
    state.importDialog = { created: imported[0] };
    $('importTitle').textContent = 'Workflows imported';
    const paused = imported.filter((w) => w.schedule_paused);
    const hooks = imported.filter((w) => w.webhook_secret);
    $('importHint').textContent =
      `Imported ${imported.length} workflow${imported.length === 1 ? '' : 's'}.` +
      (paused.length
        ? ` Cron starts paused: ${paused.map((w) => w.name).join(', ')}. Resume from the row when ready.`
        : '') +
      (hooks.length
        ? ' Webhook secrets below are shown once. Named secrets are not imported.'
        : ' Named secrets are not imported.');
    $('importSecret').hidden = true;
    $('importWebhookUrl').textContent = '';
    $('importWebhookSecret').textContent = '';
    const list = $('importBundleList');
    list.textContent = '';
    for (const wf of hooks) {
      const box = document.createElement('div');
      box.className = 'secret-box';
      const title = document.createElement('strong');
      title.textContent = `${wf.name}: webhook secret, copy it now.`;
      const urlLine = document.createElement('p');
      urlLine.textContent = 'Trigger URL: ';
      const urlCode = document.createElement('code');
      urlCode.textContent = `${location.origin}/workflows/${wf.id}/trigger`;
      urlLine.appendChild(urlCode);
      const secretLine = document.createElement('p');
      secretLine.textContent = 'Secret: ';
      const secretCode = document.createElement('code');
      secretCode.textContent = wf.webhook_secret;
      secretLine.appendChild(secretCode);
      const copyRow = document.createElement('div');
      copyRow.className = 'copy-row';
      for (const [label, code] of [['Copy URL', urlCode], ['Copy secret', secretCode]]) {
        const btn = document.createElement('button');
        btn.className = 'ghost';
        btn.textContent = label;
        btn.addEventListener('click', () => copyText(btn, code.textContent));
        copyRow.appendChild(btn);
      }
      box.append(title, urlLine, secretLine, copyRow);
      list.appendChild(box);
    }
    $('importDialog').showModal();
    // Focus the title, not Done: with many secrets Done sits at
    // the bottom, and focusing it scrolls the shown-once secrets
    // offscreen where one Enter dismisses them unseen.
    $('importDialog').scrollTop = 0;
    $('importTitle').focus({ preventScroll: true });
    return;
  }
  $('importTitle').textContent = 'Workflow imported';
  $('importBundleList').textContent = '';
  const type = created.definition?.trigger?.type;
  if (created.webhook_secret || type === 'cron') {
    state.importDialog = { created };
    $('importHint').textContent = type === 'cron'
      ? `${created.name} starts paused, so it cannot double-fire beside the original. Resume it from its row when you are ready.`
      : `${created.name} gets a fresh webhook secret. Named secrets are not imported.`;
    $('importSecret').hidden = !created.webhook_secret;
    // Clear any previous secret first: a cron dialog must not
    // carry the last webhook secret in its hidden DOM.
    $('importWebhookUrl').textContent = '';
    $('importWebhookSecret').textContent = '';
    if (created.webhook_secret) {
      $('importWebhookUrl').textContent =
        `${location.origin}/workflows/${created.id}/trigger`;
      $('importWebhookSecret').textContent = created.webhook_secret;
    }
    $('importDialog').showModal();
    $('importDoneBtn').focus();
    return;
  }
  landOnImported(created).catch(() => {});
}

async function landOnImported(created) {
  // Land on the import, the duplicate rule: clear filters that
  // would hide it, select it, and focus the Runs title. A refresh
  // that fails here must not leave a stale title pretending the
  // import is selected: name the failure where import errors go.
  clearWfFilter();
  clearRunStatus();
  let landed = false;
  try {
    await refreshWorkflows();
    landed = state.workflows.some((w) => w.id === created.id);
  } catch { /* landed stays false */ }
  if (!landed) {
    $('importError').textContent =
      `Imported ${created.name}, but the list could not refresh. Refresh the page to see it.`;
    $('importBtn').focus({ preventScroll: true });
    return;
  }
  await selectWorkflow(created.id).catch(() => {});
  $('runsTitle').focus({ preventScroll: true });
}

async function importDialogClosed() {
  const ctx = state.importDialog;
  state.importDialog = null;
  // Shown once means gone after Done: the secret leaves the DOM
  // with the dialog, not at the next import.
  $('importWebhookUrl').textContent = '';
  $('importWebhookSecret').textContent = '';
  $('importBundleList').textContent = '';
  if (ctx) await landOnImported(ctx.created);
  surfaceHeldImport();
}

async function openDupDialog(wfId) {
  if (anyWfDialogOpen()) return;
  state.wfOpening = wfId;
  let wf = null;
  let failed = false;
  try {
    wf = await fetchWorkflowFresh(wfId);
  } catch (err) {
    failed = true;
    alert(err.message);
  } finally {
    state.wfOpening = null;
  }
  if (failed) { surfaceHeldImport(); return; }
  if (!wf) {
    forgetWorkflow(wfId);
    alert('workflow not found');
    refreshWorkflows().catch(() => {});
    refreshDead(true).catch(() => {});
    refreshMetrics().catch(() => {});
    surfaceHeldImport();
    return;
  }
  if (anyWfDialogOpen()) return;
  const type = wf.definition?.trigger?.type;
  state.dupDialog = { wfId, submitting: false, created: null, nameEdited: false };
  $('dupTitle').textContent = 'Duplicate workflow';
  $('dupHint').textContent = type === 'cron'
    ? 'The copy starts paused. Secrets are not copied.'
    : type === 'webhook'
      ? 'The copy gets a fresh webhook secret. Named secrets are not copied.'
      : 'Secrets are not copied.';
  $('dupName').value = `${wf.name}-copy`;
  $('dupName').disabled = false;
  $('dupError').textContent = '';
  $('dupForm').hidden = false;
  $('dupSecret').hidden = true;
  $('dupCancelBtn').disabled = false;
  $('dupConfirmBtn').disabled = false;
  $('dupDialog').showModal();
  $('dupName').focus();
  $('dupName').select();
}

async function confirmDup() {
  const ctx = state.dupDialog;
  if (!ctx || ctx.submitting) return;
  const name = $('dupName').value.trim();
  if (ctx.nameEdited && name.length === 0) {
    $('dupError').textContent = 'Name is required.';
    $('dupName').focus();
    return;
  }
  // Untouched prefill sends no name: the server uniquifies the
  // default (-copy, -copy-2) under its lock, which a name typed here
  // cannot know about. Untouched is tracked by the input event, not
  // by comparing values: the input element itself rewrites some
  // names (a newline never survives into its value), and comparing
  // would read that rewrite as an edit. An edited name is used as
  // given.
  const body = ctx.nameEdited ? { name } : {};
  ctx.submitting = true;
  $('dupName').disabled = true;
  $('dupCancelBtn').disabled = true;
  $('dupConfirmBtn').disabled = true;
  $('dupError').textContent = '';
  try {
    ctx.created = await api(`/workflows/${ctx.wfId}/duplicate`, {
      method: 'POST', body: JSON.stringify(body),
    });
  } catch (err) {
    ctx.submitting = false;
    $('dupName').disabled = false;
    $('dupCancelBtn').disabled = false;
    $('dupConfirmBtn').disabled = false;
    $('dupError').textContent = err.message;
    $('dupConfirmBtn').focus();
    return;
  }
  if (ctx.created.webhook_secret) {
    ctx.submitting = false;
    $('dupTitle').textContent = 'Copy created';
    $('dupWebhookUrl').textContent =
      `${location.origin}/workflows/${ctx.created.id}/trigger`;
    $('dupWebhookSecret').textContent = ctx.created.webhook_secret;
    $('dupForm').hidden = true;
    $('dupSecret').hidden = false;
    $('dupDoneBtn').focus();
    return;
  }
  $('dupDialog').close();
}

async function dupDialogClosed() {
  const ctx = state.dupDialog;
  state.dupDialog = null;
  // Shown once means gone after Done, the import dialog rule.
  $('dupWebhookUrl').textContent = '';
  $('dupWebhookSecret').textContent = '';
  if (!ctx) return;
  if (!ctx.created) {
    if (dialogFocusLost('dupDialog')) landOnRowButton('dupBtn', ctx.wfId);
    return;
  }
  // Land on the copy, the create rule: clear filters that would hide
  // it, select it, and focus the Runs title.
  clearWfFilter();
  clearRunStatus();
  await refreshWorkflows().catch(() => {});
  await selectWorkflow(ctx.created.id).catch(() => {});
  if (dialogFocusLost('dupDialog') ||
      document.activeElement?.classList?.contains('dupBtn')) {
    $('runsTitle').focus({ preventScroll: true });
  }
}

async function openEditDialog(wfId) {
  if (anyWfDialogOpen()) return;
  state.wfOpening = wfId;
  let wf = null;
  let failed = false;
  try {
    wf = await fetchWorkflowFresh(wfId);
  } catch (err) {
    failed = true;
    alert(err.message);
  } finally {
    state.wfOpening = null;
  }
  if (failed) { surfaceHeldImport(); return; }
  if (!wf) {
    forgetWorkflow(wfId);
    alert('workflow not found');
    refreshWorkflows().catch(() => {});
    refreshDead(true).catch(() => {});
    refreshMetrics().catch(() => {});
    surfaceHeldImport();
    return;
  }
  if (anyWfDialogOpen()) return;
  state.editDialog = {
    wfId, submitting: false, saved: null,
    originalName: wf.name, originalDef: wf.definition,
    version: wf.version, nameEdited: false, defEdited: false,
  };
  $('editTitle').textContent = 'Edit workflow';
  $('editName').value = wf.name;
  $('editName').disabled = false;
  $('editDef').value = JSON.stringify(orderedDefinition(wf.definition), null, 2);
  $('editDef').disabled = false;
  $('editError').textContent = '';
  $('editForm').hidden = false;
  $('editSecret').hidden = true;
  $('editCancelBtn').disabled = false;
  $('editConfirmBtn').disabled = false;
  $('editDialog').showModal();
  $('editName').focus();
  $('editName').setSelectionRange($('editName').value.length, $('editName').value.length);
}

// jsonb returns keys in its own order (steps first), which buries
// the trigger below the fold in the editor. Version, trigger, then
// the rest, steps last: the shape creation shows.
function orderedDefinition(def) {
  if (def === null || typeof def !== 'object' || Array.isArray(def)) return def;
  // fromEntries, not assignment: a stored "__proto__" field must
  // survive as data, where out[key] = value would set the
  // prototype and silently drop it from the editor.
  const entries = [];
  for (const key of ['version', 'trigger']) {
    if (key in def) entries.push([key, def[key]]);
  }
  for (const key of Object.keys(def)) {
    if (key !== 'version' && key !== 'trigger' && key !== 'steps') entries.push([key, def[key]]);
  }
  if ('steps' in def) entries.push(['steps', def.steps]);
  return Object.fromEntries(entries);
}

async function confirmEdit() {
  const ctx = state.editDialog;
  if (!ctx || ctx.submitting) return;
  // Only changed fields go in the PATCH: resending an untouched
  // definition would reset the cron schedule for a rename, and an
  // untouched dialog saves nothing at all. Changed is tracked by
  // input events, not value comparison: the name input rewrites
  // some stored names on its own (newlines), and a stored definition
  // deeper than the editor rules must not block a rename-only save.
  const body = {};
  if (ctx.nameEdited) {
    const name = $('editName').value.trim();
    if (name.length === 0) {
      $('editError').textContent = 'Name is required.';
      $('editName').focus();
      return;
    }
    if (name !== ctx.originalName) body.name = name;
  }
  if (ctx.defEdited) {
    let definition;
    try {
      definition = JSON.parse($('editDef').value);
    } catch {
      $('editError').textContent =
        'Definition is not valid JSON. Fix it, or cancel to keep the current one.';
      $('editDef').focus();
      return;
    }
    const defError = editedInputError(definition);
    if (defError) {
      $('editError').textContent = defError.replace(/^input/, 'definition');
      $('editDef').focus();
      return;
    }
    const originalTooDeep = editedInputError(ctx.originalDef) !== null;
    if (originalTooDeep ||
        canonicalJson(definition) !== canonicalJson(ctx.originalDef)) {
      body.definition = definition;
    }
  }
  if (Object.keys(body).length === 0) {
    $('editDialog').close();
    return;
  }
  if (Number.isInteger(ctx.version)) body.expectedVersion = ctx.version;
  ctx.submitting = true;
  $('editName').disabled = true;
  $('editDef').disabled = true;
  $('editCancelBtn').disabled = true;
  $('editConfirmBtn').disabled = true;
  $('editError').textContent = '';
  try {
    ctx.saved = await api(`/workflows/${ctx.wfId}`, {
      method: 'PATCH', body: JSON.stringify(body),
    });
  } catch (err) {
    ctx.submitting = false;
    $('editName').disabled = false;
    $('editDef').disabled = false;
    $('editCancelBtn').disabled = false;
    $('editConfirmBtn').disabled = false;
    $('editError').textContent = err.message;
    $('editConfirmBtn').focus();
    return;
  }
  if (ctx.saved.webhook_secret) {
    ctx.submitting = false;
    $('editTitle').textContent = 'Saved';
    $('editWebhookUrl').textContent =
      `${location.origin}/workflows/${ctx.wfId}/trigger`;
    $('editWebhookSecret').textContent = ctx.saved.webhook_secret;
    $('editForm').hidden = true;
    $('editSecret').hidden = false;
    $('editDoneBtn').focus();
    return;
  }
  $('editDialog').close();
}

async function editDialogClosed() {
  const ctx = state.editDialog;
  state.editDialog = null;
  $('editWebhookUrl').textContent = '';
  $('editWebhookSecret').textContent = '';
  if (!ctx) return;
  if (ctx.saved) {
    await refreshWorkflows().catch(() => {});
    // The row may have left the filtered list under its new name or
    // trigger; the Runs title still names the selection either way.
    if (state.selectedWf === ctx.wfId) {
      const wf = state.workflows.find((w) => w.id === ctx.wfId);
      if (wf) setRunsTitle(wf);
    }
  }
  if (dialogFocusLost('editDialog')) landOnRowButton('editBtn', ctx.wfId);
}

// Delete (phase 4, item 31) is hard and total, so the confirm names
// the exact workflow with the shared label rules and states the full
// scope before anything happens. Cancel takes initial focus: the
// destructive button should never be one stray Enter away. The
// version shown here rides the request as expectedVersion, so a
// workflow edited after this dialog opened conflicts instead of
// being deleted under a stale name. An active run refusal stays
// inline, where the operator can cancel and go deal with the run.
async function openDeleteDialog(wfId) {
  if (anyWfDialogOpen()) return;
  state.wfOpening = wfId;
  let wf = null;
  let failed = false;
  try {
    const all = await api('/workflows');
    state.wfSeq++;
    state.workflows = all;
    wf = all.find((w) => w.id === wfId) ?? null;
  } catch (err) {
    failed = true;
    alert(err.message);
  } finally {
    state.wfOpening = null;
  }
  if (failed) { surfaceHeldImport(); return; }
  if (!wf) {
    forgetWorkflow(wfId);
    alert('workflow not found');
    refreshWorkflows().catch(() => {});
    refreshDead(true).catch(() => {});
    refreshMetrics().catch(() => {});
    surfaceHeldImport();
    return;
  }
  if (anyWfDialogOpen()) return;
  const label = wfLabel(wf);
  const ctx = { wfId, version: wf.version, submitting: false, deleted: null };
  state.deleteDialog = ctx;
  $('deleteTitle').textContent = 'Delete workflow';
  $('deleteTitle').title = `Delete ${label}`;
  $('deleteHint').innerHTML =
    `Delete <strong class="delete-name">${esc(label)}</strong>? ` +
    'Counting what goes with it...';
  // Real counts, only what exists: warning about secrets a workflow
  // never had is noise. A failed count falls back to the full scope
  // wording rather than understating the delete.
  Promise.all([
    apiPage(`/workflows/${wfId}/runs?limit=1`)
      .then((page) => Number(page.totalCount ?? 0)),
    api(`/workflows/${wfId}/secrets`).then((rows) => rows.length),
    apiPage(`/jobs?status=dead&workflowId=${wfId}&limit=1`)
      .then((page) => Number(page.totalCount ?? 0)),
  ]).then(([runs, secrets, dead]) => {
    if (state.deleteDialog !== ctx) return;
    if (!ctx.submitting) $('deleteConfirmBtn').disabled = false;
    const parts = [];
    if (runs > 0) parts.push(`${runs} run${runs === 1 ? '' : 's'}`);
    if (secrets > 0) parts.push(`${secrets} secret${secrets === 1 ? '' : 's'}`);
    if (dead > 0) parts.push(`${dead} dead letter${dead === 1 ? '' : 's'}`);
    const single = parts.length === 1 &&
      (runs === 1 || secrets === 1 || dead === 1);
    const listed = parts.length === 2
      ? `${parts[0]} and ${parts[1]}`
      : parts.join(', ').replace(/, ([^,]*)$/, ', and $1');
    const scope = parts.length === 0
      ? 'It has no runs, secrets, or dead letters.'
      : `Its ${listed} ${single ? 'is' : 'are'} deleted too.`;
    $('deleteHint').innerHTML =
      `Delete <strong class="delete-name">${esc(label)}</strong>? ` +
      `${scope} This cannot be undone.`;
  }).catch(() => {
    if (state.deleteDialog !== ctx) return;
    if (!ctx.submitting) $('deleteConfirmBtn').disabled = false;
    $('deleteHint').innerHTML =
      `Delete <strong class="delete-name">${esc(label)}</strong>? ` +
      'Its runs, secrets, and dead letters are deleted too. This cannot be undone.';
  });
  $('deleteError').textContent = '';
  $('deleteCancelBtn').disabled = false;
  // Confirm waits for the counts: deleting before the scope is
  // known defeats the dialog. It enables when counts settle, on
  // success or on the full-scope fallback.
  $('deleteConfirmBtn').disabled = true;
  $('deleteDialog').showModal();
  $('deleteCancelBtn').focus();
}

async function confirmDelete() {
  const ctx = state.deleteDialog;
  if (!ctx || ctx.submitting) return;
  ctx.submitting = true;
  $('deleteCancelBtn').disabled = true;
  $('deleteConfirmBtn').disabled = true;
  $('deleteError').textContent = '';
  const qs = Number.isInteger(ctx.version)
    ? `?expectedVersion=${ctx.version}` : '';
  try {
    ctx.deleted = await api(`/workflows/${ctx.wfId}${qs}`, { method: 'DELETE' });
  } catch (err) {
    if (err.status === 404) {
      // Already gone (another tab, or our own delete whose response
      // was lost): the goal state holds, so clean up like a success.
      ctx.deleted = { alreadyGone: true };
      $('deleteDialog').close();
      return;
    }
    ctx.submitting = false;
    $('deleteCancelBtn').disabled = false;
    $('deleteConfirmBtn').disabled = false;
    $('deleteError').textContent = err.message;
    // A version conflict can only conflict again from here, so land
    // on Cancel; an active-run refusal can succeed on retry.
    if (err.message.includes('changed since')) $('deleteCancelBtn').focus();
    else $('deleteConfirmBtn').focus();
    return;
  }
  $('deleteDialog').close();
}

async function deleteDialogClosed() {
  const ctx = state.deleteDialog;
  state.deleteDialog = null;
  if (!ctx) return;
  // The native dialog restores focus to whatever held it before
  // showModal, which after a row tap is the Runs title, not the
  // Delete button. That counts as lost here: cancel hands focus
  // back to Delete, a completed delete lands on search.
  const focusLost = () => dialogFocusLost('deleteDialog') ||
    document.activeElement === $('runsTitle');
  if (!ctx.deleted) {
    if (focusLost()) landOnRowButton('deleteBtn', ctx.wfId);
    return;
  }
  // Every surface that named the workflow lets go at once, in this
  // tick, not at the next 5s refresh, and local pruning happens
  // before the refreshes so a failed fetch cannot resurrect it.
  forgetWorkflow(ctx.wfId);
  await Promise.all([
    refreshWorkflows().catch(() => {}),
    refreshDead(true).catch(() => {}),
    refreshMetrics().catch(() => {}),
  ]);
  if (focusLost()) {
    $('wfSearch').focus({ preventScroll: true });
  }
}

// Manual Run opens the same input dialog as the re-run confirm
// (phase 4, item 26), prefilled with the last hand-chosen input for
// this workflow (item 27): retyping the same payload every run was
// the friction the dialog left behind. The prefill is fetched fresh
// from the server, so it follows the workflow across browsers, and a
// failed fetch still opens the dialog on an empty object with the
// failure named, never silently pretending there was no last input.
// The title names the workflow with the shared label rules, capped
// at two lines with the short id on its own line for same-named
// workflows, so the operator can tell which workflow is about to
// run without a long name stacking the dialog tall.
async function openRunDialog(wfId) {
  if (state.runDialog !== null || state.runOpening !== null ||
      state.rerunDialog !== null || state.rerunOpening !== null ||
      state.dupDialog !== null || state.editDialog !== null ||
      state.deleteDialog !== null || state.importDialog !== null ||
    state.wfOpening !== null) return;
  state.runOpening = wfId;
  let last = null;
  let loadError = null;
  try {
    last = await api(`/workflows/${wfId}/last-manual-input`);
  } catch (err) {
    if (err.status === 404) {
      state.runOpening = null;
      forgetWorkflow(wfId);
      alert('workflow not found');
      refreshWorkflows().catch(() => {});
      refreshDead(true).catch(() => {});
      refreshMetrics().catch(() => {});
      surfaceHeldImport();
      return;
    }
    loadError = err.message;
  } finally {
    state.runOpening = null;
  }
  if (state.runDialog !== null || state.rerunDialog !== null) return;
  const wf = state.workflows.find((w) => w.id === wfId);
  const label = wf ? wfLabel(wf) : wfId;
  const title = $('runTitle');
  title.title = `Run ${label}`;
  title.setAttribute('aria-label', `Run ${label}`);
  const dup = wf !== undefined && label !== wf.name;
  title.innerHTML =
    `<span class="runs-title-text">Run ${esc(wf ? wf.name : label)}</span>` +
    (dup ? ` <span class="runs-title-id">${esc(label.slice(wf.name.length).trim())}</span>` : '');
  state.runDialog = { wfId, submitting: false, created: null };
  const found = last !== null && last.found === true &&
    Object.prototype.hasOwnProperty.call(last, 'input');
  $('runInput').value = found
    ? JSON.stringify(last.input, null, 2)
    : '{}';
  $('runHint').innerHTML = found
    ? 'Prefilled with your last manual input. Edit it, or replace it whole.'
    : 'Steps read this as <span class="mono">{{ input.field }}</span>. Leave <span class="mono">{}</span> for no input.';
  $('runInput').disabled = false;
  $('runError').textContent = loadError === null
    ? ''
    : `Could not load your last input (${loadError}). Starting from {}.`;
  $('runCancelBtn').disabled = false;
  $('runConfirmBtn').disabled = false;
  $('runDialog').showModal();
  $('runInput').focus();
  if ($('runInput').value === '{}') {
    // Cursor inside the braces: typing a field is the next move, and
    // the empty object stays valid until the operator changes it.
    $('runInput').setSelectionRange(1, 1);
  } else {
    // Read the prefill from the top, the re-run rule.
    $('runInput').setSelectionRange(0, 0);
    $('runInput').scrollTop = 0;
  }
}

// Confirm stays in the dialog while the request is in flight, the
// re-run rule: invalid JSON and a failed start show inline with the
// edit intact, and only a created run closes the dialog. The parsed
// value is the input whole, null, scalar, and array included,
// exactly what the API stores.
async function confirmRun() {
  const ctx = state.runDialog;
  if (!ctx || ctx.submitting) return;
  let input;
  try {
    input = JSON.parse($('runInput').value);
  } catch {
    $('runError').textContent =
      'Input is not valid JSON. Fix it, or cancel to start nothing.';
    $('runInput').focus();
    return;
  }
  const inputError = editedInputError(input);
  if (inputError) {
    $('runError').textContent = inputError;
    $('runInput').focus();
    return;
  }
  ctx.submitting = true;
  $('runInput').disabled = true;
  $('runCancelBtn').disabled = true;
  $('runConfirmBtn').disabled = true;
  $('runError').textContent = '';
  try {
    ctx.created = await api(`/workflows/${ctx.wfId}/run`, {
      method: 'POST', body: JSON.stringify(input),
    });
  } catch (err) {
    ctx.submitting = false;
    $('runInput').disabled = false;
    $('runCancelBtn').disabled = false;
    $('runConfirmBtn').disabled = false;
    $('runError').textContent = err.message;
    $('runConfirmBtn').focus();
    return;
  }
  $('runDialog').close();
}

// Closing is where focus and the fresh run land, however it closed,
// and the landing must not depend on input modality: Safari and iOS
// never focus the tapped Run button, keyboard does, and the tick
// rebuilds the workflow list under either, detaching whatever the
// native dialog restore pointed at. So whenever focus would drop
// to BODY (or is still inside the closing dialog), land it
// explicitly; a live element outside the dialog is deliberate focus
// and stays put. Cancel and Esc create nothing and hand back to
// the rebuilt Run button, falling back to the search box when the
// workflow was filtered or deleted out of the list meanwhile. A
// created run keeps the old landing: the status filter clears so
// the fresh run is visible, its workflow is selected, and focus
// lands on the Runs title.
async function runDialogClosed() {
  const ctx = state.runDialog;
  state.runDialog = null;
  if (!ctx) return;
  const lost = () => {
    const active = document.activeElement;
    return !active || active === document.body ||
      $('runDialog').contains(active);
  };
  if (!ctx.created) {
    if (lost()) {
      const target = document.querySelector(
        `#workflowList .runBtn[data-wf="${ctx.wfId}"]`);
      if (target && !target.disabled) target.focus({ preventScroll: true });
      else $('wfSearch').focus({ preventScroll: true });
    }
    return;
  }
  clearRunStatus();
  await selectWorkflow(ctx.wfId).catch(() => {});
  // selectWorkflow ends with an unawaited list refresh whose rebuild
  // detaches the restored Run button, so a focus still sitting on
  // that button is lost focus too, just not yet.
  const active = document.activeElement;
  if (lost() || active?.classList?.contains('runBtn')) {
    $('runsTitle').focus({ preventScroll: true });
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
  resetRunDepth();
}

// A new workflow, a new filter, or a fresh run starts the list at the
// first page again: depth loaded under the old lens would bury the
// run the operator just asked for under pages of history.
function resetRunDepth() {
  state.runDepth = 20;
  state.runHasMore = false;
  state.runLoadingMore = false;
  state.runMoreError = false;
  state.runLoadSeq++;
  state.runHtml = null;
  state.runFocusIntent = null;
}

async function refreshRuns(opts = {}) {
  if (!state.selectedWf) return;
  // A finger or Space key is down on a list button: rebuilding now
  // would destroy it before release and eat the tap. Defer to the
  // release handler, like refreshMetrics does for its doors.
  if (state.runPressed) {
    state.runPending = true;
    return;
  }
  const seq = ++state.runSeq;
  const wfId = state.selectedWf;
  const status = state.runStatus;
  const depth = state.runDepth;
  let runs;
  let nextCursor;
  try {
    const params = new URLSearchParams({ limit: String(depth) });
    if (status) params.set('status', status);
    ({ data: runs, nextCursor } = await apiPage(`/workflows/${wfId}/runs?${params}`));
  } catch (err) {
    // A failed fetch must not leave the previous slice under the new
    // filter or workflow title, reading as if it matched. Say so; the
    // tick retries every 5s. But when the list on screen already
    // matches this lens, keep it: one failed tick must not wipe up to
    // 500 loaded runs and the scroll position with them. A failed
    // Show older keeps the list too, and its button carries the error.
    if (!opts.preserveOnError &&
        seq === state.runSeq && state.selectedWf === wfId && state.runStatus === status &&
        state.runsLens !== `${wfId}|${status}`) {
      $('runList').innerHTML = '<p class="empty">Could not load runs. Retrying.</p>';
      state.runHtml = null;
    }
    throw err;
  }
  if (seq !== state.runSeq || state.selectedWf !== wfId || state.runStatus !== status) return;
  state.runs = runs;
  state.runHasMore = nextCursor !== null;
  state.runsLens = `${wfId}|${status}`;
  const el = $('runList');
  const html = runs.length === 0
    ? (status
      ? `<p class="empty">No ${esc(status)} runs.</p>`
      : '<p class="empty">No runs yet. Press Run on the workflow.</p>')
    : runs
    .map(
      (r) => `<div class="row ${state.selectedRun === r.id ? 'selected' : ''}" data-run="${esc(r.id)}">
        <div class="grow">
          <div class="sub segs"><span class="seg">${esc(triggerLabel(r.trigger))}</span><span class="seg">${fmtTimeShort(r.started_at)}</span>${fmtDuration(r.duration_ms) ? '<span class="seg">' + fmtDuration(r.duration_ms) + '</span>' : ''}${r.deadline_at ? '<span class="seg seg-deadline">deadline ' + fmtTimeShort(r.deadline_at) + '</span>' : ''}</div>
        </div>
        ${pill(r.status)}
        <span class="cancel-slot">${r.status === 'running' ? `<button class="ghost danger cancelBtn" data-run="${esc(r.id)}"${state.cancelling.has(r.id) ? ' disabled' : ''}>Cancel</button>` : `<button class="ghost rerunBtn" data-run="${esc(r.id)}"${state.rerunning.has(r.id) ? ' disabled' : ''}>Re-run</button>`}</span>
      </div>`,
    )
    .join('') +
    (state.runHasMore && depth < 500
      ? `<button class="ghost moreRunsBtn"${state.runLoadingMore ? ' disabled' : ''}>${state.runLoadingMore ? 'Loading...' : state.runMoreError ? 'Could not load older runs. Try again' : 'Show older runs'}</button>`
      : state.runHasMore
        ? '<p class="empty">Showing the newest 500 runs.</p>'
        : '');
  // Unchanged tick: leave the DOM alone, so a held press, keyboard
  // focus, and text selection survive the 5s refresh.
  if (html === state.runHtml) return;
  // A press that started while this fetch was in flight: rebuilding
  // now would destroy the pressed element before release and eat the
  // tap, so defer the render to the release handler.
  if (state.runPressed) {
    state.runPending = true;
    return;
  }
  // When rows do change, hand focus back to the same button instead
  // of dropping a keyboard operator at the top of the page. Intent
  // captured before an action disabled its button wins; otherwise
  // read the focused element. A run button matches by run id across
  // Cancel and Re-run, so a run finishing under focus keeps it.
  const active = document.activeElement;
  const intent = state.runFocusIntent;
  state.runFocusIntent = null;
  // A button focused right now beats intent: the operator moved
  // there deliberately during the load, and its replacement should
  // take the focus, not the intent target. Intent applies only when
  // focus was lost (BODY) by disabling the activated button. Focus
  // deliberately outside the list is left alone entirely.
  const activeSel = active && el.contains(active)
    ? active.classList.contains('moreRunsBtn')
      ? '.moreRunsBtn'
      : active.dataset?.run
        ? `.cancelBtn[data-run="${active.dataset.run}"], .rerunBtn[data-run="${active.dataset.run}"]`
        : null
    : null;
  const focusLost = !active || active === document.body;
  const focusSel = activeSel ??
    (focusLost && intent === 'more'
      ? '.moreRunsBtn'
      : focusLost && intent
        ? `.cancelBtn[data-run="${intent}"], .rerunBtn[data-run="${intent}"]`
        : null);
  el.innerHTML = html;
  state.runHtml = html;
  el.querySelectorAll('.row').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('.cancelBtn, .rerunBtn')) return;
      selectRun(row.dataset.run).catch(() => {});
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
  el.querySelector('.moreRunsBtn')?.addEventListener('click', () => {
    showOlderRuns().catch(() => {});
  });
  if (focusSel) {
    const target = el.querySelector(focusSel);
    // Last page, or the focused row is gone: land focus on the Runs
    // title instead of the top of the page. A still-disabled target
    // (action in flight) keeps the intent for the next render.
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else if (target) {
      state.runFocusIntent = focusSel === '.moreRunsBtn'
        ? 'more'
        : target.dataset.run;
    } else $('runsTitle').focus({ preventScroll: true });
  }
}

// Grow the depth and refetch the whole window in one request. The
// cursor API would append just the next page, but then the tick would
// have to merge pages and older rows would go stale; one window
// refetch keeps one code path and every row fresh, and 500 rows is
// small. On failure the depth rolls back so the button retries the
// same page instead of silently skipping it.
async function showOlderRuns() {
  if (state.runLoadingMore || !state.runHasMore || state.runDepth >= 500) return;
  const wfId = state.selectedWf;
  const status = state.runStatus;
  const loadSeq = ++state.runLoadSeq;
  state.runLoadingMore = true;
  state.runMoreError = false;
  state.runDepth = Math.min(500, state.runDepth + 20);
  const btn = document.querySelector('#runList .moreRunsBtn');
  if (btn && document.activeElement === btn) state.runFocusIntent = 'more';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Loading...';
  }
  let failed = false;
  try {
    await refreshRuns({ preserveOnError: true });
  } catch {
    failed = true;
    // Roll back only if this load still owns the depth and the
    // deeper window never landed: a tick fetch at the new depth may
    // have succeeded while this one failed, and rolling back then
    // would shrink a list that already grew. Ownership matters after
    // an A-B-A workflow hop, where lens checks match again but a
    // newer load is in flight.
    if (loadSeq === state.runLoadSeq &&
        state.selectedWf === wfId && state.runStatus === status &&
        state.runs.length <= state.runDepth - 20) {
      state.runDepth = Math.max(20, state.runDepth - 20);
      state.runMoreError = true;
    } else {
      failed = false;
    }
  } finally {
    // Only the load that still owns the flag may clear it: a stale
    // completion after a workflow switch must not unlock a newer
    // load still in flight.
    if (loadSeq === state.runLoadSeq) state.runLoadingMore = false;
    // A tick that rendered mid-load left a disabled Loading button as
    // the last render, and this refresh may have been superseded by
    // that tick, so nothing re-renders until the next tick. Hand the
    // button back now.
    if (loadSeq === state.runLoadSeq &&
        state.selectedWf === wfId && state.runStatus === status) {
      const done = document.querySelector('#runList .moreRunsBtn');
      if (done && done.textContent === 'Loading...') {
        done.disabled = false;
        done.textContent = failed
          ? 'Could not load older runs. Try again'
          : 'Show older runs';
      }
      // The render during the load kept the focus intent because the
      // button was disabled; now that it is back, restore focus
      // instead of waiting for the next tick. Last page has no
      // button, so the Runs title takes it.
      if (state.runFocusIntent === 'more') {
        const lost = !document.activeElement || document.activeElement === document.body;
        // Clear either way: an intent that survives the load would
        // yank focus on a later tick from wherever the operator
        // deliberately put it.
        state.runFocusIntent = null;
        if (lost && done && !done.disabled) done.focus({ preventScroll: true });
        else if (lost && !done) $('runsTitle').focus({ preventScroll: true });
      }
    }
  }
}

async function selectRun(runId) {
  // A detail focus intent belongs to one run: opening another run
  // must not inherit it and land focus on its action button. List
  // intent dies here too: opening a run is a deliberate move away
  // from the list action that captured it.
  if (state.detailFocusIntent !== runId) state.detailFocusIntent = null;
  state.runFocusIntent = null;
  state.selectedRun = runId;
  $('detailCard').hidden = false;
  try {
    await refreshRunDetail();
  } catch (err) {
    // Failed navigation must not leave an intent that steals focus
    // when the run is opened later by mouse.
    if (state.detailFocusIntent === runId) state.detailFocusIntent = null;
    throw err;
  }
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
  if (state.detailKey === detailKey) {
    // A tick may have rebuilt already: settle a pending focus intent
    // against the button on screen instead of leaving it stale.
    if (state.detailFocusIntent === run.id) {
      const lost = !document.activeElement || document.activeElement === document.body;
      const action = $('cancelRunBtn') ?? $('rerunRunBtn');
      // Keep the intent while the action is still in flight and
      // focus is lost: clearing it here would drop the successor
      // landing when the action completes after a tick.
      if (!lost || !action || !action.disabled) {
        state.detailFocusIntent = null;
        if (lost && action && !action.disabled) action.focus({ preventScroll: true });
      }
    }
    return run.status;
  }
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
    rerunOfLink.addEventListener('click', () => {
      // Keyboard activation of the link lands focus on the parent
      // run action after the rebuild, not BODY. A mouse click keeps
      // focus wherever the click left it.
      if (document.activeElement === rerunOfLink) {
        state.detailFocusIntent = run.rerun_of;
      }
      selectRun(run.rerun_of).catch(() => {});
    });
  }
  document.querySelectorAll('#runDetail details').forEach((d) => {
    if (openKeys.has(d.dataset.dkey)) d.open = true;
  });
  // Detail action activation: disabling the focused button blurred
  // to BODY, so land focus on the rebuilt action button. A deliberate
  // move elsewhere clears the intent instead of stealing focus back.
  if (state.detailFocusIntent === run.id) {
    const lost = !document.activeElement || document.activeElement === document.body;
    const action = $('cancelRunBtn') ?? $('rerunRunBtn');
    if (lost && action && !action.disabled) {
      state.detailFocusIntent = null;
      action.focus({ preventScroll: true });
    } else if (!lost || !action) {
      state.detailFocusIntent = null;
    }
  }
  return run.status;
}

// Workflow names are not unique. When two share a name, the label gains
// a short id so the filter, the rows, and the confirm can never point at
// the wrong pile while reading identically. Names that differ only in
// whitespace render as the same words, so they count as sharing a name.
// A workflow literally named like another workflow's suffixed label
// ("sync (a1b2c3d4)") gains its own suffix too, on every surface, so no
// two labels ever read identically. Labels are computed once per
// workflow list and cached on its identity: the tick rebuilds rows for
// every workflow, and a per-row scan of the whole list is quadratic.
let wfLabelCache = null;
function wfLabelData() {
  if (wfLabelCache && wfLabelCache.src === state.workflows
      && wfLabelCache.len === state.workflows.length) return wfLabelCache;
  // Comparison only, never display: NFC folds composed and decomposed
  // accents that render identically, and invisible characters are
  // stripped by class, not by enumeration: every Unicode format
  // character (Cf: zero-width, direction marks, bidi controls, tag
  // characters, invisible operators) and every default-ignorable
  // code point (variation selectors, Mongolian free variation
  // selectors, unassigned ignorable ranges, invisible marks), plus
  // DEL and the C1 controls, which render as nothing. ZWNJ and ZWJ
  // are exempt: they visibly shape scripts and emoji. Invisible
  // twins count as sharing a name. A false suffix is harmless; a
  // false bare label reading identically to another workflow is
  // the defect.
  const norm = (s) => String(s ?? '').normalize('NFC')
    .replace(/(?![\u200c\u200d])[\p{Cf}\p{Default_Ignorable_Code_Point}\u007f-\u009f]/gu, '')
    .trim().replace(/\s+/g, ' ');
  const byNorm = new Map();
  for (const w of state.workflows) {
    const key = norm(w.name);
    if (!byNorm.has(key)) byNorm.set(key, []);
    byNorm.get(key).push(w);
  }
  // Fixed point, not one level: a workflow named like a mimic's
  // suffixed label needs a suffix too, and so on down the chain,
  // until no bare name equals a suffixed label. Breadth-first over
  // the norm index, each workflow queued once, so a deep chain
  // costs linear time on the 5s tick instead of rescanning the
  // whole list per level.
  const needs = new Set();
  const queue = [];
  for (const group of byNorm.values()) {
    if (group.length > 1) for (const w of group) { needs.add(w); queue.push(w); }
  }
  const suffixed = new Set();
  for (let i = 0; i < queue.length; i++) {
    const w = queue[i];
    const labelNorm = norm(`${w.name} (${w.id.slice(0, 8)})`);
    if (suffixed.has(labelNorm)) continue;
    suffixed.add(labelNorm);
    for (const o of byNorm.get(labelNorm) ?? []) {
      if (!needs.has(o)) { needs.add(o); queue.push(o); }
    }
  }
  const labels = new Map();
  for (const w of state.workflows) {
    labels.set(w.id, {
      name: w.name,
      label: needs.has(w) ? `${w.name} (${w.id.slice(0, 8)})` : w.name,
    });
  }
  const labelNorms = new Set([...labels.values()].map((e) => norm(e.label)));
  wfLabelCache = {
    src: state.workflows, len: state.workflows.length,
    norm, suffixed, labels, labelNorms,
  };
  return wfLabelCache;
}
function wfLabel(w) {
  const { norm, suffixed, labels, labelNorms } = wfLabelData();
  const hit = labels.get(w.id);
  if (hit && hit.name === w.name) return hit.label;
  // A workflow outside the loaded list (a dead job whose workflow is
  // gone, a stale row): judge it against the list directly. The
  // loop covers a suffixed label that itself lands on a listed
  // workflow's label, appending again until it reads distinctly.
  const twin = state.workflows.some(
    (o) => o.id !== w.id && norm(o.name) === norm(w.name),
  );
  let label = (twin || suffixed.has(norm(w.name)))
    ? `${w.name} (${String(w.id).slice(0, 8)})`
    : w.name;
  while (labelNorms.has(norm(label))
      && ![...labels].some(([id, e]) => id === w.id && e.label === label)) {
    label = `${label} (${String(w.id).slice(0, 8)})`;
  }
  return label;
}

// The Runs heading: capped at two lines by CSS, full label on the
// title and aria label, short id on its own line for same-named
// workflows. Rebuilt only when the label actually changes, so the
// 5s tick never churns the heading under a screen reader or a
// text selection, and focus on the heading survives a rename.
function setRunsTitle(wf) {
  const h = $('runsTitle');
  const label = wf ? wfLabel(wf) : null;
  const key = wf ? `${wf.id}\n${wf.name}\n${label}` : '';
  if (h.dataset.key === key) return;
  h.dataset.key = key;
  if (!wf) {
    h.textContent = 'Runs';
    h.removeAttribute('title');
    h.removeAttribute('aria-label');
    return;
  }
  const dup = label !== wf.name;
  h.title = `Runs: ${label}`;
  h.setAttribute('aria-label', `Runs: ${label}`);
  h.innerHTML =
    `<span class="runs-title-text${dup ? ' runs-title-dup' : ''}">Runs: ${esc(wf.name)}</span>` +
    (dup ? ` <span class="runs-title-id">${esc(label.slice(wf.name.length).trim())}</span>` : '');
}

function wireDeadFilter(el) {
  const sel = el.querySelector('#deadWfFilter');
  if (sel) {
    sel.addEventListener('change', () => {
      if (state.replayingAll) {
        sel.value = state.deadWf;
        return;
      }
      state.deadWf = sel.value;
      // A new scope starts at the first page again: depth loaded under
      // the old filter would bury this workflow's newest deaths under
      // pages of its history, the run list lens rule. The expanded
      // group belonged to the old scope, so it collapses too.
      resetDeadDepth();
      state.deadGroupKey = null;
      // Force: the select keeps focus after a change, and the focus guard
      // exists for the tick, not for the operator's own change.
      refreshDead(true).catch(() => {});
    });
  }
  const view = el.querySelector('#deadView');
  if (view) {
    view.addEventListener('change', () => {
      if (state.replayingAll) {
        view.value = state.deadView;
        return;
      }
      state.deadView = view.value;
      resetDeadDepth();
      refreshDead(true).catch(() => {});
    });
  }
}

function deadViewHtml() {
  return `<select id="deadView" class="dead-view" aria-label="Dead letter view">
           <option value="grouped"${state.deadView === 'grouped' ? ' selected' : ''}>Grouped</option>
           <option value="all"${state.deadView === 'all' ? ' selected' : ''}>All jobs</option>
         </select>`;
}

function deadControlFocused() {
  const id = document.activeElement?.id;
  return id === 'deadWfFilter' || id === 'deadView';
}

function deadFilterHtml(deadWf, show) {
  if (!show) return '';
  const selectedWf = state.workflows.find((w) => w.id === deadWf);
  return `<select id="deadWfFilter" class="dead-filter" aria-label="Filter dead jobs by workflow">
           <option value="">All workflows</option>
           ${state.workflows
             .map(
               (w) =>
                 `<option value="${esc(w.id)}"${w.id === deadWf ? ' selected' : ''}>${esc(wfLabel(w))}</option>`,
             )
             .join('')}
           ${deadWf && !selectedWf ? `<option value="${esc(deadWf)}" selected>${esc(deadWf.slice(0, 8))}</option>` : ''}
         </select>`;
}

function resetDeadDepth() {
  state.deadDepth = 100;
  state.deadGroupDepth = 100;
  state.deadHasMore = false;
  state.deadLoadingMore = false;
  state.deadMoreError = false;
  state.deadLoadSeq++;
  state.deadHtml = null;
  state.deadFocusIntent = null;
}

// One dead job row, shared by the flat list and an expanded group so
// the two can never drift: tap opens the run, Replay revives the job.
// Inside a group the workflow and error are the group header, so the
// row drops both instead of repeating them on every job.
function deadJobRowHtml(j, deadWf, inGroup = false) {
  const runId = typeof j.payload?.runId === 'string' ? j.payload.runId : '';
  const openable = j.workflow_id && /^[0-9a-f-]{36}$/i.test(runId);
  return `<div class="row"${openable ? ` data-wf="${esc(j.workflow_id)}" data-run="${esc(runId)}" title="Open run"` : ''}>
        <div class="grow">
          <div class="name mono">${esc(j.id.slice(0, 8))}${j.kind !== 'workflow_run' ? ` &middot; ${esc(j.kind)}` : ''}</div>
          <div class="sub">${!inGroup && !deadWf && j.workflow_name ? `${esc(wfLabel({ id: j.workflow_id, name: j.workflow_name }))} &middot; ` : ''}${inGroup ? '' : `${esc(j.attempts)} attempt${j.attempts === 1 ? '' : 's'} &middot; `}<span class="keep">${fmtTimeShort(j.updated_at)}</span>${j.run_status === 'cancelled' ? ' &middot; cancelled run' : ''}</div>
          ${!inGroup && j.last_error ? `<div class="sub" title="${esc(j.last_error)}">${esc(j.last_error)}</div>` : ''}
        </div>
        ${j.run_status === 'cancelled' ? '' : `<button class="ghost replayBtn" data-job="${esc(j.id)}">Replay</button>`}
      </div>`;
}

// Group death span as one range: "Dec 20, 11:23 AM to 4:10 PM" on one
// day, full dates when the span crosses days, one time when every
// death shares the instant.
function fmtRange(oldest, newest) {
  if (!oldest || oldest === newest) return fmtTimeShort(newest);
  const o = new Date(oldest);
  const n = new Date(newest);
  if (o.toDateString() === n.toDateString()) {
    return `${fmtTimeShort(oldest)} to ${n.toLocaleString(undefined, { hour: 'numeric', minute: '2-digit' })}`;
  }
  return `${fmtTimeShort(oldest)} to ${fmtTimeShort(newest)}`;
}

async function refreshDead(force = false, opts = {}) {
  // While a Replay all drain runs, the 5s tick must not rebuild the list
  // with a fresh enabled button and let a second drain start.
  if (state.replayingAll) return;
  // The tick rebuild would destroy the filter select mid-use: skip while
  // it has focus, the next tick after blur refreshes the list.
  if (!force && deadControlFocused()) return;
  // A finger or Space key is down on a list button: rebuilding now
  // would destroy it before release and eat the tap. Defer to the
  // release handler, like refreshRuns does.
  if (state.deadPressed && !force) {
    state.deadPending = true;
    return;
  }
  const seq = ++state.deadSeq;
  const deadWf = state.deadWf;
  const view = state.deadView;
  const lens = `${deadWf}|${view}`;
  const depth = view === 'grouped' ? state.deadGroupDepth : state.deadDepth;
  let jobs = [];
  let groups = null;
  let groupJobs = [];
  let nextCursor = null;
  let truncated = false;
  let totalCount = null;
  let replayableCount = null;
  try {
    if (view === 'grouped') {
      const params = new URLSearchParams({ limit: String(depth) });
      if (deadWf) params.set('workflowId', deadWf);
      ({ data: groups, truncated, totalCount, replayableCount } =
        await apiPage(`/jobs/groups?${params}`));
      // The expanded group refreshes with the tick. A group that left
      // the pile, or fell past the shown depth, collapses instead of
      // stranding an expansion with no row to close it from.
      const expanded = groups.find((g) => g.key === state.deadGroupKey);
      // Only a current fetch may collapse: a stale response from the
      // previous scope landing after the operator expanded a group in
      // the new scope must not null their expansion.
      if (state.deadGroupKey && !expanded &&
          seq === state.deadSeq && state.deadWf === deadWf &&
          state.deadView === view) {
        state.deadGroupKey = null;
      }
      if (expanded) {
        const gp = new URLSearchParams({
          status: 'dead', limit: '500', group: expanded.key,
        });
        ({ data: groupJobs } = await apiPage(`/jobs?${gp}`));
      }
    } else {
      const params = new URLSearchParams({ status: 'dead', limit: String(depth) });
      if (deadWf) params.set('workflowId', deadWf);
      ({ data: jobs, nextCursor, totalCount, replayableCount } =
        await apiPage(`/jobs?${params}`));
    }
  } catch (err) {
    // A failed fetch must not leave the previous scope's rows under
    // the new filter, reading as if they matched. When the list on
    // screen already matches this scope, keep it: one failed tick
    // must not wipe up to 500 loaded jobs. A failed Show older keeps
    // the list too, and its button carries the error.
    if (!opts.preserveOnError &&
        seq === state.deadSeq && state.deadWf === deadWf &&
        state.deadView === view &&
        state.deadLens !== lens) {
      // The filter select stays: an operator who just changed scope
      // into a failing fetch must still be able to change it back
      // without waiting for a tick to succeed.
      const el = $('deadList');
      const focusedId = deadControlFocused() ? document.activeElement.id : null;
      const filterHtml = deadFilterHtml(deadWf, state.deadCount > 0 || !!deadWf);
      el.innerHTML =
        `<div class="row dead-head" style="padding:0 8px 10px 8px">${deadViewHtml()}${filterHtml}</div>` +
        '<p class="empty">Could not load dead jobs. Retrying.</p>';
      state.deadHtml = null;
      wireDeadFilter(el);
      if (focusedId) el.querySelector(`#${focusedId}`)?.focus({ preventScroll: true });
    }
    throw err;
  }
  // A tick fetch already in flight when the drain started, or when the
  // filter changed, resolves here: do not rebuild with stale scope.
  if (seq !== state.deadSeq || state.replayingAll || state.deadWf !== deadWf ||
      state.deadView !== view) return;
  if (!force && deadControlFocused()) return;
  const grouped = view === 'grouped';
  state.deadHasMore = grouped ? truncated : nextCursor !== null;
  // The exact pile size and replayable size ride the X-Total-Count and
  // X-Replayable-Count headers in both views (item 24): grouped rows
  // are truncated at the group limit, and summing only the shown
  // groups made the count and the Replay all label a floor with a
  // plus, which does not say whether the number is the scope or only
  // the shown part. The shown sums stay as the fallback for a server
  // that sends no headers, plus and all, because a floor labeled as a
  // floor is honest and an exact claim without the header is not.
  // Replay all promises only replayable jobs: dead jobs of cancelled
  // runs stay dead forever, so they count in the pile, never in the
  // label, and the confirm names how many stay.
  // The header pair validates together against the rows in the same
  // response, never one header alone: replayable above total, a total
  // below the shown rows, an untruncated total that disagrees with
  // the shown sum, or a count past safe-integer range is a malformed
  // pair, and either header failing discards both. Trusting one
  // header while the other fell back produced labels like "5+ dead
  // jobs" beside "Replay all (105)", and a zero header over shown
  // rows hid the pile behind the empty state. The fallback is the
  // shown sums with a plus whenever the view is incomplete, grouped
  // truncation or a flat next cursor alike, and a null drain bound.
  const shownTotal = grouped
    ? groups.reduce((sum, g) => sum + g.count, 0)
    : jobs.length;
  const shownReplayable = grouped
    ? groups.reduce((sum, g) => sum + g.replayable_count, 0)
    : jobs.filter((j) => j.run_status !== 'cancelled').length;
  const incomplete = grouped ? truncated : nextCursor !== null;
  const exactCount = (v) => {
    if (typeof v !== 'string' || !/^\d+$/.test(v)) return null;
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : null;
  };
  let exactTotal = exactCount(totalCount);
  let exactReplayable = exactCount(replayableCount);
  if (exactTotal === null || exactReplayable === null ||
      exactReplayable > exactTotal ||
      exactTotal < shownTotal || exactReplayable < shownReplayable ||
      (!incomplete &&
        (exactTotal !== shownTotal || exactReplayable !== shownReplayable))) {
    exactTotal = null;
    exactReplayable = null;
  }
  const total = exactTotal ?? shownTotal;
  const replayable = exactReplayable ?? shownReplayable;
  const totalPlus = exactTotal === null && incomplete;
  const replayablePlus = exactReplayable === null && incomplete;
  state.deadCount = total;
  state.deadShown = grouped ? groups.length : jobs.length;
  state.deadLens = lens;
  const el = $('deadList');
  const selectedWf = state.workflows.find((w) => w.id === deadWf);
  // The filter select shows whenever there is a pile to scope, and stays
  // while a filter is active so an empty filtered pile can be unscoped.
  const filterHtml = deadFilterHtml(deadWf, total > 0 || !!deadWf);
  const countLabel = totalPlus
    ? `${total}+ dead jobs`
    : `${total} dead ${total === 1 ? 'job' : 'jobs'}`;
  const replayLabel = `${replayable}${replayablePlus ? '+' : ''} dead ${replayable === 1 && !replayablePlus ? 'job' : 'jobs'}`;
  const headHtml = `<div class="row dead-head" style="padding:0 8px 10px 8px">
       <div class="sub keep dead-count">${countLabel}</div>
       ${deadViewHtml()}
       ${filterHtml}
       ${replayable > 0 || replayablePlus
         ? `<button class="ghost" id="replayAllBtn">Replay all (${replayable}${replayablePlus ? '+' : ''})</button>`
         : ''}
     </div>`;
  // One muted line so the header numbers add up on screen, not only
  // in the confirm: why Replay all is smaller than the pile, and
  // that the group rows are the largest slice, not the whole list.
  const noteParts = [];
  if (!totalPlus && !replayablePlus && total > replayable) {
    noteParts.push(`${total - replayable} cancelled-run ${total - replayable === 1 ? 'job stays' : 'jobs stay'} dead.`);
  }
  if (grouped && truncated && groups.length > 0) {
    noteParts.push(`Showing the ${groups.length} largest ${groups.length === 1 ? 'group' : 'groups'}.`);
  }
  const noteHtml = noteParts.length > 0
    ? `<div class="dead-note">${noteParts.join(' ')}</div>`
    : '';
  const moreHtml = state.deadHasMore && depth < 500
    ? `<button class="ghost moreDeadBtn"${state.deadLoadingMore ? ' disabled' : ''}>${state.deadLoadingMore ? 'Loading...' : state.deadMoreError ? 'Could not load more. Try again' : grouped ? 'Show more groups' : 'Show older dead jobs'}</button>`
    : state.deadHasMore
      ? `<p class="empty">${grouped ? 'Showing the 500 largest groups.' : 'Showing the newest 500 dead jobs.'}</p>`
      : '';
  const groupHtml = (g) => {
    const expanded = g.key === state.deadGroupKey;
    const name = g.workflow_name
      ? wfLabel({ id: g.workflow_id, name: g.workflow_name })
      : 'No workflow';
    return `<div class="row dead-group" data-wf="${esc(g.workflow_id ?? '')}">
        <div class="dead-group-head">
          <div class="name"><span class="dead-group-name" title="${esc(name)}">${esc(name)}</span><span class="pill dead">${esc(g.count)}</span></div>
          <div class="dead-group-actions">
            ${g.replayable_count > 0 ? `<button class="ghost groupReplayBtn" data-group="${esc(g.key)}" data-count="${esc(g.replayable_count)}" data-total="${esc(g.count)}">Replay (${esc(g.replayable_count)})</button>` : ''}
            <button class="ghost groupBtn" data-group="${esc(g.key)}" aria-expanded="${expanded}">${expanded ? 'Hide jobs' : 'Show jobs'}</button>
          </div>
        </div>
        <div class="sub" title="${esc(g.last_error ?? '')}">${esc(g.last_error === null ? 'No error recorded' : g.last_error === '' ? 'Empty error recorded' : g.last_error)}</div>
        <div class="sub">${g.min_attempts === g.max_attempts ? `${esc(g.min_attempts)} attempt${g.min_attempts === 1 ? '' : 's'}${g.count === 1 ? '' : ' each'}` : `${esc(g.min_attempts)} to ${esc(g.max_attempts)} attempts`} &middot; ${esc(fmtRange(g.oldest_at, g.newest_at))}</div>
      </div>` +
      (expanded
        ? `<div class="dead-group-jobs" data-wf="${esc(g.workflow_id ?? '')}">` +
          groupJobs.slice(0, state.deadGroupJobDepth)
            .map((j) => deadJobRowHtml(j, deadWf, true)).join('') +
          (groupJobs.length > state.deadGroupJobDepth
            ? `<button class="ghost moreGroupJobsBtn">Show more jobs (${groupJobs.length - state.deadGroupJobDepth} more)</button>`
            : g.count > groupJobs.length
              ? `<p class="empty">Showing the newest ${groupJobs.length} of ${g.count} jobs in this group.</p>`
              : '') +
          `</div>`
        : '');
  };
  const html = total === 0
    ? `<div class="row dead-head" style="padding:0 8px 10px 8px">${deadViewHtml()}${filterHtml}</div>` +
      `<p class="empty">${deadWf ? 'No dead jobs for this workflow.' : 'No dead jobs.'}</p>`
    : headHtml + noteHtml +
      (grouped
        ? groups.map(groupHtml).join('')
        : jobs.map((j) => deadJobRowHtml(j, deadWf)).join('')) +
      moreHtml;
  // Unchanged tick: leave the DOM alone, so a held press, keyboard
  // focus, and text selection survive the 5s refresh.
  if (html === state.deadHtml) return;
  // A press that started while this fetch was in flight: rebuilding
  // now would destroy the pressed element before release and eat the
  // tap, so defer the render to the release handler. This holds for
  // forced refreshes too: a Show older load landing while a finger
  // is down on Replay must not rebuild under it. The activating
  // press itself is never down here, because release clears it
  // before the click that starts a load.
  if (state.deadPressed) {
    state.deadPending = true;
    return;
  }
  // When rows do change, hand focus back to the same button instead
  // of dropping a keyboard operator at the top of the page. Intent
  // captured before an action disabled its button wins; otherwise
  // read the focused element.
  const active = document.activeElement;
  const intent = state.deadFocusIntent;
  state.deadFocusIntent = null;
  const activeSel = active && el.contains(active)
    ? active.classList.contains('moreDeadBtn')
      ? '.moreDeadBtn'
      : active.id === 'replayAllBtn'
        ? '#replayAllBtn'
        : active.dataset?.job
          ? `.replayBtn[data-job="${active.dataset.job}"]`
          : active.classList.contains('moreGroupJobsBtn')
            ? '.moreGroupJobsBtn'
            : active.classList.contains('groupReplayBtn')
              ? `.groupReplayBtn[data-group="${active.dataset.group}"]`
              : active.dataset?.group
                ? `.groupBtn[data-group="${active.dataset.group}"]`
            : deadControlFocused()
              ? `#${active.id}`
              : null
    : null;
  const focusLost = !active || active === document.body;
  const focusSel = activeSel ??
    (focusLost && intent === 'more'
      ? '.moreDeadBtn'
      : focusLost && intent === 'all'
        ? '#replayAllBtn'
        : focusLost && intent === 'groupmore'
          ? '.moreGroupJobsBtn'
          : focusLost && intent?.startsWith('groupreplay:')
            ? `.groupReplayBtn[data-group="${intent.slice(12)}"]`
            : focusLost && intent?.startsWith('group:')
              ? `.groupBtn[data-group="${intent.slice(6)}"]`
          : focusLost && intent
            ? `.replayBtn[data-job="${intent}"]`
            : null);
  el.innerHTML = html;
  state.deadHtml = html;
  wireDeadFilter(el);
  // A dead row opens its run, so why it died is one tap away. Rows with
  // no workflow (poison payload) have no run to open.
  el.querySelectorAll('.row[data-run]').forEach((row) => {
    row.addEventListener('click', async (e) => {
      if (e.target.closest('.replayBtn')) return;
      clearRunStatus();
      clearWfFilter();
      await selectWorkflow(row.dataset.wf);
      // A failed detail fetch must not surface as an unhandled
      // rejection or scroll to a stale detail card.
      try {
        await selectRun(row.dataset.run);
        $('detailCard').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch { /* tick retries the detail load */ }
    });
  });
  el.querySelector('.moreDeadBtn')?.addEventListener('click', () => {
    showOlderDead().catch(() => {});
  });
  el.querySelectorAll('.groupBtn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.replayingAll) return;
      if (document.activeElement === btn) {
        state.deadFocusIntent = `group:${btn.dataset.group}`;
      }
      state.deadGroupKey =
        state.deadGroupKey === btn.dataset.group ? null : btn.dataset.group;
      state.deadGroupJobDepth = 10;
      state.deadHtml = null;
      refreshDead(true).catch(() => { state.deadFocusIntent = null; });
    });
  });
  el.querySelector('.moreGroupJobsBtn')?.addEventListener('click', (event) => {
    if (document.activeElement === event.currentTarget) {
      state.deadFocusIntent = 'groupmore';
    }
    state.deadGroupJobDepth = Math.min(500, state.deadGroupJobDepth + 50);
    state.deadHtml = null;
    refreshDead(true).catch(() => { state.deadFocusIntent = null; });
  });
  // One drain for Replay all and Replay group: scope is fixed at
  // click time, the card locks so it cannot claim a different scope
  // than the one replaying, and bounded batches of 100 run until the
  // confirmed count is replayed (item 24). The count is the bound,
  // not just the label: draining until the pile reads empty would
  // sweep up jobs that died after the confirm, more than the
  // operator agreed to, and a fixed batch cap would silently stop
  // short of a pile bigger than the cap. Each batch asks for at most
  // what is left of the confirmed count, so the drain can neither
  // overshoot it nor stop early while batches keep replaying. Stop
  // if a batch replays nothing (the rest are locked by another
  // replay), so this can never spin. A null count is the no-headers
  // fallback, where the exact scope is unknown: drain until empty,
  // capped at 100 batches like before.
  const drainDead = async (btn, qs, intent, count) => {
    if (document.activeElement === btn) state.deadFocusIntent = intent;
    btn.disabled = true;
    state.replayingAll = true;
    const sel = el.querySelector('#deadWfFilter');
    if (sel) sel.disabled = true;
    const viewSel = el.querySelector('#deadView');
    if (viewSel) viewSel.disabled = true;
    el.querySelectorAll('.replayBtn, .moreDeadBtn, .groupBtn, .groupReplayBtn, .moreGroupJobsBtn, #replayAllBtn').forEach((b) => { b.disabled = true; });
    try {
      let left = count;
      for (let i = 0; left === null ? i < 100 : left > 0; i++) {
        const limit = left === null ? 100 : Math.min(100, left);
        const r = await api(`${qs}&limit=${limit}`, { method: 'POST', body: '{}' });
        // A malformed count must stop the drain, never steer it: a
        // null replayed would spin forever asking the same batch,
        // and a negative one would grow the limit past the confirmed
        // count. Anything but an integer inside the limit sent, with
        // a sane remaining, alerts and unlocks like a failed batch.
        if (!Number.isSafeInteger(r?.replayed) || r.replayed < 0 ||
            r.replayed > limit ||
            !Number.isSafeInteger(r?.remaining) || r.remaining < 0) {
          throw new Error('Replay returned an invalid count. Stopping.');
        }
        if (r.replayed === 0) break;
        if (left !== null) left -= r.replayed;
        if (r.remaining === 0) break;
      }
    } catch (err) {
      alert(err.message);
    } finally {
      state.replayingAll = false;
      btn.disabled = false;
      // The pile shrank under the window: refetch the same depth so
      // older jobs slide up into view, and force past the unchanged
      // check because the rows on screen are the pre-drain ones.
      state.deadHtml = null;
      await refreshDead(true).catch(() => {
        // No render consumed the focus intent: clear it, or a later
        // tick would yank focus back to this button unasked.
        state.deadFocusIntent = null;
      });
    }
  };
  $('replayAllBtn')?.addEventListener('click', async (event) => {
    const scope = deadWf ? ` for ${selectedWf ? wfLabel(selectedWf) : 'this workflow'}` : '';
    const stay = !totalPlus && !replayablePlus && total > replayable
      ? ` ${total - replayable} cancelled-run ${total - replayable === 1 ? 'job stays' : 'jobs stay'} dead.`
      : '';
    if (!confirm(`Replay ${replayLabel}${scope}?${stay}`)) return;
    const qs = deadWf
      ? `/jobs/replay?status=dead&workflowId=${encodeURIComponent(deadWf)}`
      : '/jobs/replay?status=dead';
    await drainDead(event.currentTarget, qs, 'all', replayablePlus ? null : replayable);
  });
  // Replay one group (item 19): the downstream behind this failure
  // recovered, the rest of the pile did not. The key already names
  // the workflow, so no workflowId rides along; remaining counts
  // only this group, so the drain terminates on its own pile.
  el.querySelectorAll('.groupReplayBtn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (state.replayingAll) return;
      const n = Number(btn.dataset.count);
      const groupTotal = Number(btn.dataset.total);
      const stay = groupTotal > n
        ? ` ${groupTotal - n} cancelled-run ${groupTotal - n === 1 ? 'job stays' : 'jobs stay'} dead.`
        : '';
      if (!confirm(`Replay ${n} dead ${n === 1 ? 'job' : 'jobs'} in this group?${stay}`)) return;
      const qs = `/jobs/replay?status=dead&group=${encodeURIComponent(btn.dataset.group)}`;
      await drainDead(btn, qs, `groupreplay:${btn.dataset.group}`, n);
    });
  });
  el.querySelectorAll('.replayBtn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (document.activeElement === btn) state.deadFocusIntent = btn.dataset.job;
      btn.disabled = true;
      try {
        await api(`/jobs/${btn.dataset.job}/replay`, { method: 'POST', body: '{}' });
        state.deadHtml = null;
        await refreshDead(true);
      } catch (err) {
        // No render consumed the focus intent: clear it, or a later
        // tick would yank focus back to this button unasked.
        state.deadFocusIntent = null;
        alert(err.message);
      } finally {
        // A drain that started while this replay was in flight owns
        // the card's disabled state; do not unlock a row button
        // under it.
        if (!state.replayingAll) btn.disabled = false;
      }
    });
  });
  if (focusSel) {
    const target = el.querySelector(focusSel);
    // Last page, or the focused row was replayed away: land focus on
    // the Dead letters title instead of the top of the page. A
    // still-disabled target (action in flight) keeps the intent for
    // the next render.
    if (target && !target.disabled) target.focus({ preventScroll: true });
    else if (target) {
      state.deadFocusIntent = focusSel === '.moreDeadBtn'
        ? 'more'
        : focusSel === '#replayAllBtn'
          ? 'all'
          : target.classList.contains('groupReplayBtn')
            ? `groupreplay:${target.dataset.group}`
            : target.dataset.group
              ? `group:${target.dataset.group}`
              : target.dataset.job;
    } else $('deadTitle').focus({ preventScroll: true });
  }
}

// Grow the depth and refetch the whole window in one request, the
// run list scheme: the cursor API would append just the next page,
// but then the tick would have to merge pages and older rows would
// go stale. On failure the depth rolls back so the button retries
// the same page instead of silently skipping it.
async function showOlderDead() {
  const grouped = state.deadView === 'grouped';
  const depthKey = grouped ? 'deadGroupDepth' : 'deadDepth';
  if (state.replayingAll || state.deadLoadingMore || !state.deadHasMore || state[depthKey] >= 500) return;
  const deadWf = state.deadWf;
  const view = state.deadView;
  const loadSeq = ++state.deadLoadSeq;
  state.deadLoadingMore = true;
  state.deadMoreError = false;
  state[depthKey] = Math.min(500, state[depthKey] + 100);
  const btn = document.querySelector('#deadList .moreDeadBtn');
  if (btn && document.activeElement === btn) state.deadFocusIntent = 'more';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Loading...';
  }
  let failed = false;
  try {
    await refreshDead(true, { preserveOnError: true });
  } catch {
    failed = true;
    // Roll back only if this load still owns the depth and the
    // deeper window never landed: a tick fetch at the new depth may
    // have succeeded while this one failed, and rolling back then
    // would shrink a list that already grew.
    if (loadSeq === state.deadLoadSeq &&
        state.deadWf === deadWf && state.deadView === view &&
        state.deadShown <= state[depthKey] - 100) {
      state[depthKey] = Math.max(100, state[depthKey] - 100);
      state.deadMoreError = true;
    } else {
      failed = false;
    }
  } finally {
    // Only the load that still owns the flag may clear it: a stale
    // completion after a filter switch must not unlock a newer load
    // still in flight.
    if (loadSeq === state.deadLoadSeq) state.deadLoadingMore = false;
    // A drain that started while this load was in flight owns the
    // card's disabled state: handing the button back here would
    // unlock it mid-drain, and a click then would grow the depth
    // silently under the drain. The post-drain refresh renders the
    // button state fresh.
    if (loadSeq === state.deadLoadSeq && state.deadWf === deadWf &&
        state.deadView === view && !state.replayingAll) {
      // A tick that rendered mid-load left a disabled Loading button
      // as the last render, and this refresh may have been superseded
      // by that tick, so nothing re-renders until the next tick.
      // Hand the button back now.
      const done = document.querySelector('#deadList .moreDeadBtn');
      if (done && done.textContent === 'Loading...') {
        done.disabled = false;
        done.textContent = failed
          ? 'Could not load more. Try again'
          : grouped ? 'Show more groups' : 'Show older dead jobs';
      }
      if (state.deadFocusIntent === 'more') {
        const lost = !document.activeElement || document.activeElement === document.body;
        // Clear either way: an intent that survives the load would
        // yank focus on a later tick from wherever the operator
        // deliberately put it.
        state.deadFocusIntent = null;
        if (lost && done && !done.disabled) done.focus({ preventScroll: true });
        else if (lost && !done) $('deadTitle').focus({ preventScroll: true });
      }
    }
  }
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
  const metrics = await api(`/metrics?sort=${state.metricsSort}&window=${state.metricsWindow}`);
  if (seq !== state.metricsSeq) return;
  const el = $('metricsList');
  const fmtMs = (ms) => fmtDuration(ms) || '-';
  const rows = metrics.workflows.filter((w) => w.runs > 0);
  // wfLabel carries the duplicate and label-mimic suffix rules, so
  // no two rows read identically in text, title, or aria.
  const metricsLabel = (w) => {
    const label = wfLabel({ id: w.workflowId, name: w.workflowName });
    return { dup: label !== w.workflowName, label };
  };
  // Skip an unchanged rebuild, the detailKey pattern from the run
  // detail: the tick rebuilding under a finger or a held Space key
  // destroys the pressed button before release and the tap is lost.
  // The label is in the key because duplicate-name labels depend on
  // the workflow list, not just the metrics payload.
  // The window is in the key: with no rows, switching window changes
  // only the empty text, and an unchanged key would skip that rebuild.
  const rowsKey = JSON.stringify([state.metricsWindow, ...rows.map((w) => [
    w.workflowId, metricsLabel(w).label,
    w.runs, w.failed, w.cancelled ?? 0,
    Number.isFinite(w.failureRate) ? Math.round(w.failureRate * 100) : 0,
    fmtMs(w.avgDurationMs), fmtMs(w.p95DurationMs),
  ])]);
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
  // Counts are windowed but the runs list a door opens is not, so the
  // label names the window the count came from.
  const windowPhrase = {
    '24h': ' in the last 24 hours', '7d': ' in the last 7 days',
    '30d': ' in the last 30 days', all: '',
  }[state.metricsWindow] ?? '';
  const countBtn = (w, status, text, label, cls = '', raw = false) =>
    `<button class="metric-link metric-count ${cls}" data-metrics-key="${esc(w.workflowId)}:${status || 'all'}" data-wf="${esc(w.workflowId)}" data-status="${status}" aria-label="${esc(label)}">${raw ? text : esc(text)}</button>`;
  el.innerHTML =
    rows.length === 0
      ? `<p class="empty">${state.metricsWindow === 'all' ? 'No runs yet.' : 'No runs in this window.'}</p>`
      : `<table class="metrics-table">
        <tr><th>Workflow</th><th class="num">Runs</th><th class="num">Failed</th><th class="num"><span class="col-full">Cancelled</span><span class="col-short">Canc.</span></th><th class="num col-avg">Avg</th><th class="num">p95</th></tr>
        ${rows
          .map((w) => {
            // Names are not unique: the same short-id label the
            // dead-letter filter uses, so two same-named rows never
            // read identically while opening different workflows.
            const { label, dup } = metricsLabel(w);
            const cancelled = w.cancelled ?? 0;
            const rate = Number.isFinite(w.failureRate) ? Math.round(w.failureRate * 100) : 0;
            return `<tr data-wf="${esc(w.workflowId)}"${state.selectedWf === w.workflowId ? ' class="selected"' : ''}>
              <td><button class="metric-link metric-name${dup ? ' metric-name-dup' : ''}" data-metrics-key="${esc(w.workflowId)}:name" data-wf="${esc(w.workflowId)}" data-status="" title="${esc(label)}" aria-label="${esc(`Show runs for ${label}`)}"><span class="metric-name-text">${esc(w.workflowName)}</span>${dup ? `<span class="metric-name-id">${esc(label.slice(w.workflowName.length).trim())}</span>` : ''}</button></td>
              <td class="num">${countBtn(w, '', w.runs, `Show all runs for ${label}, ${w.runs}${windowPhrase}`)}</td>
              <td class="num col-failed">${w.failed > 0 ? countBtn(w, 'failed', `${w.failed} <span class="col-rate">(${rate}%)</span>`, `Show failed runs for ${label}, ${w.failed}${windowPhrase}`, 'metric-failed', true) : `${esc(w.failed)} <span class="col-rate">(${rate}%)</span>`}</td>
              <td class="num">${cancelled > 0 ? countBtn(w, 'cancelled', cancelled, `Show cancelled runs for ${label}, ${cancelled}${windowPhrase}`) : esc(cancelled)}</td>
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
  if (state.creating) return;
  state.creating = true;
  syncLockBtn();
  try {
    await createWorkflowInner();
  } finally {
    state.creating = false;
    syncLockBtn();
  }
}
async function createWorkflowInner() {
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
    if (err.status !== 401) $('createError').textContent = err.message;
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
  resetRunDepth();
  refreshRuns().catch(() => {});
});
// A view change from another tab, held while either select has
// focus here: rewriting a select under the operator's fingers (or
// under an open native dropdown) would fight the choice they are
// making. It applies when focus leaves both selects. A local change
// clears the held view: the operator in this tab just decided, and
// their save is the newest write.
let metricsViewPending = null;
function applyMetricsView(view) {
  // The applied view is the saved one, so any earlier failed save is
  // superseded: the session no longer holds an unsaved choice.
  metricsViewUnsaved = false;
  const same = view.sort === state.metricsSort && view.window === state.metricsWindow;
  state.metricsSort = view.sort;
  state.metricsWindow = view.window;
  // Labels sync even when the view is unchanged: form restoration
  // can diverge them without touching state, and a same-view write
  // from another tab is a chance to heal, not to early-return.
  $('metricsSort').value = view.sort;
  $('metricsWindow').value = view.window;
  if (!same) refreshMetrics().catch(() => {});
}
function metricsSelectChange(field, allowed, e) {
  // The options are fixed, but a tampered DOM value must not reach
  // state, storage, or the API query: revert to the current view.
  if (!allowed.includes(e.target.value)) {
    e.target.value = field === 'sort' ? state.metricsSort : state.metricsWindow;
    return;
  }
  metricsViewPending = null;
  if (field === 'sort') state.metricsSort = e.target.value;
  else state.metricsWindow = e.target.value;
  saveMetricsView();
  refreshMetrics().catch(() => {});
}
$('metricsSort').addEventListener('change', (e) => metricsSelectChange('sort', METRICS_SORTS, e));
$('metricsWindow').addEventListener('change', (e) => metricsSelectChange('window', METRICS_WINDOWS, e));
// Another tab changed (or cleared) the saved view: follow it live
// instead of showing a stale view until reload, then jumping. The
// event carries the new value, so no storage read is needed: a tab
// whose storage reads throw still follows, and a clear or removal
// (null value) reads as defaults.
window.addEventListener('storage', (e) => {
  if (e.key !== null && e.key !== METRICS_VIEW_KEY) return;
  // A newer saved view exists, held or applied: it supersedes any
  // session choice whose save failed here.
  metricsViewUnsaved = false;
  const view = parseMetricsView(e.newValue);
  const focused = document.activeElement;
  if (focused === $('metricsSort') || focused === $('metricsWindow')) {
    metricsViewPending = view;
    return;
  }
  applyMetricsView(view);
});
for (const id of ['metricsSort', 'metricsWindow']) {
  $(id).addEventListener('focusout', (e) => {
    if (e.relatedTarget === $('metricsSort') || e.relatedTarget === $('metricsWindow')) return;
    if (!metricsViewPending) return;
    const view = metricsViewPending;
    metricsViewPending = null;
    applyMetricsView(view);
  });
}
// Back navigation and session restore run the browser's form
// restoration after this script sets the static controls, resetting
// selects to their first option while state and the numbers keep
// the real view: the labels lie and no tick rebuilds a static
// select to heal them. pageshow fires after restoration on every
// landing (fresh load, back, bfcache), so resync every static
// control from state there. The metrics view also re-reads storage:
// a bfcache page frozen while another tab changed the view lands on
// the saved view, not the frozen one. Unreadable storage keeps the
// session view and only the labels resync.
window.addEventListener('pageshow', () => {
  $('wfSearch').value = state.wfSearch;
  $('wfTrigger').value = state.wfTrigger;
  $('runStatus').value = state.runStatus;
  const pending = metricsViewPending;
  metricsViewPending = null;
  const view = metricsViewUnsaved ? null : readMetricsView();
  // A successful re-read is at least as new as a held view, so the
  // held one is discarded. When the re-read cannot run (unreadable
  // storage, or an unsaved session choice), a held view is the
  // newest known saved view: apply it instead of stranding this tab
  // on a view storage no longer holds, with no later event to heal.
  if (view) applyMetricsView(view);
  else if (pending) applyMetricsView(pending);
  $('metricsSort').value = state.metricsSort;
  $('metricsWindow').value = state.metricsWindow;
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
// Same press tracking for run list buttons: refreshRuns defers its
// rebuild while a press is down, and release runs the deferred
// refresh. The click dispatch lands before the fetch resolves, so
// the tap is never eaten.
{
  const el = $('runList');
  const isBtn = (t) => t.closest?.('.moreRunsBtn, .cancelBtn, .rerunBtn, .row');
  const release = () => {
    if (!state.runPressed) return;
    state.runPressed = false;
    if (state.runPending) {
      state.runPending = false;
      refreshRuns().catch(() => {});
    }
  };
  el.addEventListener('pointerdown', (e) => {
    if (isBtn(e.target)) state.runPressed = true;
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === ' ' && isBtn(e.target)) state.runPressed = true;
  });
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('keyup', (e) => { if (e.key === ' ') release(); });
  window.addEventListener('blur', release);
}
// Same press tracking for dead-letter buttons: refreshDead defers
// its rebuild while a press is down, and release runs the deferred
// refresh.
{
  const el = $('deadList');
  const isBtn = (t) => t.closest?.('.moreDeadBtn, .replayBtn, .groupBtn, .groupReplayBtn, .moreGroupJobsBtn, #replayAllBtn, .row[data-run]');
  const release = () => {
    if (!state.deadPressed) return;
    state.deadPressed = false;
    if (state.deadPending) {
      state.deadPending = false;
      refreshDead().catch(() => {});
    }
  };
  el.addEventListener('pointerdown', (e) => {
    if (isBtn(e.target)) state.deadPressed = true;
  });
  el.addEventListener('keydown', (e) => {
    if (e.key === ' ' && isBtn(e.target)) state.deadPressed = true;
  });
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('keyup', (e) => { if (e.key === ' ') release(); });
  window.addEventListener('blur', release);
}
// Same press tracking for workflow rows and Run buttons:
// refreshWorkflows defers its rebuild while a press is down, and
// release runs the deferred refresh.
{
  const el = $('workflowList');
  const release = () => {
    if (!state.wfPressed) return;
    state.wfPressed = false;
    if (state.wfPending) {
      state.wfPending = false;
      refreshWorkflows().catch(() => {});
    }
  };
  el.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.row')) state.wfPressed = true;
  });
  el.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && e.target.closest?.('.runBtn, .pauseBtn, .editBtn, .dupBtn, .exportBtn, .deleteBtn')) {
      state.wfPressed = true;
    }
  });
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  window.addEventListener('keyup', (e) => {
    if (e.key === ' ' || e.key === 'Enter') release();
  });
  window.addEventListener('blur', release);
}
$('createBtn').addEventListener('click', createWorkflow);
$('saveSecretBtn').addEventListener('click', saveSecret);
$('runConfirmBtn').addEventListener('click', confirmRun);
$('runCancelBtn').addEventListener('click', () => $('runDialog').close());
// Same in-flight rule as the re-run dialog: Esc must not close over
// a confirm request and leave a second run one click away.
$('runDialog').addEventListener('cancel', (e) => {
  if (state.runDialog?.submitting) e.preventDefault();
});
$('runDialog').addEventListener('close', async () => {
  await runDialogClosed();
  surfaceHeldImport();
});
$('rerunConfirmBtn').addEventListener('click', confirmRerun);
$('rerunCancelBtn').addEventListener('click', () => $('rerunDialog').close());
// Esc fires cancel before close: while a confirm is in flight it must
// not close, or the request would land with no dialog to report to
// and a second re-run could start behind it.
$('rerunDialog').addEventListener('cancel', (e) => {
  if (state.rerunDialog?.submitting) e.preventDefault();
});
$('rerunDialog').addEventListener('close', async () => {
  await rerunDialogClosed();
  surfaceHeldImport();
});
$('dupName').addEventListener('input', () => {
  if (state.dupDialog) state.dupDialog.nameEdited = true;
});
$('editName').addEventListener('input', () => {
  if (state.editDialog) state.editDialog.nameEdited = true;
});
$('editDef').addEventListener('input', () => {
  if (state.editDialog) state.editDialog.defEdited = true;
});
$('dupConfirmBtn').addEventListener('click', confirmDup);
$('dupCancelBtn').addEventListener('click', () => $('dupDialog').close());
$('dupDoneBtn').addEventListener('click', () => $('dupDialog').close());
$('dupDialog').addEventListener('cancel', (e) => {
  if (state.dupDialog?.submitting) e.preventDefault();
});
$('dupDialog').addEventListener('close', async () => {
  await dupDialogClosed();
  surfaceHeldImport();
});
$('editConfirmBtn').addEventListener('click', confirmEdit);
$('editCancelBtn').addEventListener('click', () => $('editDialog').close());
$('editDoneBtn').addEventListener('click', () => $('editDialog').close());
$('editDialog').addEventListener('cancel', (e) => {
  if (state.editDialog?.submitting) e.preventDefault();
});
$('editDialog').addEventListener('close', async () => {
  await editDialogClosed();
  surfaceHeldImport();
});
$('deleteConfirmBtn').addEventListener('click', confirmDelete);
$('deleteCancelBtn').addEventListener('click', () => $('deleteDialog').close());
$('deleteDialog').addEventListener('cancel', (e) => {
  if (state.deleteDialog?.submitting) e.preventDefault();
});
$('deleteDialog').addEventListener('close', async () => {
  await deleteDialogClosed();
  surfaceHeldImport();
});
$('importBtn').addEventListener('click', () => {
  if (anyWfDialogOpen() || state.importing || state.importHeld !== null) return;
  $('importError').textContent = '';
  // Reset first, so picking the same file again after a failure
  // still fires change.
  $('importFile').value = '';
  $('importFile').click();
});
$('importFile').addEventListener('change', (e) => {
  importFileChosen(e.target.files?.[0] ?? null);
});
$('importDoneBtn').addEventListener('click', () => $('importDialog').close());
$('exportAllBtn').addEventListener('click', exportAllWorkflows);
async function copyText(btn, text) {
  // The resting label lives in the dataset: a second click inside
  // the feedback window must not capture "Copied" as the original.
  if (!btn.dataset.copyLabel) btn.dataset.copyLabel = btn.textContent;
  clearTimeout(btn._copyTimer);
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Copy failed';
  }
  btn._copyTimer = setTimeout(() => {
    btn.textContent = btn.dataset.copyLabel;
  }, 1500);
}
document.querySelectorAll('[data-copy-target]').forEach((btn) => {
  btn.addEventListener('click', () =>
    copyText(btn, $(btn.dataset.copyTarget).textContent));
});
$('lockConfirmBtn').addEventListener('click', confirmLock);
$('lockToken').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') confirmLock();
});
// Esc must not dismiss the lock: the data behind it needs the token,
// and closing the tab is the way out without one.
$('lockDialog').addEventListener('cancel', (e) => e.preventDefault());
$('lockDialog').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') e.preventDefault();
});
// Shown-once secret screens: Esc must not dismiss them unseen. The
// form screens keep Esc as cancel; only the secret state blocks it.
$('importDialog').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') e.preventDefault();
});
$('dupDialog').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('dupSecret').hidden) e.preventDefault();
});
$('editDialog').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('editSecret').hidden) e.preventDefault();
});
$('lockBtn').addEventListener('click', () => {
  // Reload rather than hide: the lists on screen are the data the
  // token guards, and a fresh shell holds none of it.
  state.apiToken = null;
  storeApiToken(null);
  location.reload();
});
state.apiToken = loadApiToken();
if (state.apiToken) noteAuthKnown();
$('importDialog').addEventListener('close', importDialogClosed);
$('wfDef').value = JSON.stringify(EXAMPLE_DEF, null, 2);

async function tick() {
  // Backstop: a held import whose dialog never opened or closed
  // surfaces here instead of stranding behind the held guard.
  surfaceHeldImport();
  await refreshHealth();
  if (state.locked) {
    // A 401 deferred behind another dialog still needs its lock
    // dialog once that dialog closes; noteUnauthorized no-ops
    // while one is open, so this retries on the tick.
    noteUnauthorized();
    return;
  }
  // Each refresh can be the one that discovers the 401; stop the
  // tick there so later refreshes do not render load errors into
  // the background the lock just cleared.
  await refreshWorkflows().catch(() => {});
  if (state.locked) return;
  await refreshRuns().catch(() => {});
  if (state.locked) return;
  await refreshDead().catch(() => {});
  if (state.locked) return;
  await refreshMetrics().catch(() => {});
  if (state.selectedRun) {
    const status = await refreshRunDetail().catch(() => null);
    if (status === 'running') setTimeout(() => refreshRunDetail().catch(() => {}), 2000);
  }
}

tick();
setInterval(tick, 5000);
