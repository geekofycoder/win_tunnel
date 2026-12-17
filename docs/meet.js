// win_tunnel for Google Meet. The bookmark loads this file into the Meet tab.
//
// It adds a microphone called "AI agent (win_tunnel)" to Meet's list. When Meet uses it, everyone in the call
// hears the agent. The agent hears the call through the <audio> elements Meet plays the other people on, so it
// never hears itself, and the host can listen to it here without an echo.
//
// No key: the agent is public and joined by its id. No innerHTML anywhere (Meet enforces Trusted Types).
(() => {
  'use strict';
  if (window.__wintunnel) { window.__wintunnel.show(); return; }

  const DEFAULT_AGENT = 'agent_7601m9wg1t3aeggrx748cgrxvyyk';
  const DEVICE_ID = 'wintunnel-agent-mic';
  const GROUP_ID = 'wintunnel';
  const LABEL = 'AI agent (win_tunnel)';
  const AGENT_KEY = 'wintunnel:agent';

  // ---------- audio graph ----------
  // Created at once (a suspended context still gives Meet a live, silent track); resumed by the Start click.
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination(); // what Meet sends to the call
  const voice = ctx.createGain(); // the agent's voice
  voice.connect(dest);
  const monitor = ctx.createGain(); // the agent's voice on this computer
  voice.connect(monitor);
  monitor.connect(ctx.destination);
  const myMic = ctx.createGain(); // the host's own voice, when "send my voice too" is on
  myMic.gain.value = 0;
  myMic.connect(dest); // the meeting hears the host; `ears` (below) lets the agent hear the host too
  let myMicStream = null;

  // ---------- the virtual microphone ----------
  const md = MediaDevices.prototype;
  const origGUM = md.getUserMedia;
  const origEnum = md.enumerateDevices;
  const handedOut = new Set(); // tracks Meet holds

  function fakeDevice() {
    const proto = typeof InputDeviceInfo === 'function' ? InputDeviceInfo.prototype : MediaDeviceInfo.prototype;
    const d = Object.create(proto);
    const own = { deviceId: DEVICE_ID, groupId: GROUP_ID, kind: 'audioinput', label: LABEL };
    for (const [k, v] of Object.entries(own)) Object.defineProperty(d, k, { value: v, enumerable: true });
    Object.defineProperty(d, 'toJSON', { value: () => ({ ...own }) });
    Object.defineProperty(d, 'getCapabilities', {
      value: () => ({ deviceId: DEVICE_ID, groupId: GROUP_ID, channelCount: { min: 1, max: 1 }, sampleRate: { min: ctx.sampleRate, max: ctx.sampleRate }, echoCancellation: [false], autoGainControl: [false], noiseSuppression: [false] }),
    });
    return d;
  }

  md.enumerateDevices = async function enumerateDevices() {
    const list = await origEnum.call(this);
    return [...list.filter((d) => d.deviceId !== DEVICE_ID), fakeDevice()];
  };

  function asksForUs(audio) {
    if (!audio || typeof audio !== 'object') return false;
    const id = audio.deviceId;
    const has = (v) => v === DEVICE_ID || (Array.isArray(v) && v.includes(DEVICE_ID));
    if (has(id)) return true;
    if (id && typeof id === 'object') return has(id.exact) || has(id.ideal);
    return false;
  }

  function makeTrack() {
    const track = dest.stream.getAudioTracks()[0].clone();
    const settings = track.getSettings.bind(track);
    Object.defineProperty(track, 'label', { value: LABEL });
    track.getSettings = () => ({ ...settings(), deviceId: DEVICE_ID, groupId: GROUP_ID });
    track.getCapabilities = () => fakeDevice().getCapabilities();
    track.applyConstraints = () => Promise.resolve();
    const stop = track.stop.bind(track);
    track.stop = () => { handedOut.delete(track); stop(); render(); };
    track.clone = () => makeTrack();
    handedOut.add(track);
    render();
    return track;
  }

  md.getUserMedia = async function getUserMedia(constraints) {
    if (constraints && asksForUs(constraints.audio)) {
      const out = new MediaStream([makeTrack()]);
      if (constraints.video) {
        const v = await origGUM.call(this, { video: constraints.video });
        for (const t of v.getVideoTracks()) out.addTrack(t);
      }
      return out;
    }
    return origGUM.call(this, constraints);
  };
  // Tell Meet the device list changed so it shows the new microphone.
  try { navigator.mediaDevices.dispatchEvent(new Event('devicechange')); } catch { /* ignore */ }

  // ---------- ears: the other people, from Meet's own <audio> elements ----------
  const ears = ctx.createGain();
  myMic.connect(ears);
  const heard = new Map(); // track id -> source node
  function scanEars() {
    for (const el of document.querySelectorAll('audio, video')) {
      const s = el.srcObject;
      if (!(s instanceof MediaStream)) continue;
      for (const t of s.getAudioTracks()) {
        if (heard.has(t.id) || t.readyState !== 'live' || handedOut.has(t)) continue;
        try {
          const node = ctx.createMediaStreamSource(new MediaStream([t]));
          node.connect(ears);
          heard.set(t.id, node);
          t.addEventListener('ended', () => { node.disconnect(); heard.delete(t.id); render(); });
        } catch { /* not ours to read */ }
      }
    }
    for (const [id, node] of heard) {
      const t = node.mediaStream.getAudioTracks()[0];
      if (!t || t.readyState !== 'live') { node.disconnect(); heard.delete(id); }
    }
  }
  setInterval(() => { scanEars(); render(); }, 1000);

  // ---------- codecs and resampling ----------
  function lowpass(cutoff, rate) {
    const w = (2 * Math.PI * cutoff) / rate, alpha = Math.sin(w) / (2 * Math.SQRT1_2), cos = Math.cos(w), a0 = 1 + alpha;
    return { b0: (1 - cos) / 2 / a0, b1: (1 - cos) / a0, b2: (1 - cos) / 2 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0, z1: 0, z2: 0 };
  }
  function biquad(f, x) {
    const y = f.b0 * x + f.z1;
    f.z1 = f.b1 * x - f.a1 * y + f.z2;
    f.z2 = f.b2 * x - f.a2 * y;
    return y;
  }
  // Same as src/resample.rs: linear interpolation with a low-pass in front when downsampling.
  function resampler(inRate, outRate) {
    const step = inRate / outRate;
    const lp = inRate > outRate ? [lowpass(0.45 * outRate, inRate), lowpass(0.45 * outRate, inRate)] : null;
    let t = 0, prev = 0;
    return (input) => {
      const out = [];
      for (let i = 0; i < input.length; i++) {
        const x = lp ? biquad(lp[1], biquad(lp[0], input[i])) : input[i];
        while (t < 1) { out.push(prev + (x - prev) * t); t += step; }
        t -= 1;
        prev = x;
      }
      return out;
    };
  }
  function ulawDecode(b) {
    b = ~b & 0xff;
    const exp = (b >> 4) & 7, mag = ((((b & 0x0f) << 3) + 0x84) << exp) - 0x84;
    return b & 0x80 ? -mag : mag;
  }
  function ulawEncode(s) {
    const sign = s < 0 ? 0x80 : 0;
    const mag = Math.min(Math.abs(s), 32635) + 0x84;
    const exp = Math.max(0, Math.min(7, 31 - Math.clz32(mag) - 7));
    return ~(sign | (exp << 4) | ((mag >> (exp + 3)) & 0x0f)) & 0xff;
  }
  function parseFormat(s) {
    const m = /^(pcm|ulaw)_(\d+)$/.exec(s || 'pcm_16000');
    if (!m) throw new Error('unsupported audio format ' + s);
    return { kind: m[1], rate: +m[2] };
  }
  function encode(fmt, samples) {
    const i16 = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    let bytes;
    if (fmt.kind === 'pcm') {
      bytes = new Uint8Array(samples.length * 2);
      const dv = new DataView(bytes.buffer);
      samples.forEach((v, i) => dv.setInt16(i * 2, i16(v), true));
    } else bytes = Uint8Array.from(samples, (v) => ulawEncode(i16(v)));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }
  function decode(fmt, b64) {
    const bin = atob(b64);
    if (fmt.kind === 'pcm') {
      const out = new Float32Array(bin.length >> 1);
      for (let i = 0; i < out.length; i++) {
        let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
        if (v & 0x8000) v -= 0x10000;
        out[i] = v / 32768;
      }
      return out;
    }
    return Float32Array.from(bin, (c) => ulawDecode(c.charCodeAt(0)) / 32768);
  }

  // ---------- the call ----------
  let call = null; // { ws, inFmt, outFmt, up, playAt, playing:Set, cutId, started, ended }
  const log = []; // transcript lines
  let status = '';
  let loudSec = 0; // seconds of non-silent audio sent to the agent (for the checks)

  const proc = ctx.createScriptProcessor(4096, 1, 1);
  ears.connect(proc);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  proc.connect(sink);
  sink.connect(ctx.destination);
  proc.onaudioprocess = (e) => {
    const c = call;
    if (!c || !c.inFmt || c.ws.readyState !== WebSocket.OPEN) return;
    const input = e.inputBuffer.getChannelData(0);
    let peak = 0;
    for (let i = 0; i < input.length; i++) peak = Math.max(peak, Math.abs(input[i]));
    if (peak > 0.01) loudSec += input.length / ctx.sampleRate;
    const chunk = c.up(input);
    if (chunk.length) c.ws.send(JSON.stringify({ user_audio_chunk: encode(c.inFmt, chunk) }));
  };

  function stopVoice(c) {
    for (const s of c.playing) { try { s.stop(); } catch { /* already done */ } }
    c.playing.clear();
    c.playAt = 0;
  }

  function play(c, samples) {
    if (!samples.length) return;
    const buf = ctx.createBuffer(1, samples.length, c.outFmt.rate);
    buf.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(voice);
    const at = Math.max(ctx.currentTime + 0.05, c.playAt);
    src.start(at);
    c.playAt = at + buf.duration;
    c.playing.add(src);
    src.onended = () => c.playing.delete(src);
  }

  function say(who, text) {
    if (!text || !text.trim()) return;
    log.push([who, text]);
    if (log.length > 60) log.shift();
    render();
  }

  async function start() {
    if (call) return;
    await ctx.resume();
    const agent = (ui.agent.value || DEFAULT_AGENT).trim();
    localStorage.setItem(AGENT_KEY, agent);
    const ws = new WebSocket('wss://api.elevenlabs.io/v1/convai/conversation?agent_id=' + encodeURIComponent(agent));
    const c = { ws, inFmt: null, outFmt: null, up: null, playAt: 0, playing: new Set(), cutId: -1, started: 0, ended: false };
    call = c;
    status = 'Connecting…';
    render();
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      switch (m.type) {
        case 'conversation_initiation_metadata': {
          const e = m.conversation_initiation_metadata_event || {};
          c.inFmt = parseFormat(e.user_input_audio_format);
          c.outFmt = parseFormat(e.agent_output_audio_format);
          c.up = resampler(ctx.sampleRate, c.inFmt.rate);
          c.started = Date.now();
          status = 'In the call';
          render();
          break;
        }
        case 'audio': {
          const e = m.audio_event || {};
          if (typeof e.event_id === 'number' && e.event_id <= c.cutId) return;
          if (c.outFmt && e.audio_base_64) play(c, decode(c.outFmt, e.audio_base_64));
          break;
        }
        case 'interruption': {
          const id = m.interruption_event && m.interruption_event.event_id;
          if (typeof id === 'number') c.cutId = Math.max(c.cutId, id);
          stopVoice(c);
          break;
        }
        case 'user_transcript': say('Them', m.user_transcription_event && m.user_transcription_event.user_transcript); break;
        case 'agent_response': say('Agent', m.agent_response_event && m.agent_response_event.agent_response); break;
        case 'ping': ws.send(JSON.stringify({ type: 'pong', event_id: m.ping_event && m.ping_event.event_id })); break;
      }
    };
    ws.onerror = () => { status = 'Could not reach the agent'; render(); };
    ws.onclose = (ev) => {
      if (call !== c) return;
      c.ended = true;
      call = null;
      // Let the last words finish; the agent's voice keeps playing from what is queued.
      status = ev.reason ? 'Call ended (' + ev.reason + ')' : 'Call ended';
      render();
    };
  }

  function end() {
    const c = call;
    if (!c) return;
    call = null;
    stopVoice(c);
    try { c.ws.close(); } catch { /* closed */ }
    status = 'Hung up';
    render();
  }

  async function setMyVoice(on) {
    if (on && !myMicStream) {
      try {
        myMicStream = await origGUM.call(navigator.mediaDevices, { audio: { echoCancellation: true, noiseSuppression: true } });
        ctx.createMediaStreamSource(myMicStream).connect(myMic);
      } catch {
        ui.mine.checked = false;
        status = 'Could not open your microphone';
        render();
        return;
      }
    }
    myMic.gain.value = on ? 1 : 0;
  }

  // ---------- panel ----------
  const host = document.createElement('div');
  host.id = 'wintunnel-panel';
  const root = host.attachShadow({ mode: 'open' });
  const el = (tag, props = {}, kids = []) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k === 'text') n.textContent = v; else n[k] = v;
    }
    for (const k of kids) n.append(k);
    return n;
  };
  const style = el('style', {
    text: `
:host { all: initial; }
.p { position: fixed; left: 16px; bottom: 96px; z-index: 2147483647; width: 300px; max-height: calc(100vh - 140px);
  display: flex; flex-direction: column; gap: 10px; padding: 14px; box-sizing: border-box; border-radius: 14px;
  background: #1f2023; color: #e8eaed; font: 14px/1.4 'Google Sans', Roboto, system-ui, sans-serif;
  box-shadow: 0 6px 24px rgba(0,0,0,.4); }
.p[hidden] { display: none; }
.head { display: flex; align-items: center; justify-content: space-between; font-weight: 500; }
.x { all: unset; cursor: pointer; padding: 2px 8px; border-radius: 8px; color: #9aa0a6; }
.x:hover { background: #393b40; color: #e8eaed; }
.step { display: flex; gap: 8px; align-items: flex-start; color: #bdc1c6; font-size: 13px; }
.step b { color: #e8eaed; font-weight: 500; }
.dot { flex: none; width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; background: #5f6368; }
.dot.ok { background: #81c995; }
label { display: flex; gap: 8px; align-items: center; font-size: 13px; color: #bdc1c6; cursor: pointer; }
input[type=text] { width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 8px; border: 1px solid #3c4043;
  background: #2b2c30; color: #e8eaed; font: 12px ui-monospace, Menlo, monospace; }
.go { all: unset; text-align: center; cursor: pointer; padding: 9px 0; border-radius: 8px; background: #8ab4f8; color: #202124; font-weight: 500;
  transition: transform .14s ease-out; }
.go.stop { background: #f28b82; }
.go:active { transform: scale(.97); }
.status { font-size: 13px; color: #9aa0a6; min-height: 18px; }
.log { overflow-y: auto; overscroll-behavior: contain; max-height: 220px; font-size: 13px; display: flex; flex-direction: column; gap: 4px; }
.log div b { font-weight: 500; color: #8ab4f8; }
.log div.them b { color: #81c995; }
details { font-size: 12px; color: #9aa0a6; }
summary { cursor: pointer; }
@media (prefers-reduced-motion: reduce) { .go { transition: none; } }
`,
  });
  const ui = {};
  ui.dot = el('span', { class: 'dot' });
  ui.stepText = el('span');
  ui.agent = el('input', { type: 'text', value: localStorage.getItem(AGENT_KEY) || DEFAULT_AGENT, spellcheck: false, ariaLabel: 'Agent id' });
  ui.hear = el('input', { type: 'checkbox', checked: true });
  ui.mine = el('input', { type: 'checkbox', checked: false });
  ui.go = el('button', { class: 'go', type: 'button' });
  ui.status = el('div', { class: 'status', role: 'status' });
  ui.status.setAttribute('aria-live', 'polite');
  ui.log = el('div', { class: 'log' });
  ui.close = el('button', { class: 'x', type: 'button', text: '×', title: 'Hide (click the bookmark to bring it back)' });
  ui.panel = el('div', { class: 'p' }, [
    el('div', { class: 'head' }, [el('span', { text: 'win_tunnel' }), ui.close]),
    el('div', { class: 'step' }, [ui.dot, ui.stepText]),
    el('label', {}, [ui.hear, 'Hear the agent on this computer']),
    el('label', {}, [ui.mine, 'Send my voice too (use headphones)']),
    ui.go,
    ui.status,
    ui.log,
    el('details', {}, [el('summary', { text: 'Agent' }), ui.agent]),
  ]);
  root.append(style, ui.panel);

  ui.close.onclick = () => { ui.panel.hidden = true; };
  ui.go.onclick = () => (call ? end() : start());
  ui.hear.onchange = () => { monitor.gain.value = ui.hear.checked ? 1 : 0; };
  ui.mine.onchange = () => setMyVoice(ui.mine.checked);
  for (const t of ['keydown', 'keyup', 'keypress']) ui.panel.addEventListener(t, (e) => e.stopPropagation());

  let lastLog = -1;
  function render() {
    if (!ui.go) return;
    const live = [...handedOut].some((t) => t.readyState === 'live');
    ui.dot.className = 'dot' + (live ? ' ok' : '');
    ui.stepText.replaceChildren();
    if (live) ui.stepText.append('Meet is using the ', el('b', { text: 'AI agent' }), ' microphone.');
    else ui.stepText.append('In Meet: ', el('b', { text: 'Settings → Audio → Microphone' }), ' → ', el('b', { text: LABEL }));
    ui.go.textContent = call ? 'End call' : 'Start call';
    ui.go.classList.toggle('stop', !!call);
    let s = status;
    if (call && call.started) {
      const secs = Math.floor((Date.now() - call.started) / 1000);
      s = 'In the call · ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0') + ' · hearing ' + heard.size + (heard.size === 1 ? ' stream' : ' streams');
    }
    ui.status.textContent = s;
    if (log.length !== lastLog || log.length === 60) {
      lastLog = log.length;
      ui.log.replaceChildren(...log.map(([who, text]) => el('div', { class: who === 'Them' ? 'them' : '' }, [el('b', { text: who + ': ' }), text])));
      ui.log.scrollTop = ui.log.scrollHeight;
    }
  }

  document.documentElement.append(host);
  scanEars();
  render();

  window.__wintunnel = {
    show() { ui.panel.hidden = false; render(); },
    // for the checks
    state: () => ({ inCall: !!call, connected: !!(call && call.started), heard: heard.size, micInUse: [...handedOut].some((t) => t.readyState === 'live'), log: log.slice(), status, loudSec, speaking: !!(call && (call.playing.size > 0 || ctx.currentTime < call.playAt)) }),
  };
})();
