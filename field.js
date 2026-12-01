// 현장 측정 콘솔.
//
// 기기 내장 IMU(DeviceMotion)로 한 시행을 기록하고 CSV 로 저장한다.
// 저장 포맷은 이 저장소의 분석 파이프라인과 PADS 양쪽에 그대로 들어가도록 맞췄다.
//   elapsed_ms, acc_x_g..z (중력 포함), lin_x_g..z (중력 제외), gyro_x_dps..z
// 중력을 **포함한** 열을 같이 남기는 이유: 중력 방향이 연직이라는 절대 기준을 주기
// 때문이다. PADS 는 중력을 빼고 배포해서 손목 자세를 복원할 기준이 없다.

const $ = s => document.querySelector(s);
const G = 9.80665;

const st = {
  connected: false, recording: false, t0: 0, rows: [],
  lastMs: null, gaps: 0, peak: 0, zero: null,
};

// ---------- 작은 FFT (실시간 대역 지표용) ----------
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const w = ang * k, c = Math.cos(w), s = Math.sin(w);
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * c - im[i + k + len / 2] * s;
        const vi = re[i + k + len / 2] * s + im[i + k + len / 2] * c;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
      }
    }
  }
}

/** 3축 신호의 대역 지표: 축별 스펙트럼 합에서 3-12 Hz RMS 와 지배 주파수. */
function bandStats(xyz, fs, lo = 3, hi = 12) {
  let n = 1; while (n * 2 <= xyz.length) n *= 2;
  if (n < 64) return null;
  const start = xyz.length - n;
  const pow = new Float64Array(n / 2 + 1);
  for (let ax = 0; ax < 3; ax++) {
    const re = new Float64Array(n), im = new Float64Array(n);
    let mean = 0;
    for (let i = 0; i < n; i++) mean += xyz[start + i][ax];
    mean /= n;
    for (let i = 0; i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));   // hann
      re[i] = (xyz[start + i][ax] - mean) * w;
    }
    fft(re, im);
    for (let k = 0; k <= n / 2; k++) pow[k] += (re[k] * re[k] + im[k] * im[k]) / (n * n);
  }
  const df = fs / n;
  let sum = 0, best = 0, bestK = 0;
  for (let k = 1; k <= n / 2; k++) {
    const f = k * df;
    if (f < lo || f > hi) continue;
    sum += pow[k] * 2;
    if (pow[k] > best) { best = pow[k]; bestK = k; }
  }
  return { rms: Math.sqrt(sum) * Math.SQRT2, peakHz: bestK * df };
}

// ---------- 센서 ----------
function onMotion(e) {
  const now = performance.now();
  const ag = e.accelerationIncludingGravity, al = e.acceleration, rr = e.rotationRate;
  if (!ag || ag.x == null) return;
  if (st.lastMs != null && now - st.lastMs > 40) st.gaps++;
  st.lastMs = now;

  const acc = [ag.x / G, ag.y / G, ag.z / G];
  const lin = al && al.x != null ? [al.x / G, al.y / G, al.z / G] : [0, 0, 0];
  const gyr = rr ? [rr.alpha || 0, rr.beta || 0, rr.gamma || 0] : [0, 0, 0];
  const mag = Math.hypot(...lin);
  if (mag > st.peak) st.peak = mag;

  // 스펙트럼 가로축에 쓸 샘플 레이트. 측정 중이 아니어도 필요하다.
  if (st.prevMs != null) {
    const hz = 1000 / Math.max(1, now - st.prevMs);
    st.fs = st.fs ? st.fs * 0.95 + hz * 0.05 : hz;
  }
  st.prevMs = now;

  if (st.recording) st.rows.push([Math.round(now - st.t0), ...acc, ...lin, ...gyr]);
  st.live.push(st.zero ? lin.map((v, i) => v - st.zero[i]) : lin);
  if (st.live.length > 1024) st.live.shift();
}

async function connect() {
  try {
    if (typeof DeviceMotionEvent === 'undefined')
      throw new Error('이 브라우저에 DeviceMotion 이 없습니다.');
    if (typeof DeviceMotionEvent.requestPermission === 'function') {
      const r = await DeviceMotionEvent.requestPermission();
      if (r !== 'granted') throw new Error('센서 권한이 거부되었습니다.');
    }
    addEventListener('devicemotion', onMotion);
    // 2초 안에 값이 안 들어오면 차단된 환경으로 본다
    const before = st.live.length;
    await new Promise(r => setTimeout(r, 1200));
    if (st.live.length === before)
      throw new Error('센서 값이 들어오지 않습니다. HTTPS 환경인지, 아티팩트가 아닌 배포 페이지인지 확인하세요.');
    st.connected = true;
    setStatus('센서 연결됨', 'ok');
    $('#fRec').disabled = false; $('#fZero').disabled = false;
  } catch (err) {
    setStatus(err.message, 'bad');
  }
}


// ---------- 아두이노 (Web Serial) ----------
//
// 보드가 내보내는 10열 CSV 를 읽어 DeviceMotion 과 같은 경로로 흘려보낸다.
//   elapsed_ms,acc_x_g,acc_y_g,acc_z_g,gyro_x_dps,gyro_y_dps,gyro_z_dps,angle_x_deg,angle_y_deg,angle_z_deg
//
// 보드는 중력이 포함된 가속도만 준다. 저역통과로 중력 방향을 추정해 빼서 lin_* 열을
// 만든다. 이렇게 하면 st.live / st.rows 아래의 그래프·대역 지표·CSV 저장이 전부
// 그대로 동작한다.
//
// Web Serial 은 HTTPS(배포 페이지) 또는 localhost 에서, Chrome/Edge 에서만 쓸 수 있다.

const SERIAL_BAUD = 115200;
const GRAVITY_ALPHA = 0.98;          // 약 0.2 Hz 차단 — 중력만 남긴다
let serialPort = null;
let gravity = null;

function onSerialRow(cols) {
  const now = performance.now();
  if (st.lastMs != null && now - st.lastMs > 40) st.gaps++;
  st.lastMs = now;

  const acc = [cols[1], cols[2], cols[3]];
  const gyr = [cols[4], cols[5], cols[6]];

  gravity = gravity
    ? gravity.map((g, i) => GRAVITY_ALPHA * g + (1 - GRAVITY_ALPHA) * acc[i])
    : acc.slice();
  const lin = acc.map((v, i) => v - gravity[i]);

  const mag = Math.hypot(...lin);
  if (mag > st.peak) st.peak = mag;

  // 스펙트럼 가로축에 쓸 샘플 레이트. 측정 중이 아니어도 필요하다.
  if (st.prevMs != null) {
    const hz = 1000 / Math.max(1, now - st.prevMs);
    st.fs = st.fs ? st.fs * 0.95 + hz * 0.05 : hz;
  }
  st.prevMs = now;

  if (st.recording) st.rows.push([Math.round(now - st.t0), ...acc, ...lin, ...gyr]);
  st.live.push(st.zero ? lin.map((v, i) => v - st.zero[i]) : lin);
  if (st.live.length > 1024) st.live.shift();
}

// 읽기 루프의 정리(teardown)는 까다롭다. port.readable 은 pipeTo 가 락을 잡고
// 있어서, 그 락을 풀기 전에 port.close() 를 부르면 조용히 실패한다. 그러면 포트가
// 열린 채로 남아 다음 연결이 아무것도 받지 못한다. 그래서 중단 신호 → 리더 취소 →
// 파이프 종료 대기 → close 순서를 지키고, 각 단계를 await 한다.
let serialAbort = null;
let serialReader = null;
let serialPipe = null;

async function readSerialLoop(port) {
  serialAbort = new AbortController();
  const decoder = new TextDecoderStream();
  serialPipe = port.readable
    .pipeTo(decoder.writable, { signal: serialAbort.signal })
    .catch(() => { /* abort 시 정상적으로 reject 된다 */ });
  serialReader = decoder.readable.getReader();

  let buf = '', accepted = 0, dropped = 0;
  try {
    for (;;) {
      const { value, done } = await serialReader.read();
      if (done) break;
      buf += value;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line || line[0] === '#' || line[0] === 'e') continue;
        const cols = line.split(',').map(Number);
        if (cols.length !== 10 || cols.some(v => !Number.isFinite(v))) { dropped++; continue; }
        onSerialRow(cols);
        if (++accepted === 1) {
          st.connected = true;
          setStatus('아두이노 수신 중', 'ok');
          $('#fRec').disabled = false;
          $('#fZero').disabled = false;
        }
      }
      if (accepted && accepted % 500 === 0 && dropped)
        setStatus(`아두이노 수신 중 · 손실 ${(dropped / (accepted + dropped) * 100).toFixed(0)}%`, 'ok');
    }
  } catch (err) {
    if (err.name !== 'AbortError') setStatus('시리얼 읽기 중단: ' + err.message, 'bad');
  }
}

async function serialConnect() {
  if (serialPort) { await serialDisconnect(); return; }
  if (!('serial' in navigator)) {
    setStatus('이 브라우저에 Web Serial 이 없습니다. Chrome 또는 Edge 에서 여세요.', 'bad');
    return;
  }
  try {
    // 전에 권한을 준 포트가 있으면 선택 창 없이 바로 연다. 전시장에서 페이지를
    // 새로고침할 때마다 대화상자를 누르지 않아도 된다.
    const known = await navigator.serial.getPorts();
    const usb = known.filter(p => p.getInfo().usbVendorId != null);
    const port = usb.find(p => p.getInfo().usbVendorId === 0x2341)
      || usb[0]
      || await navigator.serial.requestPort();

    // 앞선 세션이 남겨둔 열린 포트일 수 있다. 닫고 다시 연다.
    try { await port.close(); } catch (e) { /* 닫혀 있으면 무시 */ }
    await port.open({ baudRate: SERIAL_BAUD });

    serialPort = port;
    gravity = null;
    st.live = [];
    setStatus('포트 열림 — 보드 리셋을 기다리는 중', '');
    $('#fSerial').textContent = '아두이노 해제';
    readSerialLoop(port);
  } catch (err) {
    setStatus(err.name === 'NotFoundError' ? '포트를 선택하지 않았습니다.' : err.message, 'bad');
  }
}

async function serialDisconnect() {
  try {
    if (serialAbort) serialAbort.abort();
    if (serialReader) {
      await serialReader.cancel().catch(() => {});
      try { serialReader.releaseLock(); } catch (e) { /* 이미 해제됨 */ }
    }
    if (serialPipe) await serialPipe;            // 락이 풀릴 때까지 기다린다
    if (serialPort) await serialPort.close();
    setStatus('아두이노 연결 해제', '');
  } catch (err) {
    setStatus('연결 해제 실패: ' + err.message, 'bad');
  } finally {
    serialAbort = serialReader = serialPipe = serialPort = null;
    gravity = null;
    st.connected = false;
    $('#fSerial').textContent = '아두이노 연결';
    $('#fRec').disabled = true;
    $('#fZero').disabled = true;
  }
}

function setStatus(text, kind) {
  const el = $('#fStatus');
  el.textContent = text;
  el.dataset.kind = kind || '';
}

// ---------- 기록 ----------
function zeroRef() {
  const n = Math.min(st.live.length, 50);
  if (!n) return;
  const s = [0, 0, 0];
  for (let i = st.live.length - n; i < st.live.length; i++)
    for (let k = 0; k < 3; k++) s[k] += st.live[i][k];
  st.zero = s.map(v => v / n);
  setStatus('기준점 초기화 완료', 'ok');
}

function start() {
  if (!$('#fPid').value.trim()) { setStatus('참가자 ID 를 입력하세요 (익명 코드).', 'bad'); return; }
  st.recording = true; st.rows = []; st.gaps = 0; st.peak = 0; st.t0 = performance.now();
  const rbox = $('#fResult'); if (rbox) rbox.hidden = true;
  zeroRef();
  $('#fRec').disabled = true; $('#fStop').disabled = false; $('#fSave').disabled = true;
  setStatus('측정 중', 'rec');
}
function stop() {
  st.recording = false;
  $('#fRec').disabled = false; $('#fStop').disabled = true;
  $('#fSave').disabled = !st.rows.length;
  setStatus(`측정 완료 · ${st.rows.length} 샘플`, 'ok');
  renderResult();
}

const HEADER = ['elapsed_ms', 'acc_x_g', 'acc_y_g', 'acc_z_g',
  'lin_x_g', 'lin_y_g', 'lin_z_g', 'gyro_x_dps', 'gyro_y_dps', 'gyro_z_dps'];

function saveCsv() {
  const meta = [
    ['participant_id', $('#fPid').value], ['session_id', $('#fSid').value],
    ['task', $('#fTask').value], ['wrist', $('#fWrist').value],
    ['recorded_at', new Date().toISOString()],
    ['note', 'acc_* 는 중력 포함, lin_* 는 중력 제외'],
  ];
  const text = meta.map(m => `# ${m[0]}=${m[1]}`).join('\n') + '\n'
    + HEADER.join(',') + '\n'
    + st.rows.map(r => r.map(v => typeof v === 'number' ? v.toFixed(5) : v).join(',')).join('\n');
  const blob = new Blob([text], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${$('#fPid').value}_${$('#fSid').value}_${$('#fTask').value}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- CSV 불러오기 ----------
function parseCsv(text) {
  const lines = text.trim().split(/\r?\n/).filter(l => !l.startsWith('#'));
  const head = lines[0].split(',').map(h => h.trim());
  const col = n => head.indexOf(n);
  const ti = col('elapsed_ms');
  // 중력 제외 열이 있으면 그걸, 없으면 acc_*_g 를 쓴다
  const ax = col('lin_x_g') >= 0 ? ['lin_x_g', 'lin_y_g', 'lin_z_g'] : ['acc_x_g', 'acc_y_g', 'acc_z_g'];
  const ix = ax.map(col);
  if (ti < 0 || ix.some(i => i < 0)) throw new Error('elapsed_ms / acc_*_g 열이 필요합니다');
  const t = [], xyz = [];
  for (const line of lines.slice(1)) {
    const c = line.split(',');
    const tv = +c[ti], v = ix.map(i => +c[i]);
    if (!Number.isFinite(tv) || v.some(x => !Number.isFinite(x))) continue;
    t.push(tv / 1000); xyz.push(v);
  }
  if (t.length < 64) throw new Error('샘플이 너무 적습니다');
  const fs = (t.length - 1) / (t[t.length - 1] - t[0]);
  const dt = t.slice(1).map((v, i) => v - t[i]);
  const gaps = dt.filter(d => d > 0.04).length;
  const bs = bandStats(xyz, fs) || { rms: NaN, peakHz: NaN };
  return { n: t.length, dur: t[t.length - 1] - t[0], fs, gaps, ...bs, xyz };
}

async function loadFiles(files) {
  const list = $('#fFiles'); list.innerHTML = '';
  for (const f of files) {
    const row = document.createElement('div'); row.className = 'frow';
    try {
      const r = parseCsv(await f.text());
      row.innerHTML = `<b>${f.name}</b>`
        + `<span>${r.n.toLocaleString()} 샘플 · ${r.dur.toFixed(1)} s · ${r.fs.toFixed(1)} Hz</span>`
        + `<span>떨림 3–12 Hz RMS <b>${r.rms.toFixed(4)} g</b> · 피크 ${r.peakHz.toFixed(2)} Hz</span>`
        + `<span class="${r.gaps ? 'bad' : ''}">40 ms 초과 간격 ${r.gaps}</span>`;
      plotCloud('fLoadPlot', r.xyz, '불러온 파일');
    } catch (e) {
      row.innerHTML = `<b>${f.name}</b><span class="bad">읽기 실패 — ${e.message}</span>`;
    }
    list.appendChild(row);
  }
}

// ---------- 그림 ----------

function plotCloud(id, pts, name) {
  const el = document.getElementById(id); if (!el || !window.Plotly) return;
  const col = cssv('--pd');
  const ax = t => ({ title: { text: t, font: { size: 10, color: cssv('--muted') } },
    gridcolor: cssv('--grid'), zerolinecolor: cssv('--rule'), showbackground: false,
    tickfont: { size: 9, color: cssv('--faint') } });
  Plotly.react(id, [{
    type: 'scatter3d', mode: 'markers',
    x: pts.map(p => p[0]), y: pts.map(p => p[1]), z: pts.map(p => p[2]),
    marker: { size: 2, opacity: .7, color: pts.map((_, i) => i),
      colorscale: [[0, cssv('--grid')], [1, col]], showscale: false },
    hovertemplate: '%{x:.3f}, %{y:.3f}, %{z:.3f} g<extra></extra>', name,
  }], {
    margin: { l: 0, r: 0, t: 0, b: 0 }, paper_bgcolor: 'rgba(0,0,0,0)', showlegend: false,
    scene: { xaxis: ax('X (g)'), yaxis: ax('Y'), zaxis: ax('Z'), aspectmode: 'cube' },
  }, { displaylogo: false, responsive: true, displayModeBar: false });
}

// ---------- 실시간 그리기 ----------
//
// 전시에서 중요한 것은 "지금 얼마나 떨리는가"가 눈으로 보이는 것이다. 그래서
// 세로 축을 고정한다. 데이터에 맞춰 축을 늘리면(자동 스케일) 가만히 있든 세게
// 흔들든 그림이 똑같이 화면을 채워서, 정작 보여주려는 차이가 사라진다.
//
// 파형은 "얼마나 크게", 스펙트럼은 "어떤 속도로" 흔들리는지를 보여준다. 떨림과
// 팔 휘두르기를 가르는 것은 크기가 아니라 주파수이므로 스펙트럼이 핵심이다.

const FULL_SCALE = 0.30;        // g — 세로 축 고정값
const BAND_LO = 3, BAND_HI = 12;

const cssv = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim();

function fitCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== w * dpr || cv.height !== h * dpr) {
    cv.width = w * dpr; cv.height = h * dpr;
  }
  const g = cv.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, w, h);
  return { g, w, h };
}

// 최근 5초 파형. 세 축을 겹쳐 그린다.
function drawWave(pts, fs) {
  const cv = document.getElementById('fWave'); if (!cv) return;
  const { g, w, h } = fitCanvas(cv);
  const mid = h / 2, half = h / 2 - 8;
  const n = Math.max(1, Math.round(fs * 5)) || 300;
  const win = pts.slice(-n);

  g.strokeStyle = cssv('--grid'); g.lineWidth = 1;
  for (const frac of [0.25, 0.5, 0.75]) {
    const y = frac * h;
    g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke();
  }
  g.strokeStyle = cssv('--rule');
  g.beginPath(); g.moveTo(0, mid); g.lineTo(w, mid); g.stroke();

  if (win.length < 2) return;
  const colors = [cssv('--pd'), cssv('--hc') || cssv('--muted'), cssv('--faint')];
  for (let ax = 0; ax < 3; ax++) {
    g.beginPath();
    for (let i = 0; i < win.length; i++) {
      const x = i / (win.length - 1) * w;
      const y = mid - Math.max(-1, Math.min(1, win[i][ax] / FULL_SCALE)) * half;
      i ? g.lineTo(x, y) : g.moveTo(x, y);
    }
    g.strokeStyle = colors[ax];
    g.lineWidth = ax === 0 ? 2 : 1.4;
    g.globalAlpha = ax === 0 ? 1 : 0.65;
    g.stroke();
  }
  g.globalAlpha = 1;
}

// 0–20 Hz 스펙트럼. 떨림 대역을 색으로 구분하고 피크를 표시한다.
function drawSpec(pts, fs) {
  const cv = document.getElementById('fSpec'); if (!cv) return;
  const { g, w, h } = fitCanvas(cv);
  const pad = 18, base = h - pad;

  let n = 1; while (n * 2 <= pts.length) n *= 2;
  if (n < 64 || !fs) return;
  const start = pts.length - n;
  const pow = new Float64Array(n / 2 + 1);
  for (let ax = 0; ax < 3; ax++) {
    const re = new Float64Array(n), im = new Float64Array(n);
    let mean = 0;
    for (let i = 0; i < n; i++) mean += pts[start + i][ax];
    mean /= n;
    for (let i = 0; i < n; i++) {
      const win = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
      re[i] = (pts[start + i][ax] - mean) * win;
    }
    fft(re, im);
    for (let k = 0; k <= n / 2; k++) pow[k] += (re[k] * re[k] + im[k] * im[k]) / (n * n);
  }

  const df = fs / n, fMax = 20;
  const kMax = Math.min(n / 2, Math.floor(fMax / df));
  // 세로 축도 고정한다. 파형과 같은 이유.
  const yFull = 0.02;
  let peakK = 0, peakV = 0;
  for (let k = 1; k <= kMax; k++) if (pow[k] > peakV) { peakV = pow[k]; peakK = k; }

  for (let k = 1; k <= kMax; k++) {
    const f = k * df;
    const x = f / fMax * w;
    const bw = Math.max(1.5, w / kMax - 1);
    const amp = Math.sqrt(pow[k] * 2);
    const y = Math.min(1, amp / yFull) * (base - 6);
    const inBand = f >= BAND_LO && f <= BAND_HI;
    g.fillStyle = inBand ? cssv('--pd') : cssv('--grid');
    g.globalAlpha = inBand ? 0.95 : 0.6;
    g.fillRect(x - bw / 2, base - y, bw, y);
  }
  g.globalAlpha = 1;

  // 떨림 대역 경계선과 눈금
  g.strokeStyle = cssv('--rule'); g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, base); g.lineTo(w, base); g.stroke();
  g.setLineDash([3, 3]); g.strokeStyle = cssv('--faint');
  for (const f of [BAND_LO, BAND_HI]) {
    const x = f / fMax * w;
    g.beginPath(); g.moveTo(x, 2); g.lineTo(x, base); g.stroke();
  }
  g.setLineDash([]);
  g.fillStyle = cssv('--faint');
  g.font = '10px system-ui, sans-serif'; g.textAlign = 'center';
  for (const f of [0, 5, 10, 15, 20]) g.fillText(f + ' Hz', f / fMax * w, h - 4);

  const label = document.getElementById('sPeak');
  if (label) {
    const pf = peakK * df;
    label.textContent = peakV > 1e-9
      ? `피크 ${pf.toFixed(1)} Hz ${pf >= 4 && pf <= 12 ? '· 떨림 대역' : '· 대역 밖'}`
      : '\u2014';
  }
}

// 3차원 점 분포. 축 범위는 FULL_SCALE 로 고정한다.
function plotLive(pts) {
  const el = document.getElementById('fLivePlot');
  if (!el || !window.Plotly || !pts.length) return;
  const col = cssv('--pd');
  const n = pts.length, r = FULL_SCALE, head = pts[n - 1];
  const size = pts.map((_, i) => 2 + 7 * Math.pow(i / Math.max(1, n - 1), 3));
  const shade = pts.map((_, i) => i / Math.max(1, n - 1));
  const ax = t => ({
    title: { text: t, font: { size: 11, color: cssv('--muted') } },
    gridcolor: cssv('--grid'), zerolinecolor: cssv('--rule'), showbackground: false,
    tickfont: { size: 9, color: cssv('--faint') }, range: [-r, r], autorange: false,
  });
  Plotly.react('fLivePlot', [
    { type: 'scatter3d', mode: 'markers', name: '궤적',
      x: pts.map(p => p[0]), y: pts.map(p => p[1]), z: pts.map(p => p[2]),
      marker: { size, sizemode: 'diameter', opacity: 0.85, color: shade,
        colorscale: [[0, cssv('--grid')], [0.55, cssv('--rule')], [1, col]], showscale: false },
      hoverinfo: 'skip' },
    { type: 'scatter3d', mode: 'markers', name: '현재',
      x: [head[0]], y: [head[1]], z: [head[2]],
      marker: { size: 14, color: col, opacity: 1,
        line: { color: cssv('--bg') || '#fff', width: 2 } }, hoverinfo: 'skip' },
  ], {
    margin: { l: 0, r: 0, t: 0, b: 0 }, paper_bgcolor: 'rgba(0,0,0,0)',
    showlegend: false, uirevision: 'live',
    scene: { xaxis: ax('X (g)'), yaxis: ax('Y'), zaxis: ax('Z'), aspectmode: 'cube',
      camera: { eye: { x: 1.45, y: 1.45, z: 1.0 } } },
  }, { displaylogo: false, responsive: true, displayModeBar: false });
}

// ---------- 측정 결과 ----------
//
// PADS 공개 데이터에서 계산한 참고값. 진단 기준이 아니라 "어느 쪽에 가까운가"를
// 보여주기 위한 눈금이다.
const REF = {
  healthy: { band: 0.009, hz: 4.0, ratio: 0.44 },
  tremor:  { band: 0.075, hz: 6.7, ratio: 0.92 },
};

function analyse() {
  const rows = st.rows;
  if (rows.length < 64) return null;
  const dur = (rows[rows.length - 1][0] - rows[0][0]) / 1000;
  if (dur <= 0) return null;
  const fs = (rows.length - 1) / dur;
  const lin = rows.map(r => [r[4], r[5], r[6]]);
  const band = bandStats(lin, fs, 3, 12);
  const wide = bandStats(lin, fs, 0.5, 20);
  if (!band) return null;
  let s = 0;
  for (const p of lin) s += p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
  let g = 0;
  for (const r of rows) g += r[7] * r[7] + r[8] * r[8] + r[9] * r[9];
  return {
    n: rows.length, dur, fs,
    rms: Math.sqrt(s / lin.length),
    gyroRms: Math.sqrt(g / rows.length),
    band: band.rms, hz: band.peakHz,
    ratio: wide && wide.rms > 0 ? band.rms / wide.rms : NaN,
  };
}

function gauge(value, lo, hi) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
}

function renderResult() {
  const box = $('#fResult');
  if (!box) return;
  const a = analyse();
  if (!a) { box.innerHTML = '<p class="rnote">샘플이 부족해 분석할 수 없습니다.</p>'; return; }

  const pos = gauge(a.band, REF.healthy.band, REF.tremor.band);
  const near = pos < 0.35 ? '건강 대조군 쪽' : pos > 0.65 ? '떨림 쪽' : '중간';
  const inBand = a.hz >= 4 && a.hz <= 12;

  box.innerHTML = `
    <div class="rhead">
      <div><span>떨림 대역 세기 (3–12 Hz)</span><b>${a.band.toFixed(4)} g</b></div>
      <div><span>우세 주파수</span><b>${a.hz.toFixed(2)} Hz</b></div>
      <div><span>대역 집중도</span><b>${Number.isFinite(a.ratio) ? (a.ratio * 100).toFixed(0) + '%' : '—'}</b></div>
    </div>
    <div class="rscale">
      <div class="rbar"><i style="left:${(pos * 100).toFixed(1)}%"></i></div>
      <div class="rends"><span>건강 대조군 ${REF.healthy.band} g</span><span>떨림 ${REF.tremor.band} g</span></div>
      <p class="rverdict">이번 측정은 <b>${near}</b>에 가깝습니다.</p>
    </div>
    <ul class="rlist">
      <li>길이 ${a.dur.toFixed(1)} 초 · ${a.n.toLocaleString()} 샘플 · 실효 ${a.fs.toFixed(1)} Hz</li>
      <li>가속도 RMS ${a.rms.toFixed(4)} g · 자이로 RMS ${a.gyroRms.toFixed(1)} dps</li>
      <li>우세 주파수가 ${inBand ? '떨림 대역(4–12 Hz) 안에 있습니다' :
        '떨림 대역(4–12 Hz) <b>밖</b>입니다 — 팔을 크게 휘두르는 동작일 가능성이 큽니다'}</li>
    </ul>
    <p class="rnote">건강한 사람이 일부러 흔든 동작과 환자의 떨림은 다릅니다.
      이 수치는 전시 설명을 위한 참고값이며 <b>진단이 아닙니다</b>.</p>`;
  box.hidden = false;
}

function tick() {
  const el = st.live;
  const dur = st.recording ? (performance.now() - st.t0) / 1000 : 0;
  const fs = st.rows.length > 1 && dur > 0 ? (st.rows.length - 1) / dur : 0;
  $('#mDur').textContent = dur.toFixed(1) + ' s';
  $('#mN').textContent = st.rows.length.toLocaleString();
  $('#mHz').textContent = fs.toFixed(1) + ' Hz';
  $('#mGap').textContent = st.gaps;
  $('#mPeak').textContent = st.peak.toFixed(3) + ' g';
  if (el.length > 128 && fs > 10) {
    const b = bandStats(el, fs);
    if (b) {
      $('#mBand').textContent = b.rms.toFixed(4) + ' g';
      $('#mF').textContent = b.peakHz.toFixed(2) + ' Hz';
    }
  }
  const fs2 = st.fs || fs || 50;
  if (el.length > 8) {
    drawWave(el, fs2);
    drawSpec(el, fs2);
    plotLive(el.slice(-400));
  }
  const ws = $('#wScale'); if (ws) ws.textContent = '\u00b1' + FULL_SCALE.toFixed(2) + ' g';
  const ps = $('#pScale'); if (ps) ps.textContent = '\u00b1' + FULL_SCALE.toFixed(2) + ' g \uace0\uc815';
}

export function initField() {
  st.live = [];
  $('#fSid').value = 'S-' + new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  $('#fConnect').onclick = connect;
  $('#fSerial').onclick = serialConnect;
  $('#fZero').onclick = zeroRef;
  $('#fRec').onclick = start;
  $('#fStop').onclick = stop;
  $('#fSave').onclick = saveCsv;
  $('#fInput').onchange = e => loadFiles(e.target.files);
  const dz = $('#fDrop');
  dz.ondragover = e => { e.preventDefault(); dz.classList.add('over'); };
  dz.ondragleave = () => dz.classList.remove('over');
  dz.ondrop = e => { e.preventDefault(); dz.classList.remove('over'); loadFiles(e.dataTransfer.files); };
  setInterval(tick, 80);
  const noMotion = typeof DeviceMotionEvent === 'undefined';
  const noSerial = !('serial' in navigator);
  if (noMotion && noSerial)
    setStatus('이 환경에는 DeviceMotion 도 Web Serial 도 없습니다.', 'bad');
  else if (noMotion)
    setStatus('기기 내장 센서는 없습니다. 아두이노 연결을 쓰세요.', '');
}
