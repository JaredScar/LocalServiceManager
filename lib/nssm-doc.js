'use strict';

// Checks an NSSM change before Windows applies it. The page and the SYSTEM
// task both use this, so a save cannot smuggle a service name or a program path.

const fs = require('fs');
const path = require('path');

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.()+&-]{0,255}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ACTIONS = new Set(['refresh', 'start', 'stop', 'restart', 'edit', 'install', 'remove']);
const STARTUPS = new Set(['auto', 'delayed', 'manual', 'disabled']);
const EXITS = new Set(['Restart', 'Exit', 'Ignore', 'Suicide']);
const ACTION_KEYS = new Set(['action', 'name', 'spec']);
const SPEC_KEYS = new Set([
  'displayName', 'description', 'application', 'parameters', 'directory',
  'stdout', 'stderr', 'rotateFiles', 'rotateOnline', 'rotateBytes',
  'startup', 'exit', 'restartDelay', 'throttle', 'environment',
]);

function fail(message) {
  const err = new Error(message);
  err.status = 400;
  throw err;
}

function plainText(value, max, label) {
  const text = String(value == null ? '' : value).replace(/\r\n/g, '\n').trim();
  if (text.length > max) fail(`${label} is too long`);
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text)) fail(`${label} contains a control character`);
  return text;
}

function oneLine(value, max, label) {
  const text = plainText(value, max, label);
  if (/[\r\n]/.test(text)) fail(`${label} must be one line`);
  return text;
}

function isWindowsExe(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 7 || text.length > 260) return false;
  if (/[\0\r\n"<>|*?&;%`]/.test(text)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(text)) return false;
  return /^[A-Za-z]:[\\/][^:*?"<>|\r\n&;%`]+\.exe$/i.test(text);
}

function isSafePath(value) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 3 || text.length > 260) return false;
  if (/[\0\r\n"<>|*?]/.test(text)) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(text)) return false;
  if (/^[A-Za-z]:[\\/]/.test(text)) return true;
  if (/^\\\\[^\\]+\\/.test(text)) return true;
  return false;
}

function pathField(value, label) {
  const text = oneLine(value, 260, label);
  if (!text) return '';
  if (!isSafePath(text)) fail(`${label} must be a full path, such as C:/apps/gitea`);
  if (text.startsWith('\\\\')) return text;
  return text.replace(/\\/g, '/');
}

function exeField(value) {
  const text = oneLine(value, 260, 'Program');
  if (!text) fail('Choose the program to run');
  if (!isWindowsExe(text)) fail('Program must be a full path to an .exe file');
  return text.replace(/\\/g, '/');
}

function intField(value, label, min, max, fallback) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${label} must be a whole number from ${min} to ${max}`);
  return n;
}

function boolField(value, label, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'boolean') fail(`${label} must be true or false`);
  return value;
}

function environmentField(value) {
  if (value == null || value === '') return [];
  const lines = Array.isArray(value) ? value : String(value).split('\n');
  if (lines.length > 40) fail('environment has too many entries');
  const out = [];
  const seen = new Set();
  for (const entry of lines) {
    const text = oneLine(entry, 1100, 'Environment');
    if (!text) continue;
    const eq = text.indexOf('=');
    if (eq <= 0) fail('Each environment line must look like KEY=VALUE');
    const key = text.slice(0, eq);
    const val = text.slice(eq + 1);
    if (!ENV_KEY_RE.test(key)) fail(`Invalid environment name: ${key}`);
    if (val.length > 1024) fail(`Environment value for ${key} is too long`);
    const id = key.toLowerCase();
    if (seen.has(id)) fail(`Duplicate environment name: ${key}`);
    seen.add(id);
    out.push(`${key}=${val}`);
  }
  return out;
}

function normalizeSpec(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Service settings must be an object');
  for (const key of Object.keys(input)) {
    if (!SPEC_KEYS.has(key)) fail(`Unknown service field: ${key}`);
  }
  const startup = input.startup == null || input.startup === '' ? 'auto' : String(input.startup);
  if (!STARTUPS.has(startup)) fail('Startup must be automatic, delayed, manual, or disabled');
  const exit = input.exit == null || input.exit === '' ? 'Restart' : String(input.exit);
  if (!EXITS.has(exit)) fail('When the program exits, choose Restart, Exit, Ignore, or Suicide');
  return {
    displayName: oneLine(input.displayName || '', 256, 'Display name'),
    description: oneLine(input.description || '', 1024, 'Description'),
    application: exeField(input.application),
    parameters: oneLine(input.parameters || '', 4000, 'Arguments'),
    directory: pathField(input.directory || '', 'Directory'),
    stdout: pathField(input.stdout || '', 'Stdout log'),
    stderr: pathField(input.stderr || '', 'Stderr log'),
    rotateFiles: boolField(input.rotateFiles, 'Rotate logs', true),
    rotateOnline: boolField(input.rotateOnline, 'Rotate while running', true),
    rotateBytes: intField(input.rotateBytes, 'Rotate size', 0, 1099511627776, 5242880),
    startup,
    exit,
    restartDelay: intField(input.restartDelay, 'Restart delay', 0, 4294967295, 5000),
    throttle: intField(input.throttle, 'Restart throttle', 0, 4294967295, 1500),
    environment: environmentField(input.environment),
  };
}

function normalizeNssmAction(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Request must be an object');
  for (const key of Object.keys(input)) {
    if (!ACTION_KEYS.has(key)) fail(`Unknown field: ${key}`);
  }
  const action = String(input.action || '');
  if (!ACTIONS.has(action)) fail('Unknown action');
  if (action === 'refresh') {
    if (input.name != null || input.spec != null) fail('Refresh does not take a service');
    return { action };
  }
  const name = oneLine(input.name, 256, 'Service name');
  if (name === '.' || name === '..' || !NAME_RE.test(name)) fail(`Invalid service name: ${JSON.stringify(input.name)}`);
  const doc = { action, name };
  if (action === 'edit' || action === 'install') {
    doc.spec = normalizeSpec(input.spec || {});
    if (!doc.spec.displayName) doc.spec.displayName = name;
  } else if (input.spec != null) {
    fail('This action does not take service settings');
  }
  return doc;
}

function assertNotSelf(doc, selfName) {
  const self = String(selfName || 'svcdash').toLowerCase();
  if (doc.action !== 'refresh' && doc.name.toLowerCase() === self) {
    fail('The dashboard service cannot be changed from this page.');
  }
}

function writeJsonFile(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* the original file is still in place */ }
    if (e.code !== 'EPERM' && e.code !== 'EEXIST') throw e;
    fs.writeFileSync(file, text);
  }
}

function sampleNssmServices(selfName) {
  const self = String(selfName || 'svcdash');
  const row = (extra) => ({
    description: '',
    parameters: '',
    directory: '',
    stdout: '',
    stderr: '',
    rotateFiles: true,
    rotateOnline: true,
    rotateBytes: 5242880,
    startup: 'auto',
    exit: 'Restart',
    restartDelay: 5000,
    throttle: 1500,
    environment: [],
    account: 'LocalSystem',
    state: 'Running',
    self: false,
    ...extra,
  });
  return [
    row({
      name: 'caddy',
      displayName: 'Caddy',
      state: 'Running',
      application: 'C:/apps/Caddy/caddy.exe',
      parameters: 'run',
      directory: 'C:/apps/Caddy',
      stdout: 'C:/apps/Caddy/logs/out.log',
      stderr: 'C:/apps/Caddy/logs/err.log',
    }),
    row({
      name: 'gitea',
      displayName: 'Gitea',
      state: 'Stopped',
      application: 'C:/apps/gitea/gitea.exe',
      parameters: 'web',
      directory: 'C:/apps/gitea',
      stdout: 'C:/apps/gitea/log/stdout.log',
      stderr: 'C:/apps/gitea/log/stderr.log',
    }),
    row({
      name: self,
      displayName: 'Service Dashboard',
      state: 'Running',
      application: 'C:/Program Files/nodejs/node.exe',
      parameters: 'server.js',
      directory: 'C:/apps/svcdash',
      stdout: 'C:/apps/svcdash/logs/out.log',
      stderr: 'C:/apps/svcdash/logs/err.log',
      environment: ['SVCDASH_SERVICE=1'],
      self: true,
    }),
  ];
}

function applyPreview(services, action, selfName) {
  const doc = normalizeNssmAction(action);
  assertNotSelf(doc, selfName);
  const list = services.map((service) => ({
    ...service,
    environment: [...(service.environment || [])],
  }));
  if (doc.action === 'refresh') return list;
  const index = list.findIndex((service) => service.name.toLowerCase() === doc.name.toLowerCase());
  if (doc.action === 'install') {
    if (index !== -1) fail(`${doc.name} is already installed`);
    list.push({
      name: doc.name,
      ...doc.spec,
      state: 'Stopped',
      account: 'LocalSystem',
      self: false,
    });
    return list;
  }
  if (index === -1) fail(`${doc.name} is not a service run by NSSM`);
  if (doc.action === 'remove') {
    list.splice(index, 1);
    return list;
  }
  if (doc.action === 'start' || doc.action === 'restart') {
    list[index] = { ...list[index], state: 'Running' };
    return list;
  }
  if (doc.action === 'stop') {
    list[index] = { ...list[index], state: 'Stopped' };
    return list;
  }
  list[index] = {
    ...list[index],
    ...doc.spec,
    name: list[index].name,
    state: list[index].state,
    account: list[index].account,
    self: list[index].self,
  };
  return list;
}

if (require.main === module) {
  const [command, file] = process.argv.slice(2);
  try {
    if (command !== 'validate' || !file) fail('Usage: node lib/nssm-doc.js validate <pending.json>');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    process.stdout.write(JSON.stringify(normalizeNssmAction(raw)));
  } catch (e) {
    console.error(e.message || 'Could not check the NSSM change');
    process.exit(1);
  }
}

module.exports = {
  normalizeNssmAction,
  assertNotSelf,
  writeJsonFile,
  sampleNssmServices,
  applyPreview,
};
