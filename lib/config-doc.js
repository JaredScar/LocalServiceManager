'use strict';

// Turns a dashboard config into a canonical config.json document.
// The editor and the SYSTEM apply task both use this, so a save cannot
// smuggle a service name or a path the rest of the server would refuse.

const fs = require('fs');
const path = require('path');
const { normalizePatchConfig, patchProducts } = require('./patches');

const NAME_RE = /^[A-Za-z0-9_.-]+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const KEYS = new Set([
  'host', 'port', 'allowedHosts', 'allowControl', 'self',
  'trustedIps', 'expectedPublicPorts', 'sites', 'attackSources',
  'notify', 'updates', 'patches', 'services',
]);
const SERVICE_KEYS = new Set(['name', 'label', 'logs', 'control', 'confirmNote']);
const SITE_KEYS = new Set(['name', 'url']);
const ATTACK_KEYS = new Set(['mariadbLog', 'caddyLogs']);
const NOTIFY_KEYS = new Set(['url', 'token']);
const UPDATE_KEYS = new Set(['enabled', 'repo']);

function fail(message) {
  const err = new Error(message);
  err.status = 400;
  throw err;
}

function rejectUnknown(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) fail(`${label} must be an object`);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`Unknown ${label} field: ${key}`);
  }
}

function plainText(value, max, label) {
  const text = String(value == null ? '' : value).replace(/\r\n/g, '\n').trim();
  if (text.length > max) fail(`${label} is too long`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) fail(`${label} contains a control character`);
  return text;
}

function isSafePath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 3 || text.length > 260) return false;
  if (/[\0\r\n"<>|*?]/.test(text)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(text)) return false;
  if (/^[A-Za-z]:[\\/]/.test(text)) return true;
  if (/^\\\\[^\\]+\\/.test(text)) return true;
  if (text.startsWith('/') && !text.startsWith('//')) return true;
  return false;
}

function pathField(value, label, { allowEmpty = false } = {}) {
  const text = plainText(value, 260, label);
  if (!text && allowEmpty) return '';
  if (!isSafePath(text)) fail(`${label} must be a full path, such as C:/apps/Caddy/logs`);
  if (text.startsWith('\\\\')) return text;
  return text.replace(/\\/g, '/');
}

function stringList(value, label, max, check) {
  if (value == null) return [];
  if (!Array.isArray(value)) fail(`${label} must be a list`);
  if (value.length > max) fail(`${label} has too many entries`);
  const out = [];
  const seen = new Set();
  for (const entry of value) {
    const text = plainText(entry, 253, label);
    if (!text) continue;
    if (!check(text)) fail(`${label} has an invalid entry: ${text}`);
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function isBindHost(value) {
  if (value === '0.0.0.0' || value === '::' || value === 'localhost') return true;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    return value.split('.').every((part) => Number(part) <= 255);
  }
  return /^[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(?:\.[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*$/.test(value);
}

function isAllowedHost(value) {
  const ipv6 = value.match(/^\[([0-9A-Fa-f:]+)\](?::(\d{1,5}))?$/);
  if (ipv6) {
    if (ipv6[2] && !isPort(Number(ipv6[2]))) return false;
    try {
      return Boolean(new URL(`http://[${ipv6[1]}]/`));
    } catch {
      return false;
    }
  }
  const match = value.match(/^([^:]+)(?::(\d{1,5}))?$/);
  if (!match) return false;
  if (match[2] && !isPort(Number(match[2]))) return false;
  return isBindHost(match[1]) || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(match[1]);
}

function isPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function isIp(value) {
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)) {
    return value.split('.').every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }
  if (!value.includes(':') || value.length > 45 || !/^[0-9A-Fa-f:]+$/.test(value)) return false;
  try {
    return Boolean(new URL(`http://[${value}]/`));
  } catch {
    return false;
  }
}

function isPublicPort(value) {
  const match = value.toLowerCase().match(/^(\d{1,5})\/(tcp|udp)$/);
  return Boolean(match) && isPort(Number(match[1]));
}

function normalizeConfigDocument(input) {
  rejectUnknown(input, KEYS, 'config');
  const host = plainText(input.host == null || input.host === '' ? '127.0.0.1' : input.host, 253, 'host').toLowerCase();
  if (!isBindHost(host)) fail('host must be an IP address or a hostname');

  const port = input.port == null || input.port === '' ? 3090 : Number(input.port);
  if (!isPort(port)) fail('port must be a number from 1 to 65535');

  const self = plainText(input.self == null || input.self === '' ? 'svcdash' : input.self, 40, 'self');
  if (!NAME_RE.test(self)) fail('self must contain only letters, numbers, dots, underscores, and hyphens');

  if (input.allowControl != null && typeof input.allowControl !== 'boolean') fail('allowControl must be true or false');

  const sitesIn = input.sites == null ? [] : input.sites;
  if (!Array.isArray(sitesIn)) fail('sites must be a list');
  if (sitesIn.length > 40) fail('sites has too many entries');
  const sites = [];
  const siteNames = new Set();
  for (const site of sitesIn) {
    rejectUnknown(site, SITE_KEYS, 'site');
    const name = plainText(site.name, 80, 'Site name');
    if (!name) fail('A site needs a name');
    const key = name.toLowerCase();
    if (siteNames.has(key)) fail(`Duplicate site name: ${name}`);
    siteNames.add(key);
    let url;
    try {
      url = new URL(plainText(site.url, 300, 'Site URL'));
    } catch {
      fail(`Invalid site URL for ${name}`);
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') fail(`Site URL for ${name} must start with https:// or http://`);
    if (url.username || url.password) fail(`Site URL for ${name} cannot include a username or password`);
    const href = url.pathname === '/' && !url.search && !url.hash ? url.origin : url.href;
    sites.push({ name, url: href });
  }

  const servicesIn = input.services;
  if (!Array.isArray(servicesIn) || servicesIn.length === 0) fail('Add at least one service');
  if (servicesIn.length > 40) fail('services has too many entries');
  const services = [];
  const serviceNames = new Set();
  for (const service of servicesIn) {
    rejectUnknown(service, SERVICE_KEYS, 'service');
    const name = plainText(service.name, 40, 'Service name');
    if (!NAME_RE.test(name)) fail(`Invalid service name: ${JSON.stringify(service.name)}`);
    const key = name.toLowerCase();
    if (serviceNames.has(key)) fail(`Duplicate service name: ${name}`);
    serviceNames.add(key);
    const label = plainText(service.label == null || service.label === '' ? name : service.label, 80, `Label for ${name}`);
    if (!label) fail(`Service ${name} needs a label`);
    const logsIn = service.logs == null ? [] : service.logs;
    if (!Array.isArray(logsIn)) fail(`Logs for ${name} must be a list`);
    if (logsIn.length > 8) fail(`Service ${name} has too many log paths`);
    const logs = [];
    for (const entry of logsIn) {
      const logPath = pathField(entry, `Log path for ${name}`);
      if (!logs.includes(logPath)) logs.push(logPath);
    }
    const row = { name, label, logs };
    if (service.control != null && typeof service.control !== 'boolean') fail(`control for ${name} must be true or false`);
    if (service.control === false) row.control = false;
    if (service.confirmNote != null && String(service.confirmNote).trim()) {
      row.confirmNote = plainText(service.confirmNote, 400, `Confirmation note for ${name}`);
    }
    services.push(row);
  }

  const attackIn = input.attackSources == null ? {} : input.attackSources;
  rejectUnknown(attackIn, ATTACK_KEYS, 'attackSources');
  const attackSources = {};
  const mariadbLog = pathField(attackIn.mariadbLog || '', 'MariaDB log', { allowEmpty: true });
  const caddyLogs = pathField(attackIn.caddyLogs || '', 'Caddy log folder', { allowEmpty: true });
  if (mariadbLog) attackSources.mariadbLog = mariadbLog;
  if (caddyLogs) attackSources.caddyLogs = caddyLogs;

  const notifyIn = input.notify == null ? {} : input.notify;
  rejectUnknown(notifyIn, NOTIFY_KEYS, 'notify');
  const notifyUrl = plainText(notifyIn.url || '', 500, 'notify.url');
  if (notifyUrl) {
    let notifyTarget;
    try {
      notifyTarget = new URL(notifyUrl);
    } catch {
      fail('notify.url is not a valid URL');
    }
    if (notifyTarget.protocol !== 'https:' && notifyTarget.protocol !== 'http:') {
      fail('notify.url must start with https:// or http://');
    }
  }
  const notify = { url: notifyUrl, token: plainText(notifyIn.token || '', 500, 'notify.token') };
  if (/[\r\n]/.test(notify.token)) fail('notify.token cannot contain a line break');

  const updatesIn = input.updates == null ? {} : input.updates;
  rejectUnknown(updatesIn, UPDATE_KEYS, 'updates');
  if (updatesIn.enabled != null && typeof updatesIn.enabled !== 'boolean') fail('updates.enabled must be true or false');
  const updates = { enabled: updatesIn.enabled !== false };
  const repo = plainText(updatesIn.repo || '', 120, 'updates.repo');
  if (repo) {
    if (!REPO_RE.test(repo)) fail('updates.repo must look like owner/name');
    updates.repo = repo;
  }

  let patches;
  if (input.patches != null) {
    const normalized = normalizePatchConfig(input.patches);
    patches = normalized.items.map((item) => (item.exe ? { id: item.id, exe: item.exe } : { id: item.id }));
  }

  const doc = {
    host,
    port,
    allowedHosts: stringList(input.allowedHosts, 'allowedHosts', 40, isAllowedHost).map((item) => item.toLowerCase()),
    allowControl: input.allowControl !== false,
    self,
    trustedIps: stringList(input.trustedIps, 'trustedIps', 50, isIp),
    expectedPublicPorts: stringList(input.expectedPublicPorts, 'expectedPublicPorts', 50, isPublicPort).map((item) => item.toLowerCase()),
    sites,
    attackSources,
    notify,
    updates,
    services,
  };
  if (patches) doc.patches = patches;
  return doc;
}

function reachableError(doc, requestHost) {
  const host = String(requestHost || '').toLowerCase();
  if (!host || !doc.allowedHosts.length) return null;
  if (doc.allowedHosts.includes(host)) return null;
  return `Allowed hosts must include ${host}, or be left empty. Otherwise this browser cannot open the page after saving.`;
}

function dashboardUrl(doc) {
  let host = doc.host;
  if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';
  const formatted = host.includes(':') ? `[${host}]` : host;
  return `http://${formatted}:${doc.port}/`;
}

function readConfigDocument(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  if (text.length > 64 * 1024) fail('config.json is too large');
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail('config.json is not valid JSON');
  }
  return normalizeConfigDocument(data);
}

function writeConfigDocument(file, doc) {
  const normalized = normalizeConfigDocument(doc);
  const text = `${JSON.stringify(normalized, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* the original file is still in place */ }
    // Windows cannot rename over a file that already exists. Writing in place
    // keeps the permissions install.ps1 set on config.json.
    if (e.code !== 'EPERM' && e.code !== 'EEXIST') throw e;
    fs.writeFileSync(file, text);
  }
  return normalized;
}

function readStatus(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const phase = String(data && data.phase || '');
    if (!['pending', 'applying', 'applied', 'failed'].includes(phase)) return { phase: 'idle', error: null };
    return {
      phase,
      error: data.error ? String(data.error).replace(/\s+/g, ' ').trim().slice(0, 300) : null,
    };
  } catch {
    return { phase: 'idle', error: null };
  }
}

function applyPending(pendingFile, configFile, backupFile) {
  const before = fs.readFileSync(pendingFile);
  if (before.length > 64 * 1024) fail('The saved settings are too large');
  let data;
  try {
    data = JSON.parse(before.toString('utf8').replace(/^\uFEFF/, ''));
  } catch {
    fail('The saved settings are not valid JSON');
  }
  const doc = normalizeConfigDocument(data);
  if (fs.existsSync(configFile)) fs.copyFileSync(configFile, backupFile);
  writeConfigDocument(configFile, doc);
  try {
    if (fs.readFileSync(pendingFile).equals(before)) fs.unlinkSync(pendingFile);
  } catch {
    /* a newer save replaced the file while this one was written */
  }
  process.stdout.write(`HOST ${doc.host}\nPORT ${doc.port}\n`);
}

function restoreBackup(backupFile, configFile) {
  if (!fs.existsSync(backupFile)) fail('There is no previous config to restore');
  fs.copyFileSync(backupFile, configFile);
}

if (require.main === module) {
  const [command, a, b, c] = process.argv.slice(2);
  try {
    if (command === 'apply') applyPending(a, b, c);
    else if (command === 'restore') restoreBackup(a, b);
    else fail('Unknown config command');
  } catch (e) {
    console.error(e.message || 'Could not apply settings');
    process.exit(1);
  }
}

module.exports = {
  normalizeConfigDocument,
  reachableError,
  dashboardUrl,
  readConfigDocument,
  writeConfigDocument,
  readStatus,
  patchProducts,
};
