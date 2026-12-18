// win_tunnel for Google Meet. The bookmark loads this file into the Meet tab.
//
// It adds a microphone called "AI agent (win_tunnel)" to Meet's list. When Meet uses it, everyone in the call
// hears the agent. The agent hears the call's incoming audio (Meet's call connections and the streams it plays), so it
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
  const POS_KEY = 'wintunnel:pos'; // where the user dragged the panel
  const OTHER = '__other'; // dropdown value for "Other agent id…"
  // Phone mode, on any page but Meet (e.g. a browser phone app): the agent's voice goes straight onto each call's line
  // (whatever microphone the app picked), and the agent starts when a call connects and stops when it ends.
  const PHONE = window.__wintunnelMode ? window.__wintunnelMode === 'phone' : location.hostname !== 'meet.google.com';
  // All are public clinic-info callers (call cap 1 hour since 18 Dec 2026). The first is the default.
  const AGENTS = [
    { id: DEFAULT_AGENT, label: 'Filipino – Maria' },
    { id: 'agent_0801m9zxyf9fe9jtbw8jh1rmt39y', label: 'German – Anna' },
    { id: 'agent_0401m9zxymg3fm2tvt9ew633kq5a', label: 'French – Sophie' },
    { id: 'agent_6501ma1a6knzfn4bzhd7shpsthxw', label: 'Hindi – Priya' },
  ];

  // ---------- audio graph ----------
  // Created at once (a suspended context still gives Meet a live, silent track); resumed by the Start click.
  const ctx = new AudioContext();
  const dest = ctx.createMediaStreamDestination(); // what Meet sends to the call
  const out = ctx.createGain(); // everything sent to the call; 0 while muted
  out.connect(dest);
  const voice = ctx.createGain(); // the agent's voice
  voice.connect(out);
  const monitor = ctx.createGain(); // the agent's voice on this computer
  voice.connect(monitor);
  monitor.connect(ctx.destination);
  const myMic = ctx.createGain(); // the host's own voice, when "send my voice too" is on
  myMic.gain.value = 0;
  myMic.connect(out); // the meeting hears the host; `ears` (below) lets the agent hear the host too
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

  const gumLog = []; // microphone requests seen (for troubleshooting)
  md.getUserMedia = async function getUserMedia(constraints) {
    // In phone mode every microphone request gets the agent: the app needs no setting changed.
    const ours = !!constraints && (asksForUs(constraints.audio) || (PHONE && !!constraints.audio));
    if (gumLog.length < 20) gumLog.push({ at: new Date().toISOString().slice(11, 19), audio: !!(constraints && constraints.audio), agent: ours });
    if (ours) {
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

  // ---------- ears: the other people in the call ----------
  // Meet's incoming audio is found several ways, so it works however Meet plays it and even when the bookmark is clicked
  // mid-call: (1) the call's receivers (RTCRtpReceiver/RTCRtpTransceiver), caught the next time Meet asks one for levels
  // or statistics; (2) streams Meet reads or hands to a media element from now on, attached to the page or not; (3)
  // <audio>/<video> elements already on the page. Meet freezes RTCPeerConnection itself, so it is not touched, and every
  // hook is skipped quietly if Meet has locked it: the panel must always load.
  const ears = ctx.createGain();
  myMic.connect(ears);
  const heard = new Map(); // track id -> { node, keep, track }
  const receivers = new Set();
  const streams = new Set();
  // Wrap a method or an accessor; `see(thisArg)` runs first. Never throws.
  function hook(proto, name, see) {
    try {
      const d = proto && Object.getOwnPropertyDescriptor(proto, name);
      if (!d || !d.configurable) return false;
      if (typeof d.value === 'function') {
        const orig = d.value;
        Object.defineProperty(proto, name, { ...d, value: function (...args) { try { see(this); } catch { /* ignore */ } return orig.apply(this, args); } });
      } else if (d.get) {
        const get = d.get;
        Object.defineProperty(proto, name, { ...d, get() { const v = get.call(this); try { see(this, v); } catch { /* ignore */ } return v; } });
      } else return false;
      return true;
    } catch { return false; }
  }
  // Only audio the call itself delivers is listened to: tracks of an RTCRtpReceiver or of an RTCTrackEvent. Anything else
  // (Meet's own processed copy of the microphone, the host's mic, the agent's voice) is never sent to the agent.
  const remote = new WeakSet();
  const seeReceiver = (rc) => { if (rc instanceof RTCRtpReceiver) receivers.add(rc); };
  const seeStream = (st) => { if (st instanceof MediaStream) streams.add(st); };
  const seeTrack = (t) => { if (t instanceof MediaStreamTrack) remote.add(t); };
  if (window.RTCRtpReceiver) for (const n of ['getSynchronizationSources', 'getContributingSources', 'getStats', 'getParameters', 'track']) hook(RTCRtpReceiver.prototype, n, seeReceiver);
  if (window.RTCRtpTransceiver) hook(RTCRtpTransceiver.prototype, 'receiver', (_tx, rc) => seeReceiver(rc));
  if (window.RTCTrackEvent) {
    hook(RTCTrackEvent.prototype, 'receiver', (_e, rc) => seeReceiver(rc));
    hook(RTCTrackEvent.prototype, 'track', (_e, t) => seeTrack(t));
    // The streams of a track event hold the call's incoming tracks: they count as call audio too.
    hook(RTCTrackEvent.prototype, 'streams', (_e, list) => {
      for (const st of list || []) { seeStream(st); for (const t of st.getTracks()) seeTrack(t); }
    });
  }
  for (const n of ['getAudioTracks', 'getTracks']) hook(MediaStream.prototype, n, seeStream);
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'srcObject');
  try {
    Object.defineProperty(HTMLMediaElement.prototype, 'srcObject', {
      ...srcDesc,
      set(v) { seeStream(v); srcDesc.set.call(this, v); },
    });
  } catch { /* locked: the other ways still work */ }
  const origPlay = HTMLMediaElement.prototype.play;
  hook(HTMLMediaElement.prototype, 'play', (el) => seeStream(srcDesc.get.call(el)));

  const own = new WeakSet(dest.stream.getAudioTracks()); // the agent's voice: never something to listen to
  // Not call audio: a microphone (its settings have a groupId; ours too) or a Web Audio stream (deviceId "WebAudio-…",
  // e.g. the agent's own voice). Chrome gives the call's incoming tracks a bare deviceId and no groupId.
  const isLocal = (t) => {
    try { const st = t.getSettings(); return !!st.groupId || String(st.deviceId || '').startsWith('WebAudio-'); } catch { return false; }
  };
  function listen(t) {
    if (!t || !remote.has(t) || t.kind !== 'audio' || heard.has(t.id) || t.readyState !== 'live' || handedOut.has(t) || own.has(t) || isLocal(t)) return;
    try {
      const stream = new MediaStream([t]);
      // Chrome only lets Web Audio read a call's incoming track while a media element plays it: keep a silent one.
      const keep = new Audio();
      keep.muted = true;
      srcDesc.set.call(keep, stream);
      origPlay.call(keep).catch(() => {});
      const node = ctx.createMediaStreamSource(stream);
      node.connect(ears);
      heard.set(t.id, { node, keep, track: t });
    } catch { /* not readable */ }
  }
  function scanEars() {
    for (const rc of receivers) {
      const t = rc.track;
      if (!t || t.readyState !== 'live') { receivers.delete(rc); continue; }
      remote.add(t);
      listen(t);
    }
    for (const st of streams) {
      if (!st.active) { streams.delete(st); continue; }
      st.getAudioTracks().forEach(listen);
    }
    for (const el of document.querySelectorAll('audio, video')) {
      const so = srcDesc.get.call(el);
      if (so instanceof MediaStream) so.getAudioTracks().forEach(listen);
    }
    for (const [id, h] of heard) {
      if (h.track.readyState !== 'live') { h.node.disconnect(); srcDesc.set.call(h.keep, null); heard.delete(id); }
    }
  }
  setInterval(() => { if (PHONE) swapSenders(); scanEars(); if (PHONE) phoneTick(); applyMute(); render(); }, 1000);

  // ---------- phone mode: the call's line ----------
  // Phone apps may open the microphone once at load and reuse it, so asking for the mic is not enough: every audio sender of
  // the app's connections gets the agent's track instead (replaceTrack). Connections are remembered from any method the
  // app calls on them; Meet is never touched (it freezes RTCPeerConnection anyway).
  const pcs = new Set();
  const onLine = new Map(); // RTCPeerConnection -> agent tracks put on its senders
  const answeredPc = new WeakSet();
  const answeredTrack = new Set();
  let autoCall = false; // the running call belongs to a phone call: it ends when that call ends
  let callHeard = false; // the agent has heard the caller during this call
  let lostTicks = 0;
  let swaps = 0;
  const origOf = new WeakMap(); // agent track on a sender -> the app's own mic track it replaced
  if (PHONE && window.RTCPeerConnection) {
    const seePc = (pc) => { if (pc instanceof RTCPeerConnection) pcs.add(pc); };
    for (const n of ['getStats', 'getSenders', 'getReceivers', 'getTransceivers', 'addTrack', 'addTransceiver', 'setLocalDescription',
      'setRemoteDescription', 'addIceCandidate', 'createOffer', 'createAnswer', 'restartIce', 'getConfiguration']) hook(RTCPeerConnection.prototype, n, seePc);
  }
  const isConnected = (pc) => pc.connectionState === 'connected' || (!pc.connectionState && ['connected', 'completed'].includes(pc.iceConnectionState));
  function swapSenders() {
    for (const pc of pcs) {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') {
        for (const t of onLine.get(pc) || []) t.stop();
        onLine.delete(pc);
        pcs.delete(pc);
        continue;
      }
      // The caller's audio, read straight from the connection, however the app plays it.
      try { pc.getReceivers().forEach(seeReceiver); } catch { /* ignore */ }
      let senders = [];
      try { senders = pc.getSenders(); } catch { continue; }
      for (const s of senders) {
        const t = s.track;
        if (!t || t.kind !== 'audio' || handedOut.has(t)) continue;
        const mine = makeTrack();
        origOf.set(mine, t);
        if (!onLine.has(pc)) onLine.set(pc, []);
        onLine.get(pc).push(mine);
        s.replaceTrack(mine).then(() => { swaps++; }, () => { mine.stop(); });
      }
    }
  }
  // On the line: a connected connection sends one of our tracks (swapped in, or handed out when the app asked for the mic).
  const lineLive = () => [...pcs].some((pc) => {
    try { return isConnected(pc) && pc.getSenders().some((s) => s.track && handedOut.has(s.track) && s.track.readyState === 'live'); } catch { return false; }
  });
  // Hang up the phone call the way a person would: the app's own hang-up button (Aircall marks it data-test="hangup-button").
  // Its in-call button has no text; the one with text is "Decline" on an incoming call, used only if it is the only one.
  let hangups = 0;
  function hangUpPhone() {
    if (call || ![...pcs].some(isConnected)) { render(); return; } // a new agent call started, or the call is already over
    const visible = (b) => b.isConnected && !b.disabled && b.getClientRects().length > 0;
    const btns = [...document.querySelectorAll('[data-test="hangup-button"], [data-testid="hangup-button"]')].filter(visible);
    const btn = btns.find((b) => !b.textContent.trim()) || btns[0];
    if (btn) { btn.click(); hangups++; status = 'The agent ended the call; hung up.'; }
    else status = 'The agent ended the call: hang up in the phone app (its hang-up button was not found).';
    render();
  }
  // Tie the agent call to the phone call(s) connected now: they are answered, and their end ends it.
  function claimLine(conn) {
    conn.forEach((pc) => answeredPc.add(pc));
    for (const h of heard.values()) answeredTrack.add(h.track.id);
    autoCall = true;
    callHeard = false;
    lostTicks = 0;
  }
  // The app's own mute button: it disables its mic track (now off the line) or the agent track it was handed.
  const appMuted = () => [...pcs].some((pc) => {
    try {
      return isConnected(pc) && pc.getSenders().some((s) => s.track && handedOut.has(s.track) && (!s.track.enabled || (origOf.get(s.track) && !origOf.get(s.track).enabled)));
    } catch { return false; }
  });
  function phoneTick() {
    const conn = [...pcs].filter(isConnected);
    if (!call && !starting) {
      if (!ui.auto.checked) return;
      const fresh = [...heard.values()].filter((h) => !answeredTrack.has(h.track.id));
      const newPc = conn.filter((pc) => !answeredPc.has(pc));
      if (fresh.length && (pcs.size ? newPc.length : true)) {
        claimLine(conn);
        start();
      }
    } else if (call && autoCall) {
      // The caller hung up: no connected line, or the caller's audio is gone, for 3 s.
      if (heard.size) callHeard = true;
      lostTicks = (pcs.size && !conn.length) || (callHeard && heard.size === 0) ? lostTicks + 1 : 0;
      if (lostTicks >= 3) end('The call ended');
    }
  }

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
  // Echo guard: while the agent talks (and 0.7 s after), it is sent silence, so it can't hear itself coming back from a
  // speaker in the room or someone's open mic. Off when "Let people interrupt the agent" is ticked.
  const TAIL = 0.7;
  const agentTalking = (c) => c.playing.size > 0 || ctx.currentTime < c.playAt + TAIL;

  const proc = ctx.createScriptProcessor(2048, 1, 1); // ~43 ms per chunk sent to the agent
  ears.connect(proc);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  proc.connect(sink);
  sink.connect(ctx.destination);
  proc.onaudioprocess = (e) => {
    const c = call;
    if (!c || !c.inFmt || c.ws.readyState !== WebSocket.OPEN) return;
    let input = e.inputBuffer.getChannelData(0);
    if (!ui.barge.checked && agentTalking(c)) input = new Float32Array(input.length);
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

  let starting = false; // true while the first click is still waiting for the audio engine
  async function start() {
    if (call || starting) return;
    starting = true;
    try { await ctx.resume(); } finally { starting = false; }
    if (call) return;
    const agent = agentId();
    localStorage.setItem(AGENT_KEY, agent);
    log.length = 0; // each call starts with its own transcript, so two agents never share one
    const ws = new WebSocket('wss://api.elevenlabs.io/v1/convai/conversation?agent_id=' + encodeURIComponent(agent));
    // Phone mode, "wait for hello": no opening line, so the agent says nothing into the ringing; it greets the person when
    // they first speak. (The agents allow this override and wait up to 45 s for that first word.)
    if (PHONE && ui.wait.checked) {
      ws.onopen = () => ws.send(JSON.stringify({ type: 'conversation_initiation_client_data', conversation_config_override: { agent: { first_message: '' } } }));
    }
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
    ws.onerror = () => { if (call !== c) return; status = 'Could not reach the agent'; render(); };
    ws.onclose = (ev) => {
      if (call !== c) return;
      c.ended = true;
      call = null;
      const tied = autoCall;
      autoCall = false;
      // Let the last words finish; the agent's voice keeps playing from what is queued.
      status = ev.reason ? 'Call ended (' + ev.reason + ')' : 'Call ended';
      // The agent ended its side of a phone call: hang the phone call up too, once its goodbye has played.
      if (PHONE && tied && c.started && ui.hangup.checked) {
        const wait = Math.max(0, c.playAt - ctx.currentTime) + 0.8;
        status = 'The agent ended the call. Hanging up…';
        setTimeout(hangUpPhone, wait * 1000);
      }
      render();
    };
  }

  function end(why) {
    const c = call;
    if (!c) return;
    call = null;
    autoCall = false;
    stopVoice(c);
    try { c.ws.close(); } catch { /* closed */ }
    status = why || 'Hung up';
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
.head { display: flex; align-items: center; justify-content: space-between; font-weight: 500; cursor: grab; touch-action: none; user-select: none; -webkit-user-select: none; }
.head.dragging { cursor: grabbing; }
.title { display: flex; align-items: center; gap: 8px; }
.grip { width: 10px; height: 15px; opacity: .8; background: radial-gradient(circle, #9aa0a6 1.3px, transparent 1.6px) 0 0 / 5px 5px; }
.x { all: unset; cursor: pointer; padding: 2px 8px; border-radius: 8px; color: #9aa0a6; }
.x:hover { background: #393b40; color: #e8eaed; }
.step { display: flex; gap: 8px; align-items: flex-start; color: #bdc1c6; font-size: 13px; }
.step b { color: #e8eaed; font-weight: 500; }
.dot { flex: none; width: 8px; height: 8px; margin-top: 6px; border-radius: 50%; background: #5f6368; }
.dot.ok { background: #81c995; }
.step.warn { color: #fdd663; }
label { display: flex; gap: 8px; align-items: center; font-size: 13px; color: #bdc1c6; cursor: pointer; }
input[type=text] { width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 8px; border: 1px solid #3c4043;
  background: #2b2c30; color: #e8eaed; font: 12px ui-monospace, Menlo, monospace; }
.field { display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: #bdc1c6; }
select { width: 100%; box-sizing: border-box; padding: 7px 8px; border-radius: 8px; border: 1px solid #3c4043;
  background: #2b2c30; color: #e8eaed; font: 13px/1.2 'Google Sans', Roboto, system-ui, sans-serif; cursor: pointer; }
select:disabled, input[type=text]:disabled { opacity: .55; cursor: not-allowed; }
input[hidden] { display: none; }
.btns { display: flex; gap: 8px; }
.go { all: unset; flex: 1; text-align: center; cursor: pointer; padding: 9px 0; border-radius: 8px; background: #8ab4f8; color: #202124; font-weight: 500;
  transition: transform .14s ease-out, opacity .14s ease-out; }
.go.stop { background: #f28b82; }
.go.mute { background: #3c4043; color: #e8eaed; }
.go.mute.on { background: #fdd663; color: #202124; }
.go:active:not([disabled]) { transform: scale(.97); }
.go[disabled] { opacity: .4; cursor: not-allowed; }
.go:focus-visible, .x:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid #8ab4f8; outline-offset: 2px; }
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
  ui.agent = el('select', { id: 'agent', ariaLabel: 'Agent' }, [
    ...AGENTS.map((a) => el('option', { value: a.id, text: a.label })),
    el('option', { value: OTHER, text: 'Other agent id…' }),
  ]);
  ui.custom = el('input', { type: 'text', placeholder: 'agent_…', spellcheck: false, ariaLabel: 'Agent id', hidden: true });
  {
    const saved = (localStorage.getItem(AGENT_KEY) || '').trim();
    if (!saved || AGENTS.some((a) => a.id === saved)) ui.agent.value = saved || DEFAULT_AGENT;
    else { ui.agent.value = OTHER; ui.custom.value = saved; ui.custom.hidden = false; }
  }
  const agentId = () => ((ui.agent.value === OTHER ? ui.custom.value : ui.agent.value) || DEFAULT_AGENT).trim();
  ui.hear = el('input', { type: 'checkbox', checked: true });
  ui.mine = el('input', { type: 'checkbox', checked: false });
  ui.barge = el('input', { type: 'checkbox', checked: false });
  // Phone-mode choices, remembered on this site.
  const pref = (k, d) => { try { const v = localStorage.getItem('wintunnel:' + k); return v === null ? d : v === '1'; } catch { return d; } };
  ui.auto = el('input', { type: 'checkbox', checked: pref('auto', true) });
  ui.wait = el('input', { type: 'checkbox', checked: pref('wait', true) });
  ui.hangup = el('input', { type: 'checkbox', checked: pref('hangup', true) });
  for (const k of ['auto', 'wait', 'hangup']) ui[k].addEventListener('change', () => { try { localStorage.setItem('wintunnel:' + k, ui[k].checked ? '1' : '0'); } catch { /* storage blocked */ } });
  ui.go = el('button', { class: 'go', type: 'button', text: 'Start call' });
  ui.mute = el('button', { class: 'go mute', type: 'button', text: 'Mute', title: 'The call hears nothing from this side (the agent or you) until you unmute' });
  ui.mute.setAttribute('aria-pressed', 'false');
  ui.stop = el('button', { class: 'go stop', type: 'button', text: 'End call', disabled: true });
  ui.ears = el('div', { class: 'step' });
  ui.status = el('div', { class: 'status', role: 'status' });
  ui.status.setAttribute('aria-live', 'polite');
  ui.log = el('div', { class: 'log' });
  ui.close = el('button', { class: 'x', type: 'button', text: '×', title: 'Hide (click the bookmark to bring it back)' });
  ui.head = el('div', { class: 'head', title: 'Drag to move' }, [el('span', { class: 'title' }, [el('span', { class: 'grip' }), 'win_tunnel']), ui.close]);
  ui.panel = el('div', { class: 'p' }, [
    ui.head,
    el('div', { class: 'step' }, [ui.dot, ui.stepText]),
    ui.ears,
    el('div', { class: 'field' }, [el('label', { htmlFor: 'agent', text: 'Agent' }), ui.agent, ui.custom]),
    ...(PHONE ? [
      el('label', { title: 'The agent joins every call, incoming or placed, when it connects, and leaves when it ends. Off: use Start call and End call.' }, [ui.auto, 'Agent takes every call']),
      el('label', { title: 'The agent stays quiet (also while it rings) until the other person speaks, then greets them. Off: it greets as soon as it joins.' }, [ui.wait, 'Wait for them to say hello']),
      el('label', { title: 'When the agent says goodbye and ends its side, the phone call is hung up in the app too. Not when you click End call here.' }, [ui.hangup, 'Hang up when the agent ends']),
    ] : []),
    el('label', {}, [ui.hear, 'Hear the agent on this computer']),
    el('label', {}, [ui.mine, 'Send my voice too (use headphones)']),
    el('label', { title: 'Off: the agent hears nothing while it talks, so it never hears itself. On: people can talk over it, but everyone must use headphones.' }, [ui.barge, 'Let people interrupt the agent']),
    el('div', { class: 'btns' }, [ui.go, ui.mute, ui.stop]),
    ui.status,
    ui.log,
  ]);
  root.append(style, ui.panel);

  ui.close.onclick = () => { ui.panel.hidden = true; };
  ui.go.onclick = () => {
    // Phone mode with a call on the line (e.g. a call you placed): the agent stops when that call ends.
    const conn = PHONE ? [...pcs].filter(isConnected) : [];
    if (conn.length) claimLine(conn); else autoCall = false;
    start();
  };
  ui.stop.onclick = () => end();
  let panelMuted = false;
  const mutedBy = () => (panelMuted ? 'panel' : PHONE && appMuted() ? 'app' : '');
  function applyMute() {
    const m = mutedBy();
    out.gain.value = m ? 0 : 1;
    ui.mute.classList.toggle('on', !!m);
    ui.mute.setAttribute('aria-pressed', String(!!m));
    ui.mute.textContent = m === 'panel' ? 'Unmute' : m === 'app' ? 'App muted' : 'Mute';
  }
  ui.mute.onclick = () => { panelMuted = !panelMuted; applyMute(); };
  ui.agent.onchange = () => {
    ui.custom.hidden = ui.agent.value !== OTHER;
    if (ui.agent.value !== OTHER) localStorage.setItem(AGENT_KEY, ui.agent.value);
    else ui.custom.focus();
  };

  // Move the panel by its header. Position is kept inside the window and remembered.
  const EDGE = 8;
  let pos = null; // { x, y } once the panel has been placed by the user
  let drag = null;
  function place(x, y) {
    const w = ui.panel.offsetWidth, h = ui.panel.offsetHeight;
    x = Math.min(Math.max(EDGE, x), Math.max(EDGE, window.innerWidth - w - EDGE));
    y = Math.min(Math.max(EDGE, y), Math.max(EDGE, window.innerHeight - h - EDGE));
    pos = { x, y };
    ui.panel.style.left = x + 'px';
    ui.panel.style.top = y + 'px';
    ui.panel.style.bottom = 'auto';
  }
  ui.head.addEventListener('pointerdown', (e) => {
    if (drag || e.target.closest('.x') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    const r = ui.panel.getBoundingClientRect();
    drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
    ui.head.setPointerCapture(e.pointerId);
    ui.head.classList.add('dragging');
    e.preventDefault();
  });
  ui.head.addEventListener('pointermove', (e) => {
    if (drag && e.pointerId === drag.id) place(e.clientX - drag.dx, e.clientY - drag.dy);
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    ui.head.classList.remove('dragging');
    try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch { /* storage blocked */ }
  };
  ui.head.addEventListener('pointerup', endDrag);
  ui.head.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', () => { if (pos) place(pos.x, pos.y); });
  // Keep Meet from reacting to clicks on the panel (it closes its own popups on outside clicks).
  for (const t of ['pointerdown', 'mousedown', 'touchstart', 'click']) ui.panel.addEventListener(t, (e) => e.stopPropagation());
  ui.hear.onchange = () => { monitor.gain.value = ui.hear.checked ? 1 : 0; };
  ui.mine.onchange = () => setMyVoice(ui.mine.checked);
  for (const t of ['keydown', 'keyup', 'keypress']) ui.panel.addEventListener(t, (e) => e.stopPropagation());

  let lastLog = -1;
  function render() {
    if (!ui.go) return;
    ui.stepText.replaceChildren();
    if (PHONE) {
      const live = lineLive();
      ui.dot.className = 'dot' + (live ? ' ok' : '');
      if (live) ui.stepText.append('The agent is on the ', el('b', { text: 'call' }), '.');
      else ui.stepText.append('Waiting for a call. ', el('b', { text: 'Answer or place it as usual' }), ': the agent takes over the line.');
      const onCall = [...pcs].some(isConnected);
      ui.ears.textContent = heard.size ? 'The agent can hear the caller.' : onCall ? 'A call is on but the agent cannot hear it. Reload this page, click the bookmark, then call again.' : 'Keep this tab open while calls come in.';
      ui.ears.className = 'step' + (onCall && !heard.size ? ' warn' : '');
    } else {
      const live = [...handedOut].some((t) => t.readyState === 'live');
      ui.dot.className = 'dot' + (live ? ' ok' : '');
      if (live) ui.stepText.append('Meet is using the ', el('b', { text: 'AI agent' }), ' microphone.');
      else ui.stepText.append('In Meet: ', el('b', { text: 'Settings → Audio → Microphone' }), ' → ', el('b', { text: LABEL }));
      ui.ears.textContent = heard.size ? 'The agent can hear the call (' + heard.size + (heard.size === 1 ? ' audio stream).' : ' audio streams).') : 'The agent cannot hear anyone yet. If people are already talking, reload this tab and click the bookmark before you join.';
      ui.ears.className = 'step' + (heard.size ? '' : ' warn');
    }
    ui.go.disabled = !!call;
    ui.stop.disabled = !call;
    ui.agent.disabled = !!call;
    ui.custom.disabled = !!call;
    let s = status;
    if (call && call.started) {
      const secs = Math.floor((Date.now() - call.started) / 1000);
      s = 'In the call · ' + Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
    }
    ui.status.textContent = s;
    if (log.length !== lastLog || log.length === 60) {
      lastLog = log.length;
      ui.log.replaceChildren(...log.map(([who, text]) => el('div', { class: who === 'Them' ? 'them' : '' }, [el('b', { text: who + ': ' }), text])));
      ui.log.scrollTop = ui.log.scrollHeight;
    }
  }

  document.documentElement.append(host);
  try {
    const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) place(saved.x, saved.y);
  } catch { /* no saved position */ }
  scanEars();
  render();
  // Phone mode starts calls without a click on the panel: let any click on the page wake the audio engine.
  if (PHONE) document.addEventListener('pointerdown', () => { ctx.resume().catch(() => {}); }, true);

  window.__wintunnel = {
    show() { ui.panel.hidden = false; render(); },
    // what the ears have found (for troubleshooting)
    debug: () => ({ mode: PHONE ? 'phone' : 'meet', frames: [...document.querySelectorAll('iframe')].map((f) => { try { return new URL(f.src).origin; } catch { return '(none)'; } }),
      micRequests: gumLog, connections: [...pcs].map((pc) => ({ state: pc.connectionState, ice: pc.iceConnectionState, swappedIn: (onLine.get(pc) || []).filter((t) => t.readyState === 'live').length, agentSends: (() => { try { return pc.getSenders().filter((s) => s.track && handedOut.has(s.track)).length; } catch { return -1; } })() })), swaps, hangups,
      hangupButtons: document.querySelectorAll('[data-test="hangup-button"], [data-testid="hangup-button"]').length,
      receivers: receivers.size, streams: streams.size, heard: heard.size,
      candidates: [...streams].flatMap((st) => st.getAudioTracks()).map((t) => ({ kind: t.kind, state: t.readyState, fromCall: remote.has(t), local: isLocal(t), settings: (() => { try { return t.getSettings(); } catch { return null; } })() })) }),
    // for the checks
    state: () => ({ muted: mutedBy(), phone: PHONE, onLine: PHONE && lineLive(), autoCall, inCall: !!call, connected: !!(call && call.started), heard: heard.size, micInUse: [...handedOut].some((t) => t.readyState === 'live'), log: log.slice(), status, loudSec, speaking: !!(call && (call.playing.size > 0 || ctx.currentTime < call.playAt)), guarded: !!(call && agentTalking(call)) }),
  };
})();
