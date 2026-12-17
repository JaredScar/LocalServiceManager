'use strict';

// Service Dashboard: status, logs and start/stop/restart for Windows services.
// No dependencies. Runs on Node 18+.

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { readTailLines, writeJsonAtomicSync } = require('./lib/util');
const { createHistory } = require('./lib/history');
const { createSites } = require('./lib/sites');
const { buildPorts, buildAttacks, loadCollected, collectorProblem } = require('./lib/security');
const { createNotify, certBand } = require('./lib/notify');
const { createPatches, normalizePatchConfig } = require('./lib/patches');
const { createUpdates, normalizeRepo } = require('./lib/updates');
const {
  normalizeConfigDocument,
  reachableError,
  dashboardUrl,
  readConfigDocument,
  writeConfigDocument,
  readStatus,
  patchProducts,
} = require('./lib/config-doc');
const {
  normalizeNssmAction,
  assertNotSelf,
  writeJsonFile,
  sampleNssmServices,
  applyPreview,
} = require('./lib/nssm-doc');

const CONFIG_PATH = process.env.SVCDASH_CONFIG || path.join(__dirname, 'config.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const AUDIT_LOG = process.env.SVCDASH_AUDIT || path.join(__dirname, 'logs', 'audit.log');
// state: written by the dashboard. collected: written only by the SYSTEM collector task.
const STATE_DIR = process.env.SVCDASH_STATE || path.join(__dirname, 'state');
const CONFIG_PENDING = path.join(STATE_DIR, 'config-pending.json');
const CONFIG_STATUS = path.join(STATE_DIR, 'config-status.json');
const NSSM_PENDING = path.join(STATE_DIR, 'nssm-pending.json');
const NSSM_STATUS = path.join(STATE_DIR, 'nssm-status.json');
const COLLECTED_FILE = process.env.SVCDASH_COLLECTED || path.join(__dirname, 'collected', 'security.json');
const NSSM_FILE = path.join(path.dirname(COLLECTED_FILE), 'nssm.json');
const IS_WINDOWS = process.platform === 'win32';
const MOCK = process.env.SVCDASH_MOCK === '1' || !IS_WINDOWS;
// The installed service can read config.json and cannot write it. A SYSTEM task applies saves.
const SERVICE_MODE = IS_WINDOWS && !MOCK && process.env.SVCDASH_SERVICE === '1';

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

const MAX_TAIL_BYTES = 1024 * 1024; // read at most the last 1 MB of a log
const MAX_LINES = 2000;
const MAX_FILES_PER_DIR = 15;
const STATUS_CACHE_MS = 3000;
const ACTION_TIMEOUT_MS = 120000;
const LOG_EXTENSIONS = new Set(['.log', '.err', '.txt', '.out']);
const LOG_ID_RE = /^[a-z0-9]{1,12}$/;
const ACTIONS = new Set(['start', 'stop', 'restart']);
const NAME_RE = /^[A-Za-z0-9_.-]+$/;

// ---------- config ----------

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!Array.isArray(raw.services) || raw.services.length === 0) {
    throw new Error('config.json needs a non-empty "services" array');
  }
  const self = String(raw.self || 'svcdash').toLowerCase();
  for (const s of raw.services) {
    // Names go into PowerShell scripts, so only allow safe characters.
    if (typeof s.name !== 'string' || !NAME_RE.test(s.name)) {
      throw new Error(`Invalid service name in config: ${JSON.stringify(s.name)}`);
    }
    s.label = s.label || s.name;
    s.logs = Array.isArray(s.logs) ? s.logs : [];
    s.isSelf = s.name.toLowerCase() === self;
    s.controllable = raw.allowControl !== false && s.control !== false && !s.isSelf;
    s.confirmNote = typeof s.confirmNote === 'string' ? s.confirmNote : null;
  }
  const sites = (Array.isArray(raw.sites) ? raw.sites : []).filter((s) => {
    try {
      const u = new URL(s.url);
      return s.name && (u.protocol === 'https:' || u.protocol === 'http:');
    } catch {
      throw new Error(`Invalid site URL in config: ${JSON.stringify(s.url)}`);
    }
  });
  const attack = raw.attackSources || {};
  const notify = raw.notify && typeof raw.notify === 'object' ? raw.notify : {};
  const notifyUrl = String(notify.url || '').trim();
  if (notifyUrl) {
    let notifyTarget;
    try {
      notifyTarget = new URL(notifyUrl);
    } catch {
      throw new Error('notify.url is not a valid URL');
    }
    if (notifyTarget.protocol !== 'https:' && notifyTarget.protocol !== 'http:') {
      throw new Error('notify.url must start with https:// or http://');
    }
  }

  return {
    host: raw.host || '127.0.0.1',
    port: Number(raw.port) || 3090,
    allowedHosts: (raw.allowedHosts || []).map((h) => String(h).toLowerCase()),
    services: raw.services,
    trustedIps: new Set((raw.trustedIps || []).map(String)),
    expectedPublicPorts: new Set((raw.expectedPublicPorts || []).map((p) => String(p).toLowerCase())),
    sites,
    mariadbLog: attack.mariadbLog || null,
    caddyLogs: attack.caddyLogs || null,
    notify: { url: notifyUrl, token: String(notify.token || '').trim() },
    self: String(raw.self || 'svcdash'),
    allowControl: raw.allowControl !== false,
    patches: normalizePatchConfig(raw.patches),
    updates: {
      enabled: !raw.updates || raw.updates.enabled !== false,
      repo: normalizeRepo(raw.updates && raw.updates.repo),
    },
  };
}

const config = loadConfig();
const serviceByName = new Map(config.services.map((s) => [s.name.toLowerCase(), s]));

// ---------- PowerShell helper ----------

function runPowerShell(script, timeout) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || err.message).trim()));
        const text = stdout.trim();
        try {
          resolve(text ? JSON.parse(text) : null);
        } catch (e) {
          reject(new Error(`Could not parse PowerShell output: ${e.message}`));
        }
      }
    );
  });
}

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

// ---------- status ----------

function buildStatusScript(names) {
  return `
$ErrorActionPreference = 'SilentlyContinue'
$names = @(${names.map(psQuote).join(',')})
$all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,WorkingSetSize,CreationDate,KernelModeTime,UserModeTime)
$svcs = @(Get-CimInstance Win32_Service | Where-Object { $names -contains $_.Name })
$out = foreach ($s in $svcs) {
  $procId = [int]$s.ProcessId
  $main = $null
  $children = @()
  if ($procId -gt 0) {
    $main = $all | Where-Object { $_.ProcessId -eq $procId } | Select-Object -First 1
    $children = @($all | Where-Object { $_.ParentProcessId -eq $procId -and $_.Name -ne 'conhost.exe' })
  }
  $mem = 0; $cpu = 0; $pids = @()
  foreach ($p in (@($main) + $children)) {
    if ($p) {
      $mem += [double]$p.WorkingSetSize
      $cpu += [double]$p.KernelModeTime + [double]$p.UserModeTime
      $pids += [int]$p.ProcessId
    }
  }
  $deps = @((Get-Service -Name $s.Name).DependentServices | ForEach-Object { [pscustomobject]@{ name = $_.Name; status = [string]$_.Status } })
  [pscustomobject]@{
    name        = $s.Name
    state       = $s.State
    startMode   = $s.StartMode
    account     = $s.StartName
    pid         = $procId
    pids        = $pids
    process     = if ($children.Count -gt 0) { $children[0].Name } elseif ($main) { $main.Name } else { $null }
    memoryMB    = if ($mem -gt 0) { [math]::Round($mem / 1MB, 1) } else { $null }
    cpuTime     = if ($pids.Count -gt 0) { $cpu } else { $null }
    startedAt   = if ($main -and $main.CreationDate) { $main.CreationDate.ToUniversalTime().ToString('o') } else { $null }
    dependents  = $deps
  }
}
$os = Get-CimInstance Win32_OperatingSystem
$cs = Get-CimInstance Win32_ComputerSystem
$load = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter "DriveType=3" | ForEach-Object {
  [pscustomobject]@{ drive = $_.DeviceID; sizeGB = [math]::Round($_.Size / 1GB, 1); freeGB = [math]::Round($_.FreeSpace / 1GB, 1) }
})
ConvertTo-Json -Compress -Depth 5 -InputObject ([pscustomobject]@{
  services = @($out)
  system = [pscustomobject]@{
    hostname    = $env:COMPUTERNAME
    cpuPercent  = $load
    logicalCpus = [int]$cs.NumberOfLogicalProcessors
    memTotalMB  = [math]::Round($os.TotalVisibleMemorySize / 1KB)
    memFreeMB   = [math]::Round($os.FreePhysicalMemory / 1KB)
    bootTime    = $os.LastBootUpTime.ToUniversalTime().ToString('o')
    disks       = $disks
  }
})
`;
}

// ----- mock data (for testing off Windows) -----

const mock = (() => {
  const now = Date.now();
  const state = new Map();
  const infra = new Set(['caddy', 'mariadb', 'svcdash']);
  const demoStopped = config.services.find((s) => !infra.has(s.name.toLowerCase()));
  config.services.forEach((s, i) => {
    state.set(s.name.toLowerCase(), {
      name: s.name,
      state: demoStopped && s.name === demoStopped.name ? 'Stopped' : 'Running',
      startMode: 'Auto',
      account: `NT SERVICE\\${s.name}`,
      pid: 4100 + i * 37,
      process: i % 2 ? 'node.exe' : `${s.name}.exe`,
      memoryMB: Math.round((40 + i * 23.4) * 10) / 10,
      startedAt: new Date(now - (i + 1) * 3.7 * 3600e3).toISOString(),
      cpuBase: 0.4 + i * 1.7,
    });
  });
  const dependentsOf = (name) =>
    name.toLowerCase() === 'mariadb'
      ? [...state.values()].filter((r) => !infra.has(r.name.toLowerCase())).map((r) => r.name)
      : [];
  return {
    status() {
      const t = Date.now() / 1000;
      const services = [...state.values()].map((r) => {
        const running = r.state === 'Running';
        return {
          ...r,
          pid: running ? r.pid : 0,
          pids: running ? [r.pid] : [],
          memoryMB: running ? r.memoryMB : null,
          startedAt: running ? r.startedAt : null,
          cpuTime: null,
          mockCpu: running ? Math.max(0, r.cpuBase + Math.sin(t / 7 + r.pid) * 1.5) : null,
          dependents: dependentsOf(r.name).map((n) => ({ name: n, status: state.get(n.toLowerCase()).state })),
        };
      });
      return {
        services,
        system: {
          hostname: 'MOCK-SERVER',
          cpuPercent: Math.round(18 + Math.sin(t / 9) * 10),
          logicalCpus: 32,
          memTotalMB: 262144,
          memFreeMB: 171000,
          bootTime: new Date(now - 26.5 * 3600e3).toISOString(),
          disks: [{ drive: 'C:', sizeGB: 1862.9, freeGB: 1210.4 }],
        },
      };
    },
    async control(name, action, force) {
      const key = name.toLowerCase();
      const r = state.get(key);
      const running = dependentsOf(name).filter((d) => state.get(d.toLowerCase()).state === 'Running');
      if (action !== 'start' && running.length && !force) return { ok: false, needsForce: true, dependents: running };
      await new Promise((res) => setTimeout(res, 1200));
      const setState = (k, st) => {
        const s = state.get(k);
        s.state = st;
        if (st === 'Running') s.startedAt = new Date().toISOString();
      };
      if (action === 'start') setState(key, 'Running');
      if (action === 'stop') {
        running.forEach((d) => setState(d.toLowerCase(), 'Stopped'));
        setState(key, 'Stopped');
      }
      if (action === 'restart') {
        setState(key, 'Running');
        running.forEach((d) => setState(d.toLowerCase(), 'Running'));
      }
      return { ok: true, state: r.state, dependents: running };
    },
  };
})();

function mockLogLines(service, fileName) {
  const now = Date.now();
  const name = String(fileName || '').toLowerCase();
  const access = name.includes('access') || service.name.toLowerCase() === 'caddy';
  const lines = [];
  const paths = ['/', '/api/health', '/.env', '/api/health', '/', '/.env', '/wp-login.php', '/'];
  const codes = [200, 200, 403, 200, 500, 404, 404, 200];
  const ips = ['203.0.113.10', '203.0.113.10', '198.51.100.44', '203.0.113.10', '203.0.113.10', '192.0.2.21', '192.0.2.10', '203.0.113.10'];
  for (let i = 18; i >= 1; i--) {
    const t = new Date(now - i * 45000).toISOString();
    if (access) {
      const n = i % paths.length;
      lines.push(JSON.stringify({
        ts: t,
        status: codes[n],
        duration: 0.008 + (i % 5) * 0.006,
        request: { method: 'GET', host: 'example.com', uri: paths[n], client_ip: ips[n] },
      }));
    } else if (service.name.toLowerCase() === 'mariadb') {
      lines.push(`${t.slice(0, 19).replace('T', ' ')} ${100 + i} [Warning] Access denied for user 'admin'@'192.0.2.21' (using password: YES)`);
    } else {
      lines.push(`${t} info ${service.label} heartbeat ${i}`);
    }
  }
  return lines;
}

// ----- live status with caching + CPU deltas -----

let statusCache = { at: 0, data: null, pending: null };
const cpuPrev = new Map(); // service -> { t, cpu, key }

function withCpuPercent(rows, logicalCpus) {
  const now = Date.now();
  for (const r of rows) {
    if (r.mockCpu !== undefined) {
      r.cpuPercent = r.mockCpu === null ? null : Math.round(r.mockCpu * 10) / 10;
      delete r.mockCpu;
      continue;
    }
    const key = (r.pids || []).join(',');
    const prev = cpuPrev.get(r.name);
    let pct = null;
    if (prev && prev.key === key && r.cpuTime !== null && now > prev.t) {
      const cpuMs = (r.cpuTime - prev.cpu) / 1e4; // 100ns units -> ms
      pct = Math.max(0, Math.min(100, (cpuMs / ((now - prev.t) * Math.max(1, logicalCpus))) * 100));
    }
    if (r.cpuTime !== null) cpuPrev.set(r.name, { t: now, cpu: r.cpuTime, key });
    else cpuPrev.delete(r.name);
    r.cpuPercent = pct === null ? null : Math.round(pct * 10) / 10;
  }
  return rows;
}

// One status read at a time, shared by page polls and the history sampler.

async function getStatus(fresh) {
  const now = Date.now();
  if (!fresh && statusCache.data && now - statusCache.at < STATUS_CACHE_MS) return statusCache.data;
  if (statusCache.pending) return statusCache.pending;

  const names = config.services.map((s) => s.name);
  statusCache.pending = (MOCK ? Promise.resolve(mock.status()) : runPowerShell(buildStatusScript(names), 30000))
    .then((data) => {
      const system = data.system || null;
      const rows = withCpuPercent(Array.isArray(data.services) ? data.services : [], system ? system.logicalCpus : 1);
      const result = { byName: new Map(rows.map((r) => [String(r.name).toLowerCase(), r])), system };
      statusCache.data = result;
      statusCache.at = Date.now();
      return result;
    })
    .finally(() => {
      statusCache.pending = null;
    });
  return statusCache.pending;
}

// ---------- service control ----------

function buildControlScript(name, action, force) {
  return `
$ErrorActionPreference = 'Stop'
$name = ${psQuote(name)}
$action = ${psQuote(action)}
$force = ${force ? '$true' : '$false'}
try {
  $svc = Get-Service -Name $name
  $running = @($svc.DependentServices | Where-Object { $_.Status -eq 'Running' } | ForEach-Object { $_.Name })
  if ($action -ne 'start' -and $running.Count -gt 0 -and -not $force) {
    ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $false; needsForce = $true; dependents = $running })
    exit 0
  }
  switch ($action) {
    'start'   { Start-Service -Name $name }
    'stop'    { Stop-Service -Name $name -Force }
    'restart' {
      Stop-Service -Name $name -Force
      Start-Service -Name $name
      foreach ($d in $running) { Start-Service -Name $d }
    }
  }
  $svc.Refresh()
  ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $true; state = [string]$svc.Status; dependents = $running })
} catch {
  ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $false; error = $_.Exception.Message })
}
`;
}

const busy = new Map(); // service (lowercase) -> action

function friendlyControlError(msg) {
  if (/cannot open|access is denied|permission/i.test(msg)) {
    return `${msg} (Permission denied. Re-run install.ps1 so the dashboard gets control rights for this service.)`;
  }
  return msg;
}

async function audit(entry) {
  try {
    await fsp.mkdir(path.dirname(AUDIT_LOG), { recursive: true });
    await fsp.appendFile(AUDIT_LOG, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch (e) {
    console.error(new Date().toISOString(), 'Could not write audit log:', e.message);
  }
}

function clientInfo(req) {
  // Only Caddy (on localhost) can reach us, so its forwarding headers are trustworthy.
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return {
    ip: fwd || req.socket.remoteAddress,
    user: req.headers['x-auth-user'] ? String(req.headers['x-auth-user']).slice(0, 64) : null,
  };
}

function readJsonBody(req, limit = 2048) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Blocks cross-site requests: a page on another site can't add a custom header
// or a JSON content type without a CORS preflight, which this server never approves.
function isSameOriginRequest(req) {
  if (req.headers['x-svcdash'] !== '1') return false;
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host.toLowerCase() !== String(req.headers.host || '').toLowerCase()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function handleControl(req, res, name, action) {
  if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Request rejected (cross-site check failed).' });

  const svc = serviceByName.get(name.toLowerCase());
  if (!svc) return sendJson(res, 404, { error: 'Unknown service' });
  if (!ACTIONS.has(action)) return sendJson(res, 400, { error: 'Unknown action' });
  if (!svc.controllable) {
    const why = svc.isSelf ? 'The dashboard cannot restart itself; use Windows.' : 'Control is disabled for this service in config.json.';
    return sendJson(res, 403, { error: why });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
  const force = body.force === true;

  const key = svc.name.toLowerCase();
  if (busy.has(key)) return sendJson(res, 409, { error: `Already running "${busy.get(key)}" on this service.` });

  const who = clientInfo(req);
  busy.set(key, action);
  let result;
  try {
    result = MOCK
      ? await mock.control(svc.name, action, force)
      : await runPowerShell(buildControlScript(svc.name, action, force), ACTION_TIMEOUT_MS);
    if (!result) result = { ok: false, error: 'No output from PowerShell' };
  } catch (e) {
    result = { ok: false, error: e.message };
  } finally {
    busy.delete(key);
    statusCache.at = 0; // force a fresh status read
  }

  if (result.needsForce) {
    return sendJson(res, 409, { needsForce: true, dependents: result.dependents || [] });
  }

  await audit({
    action,
    service: svc.name,
    force,
    ok: Boolean(result.ok),
    state: result.state || null,
    dependents: result.dependents || [],
    error: result.error || null,
    ...who,
  });

  if (!result.ok) return sendJson(res, 500, { error: friendlyControlError(result.error || 'Action failed') });
  return sendJson(res, 200, { ok: true, state: result.state, dependents: result.dependents || [] });
}

// ---------- history, sites, security ----------

const history = createHistory({
  file: path.join(STATE_DIR, 'history.json'),
  getStatus,
  serviceNames: config.services.map((s) => s.name),
  log,
});

const sites = createSites({ sites: config.sites, file: path.join(STATE_DIR, 'sites.json'), log });

let maintenanceCache = { at: 0, value: undefined };

async function readCollected() {
  if (MOCK && !fs.existsSync(COLLECTED_FILE)) return { data: require('./lib/mock-collected').mockCollected(), error: null };
  return loadCollected(COLLECTED_FILE);
}

async function getMaintenance() {
  if (maintenanceCache.value !== undefined && Date.now() - maintenanceCache.at < 60e3) return maintenanceCache.value;
  let value = null;
  try {
    const r = await readCollected();
    value = r.data && r.data.maintenance ? r.data.maintenance : null;
  } catch {
    value = null;
  }
  maintenanceCache = { at: Date.now(), value };
  return value;
}

function alertSnapshot(status, siteList, security, patchState) {
  const services = {};
  for (const svc of config.services) {
    const row = status.byName.get(svc.name.toLowerCase());
    services[svc.name] = { label: svc.label, state: row ? row.state : 'Not installed' };
  }
  const sitesState = {};
  for (const site of siteList) {
    const up = site.last ? Boolean(site.last.up) : null;
    let detail = null;
    if (site.last && !site.last.up) detail = site.last.error || (site.last.code ? `HTTP ${site.last.code}` : null);
    sitesState[site.name] = { up, band: certBand(site), detail };
  }
  const ports = security && security.ports
    ? security.ports.rows.filter((r) => r.status === 'open-unexpected').map((r) => `${r.port}/${String(r.proto).toLowerCase()}`).sort()
    : [];
  const stale = Boolean(security && security.collectorError && security.collectorAt);
  const snapshot = {
    services,
    sites: sitesState,
    ports,
    collectorStale: !security || !security.collectorAt || stale,
    collectorDetail: security && security.collectorError ? security.collectorError : null,
  };
  if (patchState && Array.isArray(patchState.products)) {
    const patchMap = {};
    for (const p of patchState.products) {
      if (!p || p.status === 'missing') continue;
      patchMap[p.id] = { label: p.label, status: p.status, version: p.version || null, latest: p.latest || null };
    }
    snapshot.patches = patchMap;
  }
  const update = updates.view();
  snapshot.appVersion = update.version;
  snapshot.latestRelease = update.latest;
  return snapshot;
}

const patches = createPatches({
  items: config.patches.items,
  explicit: config.patches.explicit,
  file: path.join(STATE_DIR, 'patches.json'),
  mock: MOCK,
  log,
});

const updates = createUpdates({
  versionFile: path.join(__dirname, 'version.json'),
  cacheFile: path.join(STATE_DIR, 'update-check.json'),
  taskFile: path.join(STATE_DIR, 'updater.json'),
  repo: config.updates.repo,
  enabled: config.updates.enabled,
  applies: config.updates.enabled && IS_WINDOWS && !MOCK && process.env.SVCDASH_SERVICE === '1',
  log,
});

const notify = createNotify({
  file: path.join(STATE_DIR, 'notify.json'),
  url: config.notify.url,
  token: config.notify.token,
  log,
  observe: async () => {
    const status = await getStatus(false);
    const security = await getSecurity();
    let patchState = null;
    try {
      patchState = await patches.summary(false);
    } catch (e) {
      log(`Patch check failed: ${e.message}`);
    }
    return alertSnapshot(status, sites.summary(), security, patchState);
  },
});

let securityCache = { at: 0, data: null, pending: null };

async function getSecurity() {
  if (securityCache.data && Date.now() - securityCache.at < 30e3) return securityCache.data;
  if (securityCache.pending) return securityCache.pending;
  securityCache.pending = (async () => {
    let collected;
    let collectedError = null;
    if (MOCK && !fs.existsSync(COLLECTED_FILE)) {
      collected = require('./lib/mock-collected').mockCollected();
    } else {
      const r = await loadCollected(COLLECTED_FILE);
      collected = r.data;
      collectedError = r.error;
    }
    const attacks = await buildAttacks({
      collected,
      collectedError,
      mariadbLog: config.mariadbLog,
      caddyLogs: config.caddyLogs,
      trusted: config.trustedIps,
    });
    if (collected && Array.isArray(collected.errors)) {
      for (const e of collected.errors) attacks.notes.push({ level: 'warn', text: `Collector: ${e}` });
    }
    const data = {
      generatedAt: new Date().toISOString(),
      collectorAt: collected ? collected.generatedAt : null,
      collectorError: collectedError,
      ports: buildPorts(collected, config.expectedPublicPorts),
      attacks,
      trustedIps: [...config.trustedIps],
    };
    securityCache = { at: Date.now(), data, pending: null };
    return data;
  })().finally(() => {
    securityCache.pending = null;
  });
  return securityCache.pending;
}

// ---------- logs ----------

// Stable id for a path. List order follows mtime, so an index would point at a
// different file whenever another log is written.
function logFileId(filePath) {
  const s = path.resolve(String(filePath)).toLowerCase();
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function assignLogIds(files) {
  const used = new Set();
  for (const f of files) {
    const base = logFileId(f.path);
    let id = base;
    let n = 2;
    while (used.has(id)) id = `${base}${n++}`;
    used.add(id);
    f.id = id;
  }
  return files;
}

async function resolveLogs(service) {
  const files = [];
  const seen = new Set();
  const add = (f) => {
    const key = f.path.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      files.push(f);
    }
  };

  for (const entry of service.logs) {
    const p = path.resolve(String(entry));
    let st;
    try {
      st = await fsp.stat(p);
    } catch (e) {
      add({ path: p, name: path.basename(p), missing: true, error: e.code });
      continue;
    }

    if (st.isDirectory()) {
      let names;
      try {
        names = await fsp.readdir(p);
      } catch (e) {
        add({ path: p, name: `${path.basename(p)}/`, missing: true, error: e.code });
        continue;
      }
      const found = [];
      for (const n of names) {
        if (!LOG_EXTENSIONS.has(path.extname(n).toLowerCase())) continue;
        const full = path.join(p, n);
        try {
          const fst = await fsp.stat(full);
          if (fst.isFile()) found.push({ path: full, name: n, size: fst.size, mtime: fst.mtimeMs });
        } catch {
          // skip files we can't stat
        }
      }
      found.sort((a, b) => b.mtime - a.mtime);
      found.slice(0, MAX_FILES_PER_DIR).forEach(add);
    } else if (st.isFile()) {
      add({ path: p, name: path.basename(p), size: st.size, mtime: st.mtimeMs });
    }
  }
  return assignLogIds(files);
}

async function tailFile(filePath, wanted) {
  const { size, truncated, lines } = await readTailLines(filePath, MAX_TAIL_BYTES);
  return {
    size,
    totalLinesRead: lines.length,
    truncated: truncated || lines.length > wanted,
    lines: lines.slice(-wanted),
  };
}

// ---------- http ----------

function handleConfigGet(res) {
  try {
    const status = readStatus(CONFIG_STATUS);
    sendJson(res, 200, {
      config: readConfigDocument(CONFIG_PATH),
      mode: SERVICE_MODE ? 'service' : 'direct',
      phase: status.phase,
      error: status.error,
      products: patchProducts,
    });
  } catch (e) {
    sendJson(res, 400, { error: e.message || 'Could not read config.json' });
  }
}

async function handleConfigSave(req, res) {
  if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Request rejected (cross-site check failed).' });
  let body;
  try {
    body = await readJsonBody(req, 64 * 1024);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
  let doc;
  try {
    doc = normalizeConfigDocument(body && body.config ? body.config : body);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
  const requestHost = String(req.headers.host || '').toLowerCase();
  const blocked = reachableError(doc, requestHost);
  if (blocked) return sendJson(res, 400, { error: blocked });

  try {
    if (SERVICE_MODE) {
      writeConfigDocument(CONFIG_PENDING, doc);
      writeJsonAtomicSync(CONFIG_STATUS, { phase: 'pending', at: new Date().toISOString(), error: null });
    } else {
      const backup = path.join(path.dirname(CONFIG_PATH), 'config.previous.json');
      if (fs.existsSync(CONFIG_PATH)) {
        try { fs.copyFileSync(CONFIG_PATH, backup); } catch { /* the new settings are still written */ }
      }
      writeConfigDocument(CONFIG_PATH, doc);
    }
  } catch (e) {
    const denied = e.code === 'EPERM' || e.code === 'EACCES';
    const message = denied
      ? 'This copy cannot change config.json. On Windows, save from the installed service, or edit the file as an administrator and run install.ps1.'
      : (e.message || 'Could not save settings');
    return sendJson(res, denied ? 403 : 500, { error: message });
  }

  const who = clientInfo(req);
  await audit({ action: 'config', ip: who.ip, user: who.user, mode: SERVICE_MODE ? 'service' : 'direct' });
  const url = dashboardUrl(doc);
  const moved = Boolean(requestHost) && url.toLowerCase() !== `http://${requestHost}/`;
  const where = moved ? ` It will be at ${url}` : '';
  const message = SERVICE_MODE
    ? `Saved. Windows will apply it and restart the dashboard.${where}`
    : `Saved. Restart the dashboard to use these changes.${where}`;
  sendJson(res, 200, {
    mode: SERVICE_MODE ? 'service' : 'direct',
    phase: SERVICE_MODE ? 'pending' : 'saved',
    error: null,
    message,
    url,
  });
  if (SERVICE_MODE) {
    execFile('schtasks.exe', ['/Run', '/TN', '\\svcdash\\svcdash-config'], { windowsHide: true }, () => {});
  }
}

// ---------- NSSM services ----------

let previewNssm = null;
let nssmKickAt = 0;

function clipText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').slice(0, max);
}

function presentNssmService(raw) {
  const name = clipText(raw && raw.name, 256);
  const startup = ['auto', 'delayed', 'manual', 'disabled'].includes(raw && raw.startup) ? raw.startup : 'manual';
  const environment = Array.isArray(raw && raw.environment)
    ? raw.environment
    : (raw && raw.environment ? [raw.environment] : []);
  const exits = ['Restart', 'Exit', 'Ignore', 'Suicide'];
  const whole = (value, max) => Math.max(0, Math.min(max, Number(value) || 0));
  return {
    name,
    displayName: clipText((raw && raw.displayName) || name, 256),
    description: clipText(raw && raw.description, 1024),
    state: clipText(raw && raw.state, 40) || 'Unknown',
    startup,
    account: clipText(raw && raw.account, 200),
    application: clipText(raw && raw.application, 260),
    parameters: clipText(raw && raw.parameters, 4000),
    directory: clipText(raw && raw.directory, 260),
    stdout: clipText(raw && raw.stdout, 260),
    stderr: clipText(raw && raw.stderr, 260),
    rotateFiles: Boolean(raw && raw.rotateFiles),
    rotateOnline: Boolean(raw && raw.rotateOnline),
    rotateBytes: whole(raw && raw.rotateBytes, 1099511627776),
    exit: exits.includes(raw && raw.exit) ? raw.exit : 'Restart',
    restartDelay: whole(raw && raw.restartDelay, 4294967295),
    throttle: whole(raw && raw.throttle, 4294967295),
    environment: environment.map((line) => clipText(line, 1100)).filter(Boolean).slice(0, 40),
    self: name.toLowerCase() === String(config.self || 'svcdash').toLowerCase(),
  };
}

function readNssmInventory() {
  let raw;
  try {
    raw = fs.readFileSync(NSSM_FILE, 'utf8');
  } catch (e) {
    // Access denied is not ENOENT. existsSync hides that and the page says the
    // list was never written, which is what a locked-down file looks like.
    const denied = e && e.code && e.code !== 'ENOENT';
    return {
      generatedAt: null,
      error: denied
        ? 'The NSSM list is written, but the dashboard service cannot read it.'
        : 'The NSSM list has not been written yet.',
      services: [],
    };
  }
  try {
    const data = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    const services = Array.isArray(data.services) ? data.services : (data.services ? [data.services] : []);
    return {
      generatedAt: data.generatedAt || null,
      error: data.error ? clipText(data.error, 300) : null,
      services: services.slice(0, 200).map(presentNssmService),
    };
  } catch {
    return {
      generatedAt: null,
      error: 'The NSSM list could not be read.',
      services: [],
    };
  }
}

function readNssmStatus() {
  try {
    const data = JSON.parse(fs.readFileSync(NSSM_STATUS, 'utf8').replace(/^\uFEFF/, ''));
    let phase = String(data && data.phase || '');
    if (!['pending', 'applying', 'applied', 'failed'].includes(phase)) phase = 'idle';
    const at = data && data.at ? String(data.at) : null;
    const age = at ? Date.now() - Date.parse(at) : Infinity;
    let error = data && data.error ? clipText(data.error, 300) : null;
    if ((phase === 'pending' || phase === 'applying') && age > 10 * 60 * 1000) {
      phase = 'failed';
      error = error || 'The last change did not finish.';
    }
    return {
      phase,
      error,
      at,
      action: data && data.action ? String(data.action) : null,
      name: data && data.name ? String(data.name) : null,
    };
  } catch {
    return { phase: 'idle', error: null, at: null, action: null, name: null };
  }
}

function nssmPayload(services, extra) {
  const status = extra.status || { phase: 'idle', error: null, action: null, name: null };
  return {
    generatedAt: extra.generatedAt || null,
    error: extra.error || null,
    mode: extra.mode,
    phase: status.phase,
    statusError: status.error,
    action: status.action,
    pendingName: status.name,
    canControl: config.allowControl !== false,
    self: config.self,
    services,
    message: extra.message || null,
  };
}

function mockNssmServices() {
  if (!previewNssm) previewNssm = sampleNssmServices(config.self);
  return previewNssm;
}

function kickNssmTask(force) {
  const now = Date.now();
  if (!force && now - nssmKickAt < 20000) return;
  nssmKickAt = now;
  execFile('schtasks.exe', ['/Run', '/TN', '\\svcdash\\svcdash-nssm'], { windowsHide: true }, () => {});
}

function runNssmScript(extraArgs) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', path.join(__dirname, 'lib', 'nssm-manage.ps1'),
        '-Dir', __dirname,
        ...extraArgs,
      ],
      { timeout: 90000, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (!err) return resolve();
        const status = readNssmStatus();
        const message = status.phase === 'failed' && status.error
          ? status.error
          : String(stderr || stdout || err.message).replace(/\s+/g, ' ').trim().slice(0, 400);
        const error = new Error(message || 'NSSM change failed');
        error.status = /administrator|access is denied/i.test(error.message) ? 403 : 500;
        reject(error);
      }
    );
  });
}

function nssmMessage(action, mode) {
  if (mode === 'preview') return 'Applied in this preview. A Windows install does this with NSSM.';
  if (mode === 'direct') {
    if (action === 'edit' || action === 'install') {
      return 'Applied. Restart the service for program, argument, directory, and environment changes to take effect.';
    }
    return 'Applied.';
  }
  if (action === 'start') return 'Windows will start it in a moment.';
  if (action === 'stop') return 'Windows will stop it in a moment.';
  if (action === 'restart') return 'Windows will restart it in a moment.';
  if (action === 'remove') return 'Windows will remove it in a moment.';
  if (action === 'install') return 'Windows will install it in a moment. It stays stopped until you start it, and it runs as LocalSystem.';
  if (action === 'edit') return 'Windows will save it in a moment. Restart the service for program, argument, directory, and environment changes to take effect.';
  return 'Windows will refresh the list in a moment.';
}

async function handleNssmGet(res) {
  if (MOCK) {
    return sendJson(res, 200, nssmPayload(mockNssmServices().map(presentNssmService), {
      mode: 'preview',
      generatedAt: new Date().toISOString(),
    }));
  }
  if (SERVICE_MODE) {
    const inventory = readNssmInventory();
    const stale = !inventory.generatedAt || Date.now() - Date.parse(inventory.generatedAt) > 60000;
    if (stale) kickNssmTask(false);
    return sendJson(res, 200, nssmPayload(inventory.services, {
      mode: 'service',
      generatedAt: inventory.generatedAt,
      error: inventory.error,
      status: readNssmStatus(),
    }));
  }
  let inventory = readNssmInventory();
  const age = inventory.generatedAt ? Date.now() - Date.parse(inventory.generatedAt) : Infinity;
  if (age > 15000) {
    try {
      await runNssmScript(['-Inventory']);
      inventory = readNssmInventory();
    } catch (e) {
      inventory = { ...inventory, error: e.message };
    }
  }
  return sendJson(res, 200, nssmPayload(inventory.services, {
    mode: 'direct',
    generatedAt: inventory.generatedAt,
    error: inventory.error,
    status: readNssmStatus(),
  }));
}

async function handleNssmPost(req, res) {
  if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Request rejected (cross-site check failed).' });
  let body;
  try {
    body = await readJsonBody(req, 32 * 1024);
  } catch (e) {
    return sendJson(res, 400, { error: e.message });
  }
  let doc;
  try {
    doc = normalizeNssmAction(body);
    assertNotSelf(doc, config.self);
  } catch (e) {
    return sendJson(res, e.status || 400, { error: e.message });
  }
  if (doc.action !== 'refresh' && config.allowControl === false) {
    return sendJson(res, 403, { error: 'Control is turned off in config.json.' });
  }

  const who = clientInfo(req);
  if (MOCK) {
    try {
      previewNssm = applyPreview(mockNssmServices(), doc, config.self);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    await audit({
      action: 'nssm', nssm: doc.action, service: doc.name || null, ok: true, mode: 'preview', ip: who.ip, user: who.user,
    });
    return sendJson(res, 200, nssmPayload(previewNssm.map(presentNssmService), {
      mode: 'preview',
      generatedAt: new Date().toISOString(),
      message: nssmMessage(doc.action, 'preview'),
    }));
  }

  const status = readNssmStatus();
  if (doc.action !== 'refresh' && (status.phase === 'pending' || status.phase === 'applying')) {
    return sendJson(res, 409, { error: 'Another NSSM change is still being applied.' });
  }

  if (doc.action === 'refresh') {
    if (SERVICE_MODE) {
      const inventory = readNssmInventory();
      sendJson(res, 200, nssmPayload(inventory.services, {
        mode: 'service',
        generatedAt: inventory.generatedAt,
        error: inventory.error,
        status: readNssmStatus(),
        message: nssmMessage('refresh', 'service'),
      }));
      kickNssmTask(true);
      return;
    }
    try {
      await runNssmScript(['-Inventory']);
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message });
    }
    const inventory = readNssmInventory();
    return sendJson(res, 200, nssmPayload(inventory.services, {
      mode: 'direct',
      generatedAt: inventory.generatedAt,
      error: inventory.error,
      status: readNssmStatus(),
      message: 'Refreshed.',
    }));
  }

  let queued;
  try {
    writeJsonFile(NSSM_PENDING, doc);
    writeJsonFile(NSSM_STATUS, {
      phase: 'pending',
      action: doc.action,
      name: doc.name,
      at: new Date().toISOString(),
      error: null,
    });
    queued = fs.readFileSync(NSSM_PENDING);
  } catch (e) {
    return sendJson(res, 500, { error: e.message || 'Could not queue the change' });
  }

  const mode = SERVICE_MODE ? 'service' : 'direct';
  if (SERVICE_MODE) {
    await audit({ action: 'nssm', nssm: doc.action, service: doc.name, ok: true, mode, ip: who.ip, user: who.user });
    sendJson(res, 200, nssmPayload(readNssmInventory().services, {
      mode,
      generatedAt: readNssmInventory().generatedAt,
      status: readNssmStatus(),
      message: nssmMessage(doc.action, mode),
    }));
    kickNssmTask(true);
    return;
  }

  try {
    await runNssmScript([]);
  } catch (e) {
    try {
      if (fs.existsSync(NSSM_PENDING) && fs.readFileSync(NSSM_PENDING).equals(queued)) fs.unlinkSync(NSSM_PENDING);
    } catch { /* the script already moved the file */ }
    await audit({
      action: 'nssm', nssm: doc.action, service: doc.name, ok: false, mode, error: e.message, ip: who.ip, user: who.user,
    });
    return sendJson(res, e.status || 500, { error: e.message });
  }
  await audit({ action: 'nssm', nssm: doc.action, service: doc.name, ok: true, mode, ip: who.ip, user: who.user });
  const inventory = readNssmInventory();
  return sendJson(res, 200, nssmPayload(inventory.services, {
    mode,
    generatedAt: inventory.generatedAt,
    error: inventory.error,
    status: readNssmStatus(),
    message: nssmMessage(doc.action, mode),
  }));
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/charts.js': ['charts.js', 'text/javascript; charset=utf-8'],
  '/pages.js': ['pages.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/nssm.js': ['nssm.js', 'text/javascript; charset=utf-8'],
  '/logo.png': ['logo.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

function send(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type, ...SECURITY_HEADERS });
  res.end(body);
}

function sendJson(res, status, obj) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8');
}

function friendlyFsError(code) {
  if (code === 'EACCES' || code === 'EPERM') return 'No read access. Re-run install.ps1 to grant the dashboard read access to this folder.';
  if (code === 'ENOENT') return 'File or folder not found. Check the path in config.json.';
  if (code === 'EBUSY') return 'File is locked by another process.';
  return code || 'Unknown error';
}

async function handleServices(res) {
  let status = { byName: new Map(), system: null };
  let statusError = null;
  let maintenance = null;
  try {
    status = await getStatus(false);
  } catch (e) {
    statusError = e.message;
  }
  try {
    maintenance = await getMaintenance();
  } catch {
    maintenance = null;
  }

  const services = await Promise.all(
    config.services.map(async (s) => {
      const st = status.byName.get(s.name.toLowerCase());
      const logs = await resolveLogs(s);
      const action = busy.get(s.name.toLowerCase()) || null;
      return {
        name: s.name,
        label: s.label,
        installed: Boolean(st),
        state: st ? st.state : statusError ? 'Unknown' : 'Not installed',
        startMode: st ? st.startMode : null,
        account: st ? st.account : null,
        pid: st ? st.pid : null,
        process: st ? st.process : null,
        memoryMB: st ? st.memoryMB : null,
        cpuPercent: st ? st.cpuPercent : null,
        startedAt: st ? st.startedAt : null,
        dependents: st && Array.isArray(st.dependents) ? st.dependents : [],
        controllable: s.controllable && Boolean(st),
        isSelf: s.isSelf,
        confirmNote: s.confirmNote,
        busy: action,
        logs: logs.map((f) => ({
          id: f.id,
          name: f.name,
          path: f.path,
          size: f.size ?? null,
          mtime: f.mtime ?? null,
          missing: Boolean(f.missing),
          error: f.error ? friendlyFsError(f.error) : null,
        })),
      };
    })
  );

  sendJson(res, 200, {
    generatedAt: new Date().toISOString(),
    mock: MOCK,
    statusError,
    system: status.system,
    maintenance,
    services,
  });
}

async function handleLog(res, serviceName, fileId, url) {
  const service = serviceByName.get(String(serviceName).toLowerCase());
  if (!service) return sendJson(res, 404, { error: 'Unknown service' });

  const files = await resolveLogs(service);
  const file = files.find((f) => f.id === fileId);
  if (!file) return sendJson(res, 404, { error: 'Unknown log file' });
  if (file.missing && MOCK) {
    const lines = mockLogLines(service, file.name);
    return sendJson(res, 200, { name: file.name, path: file.path, mtime: Date.now(), size: lines.join('\n').length, totalLinesRead: lines.length, truncated: false, lines });
  }
  if (file.missing) return sendJson(res, 404, { error: friendlyFsError(file.error), path: file.path });

  const requested = parseInt(url.searchParams.get('lines') || '500', 10);
  const wanted = Math.min(Math.max(Number.isFinite(requested) ? requested : 500, 10), MAX_LINES);

  try {
    const result = await tailFile(file.path, wanted);
    sendJson(res, 200, { name: file.name, path: file.path, mtime: file.mtime, ...result });
  } catch (e) {
    sendJson(res, e.code === 'ENOENT' ? 404 : 500, { error: friendlyFsError(e.code), path: file.path });
  }
}

async function handleStatic(res, pathname) {
  const entry = STATIC[pathname];
  if (!entry) return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  try {
    const body = await fsp.readFile(path.join(PUBLIC_DIR, entry[0]));
    send(res, 200, body, entry[1]);
  } catch {
    send(res, 500, 'Missing static file', 'text/plain; charset=utf-8');
  }
}

const server = http.createServer(async (req, res) => {
  try {
    // Reject unexpected Host headers (blocks DNS-rebinding tricks).
    const host = String(req.headers.host || '').toLowerCase();
    if (config.allowedHosts.length && !config.allowedHosts.includes(host)) {
      return send(res, 421, 'Misdirected request', 'text/plain; charset=utf-8');
    }

    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;

    if (req.method === 'POST') {
      const c = p.match(/^\/api\/services\/([A-Za-z0-9_.-]+)\/(start|stop|restart)$/);
      if (c) return await handleControl(req, res, c[1], c[2]);
      if (p === '/api/sites/check') {
        if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Request rejected (cross-site check failed).' });
        await sites.checkNow();
        return sendJson(res, 200, { generatedAt: new Date().toISOString(), sites: sites.summary() });
      }
      if (p === '/api/patches/check') {
        if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Request rejected (cross-site check failed).' });
        return sendJson(res, 200, await patches.summary(true));
      }
      if (p === '/api/updates/check') {
        if (!isSameOriginRequest(req)) return sendJson(res, 403, { error: 'Request rejected (cross-site check failed).' });
        const status = await updates.check(true);
        // The hourly task is what installs. Check now starts that task when this
        // copy is the Windows service and a newer release, or a failed attempt, is waiting.
        if (status.applies && (status.behind || status.phase === 'failed' || status.phase === 'waiting')) {
          execFile('schtasks.exe', ['/Run', '/TN', '\\svcdash\\svcdash-update'], { windowsHide: true }, () => {});
        }
        return sendJson(res, 200, status);
      }
      if (p === '/api/config') return await handleConfigSave(req, res);
      if (p === '/api/nssm') return await handleNssmPost(req, res);
      return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, 'Method not allowed', 'text/plain; charset=utf-8');
    }

    if (p === '/api/services') return await handleServices(res);
    if (p === '/api/history') return sendJson(res, 200, { mock: MOCK, ...history.snapshot() });
    if (p === '/api/sites') return sendJson(res, 200, { generatedAt: new Date().toISOString(), sites: sites.summary() });
    if (p === '/api/security') return sendJson(res, 200, { mock: MOCK, ...(await getSecurity()) });
    if (p === '/api/patches') return sendJson(res, 200, await patches.summary(false));
    if (p === '/api/updates') return sendJson(res, 200, await updates.check(false));
    if (p === '/api/config') return handleConfigGet(res);
    if (p === '/api/nssm') return await handleNssmGet(res);

    const m = p.match(/^\/api\/logs\/([A-Za-z0-9_.-]+)\/([a-z0-9]{1,12})$/);
    if (m && LOG_ID_RE.test(m[2])) return await handleLog(res, m[1], m[2], url);

    if (p === '/healthz') return send(res, 200, 'ok', 'text/plain; charset=utf-8');

    return await handleStatic(res, p);
  } catch (e) {
    console.error(new Date().toISOString(), 'Request error:', e);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
  }
});

server.listen(config.port, config.host, () => {
  log(`Service dashboard on http://${config.host}:${config.port}` + (MOCK ? ' (mock status data)' : ''));
  history.start().catch((e) => log(`History failed to start: ${e.message}`));
  sites.start().catch((e) => log(`Site checks failed to start: ${e.message}`));
  patches.start();
  updates.start();
  notify.start().catch((e) => log(`Notifications failed to start: ${e.message}`));
});

function shutdown() {
  history.stop();
  sites.stop();
  patches.stop();
  updates.stop();
  notify.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
