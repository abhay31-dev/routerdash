'use strict';

// ── Constants ─────────────────────────────────────────────────────────────────
const INTERVAL    = 5000;
const HISTORY_MAX = 60;   // 5 min at 5s
const EC2_BASE    = '';   // same origin
const CONFIRM_DELAY = 30000;
const LS_KEY      = 'routerdash_creds';
const LS_CONFIRMED = 'routerdash_confirmed';
const LS_TRUSTED  = 'routerdash_trusted_hosts';

const KNOWN_PATHS = [
  '/api/deviceinfo','/api/wandev/optical','/api/wans/',
  '/api/wans/1/ipaddrs/1','/api/wans/1/ip6addrs/1',
  '/api/lans/1/ipaddrs/1','/api/lans/1/hosts/',
  '/api/landev/wifiradios','/api/landev/wifiradios/1/ssids/',
  '/api/landev/wifiradios/2/ssids/','/api/landev/ethernets',
  '/api/wans/2/ipaddrs/1','/api/wans/3/ipaddrs/1',
  '/api/wan','/api/wan/status','/api/wan/info',
  '/api/system','/api/system/info','/api/system/status',
  '/api/device','/api/device/info','/api/device/status',
  '/api/pon','/api/pon/status','/api/optical',
  '/api/wifi','/api/wifi/status','/api/wifi/clients',
  '/api/network','/api/network/status',
  '/api/lan','/api/lan/status','/api/lan/clients',
  '/api/status','/api/info','/api/hardware',
  '/goform/getStatus','/goform/getSysInfo','/goform/getWanStatus',
];

const SPARK_COLORS = {cpu:'#3b82f6',mem:'#8b5cf6',dl:'#06b6d4',opt:'#ec4899'};

// ── State ─────────────────────────────────────────────────────────────────────
let S = {
  base:'', user:'', pass:'', session:'',
  model:'', firmware:'',
  working: [],          // confirmed working paths
  timer: null,
  prevRx: null, prevTx: null, prevTs: null,
  hist: {cpu:[],mem:[],dl:[],opt:[]},
  confirmed: false,
};

// ── DOM ───────────────────────────────────────────────────────────────────────
const $  = id => document.getElementById(id);
const set = (id, v) => { const e=$(id); if(e) e.textContent = v ?? '—'; };
const show = (id, cls='active') => { const e=$(id); if(e) e.classList.add(cls); };
const hide = (id, cls='active') => { const e=$(id); if(e) e.classList.remove(cls); };
const screen = id => {
  ['setup-screen','discovery-screen','dashboard-screen'].forEach(s => hide(s));
  show(id);
};

// ── Boot ──────────────────────────────────────────────────────────────────────
(function boot() {
  try {
    const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (saved && saved.base && saved.user && saved.pass) {
      $('inp-ip').value   = saved.base.replace('https://','');
      $('inp-user').value = saved.user;
      $('inp-pass').value = saved.pass;
    }
  } catch {}

  $('btn-connect').addEventListener('click', onConnect);
  ['inp-ip','inp-user','inp-pass'].forEach(id =>
    $(id).addEventListener('keydown', e => e.key==='Enter' && onConnect()));
  $('btn-logout').addEventListener('click', onLogout);
  $('btn-confirm-yes').addEventListener('click', onConfirmYes);
  $('btn-confirm-close').addEventListener('click', () => { $('confirm-popup').style.display='none'; });

  // Cert trust modal buttons
  $('btn-open-trust').addEventListener('click', openTrustPopup);
  $('btn-trust-done').addEventListener('click', onTrustDone);
  $('btn-trust-cancel').addEventListener('click', hideCertModal);
})();

// ── Certificate Trust Flow ────────────────────────────────────────────────────
let _trustPopup = null;
let _trustPollInterval = null;
let _trustResolve = null;

function getTrustedHosts() {
  try { return JSON.parse(localStorage.getItem(LS_TRUSTED) || '[]'); } catch { return []; }
}

function markHostTrusted(host) {
  const hosts = getTrustedHosts();
  if (!hosts.includes(host)) {
    hosts.push(host);
    localStorage.setItem(LS_TRUSTED, JSON.stringify(hosts));
  }
}

function isHostTrusted(host) {
  return getTrustedHosts().includes(host);
}

/**
 * Returns true if we can fetch the router without a cert error.
 * Does a quick HEAD/GET to a safe path and checks if it fails with a network error.
 */
async function canReachRouter(base) {
  console.log('[RouterDash] canReachRouter: probing', base);
  try {
    const r = await fetch(base + '/api/deviceinfo', {
      method: 'GET',
      credentials: 'include',
      signal: AbortSignal.timeout(4000),
    });
    console.log('[RouterDash] canReachRouter: got HTTP', r.status, '→ cert trusted ✓');
    return true;
  } catch (e) {
    console.warn('[RouterDash] canReachRouter: failed →', e.name, ':', e.message);
    return false;
  }
}

function showCertModal(base) {
  $('cert-modal-host').textContent = base;
  $('btn-open-trust').dataset.base = base;
  $('cert-modal').style.display = 'flex';
  setCertStep(1);
}

function hideCertModal() {
  $('cert-modal').style.display = 'none';
  stopTrustPoll();
  if (_trustPopup && !_trustPopup.closed) {
    try { _trustPopup.close(); } catch {}
  }
  _trustPopup = null;
  if (_trustResolve) { _trustResolve(false); _trustResolve = null; }
}

function setCertStep(step) {
  // step 1 = instructions, step 2 = waiting for popup, step 3 = detected/done
  $('cert-step-1').style.display = step === 1 ? 'block' : 'none';
  $('cert-step-2').style.display = step === 2 ? 'block' : 'none';
  $('cert-step-3').style.display = step === 3 ? 'block' : 'none';
}

function openTrustPopup() {
  const base = $('btn-open-trust').dataset.base;
  const features = 'width=700,height=500,toolbar=1,menubar=0,location=1,scrollbars=1';
  _trustPopup = window.open(base + '/', 'routerCertTrust', features);

  if (!_trustPopup) {
    // Popup was blocked by browser
    showErr('Popup was blocked. Please allow popups for this site and try again.');
    hideCertModal();
    return;
  }

  setCertStep(2);
  startTrustPoll(base);
}

function startTrustPoll(base) {
  console.log("[RouterDash] startTrustPoll: started for", base);
  stopTrustPoll();
  let attempts = 0;
  const maxAttempts = 60; // 60 × 2s = 2 min timeout

  _trustPollInterval = setInterval(async () => {
    attempts++;
    console.log(`[RouterDash] poll tick #${attempts} popup.closed=${_trustPopup && _trustPopup.closed}`);

    // If user closed the popup manually
    if (_trustPopup && _trustPopup.closed) {
      stopTrustPoll();
      // Retry canReachRouter a few times — browser may need a moment
      // to register the cert exception after the popup closes
      let trusted = false;
      for (let i = 0; i < 5; i++) {
        await sleep(700);
        trusted = await canReachRouter(base);
        if (trusted) break;
      }
      if (trusted) {
        onCertTrusted(base);
      } else {
        // They closed it without trusting — let them retry
        setCertStep(1);
        $('cert-hint').textContent = "Didn't work? Make sure you clicked Advanced → Proceed before closing.";
        $('cert-hint').style.display = 'block';
      }
      return;
    }

    // Periodically probe even while popup is open
    if (attempts % 3 === 0) {
      const trusted = await canReachRouter(base);
      if (trusted) {
        stopTrustPoll();
        try { if (_trustPopup && !_trustPopup.closed) _trustPopup.close(); } catch {}
        onCertTrusted(base);
        return;
      }
    }

    // Hard timeout
    if (attempts >= maxAttempts) {
      stopTrustPoll();
      setCertStep(1);
      $('cert-hint').textContent = 'Timed out. Please try again.';
      $('cert-hint').style.display = 'block';
    }
  }, 2000);
}

function stopTrustPoll() {
  if (_trustPollInterval) { clearInterval(_trustPollInterval); _trustPollInterval = null; }
}

function onCertTrusted(base) {
  markHostTrusted(base);
  setCertStep(3);
  // Auto-continue after 1.5s
  setTimeout(() => {
    hideCertModal();
    // Resume the connect flow
    proceedWithLogin();
  }, 1500);
}

// "I've done it" manual button — for edge cases where auto-detect didn't fire
async function onTrustDone() {
  const base = S.base;
  stopTrustPoll();
  try { if (_trustPopup && !_trustPopup.closed) _trustPopup.close(); } catch {}

  const trusted = await canReachRouter(base);
  if (trusted) {
    onCertTrusted(base);
  } else {
    $('cert-hint').textContent = "Still can't reach the router. Make sure you clicked Proceed in the popup.";
    $('cert-hint').style.display = 'block';
    setCertStep(1);
  }
}

// ── Connect ───────────────────────────────────────────────────────────────────
async function onConnect() {
  const ip   = $('inp-ip').value.trim();
  const user = $('inp-user').value.trim();
  const pass = $('inp-pass').value;
  if (!ip || !user || !pass) return showErr('Please fill all fields.');

  S.base = `https://${ip}`;
  S.user = user;
  S.pass = pass;

  const btn = $('btn-connect');
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  hideErr();

  // If we've never successfully connected to this host before,
  // check reachability first to catch cert issues early.
  if (!isHostTrusted(S.base)) {
    const reachable = await canReachRouter(S.base);
    if (!reachable) {
      btn.disabled = false;
      btn.textContent = 'Connect to Router';
      showCertModal(S.base);
      return;
    }
  }

  await proceedWithLogin();
}

async function proceedWithLogin() {
  const btn = $('btn-connect');
  btn.disabled = true;
  btn.textContent = 'Connecting…';
  hideErr();

  try {
    const r = await fetch(`${S.base}/api/usersession`, {
      method: 'PUT',
      headers: {'Content-Type':'application/json'},
      credentials: 'include',
      body: JSON.stringify({login: S.user, password: S.pass, logout: false}),
    });
    if (!r.ok) throw new Error(`http_${r.status}`);
    const d = await r.json();
    S.session = d.sessionToken || '';
    if (!S.session) throw new Error('Login succeeded but no session token returned.');

    localStorage.setItem(LS_KEY, JSON.stringify({base: S.base, user: S.user, pass: S.pass}));
    markHostTrusted(S.base);

    const info = await routerGet('/api/deviceinfo');
    if (info && info.model) {
      S.model    = info.model;
      S.firmware = info.swVer || '';
    }

    screen('discovery-screen');
    runDiscovery();

  } catch(e) {
    const msg = e.message || '';

    if (msg.toLowerCase().includes('fetch') || msg.toLowerCase().includes('network') || msg === 'Failed to fetch') {
      // Network error after we thought cert was trusted — show cert modal again
      showCertModal(S.base);
    } else if (msg.includes('http_401') || msg.includes('http_403')) {
      showErr('Wrong username or password. Please check your credentials.');
    } else if (msg.includes('http_')) {
      showErr('Router returned an unexpected response. Check the IP address is correct.');
    } else {
      showErr(msg || 'Connection failed.');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect to Router';
  }
}

function showErr(msg) {
  const e = $('setup-err');
  e.innerHTML = msg;
  e.style.display = 'block';
}

function hideErr() { $('setup-err').style.display = 'none'; }

// ── Discovery ─────────────────────────────────────────────────────────────────
async function runDiscovery() {
  setDisc('Checking community database…', 0);

  if (S.model) {
    try {
      const res = await fetch(`${EC2_BASE}/api/map/${encodeURIComponent(S.model)}?firmware=${encodeURIComponent(S.firmware)}`);
      const data = await res.json();
      if (data.has_verified && data.verified.length > 0) {
        S.working = data.verified.map(e => e.path);
        setDisc(`Found ${S.working.length} verified paths from community database ✓`, 100);
        $('disc-found').textContent = `✓ Using community-verified API map for ${S.model}`;
        await sleep(800);
        launchDashboard();
        return;
      }
    } catch {}
  }

  setDisc('No community data yet — scanning your router…', 5);
  $('router-link').href = S.base;

  const found = [];
  const total = KNOWN_PATHS.length;
  let checked = 0;

  const batches = [];
  for (let i = 0; i < KNOWN_PATHS.length; i += 4)
    batches.push(KNOWN_PATHS.slice(i, i+4));

  for (const batch of batches) {
    await Promise.all(batch.map(async path => {
      const data = await routerGet(path);
      checked++;
      const pct = Math.round(5 + (checked/total)*90);
      if (data && isUseful(data)) {
        found.push(path);
        $('disc-found').textContent = `Found ${found.length} data source${found.length>1?'s':''}…`;
      }
      setDisc(`Checking ${path}`, pct);
    }));
  }

  setDisc('Discovery complete', 100);

  if (found.length === 0) {
    $('guide-box').style.display = 'block';
    $('disc-subtitle').textContent = "We couldn't auto-detect your router's API. Follow the steps below — we'll detect APIs in the background as you browse your router.";
    startBackgroundProbe(60000, launchDashboard);
    return;
  }

  S.working = found;
  $('disc-found').textContent = `✓ ${found.length} data sources confirmed`;
  await sleep(600);
  launchDashboard();
}

function isUseful(data) {
  if (!data || typeof data !== 'object') return false;
  const str = JSON.stringify(data);
  if (str === '{}' || str === '[]' || str.length < 10) return false;
  const vals = Object.values(Array.isArray(data) ? data[0] || {} : data);
  return vals.some(v => v !== null && v !== false && v !== true && v !== '');
}

function setDisc(msg, pct) {
  set('disc-status', msg);
  $('disc-progress').style.width = pct + '%';
}

function startBackgroundProbe(duration, callback) {
  const end = Date.now() + duration;
  const found = [];
  async function probe() {
    if (Date.now() > end) { if(found.length > 0) { S.working = found; callback(); } return; }
    for (const path of KNOWN_PATHS) {
      const d = await routerGet(path);
      if (d && isUseful(d) && !found.includes(path)) {
        found.push(path);
        $('disc-found').textContent = `Detected ${found.length} source${found.length>1?'s':''}…`;
      }
    }
    if (found.length >= 3) { S.working = found; callback(); return; }
    setTimeout(probe, 5000);
  }
  probe();
}

// ── Dashboard ─────────────────────────────────────────────────────────────────
function launchDashboard() {
  screen('dashboard-screen');
  set('tb-model', S.model || 'RouterDash');
  set('popup-model', S.model || 'your router');

  S.confirmed = localStorage.getItem(LS_CONFIRMED + '_' + S.model) === '1';
  if (!S.confirmed) {
    setTimeout(() => { $('confirm-popup').style.display = 'block'; }, CONFIRM_DELAY);
  }

  refresh();
  S.timer = setInterval(refresh, INTERVAL);
}

// ── Refresh ───────────────────────────────────────────────────────────────────
async function refresh() {
  const core = [
    '/api/deviceinfo', '/api/wandev/optical', '/api/wans/',
    '/api/wans/1/ipaddrs/1', '/api/wans/1/ip6addrs/1',
    '/api/lans/1/ipaddrs/1', '/api/lans/1/hosts/',
    '/api/landev/wifiradios', '/api/landev/wifiradios/1/ssids/',
    '/api/landev/wifiradios/2/ssids/',
  ];

  const extra = S.working.filter(p => !core.includes(p));
  const all   = [...new Set([...core, ...extra])];

  const results = await Promise.all(all.map(p => routerGet(p)));
  const data = {};
  all.forEach((p, i) => { if (results[i]) data[p] = results[i]; });

  const now = Date.now();

  const di = data['/api/deviceinfo'];
  if (di) {
    const cpu = di.cpuUsage ?? null;
    const mem = di.memoryUsage ?? null;
    setMetric('m-cpu', cpu != null ? cpu + '%' : null, cpu, [[80,'crit'],[60,'warn']]);
    setMetric('m-mem', mem != null ? mem + '%' : null, mem, [[85,'crit'],[70,'warn']]);
    set('m-uptime', di.deviceUpTime || null);
    set('i-fw', di.swVer || null);
    if (cpu != null) push(S.hist.cpu, cpu);
    if (mem != null) push(S.hist.mem, mem);
    set('cv-cpu', cpu != null ? cpu + '%' : null);
    set('cv-mem', mem != null ? mem + '%' : null);
  }

  const op = data['/api/wandev/optical'];
  if (op) {
    const temp = parseFloat(op.temperature);
    const rxs  = parseFloat(op.rxSignal);
    const txs  = parseFloat(op.txSignal);
    setMetric('m-temp',  !isNaN(temp) ? temp + '°C' : null, temp, [[70,'crit'],[60,'warn']]);
    setMetric('m-rxsig', !isNaN(rxs)  ? rxs + ' dBm': null, rxs, [[-27,'crit'],[-24,'warn']], true);
    set('m-txsig',  !isNaN(txs)  ? txs + ' dBm' : null);
    set('m-pon',    op.registrationStatus || null);
    if (!isNaN(rxs)) { push(S.hist.opt, rxs); set('cv-opt', rxs + ' dBm'); }
  }

  const wans = data['/api/wans/'];
  if (Array.isArray(wans)) {
    const w1 = wans.find(w => w.id === 1);
    if (w1 && S.prevRx !== null) {
      const dt = (now - S.prevTs) / 1000;
      const dl = ((w1.rxBytes - S.prevRx) * 8 / 1e6 / dt);
      const ul = ((w1.txBytes - S.prevTx) * 8 / 1e6 / dt);
      if (dl >= 0) { set('m-dl', dl.toFixed(2)); push(S.hist.dl, dl); set('cv-dl', dl.toFixed(2) + ' Mbps'); }
      if (ul >= 0)   set('m-ul', ul.toFixed(2));
    }
    if (w1) { S.prevRx=w1.rxBytes; S.prevTx=w1.txBytes; S.prevTs=now; }
  }

  const w1ip = data['/api/wans/1/ipaddrs/1'];
  if (w1ip) {
    set('i-wanip', w1ip.currentIP   || null);
    set('i-gw',    w1ip.currentGateway || null);
    set('i-dns',   w1ip.currentDNS  || null);
    updateWanPill((w1ip.IPStatus || '').toLowerCase());
  }

  const w1ip6 = data['/api/wans/1/ip6addrs/1'];
  if (w1ip6) set('i-ipv6', w1ip6.currentIP6 || null);

  const lan1 = data['/api/lans/1/ipaddrs/1'];
  if (lan1) set('i-lanip', lan1.address || null);

  const radios = data['/api/landev/wifiradios'];
  if (Array.isArray(radios)) {
    const r1 = radios.find(r=>r.id===1), r2 = radios.find(r=>r.id===2);
    if (r1) { set('m-ch24', 'Ch ' + r1.channelInUse); set('m-std24', (r1.standard||'').toUpperCase() + ' · ' + (r1.bandWidth||'')); }
    if (r2) { set('m-ch5',  'Ch ' + r2.channelInUse); set('m-std5',  (r2.standard||'').toUpperCase() + ' · ' + (r2.bandWidth||'')); }
  }

  const hosts = data['/api/lans/1/hosts/'];
  if (Array.isArray(hosts)) {
    const online = hosts.filter(h=>h.status==='Online');
    set('m-devices', online.length);
    set('m-devices-sub', `of ${hosts.length} total`);
    set('online-cnt', online.length);
    set('m-cl24', online.filter(h=>h.connectionType==='2.4G').length);
    set('m-cl5',  online.filter(h=>h.connectionType==='5G').length);
    renderDevices(hosts);
  }

  buildAlerts(di, op);
  drawSpark('sk-cpu', S.hist.cpu, SPARK_COLORS.cpu);
  drawSpark('sk-mem', S.hist.mem, SPARK_COLORS.mem);
  drawSpark('sk-dl',  S.hist.dl,  SPARK_COLORS.dl);
  drawSpark('sk-opt', S.hist.opt, SPARK_COLORS.opt);

  set('ts-footer', `Last updated ${new Date().toLocaleTimeString()} · refreshing every 5s`);
}

// ── Helpers ───────────────────────────────────────────────────────────────────
async function routerGet(path) {
  try {
    const r = await fetch(S.base + path, {
      credentials: 'include',
      headers: {'X-Session-Token': S.session},
    });
    if (r.status === 401) { silentRelogin(); return null; }
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function silentRelogin() {
  try {
    const r = await fetch(`${S.base}/api/usersession`, {
      method:'PUT', headers:{'Content-Type':'application/json'},
      credentials:'include',
      body: JSON.stringify({login:S.user, password:S.pass, logout:false}),
    });
    const d = await r.json();
    S.session = d.sessionToken || S.session;
  } catch {}
}

function setMetric(id, display, num, thresholds=[], lowerIsBad=false) {
  const el = $(id);
  if (!el) return;
  el.textContent = display ?? '—';
  el.className = 'metric-value';
  if (num == null) return;
  for (const [thresh, cls] of thresholds) {
    const hit = lowerIsBad ? num < thresh : num > thresh;
    if (hit) { el.classList.add(cls); return; }
  }
}

function updateWanPill(status) {
  const pill = $('wan-pill');
  pill.className = 'wan-pill ' + (status==='up' ? 'pill-up' : status==='down' ? 'pill-down' : 'pill-na');
  set('wan-pill-txt', status==='up' ? 'WAN UP' : status==='down' ? 'WAN DOWN' : status || '—');
}

function buildAlerts(di, op) {
  const warns = [];
  if (di) {
    if ((di.cpuUsage||0) > 80)    warns.push(`CPU at ${di.cpuUsage}%`);
    if ((di.memoryUsage||0) > 85) warns.push(`Memory at ${di.memoryUsage}%`);
  }
  if (op) {
    const rx = parseFloat(op.rxSignal), t = parseFloat(op.temperature);
    if (!isNaN(rx) && rx < -27) warns.push(`Weak fiber signal: ${rx} dBm`);
    if (!isNaN(t)  && t  > 70)  warns.push(`High optical temp: ${t}°C`);
  }
  const el = $('alert-strip');
  el.className = 'alert-strip ' + (warns.length ? 'strip-warn' : 'strip-ok');
  el.textContent = warns.length ? '⚠ ' + warns.join('  ·  ') : '✓  All systems nominal';
}

function renderDevices(hosts) {
  const sorted = [...hosts].sort((a,b) => {
    if (a.status===b.status) return (a.hostName||'').localeCompare(b.hostName||'');
    return a.status==='Online' ? -1 : 1;
  });
  $('device-list').innerHTML = sorted.map(h => {
    const on   = h.status==='Online';
    const band = h.connectionType==='2.4G' ? 'band-24' : h.connectionType==='5G' ? 'band-5g' : '';
    const lbl  = h.connectionType || 'ETH';
    const dur  = on && h.onlineDuration ? fmtDur(h.onlineDuration) : '';
    const sig  = h.powerLevel ? `${h.powerLevel} dBm` : '';
    return `<div class="device-row">
      <div class="dev-dot ${on?'on':'off'}"></div>
      <div class="dev-info">
        <div class="dev-name">${esc(h.hostName||h.MAC||'Unknown')}</div>
        <div class="dev-ip">${h.ip||''}${dur?' · '+dur:''}</div>
      </div>
      <div class="dev-meta">
        ${band?`<span class="band ${band}">${lbl}</span>`:''}
        ${sig?`<span class="sig">${sig}</span>`:''}
      </div>
    </div>`;
  }).join('');
}

// ── Confirmation ──────────────────────────────────────────────────────────────
async function onConfirmYes() {
  if (!S.working.length) return;
  try {
    await fetch(`${EC2_BASE}/api/confirm`, {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({
        model:    S.model,
        firmware: S.firmware,
        paths:    S.working,
      }),
    });
    $('already-confirmed').style.display = 'block';
    $('btn-confirm-yes').style.display   = 'none';
    localStorage.setItem(LS_CONFIRMED + '_' + S.model, '1');
    S.confirmed = true;
    setTimeout(() => { $('confirm-popup').style.display='none'; }, 2000);
  } catch(e) {
    $('already-confirmed').textContent = 'Submission failed — please try again.';
    $('already-confirmed').style.display = 'block';
  }
}

// ── Logout ────────────────────────────────────────────────────────────────────
function onLogout() {
  clearInterval(S.timer);
  S = { base:'',user:'',pass:'',session:'',model:'',firmware:'',
        working:[],timer:null,prevRx:null,prevTx:null,prevTs:null,
        hist:{cpu:[],mem:[],dl:[],opt:[]}, confirmed:false };
  screen('setup-screen');
}

// ── Sparklines ────────────────────────────────────────────────────────────────
function drawSpark(id, data, color) {
  const canvas = $(id);
  if (!canvas || data.length < 2) return;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.offsetWidth || 300, H = 60;
  canvas.width = W*dpr; canvas.height = H*dpr;
  canvas.style.width = W+'px'; canvas.style.height = H+'px';
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0,0,W,H);

  const mn = Math.min(...data), mx = Math.max(...data);
  const rng = mx-mn || 1;
  const pad = 4, xStep = (W-pad*2)/(HISTORY_MAX-1);
  const startX = pad + (HISTORY_MAX - data.length) * xStep;
  const yOf = v => H-pad-(v-mn)/rng*(H-pad*2);

  const grad = ctx.createLinearGradient(0,0,0,H);
  grad.addColorStop(0, color+'44');
  grad.addColorStop(1, color+'00');

  ctx.beginPath();
  ctx.moveTo(startX, H);
  data.forEach((v,i) => ctx.lineTo(startX+i*xStep, yOf(v)));
  ctx.lineTo(startX+(data.length-1)*xStep, H);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.beginPath();
  data.forEach((v,i) => {
    const x=startX+i*xStep, y=yOf(v);
    i===0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
  });
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(startX+(data.length-1)*xStep, yOf(data[data.length-1]), 3, 0, Math.PI*2);
  ctx.fillStyle = color;
  ctx.fill();
}

// ── Utils ─────────────────────────────────────────────────────────────────────
function push(arr, v) { arr.push(v); if(arr.length>HISTORY_MAX) arr.shift(); }
function sleep(ms)    { return new Promise(r=>setTimeout(r,ms)); }
function fmtDur(s)    { return s<60?s+'s':s<3600?Math.floor(s/60)+'m':Math.floor(s/3600)+'h '+Math.floor((s%3600)/60)+'m'; }
function esc(s)       { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
