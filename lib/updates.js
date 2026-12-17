'use strict';

// Checks GitHub for a newer numbered release. The dashboard process only looks.
// On a Windows install, update.ps1 is the scheduled task that downloads and applies it.

const https = require('https');
const fs = require('fs');
const fsp = fs.promises;
const { writeJsonAtomic } = require('./util');

const DEFAULT_REPO = 'JaredScar/LocalServiceManager';
const CHECK_MS = 60 * 60 * 1000;
const VERSION_RE = /^\d+\.\d+\.\d+$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function clip(text) {
  return String(text || 'Unknown error').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function isReleaseVersion(value) {
  return VERSION_RE.test(String(value || ''));
}

function normalizeRepo(value) {
  const repo = String(value || '').trim();
  return REPO_RE.test(repo) ? repo : DEFAULT_REPO;
}

function compareVersions(a, b) {
  const pa = String(a).split('.').map((n) => Number(n));
  const pb = String(b).split('.').map((n) => Number(n));
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

function describeRelease(body, repo) {
  if (!body || typeof body !== 'object') throw new Error('GitHub did not return a release');
  if (!body.tag_name && body.message) throw new Error(clip(body.message));
  const tag = String(body.tag_name || '');
  const version = tag.replace(/^v/, '');
  if (!isReleaseVersion(version) || tag !== `v${version}`) throw new Error('Latest release is not a numbered version');
  if (body.draft || body.prerelease) throw new Error('Latest release is not a stable version');
  const assets = Array.isArray(body.assets) ? body.assets : [];
  const asset = assets.find((item) => item && item.name === 'LocalServiceManager.zip');
  const download = asset && typeof asset.browser_download_url === 'string' ? asset.browser_download_url : '';
  const expected = `https://github.com/${repo}/releases/download/${tag}/LocalServiceManager.zip`;
  // The release page can exist for a while before the zip is uploaded.
  if (download !== expected) {
    const err = new Error('The release zip is not attached yet.');
    err.code = 'ZIP_PENDING';
    throw err;
  }
  return {
    version,
    tag,
    download,
    releaseUrl: `https://github.com/${repo}/releases/tag/${tag}`,
  };
}

function fetchJson(url, redirectsLeft) {
  const left = redirectsLeft == null ? 2 : redirectsLeft;
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (e) {
      reject(e);
      return;
    }
    if (target.protocol !== 'https:' || target.hostname !== 'api.github.com') {
      reject(new Error('Unexpected release host'));
      return;
    }
    const req = https.request(target, {
      method: 'GET',
      timeout: 12000,
      headers: {
        'User-Agent': 'svcdash',
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }, (res) => {
      const code = res.statusCode || 0;
      if (code >= 300 && code < 400 && res.headers.location) {
        res.resume();
        if (left <= 0) {
          reject(new Error('Too many redirects'));
          return;
        }
        let next;
        try {
          next = new URL(res.headers.location, target);
        } catch (e) {
          reject(e);
          return;
        }
        fetchJson(next, left - 1).then(resolve, reject);
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        reject(new Error(`GitHub returned HTTP ${code}`));
        return;
      }
      const chunks = [];
      let size = 0;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) {
          fail(new Error('Release response was too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('Could not parse the GitHub release'));
        }
      });
      res.on('error', fail);
    });
    req.on('timeout', () => req.destroy(new Error('GitHub timed out')));
    req.on('error', reject);
    req.end();
  });
}

function readVersionSync(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (data && isReleaseVersion(data.version)) return data.version;
  } catch {
    /* a dev checkout or an install from before version.json */
  }
  return null;
}

async function readJsonBom(file) {
  const text = await fsp.readFile(file, 'utf8');
  return JSON.parse(text.replace(/^\uFEFF/, ''));
}

function messageFor(status) {
  if (status.phase === 'installing') {
    const target = status.taskTo || status.latest;
    if (target) return `Installing Service Dashboard ${target}. This page will reconnect in a moment.`;
  }
  if (status.phase === 'failed') {
    const why = status.error ? ` ${status.error}` : '';
    return `The update to ${status.taskTo || status.latest || 'the latest release'} did not finish.${why}`;
  }
  if (!status.behind || !status.latest) return null;
  if (!status.enabled) return `Service Dashboard ${status.latest} is published. Automatic updates are turned off in config.json.`;
  if (status.applies) return `Service Dashboard ${status.latest} is published. It installs within the hour, and the page restarts for a few seconds.`;
  return `Service Dashboard ${status.latest} is published. This copy does not install updates itself.`;
}

function createUpdates({ versionFile, cacheFile, taskFile, repo, enabled, applies, log }) {
  const version = readVersionSync(versionFile);
  let cache = null;
  let checking = null;
  let timer = null;
  let arm = null;
  let loaded = false;
  let loading = null;

  async function load() {
    try {
      const data = await readJsonBom(cacheFile);
      if (data && data.release && isReleaseVersion(data.release.version)) cache = data;
    } catch {
      cache = null;
    }
  }

  function taskStatus() {
    try {
      const data = JSON.parse(fs.readFileSync(taskFile, 'utf8').replace(/^\uFEFF/, ''));
      if (!data || typeof data !== 'object') return null;
      const phase = String(data.phase || '');
      if (!['current', 'installing', 'failed', 'disabled', 'waiting'].includes(phase)) return null;
      const at = Date.parse(data.at);
      if (!Number.isFinite(at)) return null;
      if (phase === 'installing' && Date.now() - at > 20 * 60 * 1000) return null;
      return {
        phase,
        at,
        error: data.error ? clip(data.error) : null,
        to: isReleaseVersion(data.to) ? data.to : null,
      };
    } catch {
      return null;
    }
  }

  function view() {
    const release = cache && cache.release && isReleaseVersion(cache.release.version) ? cache.release : null;
    const task = taskStatus();
    const latest = release ? release.version : null;
    const behind = Boolean(version && latest && compareVersions(latest, version) > 0);
    // A missing zip is recorded as a failure by older updaters. Once the zip
    // is actually on the release, that record is stale and the install can proceed.
    const zipWasNotReady = task && task.phase === 'failed' && /missing LocalServiceManager\.zip|not attached yet|does not have LocalServiceManager\.zip/i.test(task.error || '');
    // A failed download stays in updater.json until the next task run. If this
    // copy is already that version, the banner would otherwise stay up forever.
    const failedTarget = task && task.to ? task.to : latest;
    const failedStillMatters = Boolean(
      task && task.phase === 'failed'
      && !(zipWasNotReady && behind)
      && (!version || !failedTarget || compareVersions(failedTarget, version) > 0)
    );
    let phase = 'unknown';
    if (!enabled) phase = 'disabled';
    else if (task && task.phase === 'installing') phase = 'installing';
    else if (failedStillMatters) phase = 'failed';
    else if (behind) phase = 'available';
    else if (version && latest) phase = 'current';
    const status = {
      version,
      latest,
      behind,
      enabled: Boolean(enabled),
      applies: Boolean(applies && enabled),
      phase,
      checkedAt: cache && cache.checkedAt ? cache.checkedAt : null,
      error: phase === 'failed' && task && task.error ? task.error : (cache && cache.error ? cache.error : null),
      taskTo: task && task.to ? task.to : null,
      releaseUrl: behind && release ? release.releaseUrl : null,
    };
    status.message = messageFor(status);
    return status;
  }

  async function refresh() {
    const release = describeRelease(await fetchJson(`https://api.github.com/repos/${repo}/releases/latest`), repo);
    cache = { checkedAt: new Date().toISOString(), release, error: null };
    try {
      await writeJsonAtomic(cacheFile, cache);
    } catch (e) {
      log(`Could not save the update check: ${e.message}`);
    }
  }

  function ensureLoaded() {
    if (loaded) return Promise.resolve();
    if (!loading) {
      loading = load()
        .catch(() => {})
        .finally(() => {
          loaded = true;
          loading = null;
        });
    }
    return loading;
  }

  function check(force) {
    if (!loaded) return ensureLoaded().then(() => check(force));
    const age = cache && cache.checkedAt ? Date.now() - Date.parse(cache.checkedAt) : Infinity;
    const zipPending = Boolean(cache && cache.error && cache.error.indexOf('not attached yet') !== -1);
    const fresh = Boolean(cache && cache.release && !cache.error && age < CHECK_MS);
    const recentError = Boolean(cache && cache.error && age < (zipPending ? 2 * 60 * 1000 : CHECK_MS));
    if (!force && (fresh || recentError)) return Promise.resolve(view());
    if (checking && !force) return checking.then(() => view());
    const run = (async () => {
      try {
        await refresh();
      } catch (e) {
        const message = clip(e.message);
        log(`Update check failed: ${message}`);
        cache = {
          checkedAt: new Date().toISOString(),
          release: cache && cache.release ? cache.release : null,
          error: message,
        };
        try {
          await writeJsonAtomic(cacheFile, cache);
        } catch {
          /* the page can still show the version it already knows */
        }
      }
      return view();
    })();
    checking = run.finally(() => {
      checking = null;
    });
    return checking;
  }

  function start() {
    arm = setTimeout(() => {
      check(false).catch((e) => log(`Update check failed: ${e.message}`));
    }, 8000);
    timer = setInterval(() => {
      check(false).catch((e) => log(`Update check failed: ${e.message}`));
    }, CHECK_MS);
    if (arm.unref) arm.unref();
    if (timer.unref) timer.unref();
  }

  function stop() {
    clearTimeout(arm);
    clearInterval(timer);
  }

  return { start, stop, check, view, version };
}

module.exports = {
  DEFAULT_REPO,
  compareVersions,
  describeRelease,
  isReleaseVersion,
  normalizeRepo,
  createUpdates,
};
