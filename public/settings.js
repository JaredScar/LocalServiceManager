'use strict';

// Settings editor. Values from the server are written with textContent or input.value.

(() => {
  const { $, el, api, postJson, toast, registerPage } = SD;

  let meta = null;
  let timer = null;

  function lines(text) {
    return String(text || '').split(/\n/).map((line) => line.trim()).filter(Boolean);
  }

  function field(label, control, help) {
    const wrap = el('label', 'field');
    wrap.append(el('span', null, label), control);
    if (help) wrap.append(el('span', null, help));
    return wrap;
  }

  function textInput(value, attrs) {
    const node = el('input');
    node.type = 'text';
    node.value = value || '';
    node.autocomplete = 'off';
    node.spellcheck = false;
    if (attrs) Object.entries(attrs).forEach(([key, val]) => { node[key] = val; });
    return node;
  }

  function area(value, rows) {
    const node = el('textarea');
    node.rows = rows || 3;
    node.value = value || '';
    node.spellcheck = false;
    return node;
  }

  function check(label, checked) {
    const wrap = el('label', 'check');
    const input = el('input');
    input.type = 'checkbox';
    input.checked = Boolean(checked);
    wrap.append(input, document.createTextNode(label));
    wrap._input = input;
    return wrap;
  }

  function card(title, help) {
    const section = el('section', 'card');
    const head = el('div');
    head.append(el('h3', null, title));
    if (help) head.append(el('p', 'muted small', help));
    section.append(el('div', 'card-top', null));
    section.firstChild.append(head);
    return section;
  }

  function setNote(data) {
    const note = $('settings-note');
    let text = '';
    if (data.phase === 'failed') text = data.error || 'The last save did not apply.';
    else if (data.phase === 'pending' || data.phase === 'applying') text = 'These settings are waiting to be applied. The dashboard will restart when that finishes.';
    else if (data.message) text = data.message;
    note.textContent = text;
    note.hidden = !text;
    note.className = data.phase === 'failed' ? 'form-error' : 'muted';
  }

  function addService(service) {
    const box = el('div', 'subcard svc-edit');
    const name = textInput(service.name);
    const label = textInput(service.label || service.name);
    const logs = area((service.logs || []).join('\n'), 3);
    const note = textInput(service.confirmNote || '');
    const control = check('Can start, stop, and restart', service.control !== false);
    const remove = el('button', 'btn btn-xs', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => {
      if ($('set-services').querySelectorAll('.svc-edit').length <= 1) {
        toast('Keep at least one service.', 'warn');
        return;
      }
      box.remove();
    });
    const top = el('div', 'subcard-top');
    top.append(el('strong', null, service.name || 'New service'), remove);
    const row = el('div', 'field-row');
    row.append(field('Windows service name', name), field('Label', label));
    box.append(top, row, field('Log files or folders, one per line', logs, 'Use a full path, such as C:/apps/Caddy/logs.'), field('Confirmation note', note), control);
    box._name = name;
    box._label = label;
    box._logs = logs;
    box._note = note;
    box._control = control._input;
    name.addEventListener('input', () => { top.querySelector('strong').textContent = name.value.trim() || 'New service'; });
    $('set-services').append(box);
  }

  function addSite(site) {
    const row = el('div', 'repeat-item site-edit');
    const name = textInput(site.name);
    const url = textInput(site.url);
    const remove = el('button', 'btn btn-xs', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => row.remove());
    row.append(field('Name', name), field('URL', url), remove);
    row._name = name;
    row._url = url;
    $('set-sites').append(row);
  }

  function productOptions(selected) {
    const list = (meta && meta.products) || [];
    const select = el('select');
    const ids = new Set(list.map((item) => item.id));
    if (selected && !ids.has(selected)) {
      const extra = el('option', null, selected);
      extra.value = selected;
      select.append(extra);
    }
    list.forEach((item) => {
      const option = el('option', null, item.label);
      option.value = item.id;
      select.append(option);
    });
    if (selected) select.value = selected;
    return select;
  }

  function addPatch(item) {
    const row = el('div', 'repeat-item patch-edit');
    const id = productOptions(item && item.id);
    const exe = textInput(item && item.exe);
    const remove = el('button', 'btn btn-xs', 'Remove');
    remove.type = 'button';
    remove.addEventListener('click', () => row.remove());
    row.append(field('Program', id), field('Exe path, if it is not on PATH', exe), remove);
    row._id = id;
    row._exe = exe;
    $('set-patches').append(row);
  }

  function render(data) {
    meta = data;
    const config = data.config || {};
    $('settings-lead').textContent = data.mode === 'service'
      ? 'Save replaces config.json and restarts the dashboard. History, collected data, and logs stay.'
      : 'Save replaces config.json. Restart the dashboard to use the new settings.';
    setNote(data);
    const root = $('settings-form');
    root.replaceChildren();

    const address = card('Address', 'The page listens on this computer. Allowed hosts are the names this browser may use.');
    const host = textInput(config.host);
    const port = textInput(config.port);
    port.inputMode = 'numeric';
    const hosts = area((config.allowedHosts || []).join('\n'), 3);
    const allow = check('Allow start, stop, and restart', config.allowControl !== false);
    const self = textInput(config.self || 'svcdash');
    const hostRow = el('div', 'field-row');
    hostRow.append(
      field('Listen address', host, '127.0.0.1 keeps the page on this computer. 0.0.0.0 listens on every address.'),
      field('Port', port),
    );
    address.append(
      hostRow,
      field('Allowed hosts, one per line', hosts, 'Leave this empty to skip the check. If you fill it in, include the address in the browser bar, such as 127.0.0.1:3090.'),
      field('This dashboard\'s service name', self, 'That service cannot be started or stopped from the page.'),
      allow,
    );
    address._host = host;
    address._port = port;
    address._hosts = hosts;
    address._allow = allow._input;
    address._self = self;
    address.id = 'set-address';

    const services = card('Services', 'Names are the Windows service names. Log paths are read by the dashboard after the next save.');
    const serviceList = el('div', 'field-stack');
    serviceList.id = 'set-services';
    const addServiceBtn = el('button', 'btn btn-sm', 'Add service');
    addServiceBtn.type = 'button';
    addServiceBtn.addEventListener('click', () => addService({ name: '', label: '', logs: [], control: true }));
    services.append(serviceList, addServiceBtn);

    const sites = card('Sites', 'Each URL is checked about once a minute.');
    const siteList = el('div', 'repeat');
    siteList.id = 'set-sites';
    const addSiteBtn = el('button', 'btn btn-sm', 'Add site');
    addSiteBtn.type = 'button';
    addSiteBtn.addEventListener('click', () => addSite({ name: '', url: 'https://' }));
    sites.append(siteList, addSiteBtn);

    const security = card('Security', 'Home addresses are labeled "you" and left out of the attack counts.');
    const ips = area((config.trustedIps || []).join('\n'), 3);
    const ports = area((config.expectedPublicPorts || []).join('\n'), 3);
    const maria = textInput(config.attackSources && config.attackSources.mariadbLog);
    const caddy = textInput(config.attackSources && config.attackSources.caddyLogs);
    security.append(
      field('Home IP addresses, one per line', ips),
      field('Expected public ports, one per line', ports, 'For example 443/tcp. Anything else reachable from the internet is flagged.'),
      field('MariaDB error log', maria),
      field('Caddy log folder', caddy),
    );
    security._ips = ips;
    security._ports = ports;
    security._maria = maria;
    security._caddy = caddy;

    const notify = card('Notifications', 'Leave the address empty to stay silent. Discord, Slack, and ntfy addresses are recognized.');
    const notifyUrl = textInput(config.notify && config.notify.url);
    const token = textInput(config.notify && config.notify.token);
    token.type = 'password';
    token.autocomplete = 'new-password';
    notify.append(field('Address', notifyUrl), field('Token', token, 'Sent as a bearer token when the receiver needs one.'));
    notify._url = notifyUrl;
    notify._token = token;

    const updates = card('Updates', 'A Windows install checks GitHub about once an hour.');
    const enabled = check('Install newer releases', !config.updates || config.updates.enabled !== false);
    const repo = textInput(config.updates && config.updates.repo);
    updates.append(enabled, field('GitHub repository', repo, 'Leave empty for JaredScar/LocalServiceManager.'));
    updates._enabled = enabled._input;
    updates._repo = repo;

    const patches = card('Patches', 'Leave this on automatic to track programs the dashboard can find.');
    const custom = check('Choose the programs myself', Array.isArray(config.patches));
    const patchList = el('div', 'repeat');
    patchList.id = 'set-patches';
    patchList.hidden = !custom._input.checked;
    const addPatchBtn = el('button', 'btn btn-sm', 'Add program');
    addPatchBtn.type = 'button';
    addPatchBtn.hidden = patchList.hidden;
    custom._input.addEventListener('change', () => {
      patchList.hidden = !custom._input.checked;
      addPatchBtn.hidden = patchList.hidden;
    });
    addPatchBtn.addEventListener('click', () => addPatch(null));
    patches.append(custom, patchList, addPatchBtn);
    patches._custom = custom._input;

    root.append(address, services, sites, security, notify, updates, patches);
    root._address = address;
    root._security = security;
    root._notify = notify;
    root._updates = updates;
    root._patches = patches;

    (config.services || []).forEach(addService);
    if (!$('set-services').children.length) addService({ name: '', label: '', logs: [], control: true });
    (config.sites || []).forEach(addSite);
    (config.patches || []).forEach(addPatch);
    $('settings-save').disabled = false;

    const again = el('button', 'btn btn-primary', 'Save');
    again.type = 'button';
    again.addEventListener('click', save);
    root.append(again);
  }

  function collect() {
    const address = $('settings-form')._address;
    const security = $('settings-form')._security;
    const notify = $('settings-form')._notify;
    const updates = $('settings-form')._updates;
    const patchesOn = $('settings-form')._patches._custom.checked;
    const config = {
      host: address._host.value.trim(),
      port: Number(address._port.value.trim()),
      allowedHosts: lines(address._hosts.value),
      allowControl: address._allow.checked,
      self: address._self.value.trim(),
      trustedIps: lines(security._ips.value),
      expectedPublicPorts: lines(security._ports.value),
      sites: [...$('set-sites').querySelectorAll('.site-edit')].map((row) => ({
        name: row._name.value.trim(),
        url: row._url.value.trim(),
      })).filter((site) => site.name || site.url),
      attackSources: {
        mariadbLog: security._maria.value.trim(),
        caddyLogs: security._caddy.value.trim(),
      },
      notify: {
        url: notify._url.value.trim(),
        token: notify._token.value,
      },
      updates: {
        enabled: updates._enabled.checked,
        repo: updates._repo.value.trim(),
      },
      services: [...$('set-services').querySelectorAll('.svc-edit')].map((row) => {
        const service = {
          name: row._name.value.trim(),
          label: row._label.value.trim(),
          logs: lines(row._logs.value),
        };
        if (!row._control.checked) service.control = false;
        if (row._note.value.trim()) service.confirmNote = row._note.value.trim();
        return service;
      }),
    };
    if (patchesOn) {
      config.patches = [...$('set-patches').querySelectorAll('.patch-edit')].map((row) => {
        const item = { id: row._id.value };
        if (row._exe.value.trim()) item.exe = row._exe.value.trim();
        return item;
      });
    }
    return config;
  }

  async function save() {
    const button = $('settings-save');
    button.disabled = true;
    try {
      const result = await postJson('/api/config', { config: collect() });
      toast(result.message || 'Saved.', 'ok');
      setNote({ phase: result.phase, message: result.message });
      if (meta) meta.phase = result.phase;
    } catch (e) {
      toast(e.message || 'Could not save settings', 'bad');
      setNote({ phase: 'failed', error: e.message });
    } finally {
      button.disabled = false;
    }
  }

  async function load() {
    const data = await api('/api/config');
    render(data);
  }

  async function watch() {
    if (document.hidden || !meta) return;
    if (meta.phase !== 'pending' && meta.phase !== 'applying') return;
    try {
      const data = await api('/api/config');
      if (data.phase === meta.phase && data.error === meta.error) return;
      meta.phase = data.phase;
      meta.error = data.error;
      setNote(data);
      if (data.phase === 'applied') toast('Settings are in use.', 'ok');
    } catch {
      /* the connection banner covers a restart */
    }
  }

  $('settings-save').disabled = true;
  $('settings-save').addEventListener('click', save);

  registerPage('settings', {
    show() {
      load().catch((e) => {
        $('settings-lead').textContent = 'Settings could not be loaded.';
        setNote({ phase: 'failed', error: e.message });
      });
      timer = setInterval(watch, 3000);
    },
    hide() {
      clearInterval(timer);
      timer = null;
    },
  });
})();
