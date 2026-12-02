// State variables
let ws = null;
let speedChart = null;
let currentConfig = null;   // /api/config's shape: globals + connections[] + jobs[]
let ownershipCheckSequence = 0;
let ownershipCheckTimer = null;
let ownershipCheckController = null;
let tempMfaSecret = null;
let activeLogTarget = 'app'; // a job id, or 'app' for the lines that belong to no job
const consoleOutput = document.getElementById('console-output');

// The per-job run states, as /api/status and the WebSocket's init/status
// messages serve them.
let jobsState = [];

// The job the File Explorer is pointed at, and its two pane paths.
let explorerJobId = '';
let currentLocalPath = '/';
let currentRemotePath = '/';

// The connection whose settings are loaded into the settings form.
let selectedConnectionId = '';

// Notification channels for whichever connection is currently loaded into
// the settings form. Edited in-memory (deep-cloned from the connection so
// unsaved edits don't leak into the connection object) and written back
// only when the form is actually saved, mirroring how other fields work.
let currentChannels = [];

// Global fetch interceptor to catch 401 Unauthorized errors
const originalFetch = window.fetch;
window.fetch = async function(...args) {
  try {
    const response = await originalFetch(...args);
    if (response.status === 401) {
      window.location.href = '/login.html';
    }
    return response;
  } catch (err) {
    throw err;
  }
};

// Toast notifications (replaces native alert() so they don't block the UI)
let toastContainer = null;
function showToast(message, type = 'info') {
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'toast-container';
    document.body.appendChild(toastContainer);
  }

  const icons = { success: 'check-circle', error: 'alert-circle', warning: 'alert-triangle', info: 'info' };
  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `<i data-lucide="${icons[type] || 'info'}"></i><span class="toast-message"></span><button type="button" class="toast-close" aria-label="Dismiss"><i data-lucide="x"></i></button>`;
  toast.querySelector('.toast-message').textContent = message;

  const dismiss = () => {
    toast.classList.remove('toast-visible');
    setTimeout(() => toast.remove(), 250);
  };
  toast.querySelector('.toast-close').addEventListener('click', dismiss);

  toastContainer.appendChild(toast);
  lucide.createIcons();
  requestAnimationFrame(() => toast.classList.add('toast-visible'));
  setTimeout(dismiss, type === 'error' ? 7000 : 4500);
}

// App-native replacements for confirm()/prompt(). Native dialogs block the
// entire page (and, notably, any automated browser control) until a human
// physically clicks them — these render as a normal in-app modal instead,
// resolving/rejecting a Promise so call sites can keep using async/await.
function showAppModal({ message, defaultValue = null, isPrompt = false, danger = false }) {
  return new Promise((resolve) => {
    const overlay = document.getElementById('app-confirm-overlay');
    const messageEl = document.getElementById('app-confirm-message');
    const inputWrapper = document.getElementById('app-confirm-input-wrapper');
    const input = document.getElementById('app-confirm-input');
    const btnOk = document.getElementById('app-confirm-ok');
    const btnCancel = document.getElementById('app-confirm-cancel');

    messageEl.textContent = message;
    inputWrapper.style.display = isPrompt ? 'block' : 'none';
    if (isPrompt) input.value = defaultValue || '';
    btnOk.classList.toggle('btn-danger', danger);
    btnOk.classList.toggle('btn-primary', !danger);

    overlay.style.display = 'flex';
    if (isPrompt) {
      input.focus();
      input.select();
    } else {
      btnOk.focus();
    }

    const cleanup = (result) => {
      overlay.style.display = 'none';
      btnOk.removeEventListener('click', onOk);
      btnCancel.removeEventListener('click', onCancel);
      overlay.removeEventListener('keydown', onKeydown);
      resolve(result);
    };
    const onOk = () => cleanup(isPrompt ? input.value : true);
    const onCancel = () => cleanup(isPrompt ? null : false);
    const onKeydown = (e) => {
      if (e.key === 'Enter') { e.preventDefault(); onOk(); }
      if (e.key === 'Escape') { e.preventDefault(); onCancel(); }
    };

    btnOk.addEventListener('click', onOk);
    btnCancel.addEventListener('click', onCancel);
    overlay.addEventListener('keydown', onKeydown);
  });
}

function showAppConfirm(message, { danger = false } = {}) {
  return showAppModal({ message, isPrompt: false, danger });
}

function showAppPrompt(message, defaultValue = '') {
  return showAppModal({ message, defaultValue, isPrompt: true });
}

// Escape a string for safe interpolation into innerHTML. Filenames (local
// filesystem or remote SFTP) can legally contain HTML-special characters like
// < > " ' & — without this, a crafted filename could inject markup into the
// File Explorer view.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

// Copy text to the clipboard. navigator.clipboard is only available in secure
// contexts (HTTPS or localhost) and can still reject even when present (focus,
// permissions, browser quirks) — always falls back to a hidden textarea +
// execCommand for plain-HTTP deployments (e.g. a self-hosted Docker instance
// on a LAN IP) or any other clipboard-API failure.
function copyTextToClipboard(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(text).catch(() => copyTextToClipboardFallback(text));
  }
  return copyTextToClipboardFallback(text);
}

function copyTextToClipboardFallback(text) {
  return new Promise((resolve, reject) => {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.focus();
      textarea.select();
      const success = document.execCommand('copy');
      document.body.removeChild(textarea);
      if (success) {
        resolve();
      } else {
        reject(new Error('execCommand copy failed'));
      }
    } catch (err) {
      reject(err);
    }
  });
}

// WS Status UI
const wsStatusDot = document.querySelector('#ws-status .status-dot');
const wsStatusText = document.getElementById('ws-status-text');

// Settings Drawer/Modal UI
const btnSettingsToggle = document.getElementById('btn-settings-toggle');
const btnSettingsClose = document.getElementById('btn-settings-close');
const settingsDrawer = document.getElementById('settings-drawer');
const drawerBackdrop = document.getElementById('drawer-backdrop');

// Metrics UI
const statPushAvgSpeed = document.getElementById('stat-push-avg-speed');
const statPushAvgSpeedMbs = document.getElementById('stat-push-avg-speed-mbs');
const statPullAvgSpeed = document.getElementById('stat-pull-avg-speed');
const statPullAvgSpeedMbs = document.getElementById('stat-pull-avg-speed-mbs');
const statPushAvgLabel = document.getElementById('stat-push-avg-label');
const statPullAvgLabel = document.getElementById('stat-pull-avg-label');

// Settings Form UI
const settingsForm = document.getElementById('settings-form');
const btnTestConnection = document.getElementById('btn-test-connection');

// Job Editor UI
const jobDrawer = document.getElementById('job-drawer');
const jobForm = document.getElementById('job-form');
const jobDrawerTitle = document.getElementById('job-drawer-title');
const jobConnectionSelect = document.getElementById('job-connection');
const jobSource = document.getElementById('job-source');
const jobTarget = document.getElementById('job-target');
const jobFixOwnership = document.getElementById('job-fix-ownership');
const jobFixOwnershipStatus = document.getElementById('job-fix-ownership-status');
const jobEnabled = document.getElementById('job-enabled');
const jobCronEnabled = document.getElementById('job-cron-enabled');
const jobCronScheduleGroup = document.getElementById('job-cron-schedule-group');
const jobCronSchedule = document.getElementById('job-cron-schedule');
const jobWatchGroup = document.getElementById('job-watch-group');
const jobWatchEnabled = document.getElementById('job-watch-enabled');
const jobDirectionPull = document.getElementById('job-direction-pull');
const jobDirectionPush = document.getElementById('job-direction-push');
const jobDirectionGroup = document.getElementById('job-direction-group');
const jobDeleteBtn = document.getElementById('btn-job-delete');
const jobThrottleEnabled = document.getElementById('job-throttle-enabled');
const jobThrottleFields = document.getElementById('job-throttle-fields');
const jobThrottleDownload = document.getElementById('job-throttle-download');
const jobThrottleUpload = document.getElementById('job-throttle-upload');
const jobThrottleStart = document.getElementById('job-throttle-start');
const jobThrottleEnd = document.getElementById('job-throttle-end');
const jobThrottleDayCheckboxes = document.querySelectorAll('#job-throttle-fields .throttle-day-checkbox');
// The job id the editor is editing, or null when it is adding one.
let editingJobId = null;

// The direction the job form currently shows. Read from the radios.
function jobFormDirection() {
  return jobDirectionPush.checked ? 'push' : 'pull';
}

// Console Actions and Tabs
const btnToggleRawLogs = document.getElementById('btn-toggle-raw-logs');
let showRawLogs = localStorage.getItem('showRawLogs') === 'true';
const btnClearConsole = document.getElementById('btn-clear-console');
const btnClearServerLogs = document.getElementById('btn-clear-server-logs');
const btnClearHistory = document.getElementById('clear-history-btn');
const btnLogsClose = document.getElementById('btn-logs-close');
const logSourceSelect = document.getElementById('log-source-select');
const btnDownloadLogs = document.getElementById('btn-download-logs');
const btnDownloadLogsRedacted = document.getElementById('btn-download-logs-redacted');

// ---------------------------------------------------------------- helpers on the client config

const connectionById = (id) => (currentConfig && currentConfig.connections || []).find(c => c && c.id === id) || null;
const jobById = (id) => (currentConfig && currentConfig.jobs || []).find(j => j && j.id === id) || null;
const jobStateById = (id) => jobsState.find(j => j.id === id) || null;

// The two folders of a job, for the labels and the explorer panes.
function jobFolders(job) {
  if (!job) return { local: '', remote: '' };
  return job.direction === 'pull'
    ? { local: job.target || '', remote: job.source || '' }
    : { local: job.source || '', remote: job.target || '' };
}

// Connect to WebSocket Server
function connectWS() {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}`;

  ws = new WebSocket(wsUrl);

  ws.onopen = () => {
    wsStatusDot.className = 'status-dot green';
    wsStatusText.textContent = 'Connected';
    consoleOutput.textContent = '[Websocket] Connected to server.\n';
  };

  ws.onclose = () => {
    wsStatusDot.className = 'status-dot red';
    wsStatusText.textContent = 'Disconnected';
    consoleOutput.textContent += '\n[Websocket] Disconnected. Reconnecting in 5 seconds...\n';
    setTimeout(connectWS, 5000);
  };

  ws.onerror = (err) => {
    console.error('WebSocket error:', err);
  };

  ws.onmessage = (event) => {
    try {
      const data = JSON.parse(event.data);
      handleWSMessage(data);
    } catch (err) {
      appendConsole(event.data);
    }
  };
}

// Banner for a job whose run is wedged, over its time limit, or still has
// processes alive from a previous run. Server text is set with textContent
// only.
let lastGuardSnapshot = null;
function renderRunGuardBanner() {
  const banner = document.getElementById('run-guard-banner');
  if (!banner) return;
  banner.replaceChildren();
  const maxRuntime = lastGuardSnapshot ? lastGuardSnapshot.maxRuntimeMinutes : '';
  for (const state of jobsState) {
    let title = '';
    let body = '';
    let wedged = false;
    const label = state.direction === 'push' ? 'Upload' : 'Download';
    if (state.wedged) {
      wedged = true;
      title = `${label} job ${jobDisplayNameById(state.id)} is wedged`;
      body = `${state.wedged.detail} would not stop, even with SIGKILL. It is stuck waiting on storage (state D), which usually means the disk or pool under it is hung. ` +
        `The jobs that share its connection or its local filesystem are halted. They resume by themselves once that process is gone. Reset only if you know the storage is healthy again.`;
    } else if (state.overdue) {
      title = `${label} job ${jobDisplayNameById(state.id)} went over its ${maxRuntime}-minute limit`;
      body = 'It is being stopped. If it will not stop, it will be marked as wedged.';
    } else {
      continue;
    }
    const item = document.createElement('div');
    item.className = `run-guard-item${wedged ? ' wedged' : ''}`;
    const text = document.createElement('div');
    text.className = 'run-guard-text';
    const strong = document.createElement('strong');
    strong.textContent = title;
    text.append(strong, document.createTextNode(body));
    item.append(text);
    if (wedged) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-secondary';
      btn.textContent = 'Reset';
      btn.title = 'Stop waiting for these processes and allow new runs of this job';
      btn.addEventListener('click', () => resetRunGuard(state.id, label));
      item.append(btn);
    }
    banner.append(item);
  }
  banner.hidden = banner.childElementCount === 0;
}

async function resetRunGuard(jobId, label) {
  const ok = await showAppConfirm(
    `Allow new runs of job ${jobDisplayNameById(jobId)} while the stuck processes are still there? They are left alone, not killed. If the storage is still hung, the next run can get stuck as well.`,
    { danger: true }
  );
  if (!ok) return;
  try {
    const res = await fetch(`/api/sync/reset-guard/${encodeURIComponent(jobId)}`, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      showToast(`Could not reset: ${data.error || res.status}`, 'error');
      return;
    }
    lastGuardSnapshot = data.runGuard;
    showToast(`New runs of job ${jobDisplayNameById(jobId)} can start again.`, 'success');
  } catch (err) {
    showToast(`Could not reset: ${err.message}`, 'error');
  }
}

// Handle WebSocket Events
function handleWSMessage(data) {
  switch (data.type) {
    case 'init':
      jobsState = data.jobs || [];
      updateActiveTransfersUI('push', data.pushTransfers || []);
      updateActiveTransfersUI('pull', data.pullTransfers || []);
      lastGuardSnapshot = data.runGuard || null;
      updateMetrics(data.pushAverageSpeed30Days, data.pullAverageSpeed30Days);
      updateChart(data.history);
      renderJobs();
      renderRunGuardBanner();
      renderLogSourceOptions();
      break;

    case 'status':
      jobsState = data.jobs || [];
      renderJobs();
      renderRunGuardBanner();
      renderLogSourceOptions();
      break;

    case 'run_guard':
      lastGuardSnapshot = data.guard || null;
      renderRunGuardBanner();
      break;

    case 'current_speed':
      updateJobLiveSpeed(data.jobId, data.speedMbps);
      break;

    case 'active_transfers':
      updateActiveTransfersUI(data.workflow, data.transfers, data.explorerActive, data.explorerPaused);
      break;

    case 'log':
      if (data.target === activeLogTarget) {
        const text = showRawLogs ? data.textRaw : data.textClean;
        if (text) appendConsole(text);
      }
      break;

    case 'clear_logs':
      if (data.target === activeLogTarget) {
        consoleOutput.textContent = '';
      }
      break;

    case 'history_update':
      updateChart(data.history);
      updateMetrics(data.pushAverageSpeed30Days, data.pullAverageSpeed30Days);
      break;

    case 'config_update':
      // A save happened (this tab or another one): reload what the config
      // holds. An open editor form is left alone - its save posts the whole
      // config it was built from, so clobbering it mid-edit would lose the
      // user's changes.
      fetchConfig();
      break;

    default:
      console.log('Unknown WS message type:', data.type);
  }
}

// One element per in-flight transfer, kept between broadcasts so the list can
// be updated in place.
const activeTransferNodes = { push: new Map(), pull: new Map() };

// A transfer row. Built once and updated through its fields afterwards.
function createActiveTransferItem(filename) {
  const item = document.createElement('div');
  item.className = 'active-transfer-item';

  const meta = document.createElement('div');
  meta.className = 'active-transfer-meta';
  const name = document.createElement('span');
  name.className = 'active-transfer-name';
  name.textContent = filename;
  name.title = filename;
  const percent = document.createElement('span');
  meta.append(name, percent);

  const track = document.createElement('div');
  track.className = 'active-transfer-progress-bg';
  const bar = document.createElement('div');
  bar.className = 'active-transfer-progress-bar';
  track.append(bar);

  const stats = document.createElement('div');
  stats.className = 'active-transfer-stats';
  const transferred = document.createElement('span');
  const speed = document.createElement('span');
  const eta = document.createElement('span');
  // Each separator is its own span, as the earlier markup had it
  const dot = () => {
    const separator = document.createElement('span');
    separator.textContent = '\u2022';
    return separator;
  };
  stats.append(transferred, dot(), speed, dot(), eta);

  item.append(meta, track, stats);
  return { item, percent, bar, transferred, speed, eta };
}

function updateActiveTransfersUI(workflow, transfers, explorerActive, explorerPaused) {
  const container = document.getElementById(`${workflow}-transfers-card`);
  const list = document.getElementById(`${workflow}-active-transfers`);
  if (!container || !list) return;

  // Controls belong to Explorer transfers only - a job's own run is driven
  // by its row's Run/Pause/Abort buttons.
  const controls = document.getElementById(`${workflow}-explorer-controls`);
  if (controls) {
    controls.style.display = explorerActive ? 'flex' : 'none';
    const pauseText = document.getElementById(`btn-${workflow}-explorer-pause-text`);
    const pauseBtn = document.getElementById(`btn-${workflow}-explorer-pause`);
    if (pauseText) pauseText.textContent = explorerPaused ? 'Resume' : 'Pause';
    if (pauseBtn) {
      pauseBtn.setAttribute('data-paused', explorerPaused ? 'true' : 'false');
      const icon = pauseBtn.querySelector('i');
      if (icon && icon.getAttribute('data-lucide') !== (explorerPaused ? 'play' : 'pause')) {
        icon.setAttribute('data-lucide', explorerPaused ? 'play' : 'pause');
        if (window.lucide) lucide.createIcons();
      }
    }
  }

  if (!transfers || transfers.length === 0) {
    container.style.display = 'none';
    list.innerHTML = '';
    activeTransferNodes[workflow].clear();
    return;
  }

  container.style.display = 'block';

  // Every field here originates from lftp's stdout (parseProgressLine), so the
  // filename in particular is really a filename on the remote/local filesystem
  // and can contain arbitrary HTML-special characters. Text is set through
  // textContent, never as markup, and percent is forced to a number before it
  // reaches a style.
  //
  // The list is updated in place, one element per transfer, so a bar that is
  // already on screen moves to its new value and its transition can run.
  // Rebuilding the markup would create every bar already at its final position.
  const nodes = activeTransferNodes[workflow];
  const kept = new Set();
  transfers.forEach((t, index) => {
    const percent = Number(t.percent) || 0;
    // The same identity the server keys a transfer by
    const key = `${t.filename}_${t.total || 'Unknown'}`;
    let node = nodes.get(key);
    if (!node) {
      node = createActiveTransferItem(t.filename);
      nodes.set(key, node);
    }
    kept.add(key);
    node.percent.textContent = `${percent}%`;
    node.bar.style.transform = `scaleX(${percent / 100})`;
    node.transferred.textContent = `${t.transferred} / ${t.total}`;
    node.speed.textContent = t.speed;
    node.eta.textContent = `ETA: ${t.eta}`;
    if (list.children[index] !== node.item) {
      list.insertBefore(node.item, list.children[index] || null);
    }
  });
  for (const [key, node] of nodes) {
    if (!kept.has(key)) {
      node.item.remove();
      nodes.delete(key);
    }
  }
}

// ------------------------------------------------------------- the job list

// The live speed readouts of the jobs, keyed by job id. Kept separately so a
// status re-render does not erase the last reading.
const jobLiveSpeeds = new Map();

function updateJobLiveSpeed(jobId, speedMbps) {
  if (!jobId) return;
  jobLiveSpeeds.set(jobId, speedMbps);
  const el = document.getElementById(`job-speed-${CSS.escape(jobId)}`);
  if (el) el.textContent = `${Number(speedMbps).toFixed(2)} Mbps`;
}

// The words a status value reads as. "queued" is its own state here, not a
// flavour of syncing: a run waiting for its turn has touched nothing (2.6's
// recorded gap).
function jobBadge(job, state) {
  if (state && state.wedged) return { text: 'Wedged', cls: 'wedged' };
  if (job.enabled === false) return { text: 'Off', cls: 'idle' };
  if (!state) return { text: 'Idle', cls: 'idle' };
  switch (state.status) {
    case 'queued': return { text: 'Queued', cls: 'queued' };
    case 'running': return { text: 'Syncing', cls: 'syncing' };
    case 'paused': return { text: 'Paused', cls: 'paused' };
    case 'cleaning up': return { text: 'Cleaning up', cls: 'syncing' };
    default: return { text: 'Idle', cls: 'idle' };
  }
}

function jobStatusDetail(job, state) {
  if (!state) return '';
  if (state.wedged) {
    return `Stuck in uninterruptible I/O (${state.wedged.detail}). Automatic runs are held`;
  }
  if (state.overdue) {
    return 'Over its wall-clock limit; being stopped';
  }
  switch (state.status) {
    case 'queued':
      return 'Waiting for its turn; starts when a slot is free';
    case 'running': {
      const startStr = state.startTime ? new Date(state.startTime).toLocaleTimeString() : '';
      const speed = jobLiveSpeeds.get(job.id);
      return `Started at ${startStr}${speed !== undefined ? ` — ${speed.toFixed(2)} Mbps` : ''}`;
    }
    case 'paused':
      return 'Paused. Resume to continue transferring';
    case 'cleaning up':
      return 'Transfer finished; returning what was left at the source';
    default:
      return '';
  }
}

function formatNextRun(state) {
  if (!state || !state.enabled) return '—';
  if (state.nextRunAt) {
    return new Date(state.nextRunAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }
  const job = jobById(state.id);
  if (job && job.direction === 'push' && job.pushWatchEnabled && (job.pushCronEnabled || job.enabled)) {
    return 'On file changes';
  }
  return '—';
}

function formatLastResult(state) {
  if (!state || !state.lastCompleted) return '—';
  const lc = state.lastCompleted;
  const endStr = new Date(lc.timestamp).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  let statusText = lc.status || '';
  if (statusText === 'failed (local resources)') {
    return `Could not start at ${endStr} — no free process slots in this container`;
  }
  return `${statusText} at ${endStr}`;
}

// The last-result cell: the status on one line and, for a run that failed,
// why - wrapped, not cut off, and in the cell's title too - with a link to
// that job's own log, where the full line is.
function renderLastResult(job, state) {
  const summary = formatLastResult(state);
  const lc = state && state.lastCompleted;
  const failed = !!(lc && (lc.outcome === 'failed' || /^failed/.test(lc.status || '')));
  const detail = lc && typeof lc.detail === 'string' ? lc.detail : '';
  const full = detail ? `${summary}
${detail}` : summary;
  return `
    <div class="job-last-summary" title="${escapeHtml(full)}">${escapeHtml(summary)}</div>
    ${detail ? `<div class="job-last-detail">${escapeHtml(detail)}</div>` : ''}
    ${failed ? `<button type="button" class="link-button btn-job-log" data-job-id="${escapeHtml(job.id)}">View log</button>` : ''}`;
}

// Opens the log drawer on one job's log rather than whatever source it was
// last left on.
function openJobLog(jobId) {
  renderLogSourceOptions();
  if (logSourceSelect) logSourceSelect.value = jobId;
  switchLogSource(jobId);
  toggleLogsDrawer(true);
}

function renderJobs() {
  const body = document.getElementById('jobs-list-body');
  if (!body) return;
  if (!currentConfig) {
    body.innerHTML = '<tr><td colspan="5" class="empty-list state-cell"><i data-lucide="loader-2" class="spin"></i>Loading...</td></tr>';
    lucide.createIcons();
    return;
  }
  const jobs = currentConfig.jobs || [];
  if (jobs.length === 0) {
    body.innerHTML = `
      <tr><td colspan="5" class="empty-list">No jobs yet. Add one: a folder pair on a connection, with its own schedule.</td></tr>`;
    lucide.createIcons();
    return;
  }

  body.innerHTML = jobs.map((job) => {
    const state = jobStateById(job.id);
    const connection = connectionById(job.connectionId);
    const badge = jobBadge(job, state);
    const detail = jobStatusDetail(job, state);
    const busy = !!(state && (state.isSyncing || state.status === 'cleaning up'));
    const paused = !!(state && state.status === 'paused');
    const folders = jobFolders(job);
    const dirLabel = job.direction === 'pull' ? 'Download' : 'Upload';
    const dirIcon = job.direction === 'pull' ? 'download' : 'upload';
    const speed = jobLiveSpeeds.get(job.id);

    return `
      <tr class="job-row" data-job-id="${escapeHtml(job.id)}">
        <td class="job-identity">
          <div class="job-name">
            <i data-lucide="${dirIcon}" class="job-direction-icon ${job.direction}"></i>
            <span class="job-id" title="Job ID: ${escapeHtml(job.id)}">${escapeHtml(jobDisplayName(job))}</span>
          </div>
          <div class="job-route">${escapeHtml(dirLabel)} · ${escapeHtml(connection ? connection.name || connection.id : 'no connection')}</div>
          <div class="job-folders" title="${escapeHtml(folders.remote)} → ${escapeHtml(folders.local)}">${escapeHtml(folders.remote)} <span class="route" aria-hidden="true"><span class="route-head"></span></span> ${escapeHtml(folders.local)}</div>
        </td>
        <td class="job-status">
          <span class="pulse-badge ${badge.cls}">${badge.text}</span>
          ${detail ? `<div class="job-status-detail">${escapeHtml(detail)}</div>` : ''}
          ${state && state.status === 'running' && speed !== undefined ? `<div class="job-speed" id="job-speed-${escapeHtml(job.id)}">${speed.toFixed(2)} Mbps</div>` : ''}
        </td>
        <td class="job-next-run">${escapeHtml(formatNextRun(state || { id: job.id, enabled: job.enabled }))}</td>
        <td class="job-last-result">${renderLastResult(job, state)}</td>
        <td class="explorer-row-actions jobs-actions">
          <button class="btn-explorer-action btn-job-run" data-job-id="${escapeHtml(job.id)}" title="Run now" ${busy ? 'disabled' : ''}>
            <i data-lucide="play"></i>
          </button>
          <button class="btn-explorer-action btn-job-pause" data-job-id="${escapeHtml(job.id)}" title="${paused ? 'Resume' : 'Pause'}" ${busy && state.status !== 'cleaning up' ? '' : 'disabled'}>
            <i data-lucide="${paused ? 'play' : 'pause'}"></i>
          </button>
          <button class="btn-explorer-action btn-job-abort" data-job-id="${escapeHtml(job.id)}" title="Abort" ${busy && state.status !== 'cleaning up' ? '' : 'disabled'}>
            <i data-lucide="square"></i>
          </button>
          <button class="btn-explorer-action btn-job-edit" data-job-id="${escapeHtml(job.id)}" title="Edit job">
            <i data-lucide="pencil"></i>
          </button>
          <button class="btn-explorer-action btn-job-delete" data-job-id="${escapeHtml(job.id)}" title="Delete job">
            <i data-lucide="trash-2"></i>
          </button>
        </td>
      </tr>
    `;
  }).join('');
  lucide.createIcons();
  wireJobRowActions();
}

function wireJobRowActions() {
  document.querySelectorAll('.btn-job-log').forEach(btn => {
    btn.addEventListener('click', () => openJobLog(btn.getAttribute('data-job-id')));
  });

  document.querySelectorAll('.btn-job-run').forEach(btn => {
    btn.addEventListener('click', async () => {
      const jobId = btn.getAttribute('data-job-id');
      try {
        const res = await fetch(`/api/sync/start/${encodeURIComponent(jobId)}`, { method: 'POST' });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          showToast(`Error starting job ${jobDisplayNameById(jobId)}: ${err.error || res.status}`, 'error');
        }
      } catch (err) {
        console.error('Error starting job:', err);
        showToast(`Error starting job ${jobDisplayNameById(jobId)}: ${err.message}`, 'error');
      }
    });
  });

  document.querySelectorAll('.btn-job-pause').forEach(btn => {
    btn.addEventListener('click', async () => {
      const jobId = btn.getAttribute('data-job-id');
      const state = jobStateById(jobId);
      const action = state && state.status === 'paused' ? 'resume' : 'pause';
      try {
        const res = await fetch(`/api/sync/${action}/${encodeURIComponent(jobId)}`, { method: 'POST' });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          showToast(`Error ${action === 'pause' ? 'pausing' : 'resuming'} job ${jobDisplayNameById(jobId)}: ${err.error || res.status}`, 'error');
        }
      } catch (err) {
        console.error(`Error ${action} job:`, err);
        showToast(`Error ${action === 'pause' ? 'pausing' : 'resuming'} job ${jobDisplayNameById(jobId)}: ${err.message}`, 'error');
      }
    });
  });

  document.querySelectorAll('.btn-job-abort').forEach(btn => {
    btn.addEventListener('click', async () => {
      const jobId = btn.getAttribute('data-job-id');
      if (!await showAppConfirm(`Are you sure you want to abort the run of job ${jobDisplayNameById(jobId)}?`, { danger: true })) return;
      try {
        const res = await fetch(`/api/sync/stop/${encodeURIComponent(jobId)}`, { method: 'POST' });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          showToast(`Error aborting job ${jobDisplayNameById(jobId)}: ${err.error || res.status}`, 'error');
        }
      } catch (err) {
        console.error('Error aborting job:', err);
        showToast(`Error aborting job ${jobDisplayNameById(jobId)}: ${err.message}`, 'error');
      }
    });
  });

  document.querySelectorAll('.btn-job-edit').forEach(btn => {
    btn.addEventListener('click', () => openJobEditor(btn.getAttribute('data-job-id')));
  });

  document.querySelectorAll('.btn-job-delete').forEach(btn => {
    btn.addEventListener('click', async () => {
      const jobId = btn.getAttribute('data-job-id');
      if (!await showAppConfirm(`Delete job ${jobDisplayNameById(jobId)}? Its schedule and watcher go with it.`, { danger: true })) return;
      const jobs = (currentConfig.jobs || []).filter(j => j.id !== jobId);
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobs })
        });
        if (res.ok) {
          showToast(`Job ${jobDisplayNameById(jobId)} deleted.`, 'success');
        } else {
          const err = await res.json();
          showToast(`Error: ${err.error}`, 'error');
        }
      } catch (err) {
        showToast('Failed to delete the job.', 'error');
      }
    });
  });
}

// ----------------------------------------------------------------- job editor

// The fields of a job the editor owns, in the stored schema's own names.
function jobFromForm(existing) {
  const direction = jobFormDirection();
  const job = existing ? { ...existing } : {
    // Copy unless the job's "Move files" is on: nothing is removed from the
    // source by default.
    transferMode: 'copy',
    // Decision 2: the ownership fix is on for migrated jobs and off for new
    // ones. The runner honours the flag from 3.5 on; it is stored either way.
    fixOwnership: false,
    delete: false,
    dryRun: false,
    syncOnlyMissing: false,
    syncIgnoreTime: false,
    throttleEnabled: false,
    throttleDownloadLimit: 1024,
    throttleUploadLimit: 512,
    throttleScheduleStart: '09:00',
    throttleScheduleEnd: '17:00',
    throttleScheduleDays: [1, 2, 3, 4, 5],
    excludePatterns: '',
    includePatterns: ''
  };
  // A cleared name is removed rather than stored empty, so the ID shows again.
  const name = document.getElementById('job-name').value.trim();
  if (name) job.name = name; else delete job.name;
  job.connectionId = jobConnectionSelect.value;
  job.direction = direction;
  job.source = jobSource.value.trim();
  job.target = jobTarget.value.trim();
  job[direction === 'pull' ? 'pullEnabled' : 'pushEnabled'] = jobEnabled.checked;
  job[direction === 'pull' ? 'pullCronEnabled' : 'pushCronEnabled'] = jobCronEnabled.checked;
  job[direction === 'pull' ? 'pullCronSchedule' : 'pushCronSchedule'] = jobCronSchedule.value.trim();
  if (direction === 'push') {
    job.pushWatchEnabled = jobWatchEnabled.checked;
  } else {
    delete job.pushWatchEnabled;
  }
  job.transferMode = document.getElementById('job-move').checked ? 'move' : 'copy';
  job.delete = document.getElementById('job-delete').checked;
  job.dryRun = document.getElementById('job-dry-run').checked;
  job.fixOwnership = jobFixOwnership.checked;
  job.syncIgnoreTime = document.getElementById('job-ignore-time').checked;
  job.syncOnlyMissing = document.getElementById('job-only-missing').checked;
  job.excludePatterns = document.getElementById('job-exclude-patterns').value.trim();
  job.includePatterns = document.getElementById('job-include-patterns').value.trim();
  job.throttleEnabled = jobThrottleEnabled.checked;
  job.throttleDownloadLimit = jobThrottleDownload.value ? parseInt(jobThrottleDownload.value, 10) : 0;
  job.throttleUploadLimit = jobThrottleUpload.value ? parseInt(jobThrottleUpload.value, 10) : 0;
  job.throttleScheduleStart = jobThrottleStart.value || '09:00';
  job.throttleScheduleEnd = jobThrottleEnd.value || '17:00';
  job.throttleScheduleDays = Array.from(jobThrottleDayCheckboxes).filter(cb => cb.checked).map(cb => parseInt(cb.value, 10));
  return job;
}

// What a job is called in the UI: its name when it has one, else its ID.
// The ID stays the job's key everywhere (routes, logs, history); a name is
// only a label and can change at any time.
function jobDisplayName(job) {
  if (!job) return '';
  const name = typeof job.name === 'string' ? job.name.trim() : '';
  return name || job.id;
}

// A job by ID, labelled for a message: "Movies to NAS" or the bare ID.
function jobDisplayNameById(jobId) {
  return jobDisplayName(jobById(jobId)) || jobId;
}

function loadJobIntoForm(job) {
  const direction = job ? job.direction : 'pull';
  (jobDirectionPull.parentElement || jobDirectionPull).classList.toggle('active', direction === 'pull');
  (jobDirectionPush.parentElement || jobDirectionPush).classList.toggle('active', direction === 'push');
  jobDirectionPull.checked = direction === 'pull';
  jobDirectionPush.checked = direction === 'push';

  jobConnectionSelect.innerHTML = (currentConfig.connections || []).map(c => {
    return `<option value="${escapeHtml(c.id)}" ${job && job.connectionId === c.id ? 'selected' : ''}>${escapeHtml(c.name || c.id)}</option>`;
  }).join('');

  document.getElementById('job-name').value = job ? (job.name || '') : '';
  document.getElementById('job-name-hint').textContent = job
    ? `Shown in the job list, the explorer and notifications. Optional; without one the ID ${job.id} is shown. Renaming never changes the ID`
    : 'Shown in the job list, the explorer and notifications. Optional; without one the job\'s ID is shown. Renaming never changes the ID';
  jobSource.value = job ? (job.source || '') : '';
  jobTarget.value = job ? (job.target || '') : '';
  jobEnabled.checked = job ? !!(direction === 'pull' ? job.pullEnabled : job.pushEnabled) : true;
  jobCronEnabled.checked = job ? !!(direction === 'pull' ? job.pullCronEnabled : job.pushCronEnabled) : false;
  jobCronSchedule.value = job ? ((direction === 'pull' ? job.pullCronSchedule : job.pushCronSchedule) || '0 * * * *') : '0 * * * *';
  jobWatchEnabled.checked = job ? !!job.pushWatchEnabled : false;
  document.getElementById('job-move').checked = job ? job.transferMode === 'move' : false;
  document.getElementById('job-delete').checked = job ? !!job.delete : false;
  document.getElementById('job-dry-run').checked = job ? !!job.dryRun : false;
  jobFixOwnership.checked = job ? job.fixOwnership === true : false;
  document.getElementById('job-ignore-time').checked = job ? !!job.syncIgnoreTime : false;
  document.getElementById('job-only-missing').checked = job ? !!job.syncOnlyMissing : false;
  document.getElementById('job-exclude-patterns').value = job ? (job.excludePatterns || '') : '';
  document.getElementById('job-include-patterns').value = job ? (job.includePatterns || '') : '';
  jobThrottleEnabled.checked = job ? !!job.throttleEnabled : false;
  jobThrottleDownload.value = job && job.throttleDownloadLimit !== undefined ? job.throttleDownloadLimit : 1024;
  jobThrottleUpload.value = job && job.throttleUploadLimit !== undefined ? job.throttleUploadLimit : 512;
  jobThrottleStart.value = job && job.throttleScheduleStart ? job.throttleScheduleStart : '09:00';
  jobThrottleEnd.value = job && job.throttleScheduleEnd ? job.throttleScheduleEnd : '17:00';
  jobThrottleDayCheckboxes.forEach(cb => {
    cb.checked = !!(job && (job.throttleScheduleDays || []).some(d => d == cb.value));
    const label = cb.closest('.day-checkbox-label');
    if (label) label.classList.toggle('active', cb.checked);
  });
  updateJobDirectionLabels();
  toggleJobFormSections();
  updateJobOwnershipCapability();
}

// The folder labels and the direction radios follow the direction shown.
function updateJobDirectionLabels() {
  const direction = jobFormDirection();
  const isPull = direction === 'pull';
  document.getElementById('job-source-label').textContent = isPull ? 'Remote source folder' : 'Local source folder (in the container)';
  document.getElementById('job-target-label').textContent = isPull ? 'Local destination folder (in the container)' : 'Remote destination folder';
  document.getElementById('job-source-hint').textContent = isPull
    ? 'Source directory on the remote SFTP server'
    : 'Local directory containing the files to upload. It must be mapped in your Docker container';
  document.getElementById('job-target-hint').textContent = isPull
    ? 'Local directory the files land in. It must be mapped in your Docker container'
    : 'Destination directory on the remote SFTP server';
  jobWatchGroup.style.display = isPull ? 'none' : 'flex';
}

function toggleJobFormSections() {
  jobCronScheduleGroup.style.display = jobCronEnabled.checked ? 'flex' : 'none';
  jobThrottleFields.style.display = jobThrottleEnabled.checked ? 'flex' : 'none';
}

function editorLocalFolder() {
  return jobFormDirection() === 'pull' ? jobTarget.value.trim() : jobSource.value.trim();
}

function updateJobOwnershipCapability() {
  const sequence = ++ownershipCheckSequence;
  const localPath = editorLocalFolder();
  if (ownershipCheckTimer) clearTimeout(ownershipCheckTimer);
  if (ownershipCheckController) ownershipCheckController.abort();
  ownershipCheckController = null;

  if (!jobFixOwnership.checked) {
    jobFixOwnershipStatus.textContent = 'Requires the app to run as root. Ownership changes are skipped on all NFS mounts because root-squash may reject chown.';
    return;
  }
  if (!localPath) {
    jobFixOwnershipStatus.textContent = 'Enter a local folder to check whether ownership changes are available.';
    return;
  }

  jobFixOwnershipStatus.textContent = 'Checking ownership support for this folder…';
  ownershipCheckTimer = setTimeout(async () => {
    const controller = new AbortController();
    ownershipCheckController = controller;
    try {
      const response = await fetch(`/api/ownership-capability?path=${encodeURIComponent(localPath)}`, { signal: controller.signal });
      const result = await response.json().catch(() => ({}));
      if (sequence !== ownershipCheckSequence || !jobFixOwnership.checked || localPath !== editorLocalFolder()) return;
      jobFixOwnershipStatus.textContent = response.ok && result.available
        ? 'Ownership changes are available for this folder.'
        : (result.reason || 'Ownership changes are unavailable for this folder.');
    } catch (err) {
      if (err.name === 'AbortError' || sequence !== ownershipCheckSequence) return;
      jobFixOwnershipStatus.textContent = 'Could not check this folder. Ownership changes will be skipped if the filesystem cannot be confirmed.';
    }
  }, 250);
}

function openJobEditor(jobId) {
  if (!currentConfig) return;
  if ((currentConfig.connections || []).length === 0) {
    showToast('Add a connection under Settings first - a job needs one to transfer with.', 'warning');
    return;
  }
  editingJobId = jobId || null;
  const job = jobId ? jobById(jobId) : null;
  jobDrawerTitle.textContent = job ? `Edit job ${jobDisplayName(job)}` : 'Add job';
  jobDeleteBtn.style.display = job ? 'inline-flex' : 'none';
  // The direction is part of a job's identity; choosing it is for new jobs.
  jobDirectionPull.disabled = !!job;
  jobDirectionPush.disabled = !!job;
  jobDirectionGroup.querySelector('input').disabled = !!job;
  jobDirectionGroup.querySelectorAll('input').forEach(r => { r.disabled = !!job; });
  document.getElementById('job-direction-hint').textContent = job
    ? 'A job\'s direction is fixed once the job exists'
    : 'Which side the source folder is on';
  loadJobIntoForm(job);
  setDrawerOpen(jobDrawer, true);
  drawerBackdrop.classList.add('open');
  updateBodyScrollLock();
}

function closeJobEditor() {
  showJobOptionHelp(null);
  ownershipCheckSequence++;
  if (ownershipCheckTimer) clearTimeout(ownershipCheckTimer);
  if (ownershipCheckController) ownershipCheckController.abort();
  ownershipCheckController = null;
  setDrawerOpen(jobDrawer, false);
  drawerBackdrop.classList.remove('open');
  editingJobId = null;
  updateBodyScrollLock();
}

let activeJobOptionHelp = null;
let jobOptionHelpPinned = false;

function showJobOptionHelp(button) {
  if (button === activeJobOptionHelp) return;
  if (activeJobOptionHelp) {
    activeJobOptionHelp.setAttribute('aria-expanded', 'false');
    document.getElementById(activeJobOptionHelp.getAttribute('aria-controls')).hidden = true;
  }

  activeJobOptionHelp = button;
  jobOptionHelpPinned = false;
  if (!button) return;

  const panel = document.getElementById(button.getAttribute('aria-controls'));
  panel.classList.remove('job-option-help-above');
  panel.hidden = false;
  button.setAttribute('aria-expanded', 'true');
  if (panel.getBoundingClientRect().bottom > jobDrawer.getBoundingClientRect().bottom) {
    panel.classList.add('job-option-help-above');
  }
}

jobForm.querySelectorAll('.job-option-help-button').forEach(button => {
  button.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'mouse') showJobOptionHelp(button);
  });
  button.closest('.job-option').addEventListener('pointerleave', () => {
    if (activeJobOptionHelp === button && !jobOptionHelpPinned && !button.matches(':focus-visible')) {
      showJobOptionHelp(null);
    }
  });
  button.addEventListener('focus', () => {
    if (button.matches(':focus-visible')) showJobOptionHelp(button);
  });
  button.addEventListener('blur', () => {
    if (activeJobOptionHelp === button) showJobOptionHelp(null);
  });
  button.addEventListener('click', () => {
    if (activeJobOptionHelp === button && jobOptionHelpPinned) {
      showJobOptionHelp(null);
    } else {
      showJobOptionHelp(button);
      jobOptionHelpPinned = true;
    }
  });
});

document.addEventListener('pointerdown', (event) => {
  if (activeJobOptionHelp && !activeJobOptionHelp.closest('.job-option').contains(event.target)) {
    showJobOptionHelp(null);
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && activeJobOptionHelp) {
    showJobOptionHelp(null);
  }
});

document.getElementById('btn-add-job').addEventListener('click', () => openJobEditor(null));
document.getElementById('btn-job-close').addEventListener('click', closeJobEditor);
document.getElementById('btn-job-cancel').addEventListener('click', closeJobEditor);
jobDirectionPull.addEventListener('change', () => {
  (jobDirectionPull.parentElement || jobDirectionPull).classList.add('active');
  (jobDirectionPush.parentElement || jobDirectionPush).classList.remove('active');
  updateJobDirectionLabels();
  updateJobOwnershipCapability();
});
jobDirectionPush.addEventListener('change', () => {
  (jobDirectionPush.parentElement || jobDirectionPush).classList.add('active');
  (jobDirectionPull.parentElement || jobDirectionPull).classList.remove('active');
  updateJobDirectionLabels();
  updateJobOwnershipCapability();
});
jobSource.addEventListener('input', updateJobOwnershipCapability);
jobTarget.addEventListener('input', updateJobOwnershipCapability);
jobFixOwnership.addEventListener('change', updateJobOwnershipCapability);
jobCronEnabled.addEventListener('change', toggleJobFormSections);
jobThrottleEnabled.addEventListener('change', toggleJobFormSections);
jobThrottleDayCheckboxes.forEach(cb => {
  cb.addEventListener('change', () => {
    const label = cb.closest('.day-checkbox-label');
    if (label) label.classList.toggle('active', cb.checked);
  });
});

jobDeleteBtn.addEventListener('click', async () => {
  if (!editingJobId) return;
  const deletedLabel = jobDisplayNameById(editingJobId);
  if (!await showAppConfirm(`Delete job ${deletedLabel}? Its schedule and watcher go with it.`, { danger: true })) return;
  const jobs = (currentConfig.jobs || []).filter(j => j.id !== editingJobId);
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobs })
    });
    if (res.ok) {
      closeJobEditor();
      showToast(`Job ${deletedLabel} deleted.`, 'success');
    } else {
      const err = await res.json();
      showToast(`Error: ${err.error}`, 'error');
    }
  } catch (err) {
    showToast('Failed to delete the job.', 'error');
  }
});

jobForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }
  const existing = editingJobId ? jobById(editingJobId) : null;
  const job = jobFromForm(existing);
  if (!job.id) job.id = 'job_' + Math.random().toString(36).slice(2, 10);
  if (!job.connectionId) {
    showToast('A job needs a connection.', 'warning');
    return;
  }
  const jobs = (currentConfig.jobs || []).filter(j => j.id !== job.id).concat([job]);
  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connections: currentConfig.connections, jobs })
    });
    if (res.ok) {
      showToast(`Job ${jobDisplayName(job)} saved.`, 'success');
      closeJobEditor();
    } else {
      const err = await res.json();
      showToast(`Error: ${err.error}`, 'error');
    }
  } catch (err) {
    showToast('Failed to save the job.', 'error');
  }
});

// Logs Drawer UI Elements
const btnLogsToggle = document.getElementById('btn-logs-toggle');
const logsDrawer = document.getElementById('logs-drawer');

// Help Modal UI Elements
const helpModal = document.getElementById('help-modal');
const btnHelpToggle = document.getElementById('btn-help-toggle');
const btnHelpClose = document.getElementById('btn-help-close');
const btnHelpOk = document.getElementById('btn-help-ok');
const chkHelpSuppress = document.getElementById('chk-help-suppress');

// Toggle Drawer Panels
function updateBodyScrollLock() {
  const isAnyOpen = settingsDrawer.classList.contains('open') ||
                    jobDrawer.classList.contains('open') ||
                    logsDrawer.classList.contains('open') ||
                    (document.getElementById('explorer-drawer') && document.getElementById('explorer-drawer').classList.contains('open')) ||
                    helpModal.classList.contains('open');
  if (isAnyOpen) {
    document.body.classList.add('modal-open');
  } else {
    document.body.classList.remove('modal-open');
  }
}

// Opens or closes a drawer sheet. The class drives the slide animation, and
// inert keeps everything in a closed drawer out of the tab order and out of
// assistive technology until it is opened.
function setDrawerOpen(drawer, open) {
  drawer.classList.toggle('open', open);
  if (open) {
    drawer.removeAttribute('inert');
  } else {
    drawer.setAttribute('inert', '');
  }
}

function toggleDrawer(open) {
  if (open) {
    setDrawerOpen(settingsDrawer, true);
    drawerBackdrop.classList.add('open');
    fetchSSHStatus();
  } else {
    setDrawerOpen(settingsDrawer, false);
    drawerBackdrop.classList.remove('open');
  }
  updateBodyScrollLock();
}

function toggleLogsDrawer(open) {
  if (open) {
    setDrawerOpen(logsDrawer, true);
    drawerBackdrop.classList.add('open');
    // Scroll logs to bottom on open
    setTimeout(() => {
      const wrapper = consoleOutput.parentElement;
      if (wrapper) {
        wrapper.scrollTop = wrapper.scrollHeight;
      }
    }, 100);
  } else {
    setDrawerOpen(logsDrawer, false);
    drawerBackdrop.classList.remove('open');
  }
  updateBodyScrollLock();
}

function toggleHelpModal(open) {
  if (open) {
    setDrawerOpen(helpModal, true);
    drawerBackdrop.classList.add('open');
  } else {
    setDrawerOpen(helpModal, false);
    drawerBackdrop.classList.remove('open');
    if (chkHelpSuppress.checked) {
      localStorage.setItem('lftp_help_shown', 'true');
    }
  }
  updateBodyScrollLock();
}

btnSettingsToggle.addEventListener('click', () => {
  toggleDrawer(true);
});
btnSettingsClose.addEventListener('click', () => toggleDrawer(false));
btnLogsToggle.addEventListener('click', () => toggleLogsDrawer(true));
btnLogsClose.addEventListener('click', () => toggleLogsDrawer(false));
btnHelpToggle.addEventListener('click', () => toggleHelpModal(true));
btnHelpClose.addEventListener('click', () => toggleHelpModal(false));
btnHelpOk.addEventListener('click', () => toggleHelpModal(false));

// The server never sends real SFTP passwords down — a saved password arrives as
// this mask, and echoing it back on save means "keep the stored value". Typing
// into a field pre-filled with the mask would otherwise append to it and save
// literal garbage, so clear it on focus. If the user leaves without typing
// anything, put the mask back so an accidental click doesn't wipe the password;
// if they deliberately emptied it, leave it empty so the clear actually sticks.
const SECRET_MASK = '••••••••';
const CHANNEL_SECRET_FIELDS = ['webhookUrl', 'botToken', 'appToken', 'url', 'topic'];

// Give an input holding a masked secret sane editing behaviour. `onRestore` lets
// the caller keep any shadow copy of the value (e.g. currentChannels) in sync
// when the mask is put back.
function attachSecretFieldBehavior(input, onRestore) {
  if (!input) return;
  let editedSinceFocus = false;
  let hadMaskOnFocus = false;

  input.addEventListener('focus', () => {
    editedSinceFocus = false;
    hadMaskOnFocus = input.value === SECRET_MASK;
    if (hadMaskOnFocus) input.value = '';
  });
  input.addEventListener('input', () => { editedSinceFocus = true; });
  input.addEventListener('blur', () => {
    // Only ever restore a mask that was actually there — never invent one for a
    // field that has no stored secret behind it.
    if (hadMaskOnFocus && !editedSinceFocus && input.value === '') {
      input.value = SECRET_MASK;
      if (onRestore) onRestore(SECRET_MASK);
    }
  });
}

attachSecretFieldBehavior(document.getElementById('pass'));

// Load Initial Config via HTTP
async function fetchConfig() {
  try {
    const res = await fetch('/api/config');
    if (res.ok) {
      const config = await res.json();
      currentConfig = config;

      if (!selectedConnectionId || !connectionById(selectedConnectionId)) {
        selectedConnectionId = (config.connections || [])[0] ? config.connections[0].id : '';
      }
      renderConnectionSelector();
      loadConnectionIntoForm(selectedConnectionId);

      // Load global-only configurations
      const authEnabledInput = document.getElementById('authEnabled');
      const authCredentialsFields = document.getElementById('auth-credentials-fields');
      const btnLogout = document.getElementById('btn-logout');
      const mfaEnabledInput = document.getElementById('mfaEnabled');
      const mfaSetupPanel = document.getElementById('mfa-setup-panel');

      if (authEnabledInput) {
        authEnabledInput.checked = !!config.authEnabled;
        authCredentialsFields.style.display = config.authEnabled ? 'block' : 'none';
      }

      if (btnLogout) {
        btnLogout.style.display = config.authEnabled ? 'inline-flex' : 'none';
      }

      document.getElementById('authUser').value = config.authUser || '';
      document.getElementById('authPassword').value = '';

      if (mfaEnabledInput) {
        mfaEnabledInput.checked = !!config.mfaEnabled;
        mfaSetupPanel.style.display = 'none';
        tempMfaSecret = null;
      }

      const maxLogLinesInput = document.getElementById('maxLogLines');
      if (maxLogLinesInput) maxLogLinesInput.value = config.maxLogLines !== undefined ? config.maxLogLines : 5000;

      const logLevelInput = document.getElementById('logLevel');
      if (logLevelInput) logLevelInput.value = config.logLevel !== undefined ? config.logLevel : 2;

      const averageSpeedDaysInput = document.getElementById('averageSpeedDays');
      if (averageSpeedDaysInput) averageSpeedDaysInput.value = config.averageSpeedDays !== undefined ? config.averageSpeedDays : 7;

      // Update metric labels timeframe
      const avgDays = config.averageSpeedDays || 7;
      if (statPushAvgLabel) statPushAvgLabel.textContent = `Upload avg speed (${avgDays}d)`;
      if (statPullAvgLabel) statPullAvgLabel.textContent = `Download avg speed (${avgDays}d)`;

      renderJobs();
      renderExplorerJobSelect();
    }
  } catch (err) {
    console.error('Error fetching config:', err);
  }
}

// ------------------------------------------------------- the settings drawer

function renderConnectionSelector() {
  const settingsSelector = document.getElementById('settings-connection-selector');
  if (!settingsSelector) return;
  const connections = (currentConfig && currentConfig.connections) || [];
  settingsSelector.innerHTML = '';
  connections.forEach(c => {
    const opt = document.createElement('option');
    opt.value = c.id;
    opt.textContent = c.name || c.id;
    if (c.id === selectedConnectionId) opt.selected = true;
    settingsSelector.appendChild(opt);
  });
}

// Shows the fields of the protocol the form has selected: FTPS logs in with a
// password over TLS, so the SSH key and host key panel is SFTP-only, and the
// certificate toggle is FTPS-only. The port placeholder and hint follow the
// protocol's default; a port the user typed is left alone, except the other
// protocol's default, which is cleared so the new default applies.
function applyProtocolToForm() {
  const ftps = document.getElementById('protocol').value === 'ftps';
  const portInput = document.getElementById('port');
  const portHint = document.getElementById('port-hint');
  portInput.placeholder = ftps ? '21' : '22';
  if (portInput.value.trim() === (ftps ? '22' : '21')) portInput.value = '';
  if (portHint) {
    portHint.textContent = ftps
      ? 'Port of the FTPS server (explicit TLS), 21 by default'
      : 'Port of the SFTP server, 22 by default';
  }
  document.getElementById('host').placeholder = ftps ? 'e.g. ftp.example.com' : 'e.g. sftp.example.com';
  document.getElementById('pass').placeholder = ftps ? 'FTP account password' : 'leave empty if using SSH keys';
  const sshPanel = document.getElementById('ssh-panel');
  if (sshPanel) sshPanel.style.display = ftps ? 'none' : '';
  const verifyGroup = document.getElementById('ftps-verify-group');
  if (verifyGroup) verifyGroup.style.display = ftps ? '' : 'none';
}
document.getElementById('protocol').addEventListener('change', applyProtocolToForm);

// Load a specific connection into the settings form
function loadConnectionIntoForm(connectionId) {
  const connection = connectionById(connectionId);
  if (!connection) return;

  const fields = ['host', 'port', 'login', 'pass', 'nfile', 'nsegment', 'minchunk'];
  fields.forEach(field => {
    const element = document.getElementById(field);
    if (element) {
      element.value = connection[field] !== undefined ? connection[field] : '';
    }
  });
  document.getElementById('protocol').value = connection.protocol === 'ftps' ? 'ftps' : 'sftp';
  document.getElementById('ftpsVerifyCertificate').checked = connection.ftpsVerifyCertificate !== false;
  applyProtocolToForm();

  // Deep-clone so edits (including a mid-edit type switch or add/remove)
  // don't mutate the connection object until the form is actually saved.
  currentChannels = JSON.parse(JSON.stringify((connection.notifications && connection.notifications.channels) || []));
  // Channels saved before a given event key existed simply won't have it.
  // Default those to off rather than letting the renderer read from undefined.
  currentChannels.forEach(ch => {
    if (!ch.events || typeof ch.events !== 'object') ch.events = {};
    // Except "Sync Stuck", which follows "Sync Failure" - the server does the
    // same for channels that never had it saved.
    if (typeof ch.events.syncStuck !== 'boolean') ch.events.syncStuck = !!ch.events.syncFailure;
    CHANNEL_EVENT_DEFS.forEach(ev => {
      if (typeof ch.events[ev.key] !== 'boolean') ch.events[ev.key] = false;
    });
  });
  renderNotificationChannels();

  // The SSH panel and the host key belong to the connection that was just
  // selected: its own key, its own known_hosts (4.1).
  fetchSSHStatus(connectionId);
}

// Write the inputs from the form into the client-side connections array
function saveSelectedConnectionFromForm() {
  if (!selectedConnectionId) return;
  const connection = connectionById(selectedConnectionId);
  if (!connection) return;

  connection.protocol = document.getElementById('protocol').value === 'ftps' ? 'ftps' : 'sftp';
  connection.ftpsVerifyCertificate = document.getElementById('ftpsVerifyCertificate').checked;
  connection.host = document.getElementById('host').value.trim();
  connection.port = document.getElementById('port').value.trim();
  connection.login = document.getElementById('login').value.trim();
  connection.pass = document.getElementById('pass').value;
  connection.nfile = parseInt(document.getElementById('nfile').value, 10) || 2;
  connection.nsegment = parseInt(document.getElementById('nsegment').value, 10) || 16;
  connection.minchunk = parseInt(document.getElementById('minchunk').value, 10) || 1;
  connection.notifications = { channels: currentChannels };
}

function createBlankChannel() {
  return {
    id: 'chan_' + Math.random().toString(36).slice(2, 10),
    name: '',
    type: 'discord',
    enabled: true,
    events: { syncSuccess: false, syncFailure: true, syncStuck: true, explorerSuccess: false, explorerFailure: true, cooldownActivated: true, authAlert: false },
    webhookUrl: '',
    botToken: '',
    chatId: '',
    serverUrl: '',
    appToken: '',
    topic: '',
    url: ''
  };
}

// The channel fields the server treats as bearer credentials (lib/secrets.js):
// they may hold `file:<path>` and are read when a notification is sent (4.2),
// so only those get the hint.
const CHANNEL_SECRET_FIELD_KEYS = ['webhookUrl', 'botToken', 'appToken', 'url', 'topic'];

const CHANNEL_TYPE_FIELDS = {
  discord: [
    { key: 'webhookUrl', label: 'Webhook URL', placeholder: 'https://discord.com/api/webhooks/...' }
  ],
  telegram: [
    { key: 'botToken', label: 'Bot Token', placeholder: '123456:ABC-DEF...' },
    { key: 'chatId', label: 'Chat ID', placeholder: '-1001234567890' }
  ],
  gotify: [
    { key: 'serverUrl', label: 'Server URL', placeholder: 'https://gotify.example.com' },
    { key: 'appToken', label: 'App Token', placeholder: 'AbCdEfGhIjKlMno' }
  ],
  ntfy: [
    { key: 'serverUrl', label: 'Server URL', placeholder: 'https://ntfy.sh' },
    { key: 'topic', label: 'Topic', placeholder: 'my-lftp-alerts' }
  ],
  webhook: [
    { key: 'url', label: 'Webhook URL', placeholder: 'https://example.com/hook' }
  ]
};

const CHANNEL_EVENT_DEFS = [
  { key: 'syncSuccess', label: 'Sync Success' },
  { key: 'syncFailure', label: 'Sync Failure' },
  { key: 'syncStuck', label: 'Sync Stuck' },
  { key: 'explorerSuccess', label: 'Explorer Transfer' },
  { key: 'explorerFailure', label: 'Explorer Failure' },
  { key: 'cooldownActivated', label: 'Cooldown Activated' },
  { key: 'authAlert', label: 'Auth Alert' }
];

function renderNotificationChannels() {
  const container = document.getElementById('notification-channels-list');
  if (!container) return;

  if (currentChannels.length === 0) {
    container.innerHTML = '<p class="field-hint">No notification channels yet</p>';
    return;
  }

  container.innerHTML = currentChannels.map(ch => {
    const fields = CHANNEL_TYPE_FIELDS[ch.type] || [];
    // A credential may be a mounted file instead of a value (4.2): the field
    // stores `file:<path>` and the app reads it at send time.
    const fieldsHtml = fields.map(f => `
      <div class="form-group">
        <label>${escapeHtml(f.label)}</label>
        <input type="text" class="channel-field-input" data-channel-id="${escapeHtml(ch.id)}" data-field="${f.key}" placeholder="${escapeHtml(f.placeholder)}" value="${escapeHtml(ch[f.key] || '')}">
        ${CHANNEL_SECRET_FIELD_KEYS.includes(f.key) ? '<span class="field-hint">A value, or <code>file:/run/secrets/name</code> to read it from a mounted file when a notification is sent</span>' : ''}
      </div>
    `).join('');

    const eventsHtml = CHANNEL_EVENT_DEFS.map(ev => `
      <label class="day-checkbox-label channel-event-label ${ch.events[ev.key] ? 'active' : ''}">
        <input type="checkbox" class="channel-event-checkbox" data-channel-id="${escapeHtml(ch.id)}" data-event="${ev.key}" ${ch.events[ev.key] ? 'checked' : ''} style="display:none;">
        ${escapeHtml(ev.label)}
      </label>
    `).join('');

    return `
      <div class="notification-channel-card" data-channel-id="${escapeHtml(ch.id)}">
        <div class="channel-card-header">
          <input type="text" class="channel-name-input" data-channel-id="${escapeHtml(ch.id)}" placeholder="Channel name (e.g. My Discord)" value="${escapeHtml(ch.name || '')}">
          <select class="channel-type-select" data-channel-id="${escapeHtml(ch.id)}">
            <option value="discord" ${ch.type === 'discord' ? 'selected' : ''}>Discord</option>
            <option value="telegram" ${ch.type === 'telegram' ? 'selected' : ''}>Telegram</option>
            <option value="gotify" ${ch.type === 'gotify' ? 'selected' : ''}>Gotify</option>
            <option value="ntfy" ${ch.type === 'ntfy' ? 'selected' : ''}>Ntfy</option>
            <option value="webhook" ${ch.type === 'webhook' ? 'selected' : ''}>Custom Webhook</option>
          </select>
          <label class="toggle-switch" style="flex-shrink: 0;" title="Enable this channel">
            <input type="checkbox" class="channel-enabled-toggle" data-channel-id="${escapeHtml(ch.id)}" ${ch.enabled ? 'checked' : ''}>
            <span class="slider"></span>
          </label>
          <button type="button" class="btn btn-secondary btn-xs channel-test-btn" data-channel-id="${escapeHtml(ch.id)}">Test</button>
          <button type="button" class="btn btn-danger btn-xs channel-delete-btn" data-channel-id="${escapeHtml(ch.id)}" title="Remove channel">
            <i data-lucide="trash-2"></i>
          </button>
        </div>
        <div class="channel-card-fields">
          ${fieldsHtml}
        </div>
        <div class="channel-card-events">
          ${eventsHtml}
        </div>
      </div>
    `;
  }).join('');

  lucide.createIcons();
  wireNotificationChannelEvents();
}

function wireNotificationChannelEvents() {
  const container = document.getElementById('notification-channels-list');
  if (!container) return;

  container.querySelectorAll('.channel-name-input').forEach(input => {
    input.addEventListener('input', () => {
      const ch = currentChannels.find(c => c.id === input.getAttribute('data-channel-id'));
      if (ch) ch.name = input.value;
    });
  });

  container.querySelectorAll('.channel-type-select').forEach(sel => {
    sel.addEventListener('change', () => {
      const ch = currentChannels.find(c => c.id === sel.getAttribute('data-channel-id'));
      if (ch) {
        ch.type = sel.value;
        renderNotificationChannels();
      }
    });
  });

  container.querySelectorAll('.channel-enabled-toggle').forEach(toggle => {
    toggle.addEventListener('change', () => {
      const ch = currentChannels.find(c => c.id === toggle.getAttribute('data-channel-id'));
      if (ch) ch.enabled = toggle.checked;
    });
  });

  container.querySelectorAll('.channel-field-input').forEach(input => {
    const field = input.getAttribute('data-field');
    const findChannel = () => currentChannels.find(c => c.id === input.getAttribute('data-channel-id'));
    input.addEventListener('input', () => {
      const ch = findChannel();
      if (ch) ch[field] = input.value;
    });
    // Credential fields arrive masked; clearing on focus stops typing from being
    // appended to the mask and saved as a literal.
    if (CHANNEL_SECRET_FIELDS.includes(field)) {
      attachSecretFieldBehavior(input, (restored) => {
        const ch = findChannel();
        if (ch) ch[field] = restored;
      });
    }
  });

  container.querySelectorAll('.channel-event-checkbox').forEach(cb => {
    cb.addEventListener('change', () => {
      const ch = currentChannels.find(c => c.id === cb.getAttribute('data-channel-id'));
      if (ch) {
        ch.events[cb.getAttribute('data-event')] = cb.checked;
        const label = cb.closest('.channel-event-label');
        if (label) label.classList.toggle('active', cb.checked);
      }
    });
  });

  container.querySelectorAll('.channel-delete-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-channel-id');
      const ch = currentChannels.find(c => c.id === id);
      if (!await showAppConfirm(`Remove notification channel "${ch ? (ch.name || ch.type) : ''}"?`, { danger: true })) return;
      currentChannels = currentChannels.filter(c => c.id !== id);
      renderNotificationChannels();
    });
  });

  container.querySelectorAll('.channel-test-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-channel-id');
      const ch = currentChannels.find(c => c.id === id);
      if (!ch) return;
      btn.disabled = true;
      const originalText = btn.textContent;
      btn.textContent = 'Testing...';
      try {
        const res = await fetch('/api/notifications/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ channel: ch })
        });
        if (res.ok) {
          showToast('Test notification sent successfully.', 'success');
        } else {
          const err = await res.json();
          showToast('Test failed: ' + err.error, 'error');
        }
      } catch (err) {
        showToast('Test failed: ' + err.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = originalText;
      }
    });
  });
}

const btnAddNotificationChannel = document.getElementById('btn-add-notification-channel');
if (btnAddNotificationChannel) {
  btnAddNotificationChannel.addEventListener('click', () => {
    currentChannels.push(createBlankChannel());
    renderNotificationChannels();
  });
}

// Test connection handler
btnTestConnection.addEventListener('click', async () => {
  const host = document.getElementById('host').value;
  const port = document.getElementById('port').value;
  const login = document.getElementById('login').value;
  const pass = document.getElementById('pass').value;
  // The selected connection is the one whose key and known_hosts this test
  // uses (4.1): without it the server has to guess from the host and login.
  const connectionId = sshConnectionId();

  if (!host || !login) {
    showToast('Please enter Host IP/Domain and Username before testing connection.', 'warning');
    return;
  }

  // Update button UI state
  btnTestConnection.setAttribute('disabled', 'true');
  const origHTML = btnTestConnection.innerHTML;
  btnTestConnection.innerHTML = `<i data-lucide="loader-2" class="spin"></i> Testing...`;
  lucide.createIcons();

  try {
    const res = await fetch('/api/test-connection', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        connectionId, host, port, login, pass,
        protocol: document.getElementById('protocol').value,
        ftpsVerifyCertificate: document.getElementById('ftpsVerifyCertificate').checked
      })
    });

    const result = await res.json();
    if (res.ok && result.success) {
      // A saved connection proves its host key too; a form that has not been
      // saved yet can only prove the credentials, and says so.
      if (result.hostKeyVerified === false) {
        showToast(result.message || 'The credentials work, but the host key is not verified yet.', 'warning');
      } else {
        showToast(result.message || 'SFTP connection successful.', 'success');
      }
    } else {
      showToast(`SFTP Connection Failed:\n${result.error || 'Unknown Error'}`, 'error');
    }
  } catch (err) {
    showToast('SFTP Connection Failed: Network error trying to contact connection test API.', 'error');
  } finally {
    btnTestConnection.removeAttribute('disabled');
    btnTestConnection.innerHTML = origHTML;
    lucide.createIcons();
  }
});

// Save Config Form Submission
settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();

  // Secret fields blank themselves on focus so the mask isn't typed into. If the
  // form is submitted while one still has focus (e.g. Enter key), its blur
  // handler hasn't run yet and the field would read as a deliberate clear —
  // force it now so an untouched credential is restored to the mask first.
  if (document.activeElement && typeof document.activeElement.blur === 'function') {
    document.activeElement.blur();
  }

  // Save current form edits into the connection array
  saveSelectedConnectionFromForm();

  const payload = {
    connections: currentConfig.connections,
    maxLogLines: parseInt(document.getElementById('maxLogLines').value, 10) || 5000,
    logLevel: isNaN(parseInt(document.getElementById('logLevel').value, 10)) ? 2 : parseInt(document.getElementById('logLevel').value, 10),
    averageSpeedDays: parseInt(document.getElementById('averageSpeedDays').value, 10) || 7,
    authEnabled: document.getElementById('authEnabled').checked,
    authUser: document.getElementById('authUser').value.trim(),
    mfaEnabled: document.getElementById('mfaEnabled').checked,
    mfaSecret: tempMfaSecret || (currentConfig ? currentConfig.mfaSecret : '')
  };

  const authPasswordVal = document.getElementById('authPassword').value;
  if (authPasswordVal) {
    payload.authPassword = authPasswordVal;
  }

  try {
    const res = await fetch('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });

    if (res.ok) {
      showToast('Settings saved successfully.', 'success');
      toggleDrawer(false); // Close settings drawer on successful save
      fetchConfig();
    } else {
      const err = await res.json();
      showToast(`Error: ${err.error}`, 'error');
    }
  } catch (err) {
    showToast('Failed to save settings', 'error');
  }
});

// Console Functions
function appendConsole(text) {
  if (consoleOutput.dataset.placeholder) {
    consoleOutput.textContent = '';
    delete consoleOutput.dataset.placeholder;
  }
  consoleOutput.textContent += text;
  if (consoleOutput.textContent.length > 200000) {
    consoleOutput.textContent = consoleOutput.textContent.substring(consoleOutput.textContent.length - 100000);
  }
  consoleOutput.parentElement.scrollTop = consoleOutput.parentElement.scrollHeight;
}

// The log source: one job's log, or the app log for the lines that belong to
// no job at all (4.3). The picker is rebuilt whenever the job list changes,
// and keeps the chosen source while that source still exists.
function renderLogSourceOptions() {
  if (!logSourceSelect) return;
  const options = [{ value: 'app', label: 'App (no job)' }];
  for (const job of jobsState) {
    if (!job || !job.id) continue;
    const direction = job.direction === 'pull' ? 'download' : 'upload';
    options.push({ value: job.id, label: `${jobDisplayNameById(job.id)} (${direction})` });
  }
  const known = new Set(options.map((o) => o.value));
  if (!known.has(activeLogTarget)) activeLogTarget = 'app';
  const signature = options.map((o) => `${o.value}:${o.label}`).join('|');
  if (logSourceSelect.dataset.signature !== signature) {
    logSourceSelect.textContent = '';
    for (const option of options) {
      const element = document.createElement('option');
      element.value = option.value;
      element.textContent = option.label;
      logSourceSelect.appendChild(element);
    }
    logSourceSelect.dataset.signature = signature;
  }
  logSourceSelect.value = activeLogTarget;
}

// Reads the chosen log from the server and points the two download links at
// the same source, so what is shown, what is downloaded and what is cleared
// are always the same log.
function switchLogSource(target) {
  activeLogTarget = target || 'app';
  if (btnDownloadLogs) {
    btnDownloadLogs.href = `/api/logs/${encodeURIComponent(activeLogTarget)}?lines=5000`;
  }
  if (btnDownloadLogsRedacted) {
    btnDownloadLogsRedacted.href = `/api/logs/${encodeURIComponent(activeLogTarget)}?lines=5000&redact=true`;
  }
  fetchLogs(activeLogTarget);
}

if (logSourceSelect) {
  logSourceSelect.addEventListener('change', () => switchLogSource(logSourceSelect.value));
}

btnClearConsole.addEventListener('click', () => {
  consoleOutput.textContent = '';
});

if (btnToggleRawLogs) {
  btnToggleRawLogs.classList.toggle('active', showRawLogs);
  btnToggleRawLogs.addEventListener('click', () => {
    showRawLogs = !showRawLogs;
    localStorage.setItem('showRawLogs', showRawLogs);
    btnToggleRawLogs.classList.toggle('active', showRawLogs);
    fetchLogs();
  });
}

if (btnClearServerLogs) {
  btnClearServerLogs.addEventListener('click', async () => {
    const what = activeLogTarget === 'app' ? 'the app log' : `the log of job ${jobDisplayNameById(activeLogTarget)}`;
    if (!await showAppConfirm(`Are you sure you want to permanently delete ${what} on the server? This cannot be undone.`, { danger: true })) {
      return;
    }
    try {
      const res = await fetch(`/api/logs/${encodeURIComponent(activeLogTarget)}/clear`, { method: 'POST' });
      if (res.ok) {
        consoleOutput.textContent = `[System] Cleared ${what} on the server.\n`;
      } else {
        const err = await res.json();
        showToast(`Error clearing server logs: ${err.error || 'Unknown error'}`, 'error');
      }
    } catch (err) {
      console.error('Error clearing server logs:', err);
      showToast('Failed to contact server to clear logs.', 'error');
    }
  });
}

if (btnClearHistory) {
  btnClearHistory.addEventListener('click', async () => {
    if (!await showAppConfirm('Are you sure you want to permanently clear the speed history? This cannot be undone.', { danger: true })) {
      return;
    }
    try {
      const res = await fetch('/api/history/clear', { method: 'POST' });
      if (!res.ok) {
        const err = await res.json();
        showToast(`Error clearing speed history: ${err.error || 'Unknown error'}`, 'error');
      }
    } catch (err) {
      console.error('Error clearing speed history:', err);
      showToast('Failed to contact server to clear speed history.', 'error');
    }
  });
}

// Load Initial Logs from Server
async function fetchLogs(target = activeLogTarget) {
  try {
    const res = await fetch(`/api/logs/${encodeURIComponent(target)}?lines=300&clean=${!showRawLogs}`);
    if (res.ok) {
      const logs = await res.text();
      if (logs) {
        delete consoleOutput.dataset.placeholder;
        consoleOutput.textContent = logs;
      } else {
        consoleOutput.dataset.placeholder = '1';
        consoleOutput.textContent = target === 'app'
          ? 'No app log lines yet.'
          : `No log lines for job ${jobDisplayNameById(target)} yet.`;
      }
      consoleOutput.parentElement.scrollTop = consoleOutput.parentElement.scrollHeight;
    }
  } catch (err) {
    console.error('Error fetching logs:', err);
  }
}

// Initialize Chart.js Graph
function initChart() {
  const ctx = document.getElementById('speedChart').getContext('2d');

  // The series colors come from the stylesheet so the chart, the badges and
  // the progress bars cannot drift apart.
  const theme = getComputedStyle(document.documentElement);
  const token = (name, fallback) => theme.getPropertyValue(name).trim() || fallback;
  const uploadColor = token('--upload', '#58c9dc');
  const downloadColor = token('--download', '#4cc38a');
  const axisText = token('--text-muted', '#7a8296');
  const hairline = token('--card-border', 'rgba(238, 240, 245, 0.08)');
  const tooltipSurface = token('--bg-deep', '#07080d');
  const tooltipText = token('--text-main', '#eef0f5');
  const monoFont = "'JetBrains Mono', monospace";

  // Any CSS color the stylesheet may hold, as an rgba() string with the given
  // alpha. The canvas context does the parsing, so a 3-digit hex, an rgb() or a
  // named color all work. A color it cannot parse falls back to the text
  // color rather than producing rgba(NaN, ...), which makes addColorStop throw.
  const toRgba = (color, alpha) => {
    // An assignment the canvas cannot parse leaves fillStyle untouched, and it
    // reads the sentinel back in hex form, so this check has to come first.
    const sentinel = '#010203';
    ctx.fillStyle = sentinel;
    ctx.fillStyle = color;
    const parsed = ctx.fillStyle;
    if (parsed === sentinel) {
      return `rgba(238, 240, 245, ${alpha})`;
    }
    const hex = /^#([0-9a-f]{6})$/i.exec(parsed);
    if (hex) {
      const n = parseInt(hex[1], 16);
      return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
    }
    const rgb = /^rgba?\(([^)]+)\)$/i.exec(parsed);
    if (rgb) {
      return `rgba(${rgb[1].split(',').slice(0, 3).join(',')}, ${alpha})`;
    }
    return `rgba(238, 240, 245, ${alpha})`;
  };

  // A soft fill under each line that fades out at the bottom of the chart
  // area. It is rebuilt whenever the chart area moves or changes height.
  const areaFills = new Map();
  const areaFill = (context, color) => {
    const { chart } = context;
    if (!chart.chartArea) return 'transparent';
    const { top, bottom } = chart.chartArea;
    const key = `${color}:${top}:${bottom}`;
    if (!areaFills.has(key)) {
      const gradient = chart.ctx.createLinearGradient(0, top, 0, bottom);
      gradient.addColorStop(0, toRgba(color, 0.16));
      gradient.addColorStop(1, toRgba(color, 0));
      areaFills.set(key, gradient);
    }
    return areaFills.get(key);
  };

  const lineDataset = (label, color) => ({
    label,
    data: [],
    borderColor: color,
    borderWidth: 2,
    backgroundColor: (context) => areaFill(context, color),
    fill: true,
    tension: 0.35,
    pointRadius: 2,
    pointBackgroundColor: color,
    pointBorderColor: color,
    pointBorderWidth: 0,
    pointHoverRadius: 4,
    pointHoverBackgroundColor: color,
    pointHoverBorderColor: tooltipSurface,
    pointHoverBorderWidth: 2,
    spanGaps: true
  });

  speedChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels: [],
      datasets: [
        lineDataset('Upload', uploadColor),
        lineDataset('Download', downloadColor)
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      // Hovering reads both runs at one time, like a crosshair
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          display: false
        },
        tooltip: {
          backgroundColor: tooltipSurface,
          borderColor: hairline,
          borderWidth: 1,
          titleColor: tooltipText,
          bodyColor: tooltipText,
          titleFont: { family: monoFont, size: 12 },
          bodyFont: { family: monoFont, size: 12 },
          padding: 12,
          cornerRadius: 8,
          displayColors: true,
          boxWidth: 12,
          boxHeight: 12,
          callbacks: {
            label: function(context) {
              return `${context.dataset.label}: ${context.parsed.y.toFixed(2)} Mbps`;
            }
          }
        }
      },
      scales: {
        x: {
          grid: {
            display: false
          },
          border: {
            color: hairline
          },
          ticks: {
            color: axisText,
            maxRotation: 0,
            autoSkip: true,
            font: { family: monoFont, size: 12 }
          }
        },
        y: {
          grid: {
            color: hairline,
            drawTicks: false
          },
          border: {
            display: false
          },
          ticks: {
            color: axisText,
            maxTicksLimit: 6,
            font: { family: monoFont, size: 12 }
          },
          min: 0
        }
      }
    }
  });

  // Set up custom legend click handlers
  document.querySelectorAll('.chart-legend-custom .legend-item').forEach(item => {
    item.addEventListener('click', () => {
      const index = parseInt(item.getAttribute('data-dataset-index'), 10);
      const meta = speedChart.getDatasetMeta(index);
      meta.hidden = meta.hidden === null ? !speedChart.data.datasets[index].hidden : null;
      item.classList.toggle('disabled', meta.hidden);
      speedChart.update();
    });
  });
}

// Chart.js's own `responsive: true` option relies on internally observing
// its container's size and is supposed to auto-resize the canvas - but this
// was found to not reliably fire on every window resize in every browser/
// window-manager combination (confirmed via direct testing: the canvas kept
// its stale pixel dimensions after the container visibly shrank, until a
// full page reload re-initialized everything from scratch). Explicitly
// forcing a resize on the plain `window` resize event is a much more
// reliable fallback, since that event fires for any viewport size change
// regardless of what Chart.js's own detection does or doesn't catch.
let chartResizeTimeout = null;
window.addEventListener('resize', () => {
  clearTimeout(chartResizeTimeout);
  chartResizeTimeout = setTimeout(() => {
    if (speedChart) speedChart.resize();
  }, 150);
});

// Update Chart Data
function updateChart(history) {
  if (!speedChart || !history) return;

  const last20Runs = history.slice(0, 20).reverse();

  // Get all unique formatted timestamp strings
  const formattedTimes = last20Runs.map(run => {
    const d = new Date(run.timestamp);
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  });

  // Keep unique labels in order
  const uniqueLabels = [...new Set(formattedTimes)];

  // Map speeds to the corresponding label index
  const pushData = new Array(uniqueLabels.length).fill(null);
  const pullData = new Array(uniqueLabels.length).fill(null);

  last20Runs.forEach(run => {
    const d = new Date(run.timestamp);
    const label = d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    const idx = uniqueLabels.indexOf(label);
    if (idx !== -1) {
      if (run.workflow === 'push' || run.direction === 'push') {
        pushData[idx] = run.speedMbps || 0;
      } else if (run.workflow === 'pull' || run.direction === 'pull') {
        pullData[idx] = run.speedMbps || 0;
      }
    }
  });

  speedChart.data.labels = uniqueLabels;
  speedChart.data.datasets[0].data = pushData;
  speedChart.data.datasets[1].data = pullData;
  speedChart.update();

  // The empty note covers the axes until a run has recorded a speed
  const emptyNote = document.getElementById('chart-empty');
  if (emptyNote) {
    emptyNote.hidden = pushData.some(v => v !== null) || pullData.some(v => v !== null);
  }
}

// Update Average Speed Metrics UI
function updateMetrics(pushAverageSpeed30Days, pullAverageSpeed30Days) {
  if (pushAverageSpeed30Days) {
    const pushAvgMbps = pushAverageSpeed30Days.speedMbps || 0;
    const pushAvgMBs = pushAverageSpeed30Days.speedMBs || 0;
    if (statPushAvgSpeed) statPushAvgSpeed.textContent = `${pushAvgMbps.toFixed(2)} Mbps`;
    if (statPushAvgSpeedMbs) statPushAvgSpeedMbs.textContent = `${pushAvgMBs.toFixed(2)} MB/s`;
  } else {
    if (statPushAvgSpeed) statPushAvgSpeed.textContent = '0.00 Mbps';
    if (statPushAvgSpeedMbs) statPushAvgSpeedMbs.textContent = '0.00 MB/s';
  }

  if (pullAverageSpeed30Days) {
    const pullAvgMbps = pullAverageSpeed30Days.speedMbps || 0;
    const pullAvgMBs = pullAverageSpeed30Days.speedMBs || 0;
    if (statPullAvgSpeed) statPullAvgSpeed.textContent = `${pullAvgMbps.toFixed(2)} Mbps`;
    if (statPullAvgSpeedMbs) statPullAvgSpeedMbs.textContent = `${pullAvgMBs.toFixed(2)} MB/s`;
  } else {
    if (statPullAvgSpeed) statPullAvgSpeed.textContent = '0.00 Mbps';
    if (statPullAvgSpeedMbs) statPullAvgSpeedMbs.textContent = '0.00 MB/s';
  }
}

// Mask SSH public key for display
function maskPublicKey(key) {
  if (!key) return '';
  const parts = key.trim().split(/\s+/);
  if (parts.length >= 2) {
    const keyType = parts[0];
    const keyData = parts[1];
    const comment = parts.slice(2).join(' ');
    if (keyData.length > 24) {
      const start = keyData.substring(0, 12);
      const end = keyData.substring(keyData.length - 12);
      const maskedData = `${start}...[masked]...${end}`;
      return comment ? `${keyType} ${maskedData} ${comment}` : `${keyType} ${maskedData}`;
    }
  }
  if (key.length > 30) {
    return `${key.substring(0, 15)}...[masked]...${key.substring(key.length - 15)}`;
  }
  return key;
}

// Fetch SSH Key Status and update UI
// The connection the SSH panel speaks for. Every connection has its own key
// and its own known_hosts (4.1), so none of these calls is global any more.
function sshConnectionId() {
  return selectedConnectionId || '';
}

async function fetchSSHStatus(connectionId = sshConnectionId()) {
  const sshKeyStatus = document.getElementById('ssh-key-status');
  const btnSshAuthorize = document.getElementById('btn-ssh-authorize');
  const sshPubkeyWrapper = document.getElementById('ssh-pubkey-display-wrapper');
  const sshPublicKey = document.getElementById('ssh-public-key');

  if (!sshKeyStatus) return;

  if (!connectionId) {
    sshKeyStatus.textContent = 'No connection';
    sshKeyStatus.style.color = 'var(--text-muted)';
    btnSshAuthorize.setAttribute('disabled', 'true');
    sshPubkeyWrapper.style.display = 'none';
    renderHostKeyStatus(null);
    return;
  }

  try {
    const res = await fetch(`/api/ssh/status?connectionId=${encodeURIComponent(connectionId)}`);
    if (res.ok) {
      const data = await res.json();
      if (data.exists) {
        sshKeyStatus.textContent = 'Configured';
        sshKeyStatus.style.color = 'var(--success)';
        btnSshAuthorize.removeAttribute('disabled');
        sshPubkeyWrapper.style.display = 'flex';
        sshPublicKey.value = maskPublicKey(data.publicKey);
        sshPublicKey.dataset.rawKey = data.publicKey;
      } else {
        sshKeyStatus.textContent = 'Not configured';
        sshKeyStatus.style.color = 'var(--danger)';
        btnSshAuthorize.setAttribute('disabled', 'true');
        sshPubkeyWrapper.style.display = 'none';
        sshPublicKey.value = '';
        delete sshPublicKey.dataset.rawKey;
      }
      renderHostKeyStatus(data.hostKey);
    }
  } catch (err) {
    console.error('Error fetching SSH key status:', err);
  }
}

// The host key state as the server reports it: what is stored for this
// connection's host, and - after a check - what the server presents. A key
// that has never been confirmed is what the Confirm button is for.
function renderHostKeyStatus(hostKey, presented) {
  const badge = document.getElementById('host-key-status');
  const detail = document.getElementById('host-key-detail');
  const confirm = document.getElementById('btn-host-key-confirm');
  if (!badge || !detail || !confirm) return;

  const shown = presented || (hostKey && hostKey.presented) || [];
  const fingerprints = shown.map((entry) => `${entry.keyType} ${entry.fingerprint}`).join('\n');
  const stored = (hostKey && hostKey.stored) || [];

  if (!hostKey || !hostKey.host) {
    badge.textContent = 'Not checked';
    badge.style.color = 'var(--text-muted)';
    confirm.setAttribute('disabled', 'true');
    return;
  }

  if (hostKey.state === 'changed' || (presented && presented.state === 'changed')) {
    badge.textContent = 'Changed - refused';
    badge.style.color = 'var(--danger)';
    detail.textContent = `The server presents a different host key for ${hostKey.hostField}:\n${fingerprints}\n` +
      `Saved for this connection:\n${stored.map((entry) => `${entry.keyType} ${entry.fingerprint}`).join('\n') || 'nothing'}\n` +
      'Transfers are refused until this is resolved. Confirm only if you know the server was re-keyed.';
    confirm.removeAttribute('disabled');
    return;
  }

  if (presented && presented.state === 'confirmed') {
    badge.textContent = 'Confirmed';
    badge.style.color = 'var(--success)';
    detail.textContent = `The host key of ${hostKey.hostField} matches the one saved for this connection:\n${fingerprints}`;
    confirm.setAttribute('disabled', 'true');
    return;
  }

  if (presented && presented.state === 'unknown') {
    badge.textContent = 'Not confirmed';
    badge.style.color = 'var(--warning)';
    detail.textContent = `This is the first key seen for ${hostKey.hostField}. Check the fingerprint against the server's own ` +
      `(ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub on it), then confirm it:\n${fingerprints}`;
    confirm.removeAttribute('disabled');
    return;
  }

  if (stored.length) {
    badge.textContent = 'Confirmed';
    badge.style.color = 'var(--success)';
    detail.textContent = `Saved host key for ${hostKey.hostField}:\n${stored.map((entry) => `${entry.keyType} ${entry.fingerprint}`).join('\n')}`;
    confirm.setAttribute('disabled', 'true');
    return;
  }

  badge.textContent = 'Not confirmed';
  badge.style.color = 'var(--warning)';
  detail.textContent = `No host key is saved for ${hostKey.hostField} yet. Check it, then confirm its fingerprint before this connection can transfer.`;
  confirm.setAttribute('disabled', 'true');
}

// Asks the server what host key it presents. Nothing is stored by this.
const btnHostKeyCheck = document.getElementById('btn-host-key-check');
if (btnHostKeyCheck) {
  btnHostKeyCheck.addEventListener('click', async () => {
    const connectionId = sshConnectionId();
    if (!connectionId) return;
    btnHostKeyCheck.setAttribute('disabled', 'true');
    try {
      const res = await fetch('/api/ssh/hostkey/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId })
      });
      const data = await res.json();
      if (res.ok && data.hostKey) {
        renderHostKeyStatus(data.hostKey, data.hostKey.state === 'unknown' || data.hostKey.state === 'changed' ? data.hostKey : null);
        if (data.hostKey.state === 'unknown') showToast('A host key was seen for the first time. Check its fingerprint, then confirm it.', 'warning');
        if (data.hostKey.state === 'changed') showToast('The host key has changed. Transfers are refused until you confirm the new one.', 'error');
      } else {
        showToast(`Could not read the host key: ${data.error || 'no answer'}`, 'error');
      }
    } catch (err) {
      showToast('Could not read the host key.', 'error');
    } finally {
      btnHostKeyCheck.removeAttribute('disabled');
      lucide.createIcons();
    }
  });
}

// Confirms exactly the fingerprints that are on screen.
const btnHostKeyConfirm = document.getElementById('btn-host-key-confirm');
if (btnHostKeyConfirm) {
  btnHostKeyConfirm.addEventListener('click', async () => {
    const connectionId = sshConnectionId();
    if (!connectionId) return;
    btnHostKeyConfirm.setAttribute('disabled', 'true');
    try {
      const probe = await fetch('/api/ssh/hostkey/probe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId })
      });
      const probed = await probe.json();
      if (!probe.ok || !probed.hostKey) {
        showToast(`Could not read the host key: ${probed.error || 'no answer'}`, 'error');
        return;
      }
      const fingerprints = (probed.hostKey.presented || []).map((entry) => entry.fingerprint);
      const res = await fetch('/api/ssh/hostkey/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId, fingerprints })
      });
      const data = await res.json();
      if (res.ok) {
        showToast('Host key confirmed for this connection.', 'success');
        await fetchSSHStatus(connectionId);
      } else {
        showToast(`Error: ${data.error || 'the host key was not confirmed'}`, 'error');
      }
    } catch (err) {
      showToast('The host key was not confirmed.', 'error');
    } finally {
      btnHostKeyConfirm.removeAttribute('disabled');
      lucide.createIcons();
    }
  });
}

// SSH Key Generation
const btnSshGenerate = document.getElementById('btn-ssh-generate');
if (btnSshGenerate) {
  btnSshGenerate.addEventListener('click', async () => {
    btnSshGenerate.setAttribute('disabled', 'true');
    const origHTML = btnSshGenerate.innerHTML;
    btnSshGenerate.innerHTML = `<i data-lucide="loader-2" class="spin"></i> Generating...`;
    lucide.createIcons();

    try {
      const connectionId = sshConnectionId();
      if (!connectionId) {
        showToast('Save a connection first: every connection has its own key.', 'warning');
        return;
      }
      const res = await fetch('/api/ssh/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionId })
      });
      const data = await res.json();
      if (res.ok) {
        showToast(data.message || 'SSH key pair generated successfully.', 'success');
        await fetchSSHStatus(connectionId);
      } else {
        showToast(`Error: ${data.error || 'Failed to generate SSH key-pair'}`, 'error');
      }
    } catch (e) {
      showToast('Failed to generate SSH key pair.', 'error');
    } finally {
      btnSshGenerate.removeAttribute('disabled');
      btnSshGenerate.innerHTML = origHTML;
      lucide.createIcons();
    }
  });
}

// SSH Key Authorization
const btnSshAuthorize = document.getElementById('btn-ssh-authorize');
if (btnSshAuthorize) {
  btnSshAuthorize.addEventListener('click', async () => {
    const host = document.getElementById('host').value.trim();
    const port = document.getElementById('port').value.trim();
    const login = document.getElementById('login').value.trim();
    const pass = document.getElementById('pass').value;

    if (!host || !login || !pass) {
      showToast('Please fill out Host, Username, and Password to authorize the SSH key on the remote server.', 'warning');
      return;
    }

    btnSshAuthorize.setAttribute('disabled', 'true');
    const origHTML = btnSshAuthorize.innerHTML;
    btnSshAuthorize.innerHTML = `<i data-lucide="loader-2" class="spin"></i> Authorizing...`;
    lucide.createIcons();

    try {
      const connectionId = sshConnectionId();
      const res = await fetch('/api/ssh/authorize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
        connectionId, host, port, login, pass,
        protocol: document.getElementById('protocol').value,
        ftpsVerifyCertificate: document.getElementById('ftpsVerifyCertificate').checked
      })
      });
      const data = await res.json();
      if (res.ok && data.success) {
        showToast(data.message || 'SSH key authorized successfully. The connection password has been cleared.', 'success');
        document.getElementById('pass').value = '';
        await fetchSSHStatus(connectionId);
        await fetchConfig();
      } else {
        showToast(`Error: ${data.error || 'Failed to authorize SSH key'}`, 'error');
      }
    } catch (e) {
      showToast('Failed to authorize SSH key.', 'error');
    } finally {
      btnSshAuthorize.removeAttribute('disabled');
      btnSshAuthorize.innerHTML = origHTML;
      lucide.createIcons();
    }
  });
}

// Copy SSH key button
const btnCopySshKey = document.getElementById('btn-copy-ssh-key');
const sshPublicKey = document.getElementById('ssh-public-key');

if (sshPublicKey) {
  sshPublicKey.addEventListener('click', function() {
    this.select();
  });
}

if (btnCopySshKey && sshPublicKey) {
  btnCopySshKey.addEventListener('click', () => {
    const rawKey = sshPublicKey.dataset.rawKey || sshPublicKey.value;
    if (rawKey) {
      copyTextToClipboard(rawKey)
        .then(() => showToast('Public key copied to clipboard.', 'success'))
        .catch(err => showToast('Failed to copy public key to clipboard', 'error'));
    }
  });
}

// Arrow keys move between the tabs of a tablist and activate the tab that
// receives focus, as the ARIA tabs pattern expects. Click handling stays with
// the list itself.
function wireTabKeys(tabs) {
  tabs.forEach((tab, index) => {
    tab.addEventListener('keydown', (e) => {
      let next = null;
      if (e.key === 'ArrowRight') next = (index + 1) % tabs.length;
      else if (e.key === 'ArrowLeft') next = (index - 1 + tabs.length) % tabs.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = tabs.length - 1;
      if (next === null) return;
      e.preventDefault();
      tabs[next].focus();
      tabs[next].click();
    });
  });
}

// Selection state of a tablist: the selected tab is the one tab stop, and the
// one aria-selected reports as true.
function setTabSelected(tabs, selected) {
  tabs.forEach((tab) => {
    const on = tab === selected;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
  });
}

// Help Modal Tab Switcher
const modalTabBtns = document.querySelectorAll('.modal-tab-btn');
wireTabKeys(Array.from(modalTabBtns));
modalTabBtns.forEach(btn => {
  btn.addEventListener('click', () => {
    modalTabBtns.forEach(b => {
      b.classList.remove('active');
    });

    btn.classList.add('active');
    setTabSelected(Array.from(modalTabBtns), btn);

    const tabPanes = document.querySelectorAll('.help-tab-pane');
    tabPanes.forEach(pane => {
      pane.style.display = 'none';
      pane.classList.remove('active');
    });

    const targetTab = btn.getAttribute('data-tab');
    const targetPane = document.getElementById(targetTab);
    if (targetPane) {
      if (targetTab === 'help-tab-ssh') {
        targetPane.style.display = 'flex';
      } else {
        targetPane.style.display = 'block';
      }
      targetPane.classList.add('active');
    }
  });
});

// ------------------------------------------------------------------ File Explorer
//
// The explorer is pointed at a job: the local pane lists inside the job's
// local folder, the remote pane inside its remote folder, and both transfers
// move one item between the two. Actions on remote paths outside the job's
// folder are answered with a confirmation demand by the server (A19) and
// re-sent here once the user agrees; a local folder that does not exist is
// created only through an explicit button (A20); a one-off transfer asks
// whether to delete what the source does not have, instead of inheriting the
// job's own delete flag (A22).

// Last-fetched directory listing per pane, cached so sort/filter changes can
// re-render instantly without a network round-trip.
let lastLocalFiles = null;
let lastRemoteFiles = null;
let localListingRequest = 0;
let remoteListingRequest = 0;
let explorerMatchNames = new Set();

// Multi-select state: keyed by full path (unique within a directory, unlike
// name alone once you factor in re-renders), value holds what batch actions
// need (isDirectory) without re-deriving it from the DOM. Cleared on every
// full reload (navigation, job switch, or after any action) since a stale
// selection referencing a since-deleted/renamed item would be worse than an
// empty one.
let selectedLocalPaths = new Map();
let selectedRemotePaths = new Map();

let localSortColumn = 'name'; // 'name' | 'size' | 'mtime'
let localSortDir = 'asc'; // 'asc' | 'desc'
let remoteSortColumn = 'name';
let remoteSortDir = 'asc';
let localFilterText = '';
let remoteFilterText = '';

// Directories always sort first regardless of column, matching the existing
// (pre-multi-select) name-sort behavior — this just extends it to size/date.
function sortFiles(files, column, dir) {
  const sorted = [...files].sort((a, b) => {
    if (a.isDirectory && !b.isDirectory) return -1;
    if (!a.isDirectory && b.isDirectory) return 1;
    let cmp;
    if (column === 'size') {
      cmp = (a.size || 0) - (b.size || 0);
    } else if (column === 'mtime') {
      cmp = (a.mtimeEpoch != null ? a.mtimeEpoch : 0) - (b.mtimeEpoch != null ? b.mtimeEpoch : 0);
    } else {
      cmp = a.name.localeCompare(b.name);
    }
    return dir === 'desc' ? -cmp : cmp;
  });
  return sorted;
}

function filterFiles(files, filterText) {
  if (!filterText) return files;
  const lower = filterText.toLowerCase();
  return files.filter(f => f.name.toLowerCase().includes(lower));
}

const explorerMatchButton = document.getElementById('btn-explorer-matches');
const explorerMatchCount = document.getElementById('explorer-match-count');
const explorerMatchStatus = document.getElementById('explorer-match-status');

function updateExplorerMatchRows(fileList) {
  fileList.querySelectorAll('.explorer-row-checkbox[data-isdir="false"]').forEach(checkbox => {
    const row = checkbox.closest('tr');
    const matches = explorerMatchNames.has(checkbox.dataset.name);
    row.classList.toggle('explorer-match', matches);
    row.querySelector('.explorer-match-note').hidden = !matches;
  });
}

function updateExplorerMatches() {
  if (!explorerMatchButton) return;
  const enabled = explorerMatchButton.getAttribute('aria-pressed') === 'true';
  const ready = lastLocalFiles !== null && lastRemoteFiles !== null;
  explorerMatchNames = new Set();

  if (enabled && ready) {
    const localSizes = new Map(lastLocalFiles.filter(file => !file.isDirectory).map(file => [file.name, file.size]));
    for (const remote of lastRemoteFiles) {
      if (!remote.isDirectory && Number.isSafeInteger(remote.size) && remote.size >= 0 &&
          localSizes.get(remote.name) === remote.size) {
        explorerMatchNames.add(remote.name);
      }
    }
  }

  const count = explorerMatchNames.size;
  explorerMatchCount.textContent = enabled && ready ? ` (${count})` : '';
  explorerMatchStatus.textContent = !enabled ? '' : ready
    ? `${count} matching ${count === 1 ? 'file' : 'files'} in the two folders.`
    : 'Both folder listings are needed to compare files.';

  updateExplorerMatchRows(document.getElementById('local-file-list'));
  updateExplorerMatchRows(document.getElementById('remote-file-list'));
}

explorerMatchButton?.addEventListener('click', () => {
  const enabled = explorerMatchButton.getAttribute('aria-pressed') === 'true';
  explorerMatchButton.setAttribute('aria-pressed', String(!enabled));
  updateExplorerMatches();
});

function explorerParentRow(currentPath) {
  return `
    <tr class="explorer-parent-row" ${currentPath === '/' ? 'aria-hidden="true"' : ''}>
      <td></td>
      <td>
        <button type="button" class="explorer-row-item directory parent-directory" aria-label="Go to parent folder" ${currentPath === '/' ? 'disabled' : ''}>
          <i data-lucide="corner-left-up"></i>
          <span>..</span>
        </button>
      </td>
      <td>--</td>
      <td>--</td>
      <td></td>
    </tr>
  `;
}

// The job the explorer is pointed at, from the client config.
const explorerJob = () => jobById(explorerJobId) || null;

// Rebuilds the job selector; keeps the current choice when it still exists.
function renderExplorerJobSelect() {
  const select = document.getElementById('explorer-job-select');
  if (!select) return;
  const jobs = (currentConfig && currentConfig.jobs) || [];
  if (!explorerJobId || !jobById(explorerJobId)) {
    explorerJobId = jobs[0] ? jobs[0].id : '';
  }
  select.innerHTML = jobs.map(job => {
    const connection = connectionById(job.connectionId);
    const dir = job.direction === 'pull' ? 'Download' : 'Upload';
    return `<option value="${escapeHtml(job.id)}" ${job.id === explorerJobId ? 'selected' : ''}>${escapeHtml(jobDisplayName(job))} (${dir} · ${escapeHtml(connection ? connection.name || connection.id : '?')})</option>`;
  }).join('');
  updateExplorerBaseLabels();
}

// Where the remote pane opens: the job's remote folder. Remote paths are
// absolute on the server, unlike the local pane's, so opening at "/" would
// list the server's root, outside the job, and ask for confirmation first.
function explorerRemoteStart() {
  const job = explorerJob();
  return (job && jobFolders(job).remote) || '/';
}

function updateExplorerBaseLabels() {
  const job = explorerJob();
  const folders = jobFolders(job);
  const localBase = document.getElementById('explorer-local-base');
  const remoteBase = document.getElementById('explorer-remote-base');
  if (localBase) localBase.textContent = job ? folders.local : '';
  if (remoteBase) remoteBase.textContent = job ? folders.remote : '';
}

function toggleExplorerDrawer(open) {
  const explorerDrawer = document.getElementById('explorer-drawer');
  if (!explorerDrawer) return;
  if (open) {
    setDrawerOpen(explorerDrawer, true);
    drawerBackdrop.classList.add('open');

    renderExplorerJobSelect();
    currentLocalPath = '/';
    currentRemotePath = explorerRemoteStart();

    localSortColumn = 'name'; localSortDir = 'asc'; localFilterText = '';
    remoteSortColumn = 'name'; remoteSortDir = 'asc'; remoteFilterText = '';
    const localFilterInput = document.getElementById('local-filter-input');
    const remoteFilterInput = document.getElementById('remote-filter-input');
    if (localFilterInput) localFilterInput.value = '';
    if (remoteFilterInput) remoteFilterInput.value = '';

    loadLocalExplorer();
    loadRemoteExplorer();
  } else {
    setDrawerOpen(explorerDrawer, false);
    drawerBackdrop.classList.remove('open');
  }
  updateBodyScrollLock();
}

// Bind Header & Close Buttons
const btnExplorerToggle = document.getElementById('btn-explorer-toggle');
const btnExplorerClose = document.getElementById('btn-explorer-close');
if (btnExplorerToggle) {
  btnExplorerToggle.addEventListener('click', () => toggleExplorerDrawer(true));
}
if (btnExplorerClose) {
  btnExplorerClose.addEventListener('click', () => toggleExplorerDrawer(false));
}

const explorerJobSelect = document.getElementById('explorer-job-select');
if (explorerJobSelect) {
  explorerJobSelect.addEventListener('change', () => {
    explorerJobId = explorerJobSelect.value;
    currentLocalPath = '/';
    currentRemotePath = explorerRemoteStart();
    updateExplorerBaseLabels();
    loadLocalExplorer();
    loadRemoteExplorer();
  });
}

// Sort headers, filter inputs, select-all checkboxes, and batch action bars
// are all static markup (never destroyed/rebuilt by a render call, unlike
// the <tbody> rows), so they're wired once here rather than re-bound on
// every render.
document.querySelectorAll('#local-explorer-pane th.sortable').forEach(th => {
  // The header is focusable, so Enter and Space sort like a click
  th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      th.click();
    }
  });
  th.addEventListener('click', () => {
    const col = th.getAttribute('data-sort');
    if (localSortColumn === col) {
      localSortDir = localSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      localSortColumn = col;
      localSortDir = 'asc';
    }
    renderLocalFileList(lastLocalFiles);
  });
});

document.querySelectorAll('#remote-explorer-pane th.sortable').forEach(th => {
  // The header is focusable, so Enter and Space sort like a click
  th.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      th.click();
    }
  });
  th.addEventListener('click', () => {
    const col = th.getAttribute('data-sort');
    if (remoteSortColumn === col) {
      remoteSortDir = remoteSortDir === 'asc' ? 'desc' : 'asc';
    } else {
      remoteSortColumn = col;
      remoteSortDir = 'asc';
    }
    renderRemoteFileList(lastRemoteFiles);
  });
});

const localFilterInputEl = document.getElementById('local-filter-input');
if (localFilterInputEl) {
  localFilterInputEl.addEventListener('input', (e) => {
    localFilterText = e.target.value;
    renderLocalFileList(lastLocalFiles);
  });
}

const remoteFilterInputEl = document.getElementById('remote-filter-input');
if (remoteFilterInputEl) {
  remoteFilterInputEl.addEventListener('input', (e) => {
    remoteFilterText = e.target.value;
    renderRemoteFileList(lastRemoteFiles);
  });
}

const localSelectAllEl = document.getElementById('local-select-all');
if (localSelectAllEl) {
  localSelectAllEl.addEventListener('change', (e) => {
    if (!lastLocalFiles) return;
    const visible = sortFiles(filterFiles(lastLocalFiles, localFilterText), localSortColumn, localSortDir);
    if (e.target.checked) {
      visible.forEach(f => {
        const p = currentLocalPath === '/' ? `/${f.name}` : `${currentLocalPath}/${f.name}`;
        selectedLocalPaths.set(p, { name: f.name, isDirectory: f.isDirectory });
      });
    } else {
      selectedLocalPaths.clear();
    }
    renderLocalFileList(lastLocalFiles);
  });
}

const remoteSelectAllEl = document.getElementById('remote-select-all');
if (remoteSelectAllEl) {
  remoteSelectAllEl.addEventListener('change', (e) => {
    if (!lastRemoteFiles) return;
    const visible = sortFiles(filterFiles(lastRemoteFiles, remoteFilterText), remoteSortColumn, remoteSortDir);
    if (e.target.checked) {
      visible.forEach(f => {
        const p = currentRemotePath === '/' ? `/${f.name}` : `${currentRemotePath}/${f.name}`;
        selectedRemotePaths.set(p, { name: f.name, isDirectory: f.isDirectory });
      });
    } else {
      selectedRemotePaths.clear();
    }
    renderRemoteFileList(lastRemoteFiles);
  });
}

// Set when the user aborts an Explorer transfer so an in-flight batch loop
// stops issuing requests for its remaining items. The server refuses them too
// (it can't tell a queued batch item from a fresh transfer), but stopping the
// loop here is what makes the abort feel immediate.
let explorerBatchCancelled = { push: false, pull: false };

['push', 'pull'].forEach(workflow => {
  const pauseBtn = document.getElementById(`btn-${workflow}-explorer-pause`);
  const abortBtn = document.getElementById(`btn-${workflow}-explorer-abort`);

  if (pauseBtn) {
    pauseBtn.addEventListener('click', async () => {
      const action = pauseBtn.getAttribute('data-paused') === 'true' ? 'resume' : 'pause';
      try {
        const res = await fetch(`/api/explorer/transfer/${workflow}/${action}`, { method: 'POST' });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || `Failed to ${action} transfer.`, 'error');
        }
      } catch (e) {
        showToast(`Failed to ${action} transfer: ${e.message}`, 'error');
      }
    });
  }

  if (abortBtn) {
    abortBtn.addEventListener('click', async () => {
      if (!await showAppConfirm('Abort the running File Explorer transfer? Any items still queued in this batch will be skipped.', { danger: true })) return;
      explorerBatchCancelled[workflow] = true;
      try {
        const res = await fetch(`/api/explorer/transfer/${workflow}/abort`, { method: 'POST' });
        if (res.ok) {
          showToast('Transfer aborted.', 'warning');
        } else {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || 'Failed to abort transfer.', 'error');
        }
      } catch (e) {
        showToast(`Failed to abort transfer: ${e.message}`, 'error');
      }
    });
  }
});

// A22: the one-off transfers ask whether to delete what the source does not
// have, instead of inheriting the job's delete flag. Files cannot delete
// anything, so only a directory is asked about.
function askTransferDelete(destinationLabel) {
  return showAppConfirm(`Also delete files and folders at the ${destinationLabel} that are not in the source? This is the sync's Delete Target Files behaviour, applied to this one transfer. It is off unless you agree here.`, { danger: true });
}

// A19: the server refuses a remote action outside the job's folders until it
// is confirmed. Returns true when the user agreed (or nothing was asked).
async function confirmIfRequired(res, what) {
  if (res.status !== 403) return res;
  let data = null;
  try { data = await res.json(); } catch (e) { /* not ours */ }
  if (!data || data.confirmRequired !== true) {
    // Not the confirmation demand: surface it as-is.
    return res;
  }
  const ok = await showAppConfirm(`${what}\n${data.error}`, { danger: true });
  if (!ok) return null;
  return 'retry';
}

const btnBatchPushLocal = document.getElementById('btn-batch-push-local');
if (btnBatchPushLocal) {
  btnBatchPushLocal.addEventListener('click', async () => {
    const items = Array.from(selectedLocalPaths.entries());
    if (items.length === 0) return;
    if (!await showAppConfirm(`Push ${items.length} selected item(s) to the job's remote folder now? This transfers each item separately from a full sync.`)) return;
    let deleteTarget = false;
    if (items.some(([, meta]) => meta.isDirectory)) {
      deleteTarget = await askTransferDelete('remote destination');
    }
    btnBatchPushLocal.disabled = true;
    explorerBatchCancelled.push = false;
    let successCount = 0, failCount = 0, dryRunCount = 0, cancelledCount = 0;
    for (const [filePath] of items) {
      if (explorerBatchCancelled.push) { cancelledCount++; continue; }
      try {
        const res = await explorerPushOne(filePath, deleteTarget);
        if (res === null) { cancelledCount++; continue; }
        if (res.ok) {
          successCount++;
          const data = await res.json();
          if (data.dryRun) dryRunCount++;
        } else {
          failCount++;
        }
      } catch (e) {
        failCount++;
      }
    }
    btnBatchPushLocal.disabled = false;
    if (cancelledCount) {
      showToast(`Batch push aborted: ${successCount} transferred, ${cancelledCount} skipped.`, 'warning');
    } else {
      showToast(`Batch push complete: ${successCount} succeeded${dryRunCount ? ` (${dryRunCount} dry run, no changes made)` : ''}${failCount ? `, ${failCount} failed` : ''}.`, failCount ? 'error' : 'success');
    }
    loadLocalExplorer();
  });
}

// One explorer push, with the A19 confirmation retry built in. Returns the
// final response, or null when the user declined the confirmation.
async function explorerPushOne(filePath, deleteTarget) {
  const first = await fetch('/api/explorer/local/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId: explorerJobId, path: filePath, delete: !!deleteTarget })
  });
  const retry = await confirmIfRequired(first, 'Push outside the job\'s remote folder?');
  if (retry === null) return null;
  if (retry === 'retry') {
    return fetch('/api/explorer/local/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: explorerJobId, path: filePath, delete: !!deleteTarget, confirm: true })
    });
  }
  return first;
}

// One explorer pull, with the A19 confirmation retry built in.
async function explorerPullOne(filePath, isDirectory, deleteTarget) {
  const body = { jobId: explorerJobId, path: filePath, isDirectory: !!isDirectory, delete: !!deleteTarget };
  const first = await fetch('/api/explorer/remote/pull', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const retry = await confirmIfRequired(first, 'Pull from outside the job\'s remote folder?');
  if (retry === null) return null;
  if (retry === 'retry') {
    return fetch('/api/explorer/remote/pull', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, confirm: true })
    });
  }
  return first;
}

const btnBatchDeleteLocal = document.getElementById('btn-batch-delete-local');
if (btnBatchDeleteLocal) {
  btnBatchDeleteLocal.addEventListener('click', async () => {
    const items = Array.from(selectedLocalPaths.keys());
    if (items.length === 0) return;
    if (!await showAppConfirm(`Are you sure you want to permanently delete ${items.length} selected item(s)?`, { danger: true })) return;
    btnBatchDeleteLocal.disabled = true;
    let successCount = 0, failCount = 0, dryRunCount = 0;
    for (const filePath of items) {
      try {
        const res = await fetch('/api/explorer/local/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId: explorerJobId, path: filePath })
        });
        if (res.ok) {
          successCount++;
          const data = await res.json();
          if (data.dryRun) dryRunCount++;
        } else {
          failCount++;
        }
      } catch (e) {
        failCount++;
      }
    }
    btnBatchDeleteLocal.disabled = false;
    showToast(`Batch delete complete: ${successCount} succeeded${dryRunCount ? ` (${dryRunCount} dry run, no changes made)` : ''}${failCount ? `, ${failCount} failed` : ''}.`, failCount ? 'error' : 'success');
    loadLocalExplorer();
  });
}

const btnBatchClearLocal = document.getElementById('btn-batch-clear-local');
if (btnBatchClearLocal) {
  btnBatchClearLocal.addEventListener('click', () => {
    selectedLocalPaths.clear();
    renderLocalFileList(lastLocalFiles);
  });
}

const btnBatchPullRemote = document.getElementById('btn-batch-pull-remote');
if (btnBatchPullRemote) {
  btnBatchPullRemote.addEventListener('click', async () => {
    const items = Array.from(selectedRemotePaths.entries());
    if (items.length === 0) return;
    if (!await showAppConfirm(`Pull ${items.length} selected item(s) to the job's local folder now? This transfers each item separately from a full sync.`)) return;
    let deleteTarget = false;
    if (items.some(([, meta]) => meta.isDirectory)) {
      deleteTarget = await askTransferDelete('local destination');
    }
    btnBatchPullRemote.disabled = true;
    explorerBatchCancelled.pull = false;
    let successCount = 0, failCount = 0, dryRunCount = 0, cancelledCount = 0;
    for (const [filePath, meta] of items) {
      if (explorerBatchCancelled.pull) { cancelledCount++; continue; }
      try {
        const res = await explorerPullOne(filePath, meta.isDirectory, deleteTarget);
        if (res === null) { cancelledCount++; continue; }
        if (res.ok) {
          successCount++;
          const data = await res.json();
          if (data.dryRun) dryRunCount++;
        } else {
          failCount++;
        }
      } catch (e) {
        failCount++;
      }
    }
    btnBatchPullRemote.disabled = false;
    if (cancelledCount) {
      showToast(`Batch pull aborted: ${successCount} transferred, ${cancelledCount} skipped.`, 'warning');
    } else {
      showToast(`Batch pull complete: ${successCount} succeeded${dryRunCount ? ` (${dryRunCount} dry run, no changes made)` : ''}${failCount ? `, ${failCount} failed` : ''}.`, failCount ? 'error' : 'success');
    }
    loadRemoteExplorer();
  });
}

const btnBatchDeleteRemote = document.getElementById('btn-batch-delete-remote');
if (btnBatchDeleteRemote) {
  btnBatchDeleteRemote.addEventListener('click', async () => {
    const items = Array.from(selectedRemotePaths.keys());
    if (items.length === 0) return;
    if (!await showAppConfirm(`Are you sure you want to permanently delete ${items.length} selected item(s)?`, { danger: true })) return;
    btnBatchDeleteRemote.disabled = true;
    let successCount = 0, failCount = 0, dryRunCount = 0;
    for (const filePath of items) {
      try {
        const first = await fetch('/api/explorer/remote/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId: explorerJobId, path: filePath })
        });
        const retry = await confirmIfRequired(first, 'Delete outside the job\'s remote folder?');
        if (retry === null) continue;
        const res = retry === 'retry'
          ? await fetch('/api/explorer/remote/delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ jobId: explorerJobId, path: filePath, confirm: true })
            })
          : first;
        if (res.ok) {
          successCount++;
          const data = await res.json();
          if (data.dryRun) dryRunCount++;
        } else {
          failCount++;
        }
      } catch (e) {
        failCount++;
      }
    }
    btnBatchDeleteRemote.disabled = false;
    showToast(`Batch delete complete: ${successCount} succeeded${dryRunCount ? ` (${dryRunCount} dry run, no changes made)` : ''}${failCount ? `, ${failCount} failed` : ''}.`, failCount ? 'error' : 'success');
    loadRemoteExplorer();
  });
}

const btnBatchClearRemote = document.getElementById('btn-batch-clear-remote');
if (btnBatchClearRemote) {
  btnBatchClearRemote.addEventListener('click', () => {
    selectedRemotePaths.clear();
    renderRemoteFileList(lastRemoteFiles);
  });
}

function formatSize(bytes) {
  if (bytes === 0 || isNaN(bytes)) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function renderBreadcrumbs(containerId, currentPath, onClickCallback) {
  const container = document.getElementById(containerId);
  if (!container) return;

  const parts = currentPath.split('/').filter(Boolean);
  let html = `<span class="breadcrumb-item" data-path="/">/</span>`;

  let accumulatedPath = '';
  parts.forEach((part, i) => {
    accumulatedPath += '/' + part;
    // The root crumb is itself "/", so the first folder needs no separator.
    html += `${i ? '<span class="breadcrumb-separator">/</span>' : ''}<span class="breadcrumb-item" data-path="${escapeHtml(accumulatedPath)}">${escapeHtml(part)}</span>`;
  });

  container.innerHTML = html;

  container.querySelectorAll('.breadcrumb-item').forEach(item => {
    item.addEventListener('click', () => {
      onClickCallback(item.getAttribute('data-path'));
    });
  });
}

function updateLocalBatchBar() {
  const bar = document.getElementById('local-batch-bar');
  const countEl = document.getElementById('local-batch-count');
  if (!bar || !countEl) return;
  const n = selectedLocalPaths.size;
  bar.style.display = n > 0 ? 'flex' : 'none';
  countEl.textContent = n > 0 ? `${n} selected` : '';
}

// lucide.createIcons() rebuilds every icon in the document, and this runs on
// every render, including each keystroke in the filter input. So the headers
// are only touched, and lucide only called, when the sort actually changed.
let lastLocalSortIndicator = null;

function updateLocalSortIndicators() {
  const indicator = `${localSortColumn}:${localSortDir}`;
  if (indicator === lastLocalSortIndicator) return;
  lastLocalSortIndicator = indicator;

  document.querySelectorAll('#local-explorer-pane th.sortable').forEach(th => {
    const icon = th.querySelector('.sort-icon');
    if (!icon) return;
    const sorted = th.getAttribute('data-sort') === localSortColumn;
    th.setAttribute('aria-sort', sorted ? (localSortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    icon.innerHTML = sorted ? `<i data-lucide="${localSortDir === 'asc' ? 'chevron-up' : 'chevron-down'}"></i>` : '';
  });
  lucide.createIcons();
}

async function loadLocalExplorer() {
  const fileList = document.getElementById('local-file-list');
  if (!fileList) return;

  const request = ++localListingRequest;
  const jobId = explorerJobId;
  const requestedPath = currentLocalPath;
  const isCurrent = () => request === localListingRequest && jobId === explorerJobId;
  lastLocalFiles = null;
  selectedLocalPaths.clear();
  localSelectAllEl.checked = false;
  localSelectAllEl.disabled = true;
  updateLocalBatchBar();
  fileList.innerHTML = '<tr><td colspan="5" class="empty-list state-cell"><i data-lucide="loader-2" class="spin"></i>Loading...</td></tr>';
  updateExplorerMatches();
  lucide.createIcons();

  try {
    const res = await fetch(`/api/explorer/local?jobId=${encodeURIComponent(jobId)}&path=${encodeURIComponent(requestedPath)}`);
    if (!isCurrent()) return;
    if (!res.ok) {
      // A20: a folder that is not there is the user's to create, by hand,
      // through the button this branch renders.
      if (res.status === 404) {
        const data = await res.json().catch(() => ({}));
        if (!isCurrent()) return;
        fileList.innerHTML = `
          <tr>
            <td colspan="5" class="explorer-empty">
              <div class="explorer-empty-note">
                <i data-lucide="alert-triangle"></i>
                Folder does not exist: <code>${escapeHtml(data.error ? data.error.replace(/^Folder does not exist: /, '') : currentLocalPath)}</code>
              </div>
              <button id="btn-create-local-dir" class="btn btn-primary btn-small">
                <i data-lucide="plus-circle"></i>
                Create folder
              </button>
            </td>
          </tr>
        `;
        lucide.createIcons();
        const btnCreate = document.getElementById('btn-create-local-dir');
        if (btnCreate) {
          btnCreate.addEventListener('click', async () => {
            btnCreate.setAttribute('disabled', 'true');
            btnCreate.innerHTML = `<i data-lucide="loader-2" class="spin"></i>Creating...`;
            lucide.createIcons();
            try {
              const createRes = await fetch('/api/explorer/local/create', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jobId: explorerJobId, path: currentLocalPath })
              });
              if (createRes.ok) {
                loadLocalExplorer();
              } else {
                const errData = await createRes.json();
                showToast('Failed to create folder: ' + errData.error, 'error');
              }
            } catch (e) {
              showToast('Failed to create folder: ' + e.message, 'error');
            }
          });
        }
        updateLocalBatchBar();
        return;
      }
      throw new Error((await res.json().catch(() => ({}))).error || await res.text());
    }
    const files = await res.json();
    if (!isCurrent()) return;
    lastLocalFiles = files;
    localSelectAllEl.disabled = false;
    updateExplorerMatches();
    renderLocalFileList(files);
  } catch (err) {
    if (!isCurrent()) return;
    fileList.innerHTML = `<tr><td colspan="5" class="empty-list state-cell error">Error: ${escapeHtml(err.message || err)}</td></tr>`;
  }
}

function renderLocalFileList(files) {
  if (!files) return;

  const fileList = document.getElementById('local-file-list');
  renderBreadcrumbs('local-breadcrumbs', currentLocalPath, (targetPath) => {
    currentLocalPath = targetPath;
    loadLocalExplorer();
  });
  updateLocalSortIndicators();

  let html = explorerParentRow(currentLocalPath);
  const visibleFiles = sortFiles(filterFiles(files, localFilterText), localSortColumn, localSortDir);
  if (visibleFiles.length === 0) {
    const emptyMsg = files.length > 0 ? 'No items match your filter' : 'Folder is empty';
    html += `<tr><td colspan="5" class="empty-list">${emptyMsg}</td></tr>`;
  }

  visibleFiles.forEach(f => {
    const icon = f.isDirectory ? 'folder' : 'file';
    const rowClass = f.isDirectory ? 'explorer-row-item directory' : 'explorer-row-item';
    const displaySize = f.isDirectory ? '--' : formatSize(f.size);
    const filePath = currentLocalPath === '/' ? `/${f.name}` : `${currentLocalPath}/${f.name}`;
    const isChecked = selectedLocalPaths.has(filePath);

    html += `
      <tr>
        <td class="explorer-checkbox-cell"><input type="checkbox" class="explorer-row-checkbox" data-name="${escapeHtml(f.name)}" data-isdir="${f.isDirectory}" ${isChecked ? 'checked' : ''}></td>
        <td>
          <span class="${rowClass}" data-name="${escapeHtml(f.name)}" data-isdir="${f.isDirectory}">
            <i data-lucide="${icon}"></i>
            <span>${escapeHtml(f.name)}</span>
            <span class="sr-only explorer-match-note" hidden>Same name and size in the other pane</span>
          </span>
        </td>
        <td>${displaySize}</td>
        <td>${escapeHtml(f.mtime)}</td>
        <td class="explorer-row-actions">
          <button class="btn-explorer-action btn-push-local" data-name="${escapeHtml(f.name)}" data-isdir="${f.isDirectory}" title="Push to the job's remote folder">
            <i data-lucide="upload"></i>
          </button>
          <button class="btn-explorer-action btn-rename-local" data-name="${escapeHtml(f.name)}" title="Rename">
            <i data-lucide="pencil"></i>
          </button>
          <button class="btn-explorer-action btn-delete-local" data-name="${escapeHtml(f.name)}" title="Delete File/Folder">
            <i data-lucide="trash-2"></i>
          </button>
        </td>
      </tr>
    `;
  });
  fileList.innerHTML = html;
  updateExplorerMatchRows(fileList);
  lucide.createIcons();
  updateLocalBatchBar();

  fileList.querySelector('.explorer-parent-row:not([aria-hidden])')?.addEventListener('click', () => {
    const parts = currentLocalPath.split('/').filter(Boolean);
    parts.pop();
    currentLocalPath = '/' + parts.join('/');
    loadLocalExplorer();
  });

  fileList.querySelectorAll('.explorer-row-item:not(.parent-directory)').forEach(item => {
    item.addEventListener('click', () => {
      const name = item.getAttribute('data-name');
      const isDir = item.getAttribute('data-isdir') === 'true';
      if (isDir) {
        currentLocalPath = currentLocalPath === '/' ? `/${name}` : `${currentLocalPath}/${name}`;
        loadLocalExplorer();
      }
    });
  });

  fileList.querySelectorAll('.explorer-row-checkbox').forEach(cb => {
    cb.addEventListener('change', (e) => {
      e.stopPropagation();
      const name = cb.getAttribute('data-name');
      const isDir = cb.getAttribute('data-isdir') === 'true';
      const filePath = currentLocalPath === '/' ? `/${name}` : `${currentLocalPath}/${name}`;
      if (cb.checked) {
        selectedLocalPaths.set(filePath, { name, isDirectory: isDir });
      } else {
        selectedLocalPaths.delete(filePath);
      }
      updateLocalBatchBar();
    });
  });

  fileList.querySelectorAll('.btn-push-local').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      const isDir = btn.getAttribute('data-isdir') === 'true';
      if (!await showAppConfirm(`Push "${name}" to the job's remote folder now? This transfers just this item, separate from a full sync.`)) {
        return;
      }
      let deleteTarget = false;
      if (isDir === 'true') {
        deleteTarget = await askTransferDelete('remote destination');
      }
      btn.disabled = true;
      btn.innerHTML = '<i data-lucide="loader-2" class="spin"></i>';
      lucide.createIcons();
      const filePath = currentLocalPath === '/' ? `/${name}` : `${currentLocalPath}/${name}`;
      try {
        const res = await explorerPushOne(filePath, deleteTarget);
        if (res === null) {
          showToast('Push cancelled.', 'info');
        } else if (res.ok) {
          const data = await res.json();
          showToast(data.dryRun
            ? `Dry run: would push "${name}" (no changes made).`
            : `Pushed "${name}" successfully.`, data.dryRun ? 'info' : 'success');
        } else {
          const err = await res.json().catch(() => ({}));
          showToast('Push failed: ' + (err.error || res.status), 'error');
        }
      } catch (err) {
        showToast('Push failed: ' + err.message, 'error');
      } finally {
        loadLocalExplorer();
      }
    });
  });

  fileList.querySelectorAll('.btn-rename-local').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      const newName = await showAppPrompt(`Enter new name for "${name}":`, name);
      if (!newName || !newName.trim() || newName.trim() === name) return;
      if (newName.includes('/')) {
        showToast('Rename failed: name cannot contain "/"', 'error');
        return;
      }
      const filePath = currentLocalPath === '/' ? `/${name}` : `${currentLocalPath}/${name}`;
      try {
        const res = await fetch('/api/explorer/local/rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId: explorerJobId, path: filePath, newName: newName.trim() })
        });
        if (res.ok) {
          const data = await res.json();
          showToast(data.dryRun
            ? `Dry run: would rename "${name}" to "${newName.trim()}" (no changes made).`
            : `Renamed "${name}" to "${newName.trim()}".`, data.dryRun ? 'info' : 'success');
          loadLocalExplorer();
        } else {
          const err = await res.json();
          showToast('Rename failed: ' + err.error, 'error');
        }
      } catch (err) {
        showToast('Rename failed: ' + err.message, 'error');
      }
    });
  });

  fileList.querySelectorAll('.btn-delete-local').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      const filePath = currentLocalPath === '/' ? `/${name}` : `${currentLocalPath}/${name}`;
      if (await showAppConfirm(`Are you sure you want to permanently delete local file/folder: "${name}"?`, { danger: true })) {
        try {
          const res = await fetch('/api/explorer/local/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId: explorerJobId, path: filePath })
          });
          if (res.ok) {
            const data = await res.json();
            if (data.dryRun) {
              showToast(`Dry run: would delete "${name}" (no changes made).`, 'info');
            }
            loadLocalExplorer();
          } else {
            const err = await res.json();
            showToast('Delete failed: ' + err.error, 'error');
          }
        } catch (err) {
          showToast('Delete failed: ' + err.message, 'error');
        }
      }
    });
  });
}

function updateRemoteBatchBar() {
  const bar = document.getElementById('remote-batch-bar');
  const countEl = document.getElementById('remote-batch-count');
  if (!bar || !countEl) return;
  const n = selectedRemotePaths.size;
  bar.style.display = n > 0 ? 'flex' : 'none';
  countEl.textContent = n > 0 ? `${n} selected` : '';
}

// lucide.createIcons() rebuilds every icon in the document, and this runs on
// every render, including each keystroke in the filter input. So the headers
// are only touched, and lucide only called, when the sort actually changed.
let lastRemoteSortIndicator = null;

function updateRemoteSortIndicators() {
  const indicator = `${remoteSortColumn}:${remoteSortDir}`;
  if (indicator === lastRemoteSortIndicator) return;
  lastRemoteSortIndicator = indicator;

  document.querySelectorAll('#remote-explorer-pane th.sortable').forEach(th => {
    const icon = th.querySelector('.sort-icon');
    if (!icon) return;
    const sorted = th.getAttribute('data-sort') === remoteSortColumn;
    th.setAttribute('aria-sort', sorted ? (remoteSortDir === 'asc' ? 'ascending' : 'descending') : 'none');
    icon.innerHTML = sorted ? `<i data-lucide="${remoteSortDir === 'asc' ? 'chevron-up' : 'chevron-down'}"></i>` : '';
  });
  lucide.createIcons();
}

async function loadRemoteExplorer() {
  const fileList = document.getElementById('remote-file-list');
  if (!fileList) return;

  const request = ++remoteListingRequest;
  const jobId = explorerJobId;
  const requestedPath = currentRemotePath;
  const isCurrent = () => request === remoteListingRequest && jobId === explorerJobId;
  lastRemoteFiles = null;
  selectedRemotePaths.clear();
  remoteSelectAllEl.checked = false;
  remoteSelectAllEl.disabled = true;
  updateRemoteBatchBar();
  fileList.innerHTML = '<tr><td colspan="5" class="empty-list state-cell"><i data-lucide="loader-2" class="spin"></i>Loading...</td></tr>';
  updateExplorerMatches();
  lucide.createIcons();

  try {
    const res = await fetch(`/api/explorer/remote?jobId=${encodeURIComponent(jobId)}&path=${encodeURIComponent(requestedPath)}`);
    if (!isCurrent()) return;
    if (!res.ok) {
      // A19: listing outside the job's remote folder needs the user's say-so.
      let data = null;
      try { data = await res.json(); } catch (e) { /* not ours */ }
      if (!isCurrent()) return;
      if (res.status === 403 && data && data.confirmRequired) {
        const ok = await showAppConfirm(`${data.error}`, { danger: true });
        if (!isCurrent()) return;
        if (ok) {
          const confirmed = await fetch(`/api/explorer/remote?jobId=${encodeURIComponent(jobId)}&path=${encodeURIComponent(requestedPath)}&confirm=true`);
          if (!isCurrent()) return;
          if (confirmed.ok) {
            const files = await confirmed.json();
            if (!isCurrent()) return;
            lastRemoteFiles = files;
            remoteSelectAllEl.disabled = false;
            updateExplorerMatches();
            renderRemoteFileList(files);
            return;
          }
        }
        fileList.innerHTML = `<tr><td colspan="5" class="empty-list state-cell">Listing outside the job's folders was not confirmed.</td></tr>`;
        return;
      }
      throw new Error((data && data.error) || 'Server error');
    }
    const files = await res.json();
    if (!isCurrent()) return;
    lastRemoteFiles = files;
    remoteSelectAllEl.disabled = false;
    updateExplorerMatches();
    renderRemoteFileList(files);
  } catch (err) {
    if (!isCurrent()) return;
    const errorMsg = err.message || String(err);
    const isNoSuchFile = errorMsg.includes('No such file') || errorMsg.includes('does not exist') || errorMsg.includes('Access failed');
    if (isNoSuchFile) {
      fileList.innerHTML = `
        <tr>
          <td colspan="5" class="explorer-empty">
            <div class="explorer-empty-note">
              <i data-lucide="alert-triangle"></i>
              Directory does not exist on remote server: <code>${escapeHtml(currentRemotePath)}</code>
            </div>
            <button id="btn-create-remote-dir" class="btn btn-primary btn-small">
              <i data-lucide="plus-circle"></i>
              Create directory
            </button>
          </td>
        </tr>
      `;
      lucide.createIcons();

      const btnCreate = document.getElementById('btn-create-remote-dir');
      if (btnCreate) {
        btnCreate.addEventListener('click', async () => {
          btnCreate.setAttribute('disabled', 'true');
          btnCreate.innerHTML = `<i data-lucide="loader-2" class="spin"></i>Creating...`;
          lucide.createIcons();

          try {
            const createRes = await fetch('/api/explorer/remote/create', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: currentRemotePath, jobId: explorerJobId })
            });
            if (createRes.ok) {
              const createData = await createRes.json();
              if (createData.dryRun) {
                showToast(`Dry run: would create "${currentRemotePath}" (no changes made).`, 'info');
              }
              loadRemoteExplorer();
            } else {
              const errData = await createRes.json();
              showToast('Failed to create directory: ' + errData.error, 'error');
            }
          } catch (e) {
            showToast('Failed to create directory: ' + e.message, 'error');
          }
        });
      }
    } else {
      fileList.innerHTML = `<tr><td colspan="5" class="empty-list state-cell error">Error: ${escapeHtml(errorMsg)}</td></tr>`;
    }
  }
}

function renderRemoteFileList(files) {
  if (!files) return;

  const fileList = document.getElementById('remote-file-list');
  renderBreadcrumbs('remote-breadcrumbs', currentRemotePath, (targetPath) => {
    currentRemotePath = targetPath;
    loadRemoteExplorer();
  });
  updateRemoteSortIndicators();

  let html = explorerParentRow(currentRemotePath);
  const visibleFiles = sortFiles(filterFiles(files, remoteFilterText), remoteSortColumn, remoteSortDir);
  if (visibleFiles.length === 0) {
    const emptyMsg = files.length > 0 ? 'No items match your filter' : 'Folder is empty';
    html += `<tr><td colspan="5" class="empty-list">${emptyMsg}</td></tr>`;
  }

  visibleFiles.forEach(f => {
    const icon = f.isDirectory ? 'folder' : 'file';
    const rowClass = f.isDirectory ? 'explorer-row-item directory' : 'explorer-row-item';
    const displaySize = f.isDirectory ? '--' : formatSize(f.size);
    const filePath = currentRemotePath === '/' ? `/${f.name}` : `${currentRemotePath}/${f.name}`;
    const isChecked = selectedRemotePaths.has(filePath);

    html += `
      <tr>
        <td class="explorer-checkbox-cell"><input type="checkbox" class="explorer-row-checkbox" data-name="${escapeHtml(f.name)}" data-isdir="${f.isDirectory}" ${isChecked ? 'checked' : ''}></td>
        <td>
          <span class="${rowClass}" data-name="${escapeHtml(f.name)}" data-isdir="${f.isDirectory}">
            <i data-lucide="${icon}"></i>
            <span>${escapeHtml(f.name)}</span>
            <span class="sr-only explorer-match-note" hidden>Same name and size in the other pane</span>
          </span>
        </td>
        <td>${displaySize}</td>
        <td>${escapeHtml(f.mtime)}</td>
        <td class="explorer-row-actions">
          <button class="btn-explorer-action btn-pull-remote" data-name="${escapeHtml(f.name)}" data-isdir="${f.isDirectory}" title="Pull to the job's local folder">
            <i data-lucide="download"></i>
          </button>
          <button class="btn-explorer-action btn-rename-remote" data-name="${escapeHtml(f.name)}" title="Rename">
            <i data-lucide="pencil"></i>
          </button>
          <button class="btn-explorer-action btn-delete-remote" data-name="${escapeHtml(f.name)}" title="Delete File/Folder">
            <i data-lucide="trash-2"></i>
          </button>
        </td>
      </tr>
    `;
  });
  fileList.innerHTML = html;
  updateExplorerMatchRows(fileList);
  lucide.createIcons();
  updateRemoteBatchBar();

  fileList.querySelector('.explorer-parent-row:not([aria-hidden])')?.addEventListener('click', () => {
    const parts = currentRemotePath.split('/').filter(Boolean);
    parts.pop();
    currentRemotePath = '/' + parts.join('/');
    loadRemoteExplorer();
  });

  fileList.querySelectorAll('.explorer-row-item:not(.parent-directory)').forEach(item => {
    item.addEventListener('click', () => {
      const name = item.getAttribute('data-name');
      const isDir = item.getAttribute('data-isdir') === 'true';
      if (isDir) {
        currentRemotePath = currentRemotePath === '/' ? `/${name}` : `${currentRemotePath}/${name}`;
        loadRemoteExplorer();
      }
    });
  });

  fileList.querySelectorAll('.explorer-row-checkbox').forEach(cb => {
    cb.addEventListener('change', (e) => {
      e.stopPropagation();
      const name = cb.getAttribute('data-name');
      const isDir = cb.getAttribute('data-isdir') === 'true';
      const filePath = currentRemotePath === '/' ? `/${name}` : `${currentRemotePath}/${name}`;
      if (cb.checked) {
        selectedRemotePaths.set(filePath, { name, isDirectory: isDir });
      } else {
        selectedRemotePaths.delete(filePath);
      }
      updateRemoteBatchBar();
    });
  });

  fileList.querySelectorAll('.btn-pull-remote').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      const isDir = btn.getAttribute('data-isdir') === 'true';
      if (!await showAppConfirm(`Pull "${name}" to the job's local folder now? This transfers just this item, separate from a full sync.`)) {
        return;
      }
      let deleteTarget = false;
      if (isDir === 'true') {
        deleteTarget = await askTransferDelete('local destination');
      }
      btn.disabled = true;
      btn.innerHTML = '<i data-lucide="loader-2" class="spin"></i>';
      lucide.createIcons();
      const filePath = currentRemotePath === '/' ? `/${name}` : `${currentRemotePath}/${name}`;
      try {
        const res = await explorerPullOne(filePath, isDir === 'true', deleteTarget);
        if (res === null) {
          showToast('Pull cancelled.', 'info');
        } else if (res.ok) {
          const data = await res.json();
          showToast(data.dryRun
            ? `Dry run: would pull "${name}" (no changes made).`
            : `Pulled "${name}" successfully.`, data.dryRun ? 'info' : 'success');
        } else {
          const err = await res.json().catch(() => ({}));
          showToast('Pull failed: ' + (err.error || res.status), 'error');
        }
      } catch (err) {
        showToast('Pull failed: ' + err.message, 'error');
      } finally {
        loadRemoteExplorer();
      }
    });
  });

  fileList.querySelectorAll('.btn-rename-remote').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      const newName = await showAppPrompt(`Enter new name for "${name}":`, name);
      if (!newName || !newName.trim() || newName.trim() === name) return;
      if (newName.includes('/')) {
        showToast('Rename failed: name cannot contain "/"', 'error');
        return;
      }
      const filePath = currentRemotePath === '/' ? `/${name}` : `${currentRemotePath}/${name}`;
      try {
        const first = await fetch('/api/explorer/remote/rename', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId: explorerJobId, path: filePath, newName: newName.trim() })
        });
        const retry = await confirmIfRequired(first, 'Rename outside the job\'s remote folder?');
        if (retry === null) return;
        const res = retry === 'retry'
          ? await fetch('/api/explorer/remote/rename', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ jobId: explorerJobId, path: filePath, newName: newName.trim(), confirm: true })
            })
          : first;
        if (res.ok) {
          const data = await res.json();
          showToast(data.dryRun
            ? `Dry run: would rename "${name}" to "${newName.trim()}" (no changes made).`
            : `Renamed "${name}" to "${newName.trim()}".`, data.dryRun ? 'info' : 'success');
          loadRemoteExplorer();
        } else {
          const err = await res.json();
          showToast('Rename failed: ' + err.error, 'error');
        }
      } catch (err) {
        showToast('Rename failed: ' + err.message, 'error');
      }
    });
  });

  fileList.querySelectorAll('.btn-delete-remote').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const name = btn.getAttribute('data-name');
      const filePath = currentRemotePath === '/' ? `/${name}` : `${currentRemotePath}/${name}`;
      if (await showAppConfirm(`Are you sure you want to permanently delete remote file/folder: "${name}"?`, { danger: true })) {
        try {
          const first = await fetch('/api/explorer/remote/delete', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ jobId: explorerJobId, path: filePath })
          });
          const retry = await confirmIfRequired(first, 'Delete outside the job\'s remote folder?');
          if (retry === null) return;
          const res = retry === 'retry'
            ? await fetch('/api/explorer/remote/delete', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ jobId: explorerJobId, path: filePath, confirm: true })
              })
            : first;
          if (res.ok) {
            const data = await res.json();
            if (data.dryRun) {
              showToast(`Dry run: would delete "${name}" (no changes made).`, 'info');
            }
            loadRemoteExplorer();
          } else {
            const err = await res.json();
            showToast('Delete failed: ' + err.error, 'error');
          }
        } catch (err) {
          showToast('Delete failed: ' + err.message, 'error');
        }
      }
    });
  });
}

// Initialize Web Authentication and MFA settings UI handlers
function initSecuritySettings() {
  const authEnabled = document.getElementById('authEnabled');
  const authCredentialsFields = document.getElementById('auth-credentials-fields');
  const mfaEnabled = document.getElementById('mfaEnabled');
  const mfaSetupPanel = document.getElementById('mfa-setup-panel');
  const mfaSecretDisplay = document.getElementById('mfa-secret-display');
  const mfaVerifyCode = document.getElementById('mfa-verify-code');
  const btnVerifyMfaCode = document.getElementById('btn-verify-mfa-code');
  const btnCopyMfaSecret = document.getElementById('btn-copy-mfa-secret');
  const mfaSetupStatus = document.getElementById('mfa-setup-status');
  const btnLogout = document.getElementById('btn-logout');

  // Toggle credentials fields view
  authEnabled.addEventListener('change', () => {
    authCredentialsFields.style.display = authEnabled.checked ? 'block' : 'none';
  });

  // Toggle MFA Setup View
  mfaEnabled.addEventListener('change', async () => {
    if (mfaEnabled.checked) {
      if (currentConfig && currentConfig.mfaEnabled && !tempMfaSecret) {
        // MFA is already enabled, show current status
        mfaSetupPanel.style.display = 'flex';
        document.getElementById('mfa-qrcode-container').innerHTML = '<div class="qr-status"><i data-lucide="check-circle"></i>MFA active</div>';
        lucide.createIcons();
        mfaSecretDisplay.value = '••••••••••••••••';
        mfaSetupStatus.textContent = 'Two-factor authentication is active';
        mfaSetupStatus.style.color = 'var(--success)';

        // Add a button to reconfigure MFA
        const reconfigBtn = document.createElement('button');
        reconfigBtn.type = 'button';
        reconfigBtn.className = 'btn btn-secondary btn-xs';
        reconfigBtn.style.marginTop = '0.5rem';
        reconfigBtn.textContent = 'Reconfigure';
        reconfigBtn.onclick = () => generateMFASetup();
        document.getElementById('mfa-qrcode-container').appendChild(reconfigBtn);
      } else {
        await generateMFASetup();
      }
    } else {
      mfaSetupPanel.style.display = 'none';
      tempMfaSecret = '';
    }
  });

  async function generateMFASetup() {
    try {
      mfaSetupPanel.style.display = 'flex';
      mfaSetupStatus.textContent = 'Generating secret key...';
      mfaSetupStatus.style.color = 'var(--text-muted)';

      const res = await fetch('/api/auth/mfa-setup', { method: 'POST' });
      if (!res.ok) throw new Error('Failed to generate setup details');
      const data = await res.json();

      tempMfaSecret = data.secret;
      mfaSecretDisplay.value = data.secret;

      // Render QR Code
      const qrContainer = document.getElementById('mfa-qrcode-container');
      // qrcode-generator (MIT) renders an SVG locally; the URI never leaves the page.
      const qr = qrcode(0, 'M');
      qr.addData(data.qrUri);
      qr.make();
      qrContainer.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 8, scalable: true });
      const qrSvg = qrContainer.querySelector('svg');
      if (qrSvg) {
        qrSvg.style.width = '100%';
        qrSvg.style.height = '100%';
      }
      mfaSetupStatus.textContent = 'Awaiting verification code...';
      btnVerifyMfaCode.disabled = false;
    } catch (err) {
      console.error(err);
      mfaSetupStatus.textContent = 'Error: ' + err.message;
      mfaSetupStatus.style.color = 'var(--danger)';
    }
  }

  // Copy MFA key to clipboard
  btnCopyMfaSecret.addEventListener('click', () => {
    if (mfaSecretDisplay.value && mfaSecretDisplay.value !== '••••••••••••••••') {
      const originalText = btnCopyMfaSecret.textContent;
      copyTextToClipboard(mfaSecretDisplay.value)
        .then(() => {
          btnCopyMfaSecret.textContent = 'Copied';
          setTimeout(() => btnCopyMfaSecret.textContent = originalText, 2000);
        })
        .catch(() => {
          showToast('Failed to copy — please select and copy the code manually.', 'error');
        });
    }
  });

  // Verify code to link MFA
  btnVerifyMfaCode.addEventListener('click', async () => {
    const code = mfaVerifyCode.value.trim();
    if (!code || !tempMfaSecret) {
      showToast('Verification code or secret is missing.', 'warning');
      return;
    }

    try {
      mfaSetupStatus.textContent = 'Verifying...';
      mfaSetupStatus.style.color = 'var(--text-muted)';

      const res = await fetch('/api/auth/mfa-verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: tempMfaSecret, code })
      });

      if (res.ok) {
        mfaSetupStatus.textContent = 'Verification successful. Click Save to apply';
        mfaSetupStatus.style.color = 'var(--success)';
        btnVerifyMfaCode.disabled = true;
      } else {
        const err = await res.json();
        mfaSetupStatus.textContent = err.error || 'Verification failed';
        mfaSetupStatus.style.color = 'var(--danger)';
      }
    } catch (err) {
      mfaSetupStatus.textContent = 'Connection error: ' + err.message;
      mfaSetupStatus.style.color = 'var(--danger)';
    }
  });

  // Header Logout Button Action
  btnLogout.addEventListener('click', async () => {
    if (await showAppConfirm('Are you sure you want to sign out?')) {
      try {
        const res = await fetch('/api/auth/logout', { method: 'POST' });
        if (res.ok) {
          window.location.href = '/login.html';
        }
      } catch (err) {
        console.error('Logout failed:', err);
      }
    }
  });
}

// Initialize the connection manager UI events
function initConnectionManager() {
  const settingsSelector = document.getElementById('settings-connection-selector');
  const btnAdd = document.getElementById('btn-add-connection');
  const btnRename = document.getElementById('btn-rename-connection');
  const btnDelete = document.getElementById('btn-delete-connection');

  if (settingsSelector) {
    settingsSelector.addEventListener('change', () => {
      const newSelectedId = settingsSelector.value;
      if (!newSelectedId) return;

      // Save form edits into the current connection before switching
      saveSelectedConnectionFromForm();

      selectedConnectionId = newSelectedId;
      loadConnectionIntoForm(selectedConnectionId);
    });
  }

  if (btnAdd) {
    btnAdd.addEventListener('click', async () => {
      const name = await showAppPrompt('Enter a name for the new connection:');
      if (!name || !name.trim()) return;

      const id = 'c_' + Math.random().toString(36).slice(2, 10);
      // Save current edits first
      saveSelectedConnectionFromForm();

      currentConfig.connections.push({
        id,
        name: name.trim(),
        protocol: 'sftp',
        ftpsVerifyCertificate: true,
        host: '',
        port: '22',
        login: '',
        pass: ''
      });
      selectedConnectionId = id;

      renderConnectionSelector();
      loadConnectionIntoForm(selectedConnectionId);
      showToast('Connection added. Fill in its settings and Save.', 'info');
    });
  }

  if (btnRename) {
    btnRename.addEventListener('click', async () => {
      const current = connectionById(selectedConnectionId);
      if (!current) return;

      const newName = await showAppPrompt('Enter new name for connection:', current.name || current.id);
      if (!newName || !newName.trim()) return;

      current.name = newName.trim();
      renderConnectionSelector();
      renderJobs();
    });
  }

  if (btnDelete) {
    btnDelete.addEventListener('click', async () => {
      const current = connectionById(selectedConnectionId);
      if (!current) return;
      const jobCount = (currentConfig.jobs || []).filter(j => j.connectionId === current.id).length;
      const what = jobCount > 0
        ? `Are you sure you want to delete connection "${current.name || current.id}" and its ${jobCount} job(s)? Their schedules and watchers go with them.`
        : `Are you sure you want to delete connection "${current.name || current.id}"?`;
      if (!await showAppConfirm(what, { danger: true })) {
        return;
      }

      currentConfig.connections = currentConfig.connections.filter(c => c.id !== selectedConnectionId);
      currentConfig.jobs = (currentConfig.jobs || []).filter(j => j.connectionId !== selectedConnectionId);
      selectedConnectionId = (currentConfig.connections[0] || {}).id || '';

      renderConnectionSelector();
      loadConnectionIntoForm(selectedConnectionId);
      renderJobs();
      renderExplorerJobSelect();
      showToast('Connection deleted. Save settings to persist the change.', 'info');
    });
  }
}

// Check first boot auto-launch
function checkFirstBootHelp() {
  const helpShown = localStorage.getItem('lftp_help_shown');
  if (helpShown !== 'true') {
    toggleHelpModal(true);
  }
}

// Page load initialization
document.addEventListener('DOMContentLoaded', () => {
  lucide.createIcons();
  initChart();
  connectWS();
  initSecuritySettings();
  initConnectionManager();
  fetchConfig();
  fetchLogs();
  fetchSSHStatus();
  checkFirstBootHelp();
});

// Register Service Worker for PWA/installability
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js')
      .then((reg) => console.log('[ServiceWorker] Registered successfully:', reg))
      .catch((err) => console.error('[ServiceWorker] Registration failed:', err));
  });
}
