const { alink } = window;
const $ = (id) => document.getElementById(id);

const message = $('message');
function say(text, kind = '') {
  message.textContent = text;
  message.className = `message ${kind}`;
}

const labelOf = (d) => d.model || d.serial;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

function button(text, onClick, cls = '') {
  const b = el('button', { type: 'button', textContent: text, className: cls });
  b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      await onClick();
    } catch (err) {
      say(cleanError(err), 'err');
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

// Errors from ipcRenderer.invoke arrive as "Error invoking remote method '...': Error: <msg>".
const cleanError = (err) => String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

const STATE_TEXT = {
  device: null,
  unauthorized: 'Check your phone and tap "Allow" on the debugging prompt.',
  offline: 'Offline. Check that the phone is awake and on the same Wi-Fi.',
  authorizing: 'Waiting for permission on the phone…',
};

function renderDevices({ devices, nearby }) {
  const list = $('devices');
  list.replaceChildren();
  for (const d of devices) {
    const ready = d.state === 'device';
    const sub = STATE_TEXT[d.state] ?? (ready ? (d.wireless ? 'Wi-Fi' : 'USB cable') : d.state);
    const actions = el('div', { className: 'actions' });
    if (ready) {
      actions.append(button(d.mirroring ? 'Show' : 'Open', () => alink.openMirror(d.serial, labelOf(d)), 'primary'));
    }
    if (d.wireless) {
      actions.append(button('Disconnect', async () => {
        await alink.disconnect(d.serial);
        refresh();
      }));
    }
    list.append(el('li', { className: 'device' },
      el('span', { className: `dot ${ready ? '' : 'warn'}` }),
      el('div', { className: 'info' },
        el('div', { className: 'name', textContent: labelOf(d) }),
        el('div', { className: 'sub', textContent: d.mirroring ? `${sub} · open in a window` : sub })),
      actions));
  }
  $('no-devices').hidden = devices.length > 0;

  // Phones advertising wireless debugging that adb isn't connected to yet.
  const connected = new Set(devices.map((d) => d.serial));
  const fresh = nearby.filter((s) => ![...connected].some((serial) => serial === s.address || serial.startsWith(s.name)));
  const nearbyList = $('nearby');
  nearbyList.replaceChildren(...fresh.map((s) => el('li', { className: 'device' },
    el('span', { className: 'dot off' }),
    el('div', { className: 'info' },
      el('div', { className: 'name', textContent: s.address }),
      el('div', { className: 'sub', textContent: s.name })),
    el('div', { className: 'actions' }, button('Connect', async () => {
      say(`Connecting to ${s.address}…`);
      await alink.connect(s.address);
      say('Connected.', 'ok');
      refresh();
    })))));
  $('nearby-wrap').hidden = fresh.length === 0;
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    renderDevices(await alink.listDevices());
  } catch (err) {
    say(cleanError(err), 'err');
  } finally {
    refreshing = false;
  }
}

// ---------- adb setup ----------

async function checkAdb() {
  const { adbPath, serverReady } = await alink.adbStatus();
  $('adb-missing').hidden = Boolean(adbPath);
  if (!serverReady) say('The phone-side component is missing. Run "npm install" (or "npm run fetch-server") and restart A-Link.', 'err');
  return Boolean(adbPath);
}

$('download-adb').addEventListener('click', async (e) => {
  const b = e.currentTarget;
  b.disabled = true;
  b.textContent = 'Downloading…';
  try {
    await alink.downloadAdb();
    await checkAdb();
    say('Ready. Now add your phone.', 'ok');
    refresh();
  } catch (err) {
    say(cleanError(err), 'err');
  } finally {
    b.disabled = false;
    b.textContent = 'Download it';
  }
});

// ---------- pairing ----------

$('show-qr').addEventListener('click', async () => {
  try {
    const { qr } = await alink.startQrPairing();
    $('qr').src = qr;
    $('qr-figure').hidden = false;
    $('show-qr').hidden = true;
    setQrStatus('Waiting for your phone to scan…');
    clearTimeout(slowTimer);
    $('qr-slow').hidden = true;
    slowTimer = setTimeout(() => {
      $('qr-slow').hidden = false;
      $('pair-form').closest('details').open = true;
    }, 25000);
  } catch (err) {
    say(cleanError(err), 'err');
  }
});

let slowTimer = null;

function setQrStatus(text, kind = '') {
  const s = $('qr-status');
  s.textContent = text;
  s.className = kind;
}

alink.onPairStatus(({ state, message: text }) => {
  clearTimeout(slowTimer);
  $('qr-slow').hidden = state !== 'error';
  if (state === 'error') {
    setQrStatus(text, 'err');
    $('show-qr').hidden = false;
    $('show-qr').textContent = 'Try again';
  } else if (state === 'done') {
    setQrStatus('Connected! Open it from "Your devices".', 'ok');
    setTimeout(() => {
      $('qr-figure').hidden = true;
      $('show-qr').hidden = false;
      $('show-qr').textContent = 'Show QR code';
    }, 4000);
    refresh();
  } else {
    setQrStatus(text);
  }
});

$('pair-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = e.submitter;
  submit.disabled = true;
  say('Pairing…');
  try {
    await alink.pairWithCode($('pair-address').value.trim(), $('pair-code').value.trim());
    say('Paired and connected.', 'ok');
    $('pair-code').value = '';
    refresh();
  } catch (err) {
    say(cleanError(err), 'err');
  } finally {
    submit.disabled = false;
  }
});

$('connect-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = e.submitter;
  submit.disabled = true;
  say('Connecting…');
  try {
    await alink.connect($('connect-address').value.trim());
    say('Connected.', 'ok');
    refresh();
  } catch (err) {
    say(cleanError(err), 'err');
  } finally {
    submit.disabled = false;
  }
});

$('refresh').addEventListener('click', refresh);
alink.onDevicesChanged(refresh);

(async () => {
  if (await checkAdb()) refresh();
  setInterval(async () => {
    if (!$('adb-missing').hidden) return;
    refresh();
  }, 3000);
})();
