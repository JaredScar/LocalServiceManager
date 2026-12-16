'use strict';

// NSSM services. Values from the server are written with textContent or input.value.

(() => {
  const { $, el, api, postJson, toast, registerPage } = SD;

  const STARTUPS = [
    ['auto', 'Automatic'],
    ['delayed', 'Automatic (delayed)'],
    ['manual', 'Manual'],
    ['disabled', 'Disabled'],
  ];
  const EXITS = [
    ['Restart', 'Restart the program'],
    ['Exit', 'Stop the service'],
    ['Ignore', 'Do nothing'],
    ['Suicide', 'Kill the program and stop the service'],
  ];

  let data = null;
  let selected = '';
  let installing = false;
  let dirty = false;
  let formStamp = '';
  let timer = null;
  let query = '';

  function lines(text) {
    return String(text || '').split(/\n/).map((line) => line.trim()).filter(Boolean);
  }

  function baseName(filePath) {
    const parts = String(filePath || '').split(/[\\/]/);
    return parts[parts.length - 1] || '';
  }

  function current() {
    if (!data || installing) return null;
    return (data.services || []).find((service) => service.name === selected) || null;
  }

  function field(label, control, help) {
    const wrap = el('label', 'field');
    wrap.append(el('span', null, label), control);
    if (help) wrap.append(el('span', 'muted small', help));
    return wrap;
  }

  function textInput(value) {
    const node = el('input');
    node.type = 'text';
    node.value = value || '';
    node.autocomplete = 'off';
    node.spellcheck = false;
    node.addEventListener('input', () => { dirty = true; });
    return node;
  }

  function numberInput(value) {
    const node = el('input');
    node.type = 'number';
    node.min = '0';
    node.step = '1';
    node.value = value == null ? '' : String(value);
    node.addEventListener('input', () => { dirty = true; });
    return node;
  }

  function area(value, rows) {
    const node = el('textarea');
    node.rows = rows || 4;
    node.value = value || '';
    node.spellcheck = false;
    node.addEventListener('input', () => { dirty = true; });
    return node;
  }

  function selectInput(options, value) {
    const node = el('select');
    options.forEach(([id, label]) => {
      const option = el('option', null, label);
      option.value = id;
      node.append(option);
    });
    node.value = value || options[0][0];
    node.addEventListener('change', () => { dirty = true; });
    return node;
  }

  function check(label, checked) {
    const wrap = el('label', 'check');
    const input = el('input');
    input.type = 'checkbox';
    input.checked = Boolean(checked);
    input.addEventListener('change', () => { dirty = true; });
    wrap.append(input, document.createTextNode(label));
    wrap._input = input;
    return wrap;
  }

  function ask(title, body, okText, danger) {
    return new Promise((resolve) => {
      const dlg = $('confirm');
      $('confirm-title').textContent = title;
      $('confirm-body').textContent = body;
      $('confirm-deps').hidden = true;
      $('confirm-note').hidden = true;
      const ok = $('confirm-ok');
      ok.textContent = okText;
      ok.className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
      dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true });
      dlg.returnValue = '';
      dlg.showModal();
      ok.focus();
    });
  }

  function leadText() {
    const count = data && data.services ? data.services.length : 0;
    const noun = count === 1 ? '1 service' : `${count} services`;
    if (!data) return 'Programs Windows starts through NSSM.';
    if (data.mode === 'preview') return `${noun}. Sample data. This copy does not change Windows.`;
    if (data.mode === 'service') return `${noun}. Windows applies changes. The dashboard service stays read-only.`;
    return `${noun}. This copy runs nssm itself, so it needs to be an administrator.`;
  }

  function noteText() {
    if (!data) return '';
    if (data.error) return data.error;
    if (data.phase === 'failed') return data.statusError || 'The last change did not apply.';
    if (data.phase === 'pending' || data.phase === 'applying') return 'Windows is applying this change.';
    const count = data.services ? data.services.length : 0;
    if (!count && data.mode === 'service' && !data.generatedAt) return 'Looking up NSSM services. This can take a few seconds.';
    return '';
  }

  function paintNote() {
    const note = $('nssm-note');
    const text = noteText();
    note.textContent = text;
    note.hidden = !text;
    note.className = data && (data.error || data.phase === 'failed') ? 'form-error' : 'muted';
    $('nssm-lead').textContent = leadText();
  }

  function paintState() {
    const pill = $('nssm-state');
    const service = current();
    if (!pill || !service) return;
    pill.textContent = service.state || 'Unknown';
    pill.className = 'pill ' + (service.state === 'Running' ? 'ok' : service.state === 'Stopped' ? 'bad' : 'dim');
  }

  function renderList() {
    const list = $('nssm-list');
    list.replaceChildren();
    const q = query.trim().toLowerCase();
    const visible = (data && data.services ? data.services : []).filter((service) => {
      if (!q) return true;
      return `${service.displayName} ${service.name} ${service.application}`.toLowerCase().includes(q);
    });
    if (!visible.length) {
      list.append(el('p', 'muted small', data && data.services && data.services.length ? 'No matching services.' : 'No NSSM services yet.'));
      return;
    }
    visible.forEach((service) => {
      const row = el('button', 'svc-row' + (service.name === selected && !installing ? ' on' : '') + (service.state === 'Stopped' ? ' down' : ''));
      row.type = 'button';
      const grow = el('span', 'grow');
      const program = baseName(service.application) || 'No program';
      grow.append(el('strong', null, service.displayName || service.name), el('span', 'sub', `${service.name} · ${program}`));
      const dot = service.state === 'Running' ? 'ok' : service.state === 'Stopped' ? 'bad' : 'dim';
      row.append(el('span', 'dot ' + dot), grow);
      if (service.self) row.append(el('span', 'pill dim', 'Dashboard'));
      else if (service.state === 'Stopped') row.append(el('span', 'pill bad', 'Stopped'));
      row.addEventListener('click', () => {
        installing = false;
        selected = service.name;
        dirty = false;
        formStamp = '';
        location.hash = `#/nssm/${encodeURIComponent(service.name)}`;
        renderList();
        renderDetail();
      });
      list.append(row);
    });
  }

  function specFrom(form) {
    return {
      displayName: form.displayName.value.trim(),
      description: form.description.value.trim(),
      application: form.application.value.trim(),
      parameters: form.parameters.value.trim(),
      directory: form.directory.value.trim(),
      stdout: form.stdout.value.trim(),
      stderr: form.stderr.value.trim(),
      rotateFiles: form.rotateFiles.checked,
      rotateOnline: form.rotateOnline.checked,
      rotateBytes: form.rotateBytes.value === '' ? '' : Number(form.rotateBytes.value),
      startup: form.startup.value,
      exit: form.exit.value,
      restartDelay: form.restartDelay.value === '' ? '' : Number(form.restartDelay.value),
      throttle: form.throttle.value === '' ? '' : Number(form.throttle.value),
      environment: lines(form.environment.value),
    };
  }

  function renderDetail() {
    const detail = $('nssm-detail');
    if (!data) {
      detail.hidden = true;
      return;
    }
    const service = installing ? null : current();
    if (!installing && !service) {
      detail.hidden = true;
      formStamp = '';
      return;
    }
    detail.hidden = false;
    const stamp = `${installing}:${service ? JSON.stringify(service) : ''}:${data ? data.phase : ''}:${data ? data.error : ''}`;
    if (stamp === formStamp) {
      paintState();
      return;
    }
    formStamp = stamp;
    const locked = Boolean(service && service.self) || !data.canControl;
    const spec = service || {
      displayName: '',
      description: '',
      application: '',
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
    };

    const title = $('nssm-title');
    title.textContent = installing ? 'Install a service' : (service.displayName || service.name);
    const pill = $('nssm-state');
    if (installing) {
      pill.hidden = true;
    } else {
      pill.hidden = false;
      pill.textContent = service.state || 'Unknown';
      pill.className = 'pill ' + (service.state === 'Running' ? 'ok' : service.state === 'Stopped' ? 'bad' : 'dim');
    }
    const meta = $('nssm-meta');
    if (installing) meta.textContent = 'The new service runs as LocalSystem and stays stopped until you start it.';
    else if (service.self) meta.textContent = 'This is the dashboard. Change it from Windows, not from this page.';
    else meta.textContent = service.account ? `Runs as ${service.account}` : '';

    const actions = $('nssm-actions');
    actions.replaceChildren();
    if (service && !service.self && data.canControl) {
      const add = (action, label, primary) => {
        const button = el('button', 'btn' + (primary ? ' btn-primary' : ''), label);
        button.type = 'button';
        button.addEventListener('click', () => runServiceAction(service, action));
        actions.append(button);
      };
      if (service.state === 'Stopped') add('start', 'Start', true);
      else add('restart', 'Restart', false);
      if (service.state !== 'Stopped') add('stop', 'Stop', false);
    }

    const form = el('div', 'field-stack');
    const name = textInput(service ? service.name : '');
    name.disabled = !installing;
    if (installing) name.placeholder = 'gitea';
    const displayName = textInput(spec.displayName);
    const description = textInput(spec.description);
    const application = textInput(spec.application);
    application.placeholder = 'C:/apps/gitea/gitea.exe';
    const parameters = textInput(spec.parameters);
    const directory = textInput(spec.directory);
    const stdout = textInput(spec.stdout);
    const stderr = textInput(spec.stderr);
    const startup = selectInput(STARTUPS, spec.startup);
    const exit = selectInput(EXITS, spec.exit);
    const rotateFiles = check('Rotate logs when they pass the size below', spec.rotateFiles !== false);
    const rotateOnline = check('Rotate while the service is running', spec.rotateOnline !== false);
    const rotateBytes = numberInput(spec.rotateBytes);
    const restartDelay = numberInput(spec.restartDelay);
    const throttle = numberInput(spec.throttle);
    const environment = area((spec.environment || []).join('\n'), 4);
    const controls = [
      name, displayName, description, application, parameters, directory, stdout, stderr,
      startup, exit, rotateBytes, restartDelay, throttle, environment,
      rotateFiles._input, rotateOnline._input,
    ];
    if (locked) controls.forEach((node) => { node.disabled = true; });

    if (installing) form.append(field('Windows service name', name, 'Letters, numbers, spaces, and . _ - + & ( ).'));
    form.append(
      field('Display name', displayName),
      field('Description', description),
      field('Program', application, 'Full path to an .exe file.'),
      field('Arguments', parameters),
      field('Directory', directory),
      field('Startup', startup),
      el('div', 'field-row'),
    );
    const logs = form.lastChild;
    logs.append(field('Stdout log', stdout), field('Stderr log', stderr));
    form.append(rotateFiles, rotateOnline, field('Rotate size (bytes)', rotateBytes));
    const when = el('div', 'field-row');
    when.append(
      field('When the program exits', exit),
      field('Restart delay (ms)', restartDelay),
    );
    form.append(when, field('Restart throttle (ms)', throttle, 'NSSM stops restarting the program if it dies again within this many milliseconds.'));
    form.append(field('Environment', environment, 'One KEY=VALUE per line.'));

    const buttons = el('div', 'form-actions');
    if (!locked) {
      const save = el('button', 'btn btn-primary', installing ? 'Install' : 'Save');
      save.type = 'button';
      save.addEventListener('click', () => saveForm({
        name, displayName, description, application, parameters, directory, stdout, stderr,
        startup, exit, rotateFiles: rotateFiles._input, rotateOnline: rotateOnline._input,
        rotateBytes, restartDelay, throttle, environment,
      }));
      buttons.append(save);
      if (service && !service.self) {
        const remove = el('button', 'btn btn-danger', 'Remove');
        remove.type = 'button';
        remove.addEventListener('click', () => removeService(service));
        buttons.append(remove);
      }
    }
    form.append(buttons);
    $('nssm-form').replaceChildren(form);
    dirty = false;
  }

  async function reload(forceForm) {
    try {
      data = await api('/api/nssm');
    } catch (e) {
      $('nssm-lead').textContent = 'The NSSM list could not be loaded.';
      const note = $('nssm-note');
      note.textContent = e.message || 'Could not load NSSM services';
      note.hidden = false;
      note.className = 'form-error';
      return;
    }
    const services = data.services || [];
    if (installing) {
      /* keep the install form open */
    } else if (selected && !services.some((service) => service.name === selected)) {
      selected = '';
    }
    if (!installing && !selected && services.length) {
      const hash = decodeURIComponent(location.hash.slice(1)).split('/');
      const fromHash = hash[1] === 'nssm' ? hash[2] : '';
      const hashed = fromHash && services.find((service) => service.name === fromHash);
      const preferred = services.find((service) => !service.self) || services[0];
      selected = hashed ? hashed.name : preferred.name;
    }
    renderList();
    paintNote();
    $('nssm-install').disabled = !data.canControl;
    if (forceForm) formStamp = '';
    if (forceForm || !dirty) renderDetail();
    else paintState();
  }

  async function send(body) {
    const result = await postJson('/api/nssm', body);
    data = result;
    dirty = false;
    formStamp = '';
    if (body.action === 'install') {
      installing = false;
      selected = body.name;
      location.hash = `#/nssm/${encodeURIComponent(body.name)}`;
    }
    if (body.action === 'remove') {
      selected = '';
      location.hash = '#/nssm';
    }
    renderList();
    paintNote();
    renderDetail();
    if (result.message) toast(result.message, 'ok');
  }

  async function saveForm(form) {
    const spec = specFrom(form);
    const name = installing ? form.name.value.trim() : selected;
    if (installing && !name) {
      toast('Enter a service name.', 'warn');
      return;
    }
    try {
      await send({ action: installing ? 'install' : 'edit', name, spec });
    } catch (e) {
      toast(e.message || 'Could not save the service', 'bad');
    }
  }

  async function runServiceAction(service, action) {
    const title = action === 'start' ? 'Start' : action === 'stop' ? 'Stop' : 'Restart';
    const body = action === 'start'
      ? `This starts ${service.displayName || service.name}.`
      : action === 'stop'
        ? 'It stays stopped until you start it again.'
        : 'It stops and starts again. Open connections drop for a moment.';
    if (!(await ask(`${title} ${service.displayName || service.name}?`, body, title, action !== 'start'))) return;
    try {
      await send({ action, name: service.name });
    } catch (e) {
      toast(e.message || `${title} failed`, 'bad');
    }
  }

  async function removeService(service) {
    const ok = await ask(
      `Remove ${service.displayName || service.name}?`,
      'Windows removes the service. The program files stay where they are.',
      'Remove',
      true
    );
    if (!ok) return;
    try {
      await send({ action: 'remove', name: service.name });
    } catch (e) {
      toast(e.message || 'Could not remove the service', 'bad');
    }
  }

  $('nssm-install').addEventListener('click', () => {
    if (!data) return;
    if (!data.canControl) {
      toast('Control is turned off in config.json.', 'warn');
      return;
    }
    installing = true;
    dirty = false;
    formStamp = '';
    renderList();
    renderDetail();
    const name = document.querySelector('#nssm-form input');
    if (name) name.focus();
  });
  $('nssm-search').addEventListener('input', () => {
    query = $('nssm-search').value;
    renderList();
  });

  registerPage('nssm', {
    show() {
      const hash = decodeURIComponent(location.hash.slice(1)).split('/');
      const fromHash = hash[1] === 'nssm' ? hash[2] : '';
      if (fromHash) {
        selected = fromHash;
        installing = false;
      }
      reload(true);
      timer = setInterval(() => {
        if (!document.hidden) reload(false);
      }, 5000);
    },
    hide() {
      clearInterval(timer);
      timer = null;
    },
    refresh() {
      reload(false);
    },
  });
})();
