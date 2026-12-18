//! win_tunnel: talk to an ElevenLabs voice agent from the laptop, or put it into a meeting.
//! See CLAUDE.md for the design. No API key: the agent is public and joined by agent_id.

mod resample;

use std::io::{IsTerminal as _, Write as _};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as B64;
use clap::Parser;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, FromSample, Host, SampleFormat, SizedSample, Stream, StreamConfig};
use futures_util::{SinkExt, StreamExt};
use ringbuf::traits::{Consumer, Observer, Producer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};
use serde_json::{Value, json};
use tokio_tungstenite::tungstenite::Message;

use resample::Resampler;

/// The demo agents (all public, 2 minute call cap): (--lang code, agent id, name, menu label). The first is the default.
const AGENTS: [(&str, &str, &str, &str); 4] = [
    ("fil", "agent_7601m9wg1t3aeggrx748cgrxvyyk", "Maria", "Filipino - Maria"),
    ("de", "agent_0801m9zxyf9fe9jtbw8jh1rmt39y", "Anna", "German - Anna"),
    ("fr", "agent_0401m9zxymg3fm2tvt9ew633kq5a", "Sophie", "French - Sophie"),
    ("hi", "agent_6501ma1a6knzfn4bzhd7shpsthxw", "Priya", "Hindi - Priya"),
];

#[derive(Clone, Copy, clap::ValueEnum)]
enum Lang {
    #[value(alias = "filipino", alias = "tl")]
    Fil,
    #[value(alias = "german")]
    De,
    #[value(alias = "french")]
    Fr,
    #[value(alias = "hindi")]
    Hi,
}

impl Lang {
    fn code(self) -> &'static str {
        match self {
            Lang::Fil => "fil",
            Lang::De => "de",
            Lang::Fr => "fr",
            Lang::Hi => "hi",
        }
    }
}

#[derive(Parser)]
#[command(version, about = "Talk to a voice agent (Filipino, German, French or Hindi), standalone or inside a meeting")]
struct Args {
    /// Put the agent into Zoom/Meet/Teams through a virtual audio cable (Windows only)
    #[arg(long)]
    meeting: bool,
    /// Print the audio devices and exit
    #[arg(long)]
    list_devices: bool,
    /// Meeting mode: output device the agent speaks into
    #[arg(long, default_value = "CABLE Input")]
    cable: String,
    /// Meeting mode: output device to listen to (what the meeting plays). Default: default speakers
    #[arg(long)]
    capture: Option<String>,
    /// Standalone: microphone to use (default: system default)
    #[arg(long)]
    mic: Option<String>,
    /// Standalone: speakers to use (default: system default)
    #[arg(long)]
    speaker: Option<String>,
    /// Language of the agent: fil (Maria), de (Anna), fr (Sophie) or hi (Priya). Without --lang or --agent you are asked.
    #[arg(long, value_enum, conflicts_with = "agent")]
    lang: Option<Lang>,
    /// Any other public agent id to talk to (instead of --lang)
    #[arg(long)]
    agent: Option<String>,
    /// Let people talk over the agent. Off by default: while the agent talks (and 0.7 s after) it is
    /// sent silence, so it never hears itself coming back from a speaker. Turn on only with headphones.
    #[arg(long)]
    interrupt: bool,
    /// Debug: no audio devices; send this text as the user's message instead
    #[arg(long, hide = true)]
    say: Option<String>,
}

#[tokio::main]
async fn main() {
    let args = Args::parse();
    let result = if args.list_devices { list_devices() } else { run(args).await };
    if let Err(e) = result {
        eprintln!("Error: {e:#}");
        wait_for_enter();
        std::process::exit(1);
    }
}

/// "1".."N" (or empty = the first) or a language code -> index into AGENTS.
fn parse_choice(s: &str) -> Option<usize> {
    let s = s.trim().to_ascii_lowercase();
    if s.is_empty() {
        return Some(0);
    }
    match s.parse::<usize>() {
        Ok(n) if (1..=AGENTS.len()).contains(&n) => Some(n - 1),
        Ok(_) => None,
        Err(_) => AGENTS.iter().position(|a| a.0 == s),
    }
}

/// Which agent to call, as (agent id, name). --agent wins, then --lang. With neither, a person at a
/// terminal picks a number (Enter alone = Filipino); a script or --say gets Filipino without a question.
fn choose_agent(args: &Args) -> (String, String) {
    if let Some(id) = &args.agent {
        let name = AGENTS.iter().find(|a| a.1 == id).map_or("Agent", |a| a.2);
        return (id.clone(), name.to_string());
    }
    let known = |i: usize| (AGENTS[i].1.to_string(), AGENTS[i].2.to_string());
    if let Some(lang) = args.lang {
        let i = AGENTS.iter().position(|a| a.0 == lang.code()).unwrap_or(0);
        return known(i);
    }
    if args.say.is_none() && std::io::stdin().is_terminal() {
        println!("Choose a language:");
        for (i, a) in AGENTS.iter().enumerate() {
            println!("  {}  {}", i + 1, a.3);
        }
        loop {
            print!("Press a number from 1 to {}, then Enter (Enter alone = 1): ", AGENTS.len());
            let _ = std::io::stdout().flush();
            let mut line = String::new();
            if std::io::stdin().read_line(&mut line).unwrap_or(0) == 0 {
                break; // input closed: use the default
            }
            if let Some(i) = parse_choice(&line) {
                return known(i);
            }
            println!("Please press a number from 1 to {}.", AGENTS.len());
        }
    }
    known(0)
}

fn wait_for_enter() {
    print!("Press Enter to close.");
    let _ = std::io::stdout().flush();
    let _ = std::io::stdin().read_line(&mut String::new());
}

// ---------- devices ----------

fn list_devices() -> Result<()> {
    let host = cpal::default_host();
    println!("Input devices (microphones):");
    for d in host.input_devices()? {
        println!("  {d}");
    }
    println!("Output devices (speakers, cables):");
    for d in host.output_devices()? {
        println!("  {d}");
    }
    Ok(())
}

/// Find a device by case-insensitive substring, or the default. Never falls back silently.
fn pick(host: &Host, output: bool, name: Option<&str>, role: &str) -> Result<Device> {
    let Some(name) = name else {
        let d = if output { host.default_output_device() } else { host.default_input_device() };
        return d.ok_or_else(|| anyhow!("no default {role} found"));
    };
    let needle = name.to_lowercase();
    let mut devices = if output { host.output_devices()? } else { host.input_devices()? };
    if let Some(d) = devices.find(|d| d.to_string().to_lowercase().contains(&needle)) {
        return Ok(d);
    }
    let _ = list_devices();
    bail!("{role} \"{name}\" not found (see the list above)")
}

// ---------- audio formats ----------

#[derive(Clone, Copy, Debug)]
enum Codec {
    Pcm(u32),
    Ulaw(u32),
}

impl Codec {
    fn parse(s: &str) -> Result<Self> {
        let (kind, rate) = s.split_once('_').ok_or_else(|| anyhow!("bad audio format {s}"))?;
        let rate: u32 = rate.parse().with_context(|| format!("bad audio format {s}"))?;
        match kind {
            "pcm" => Ok(Codec::Pcm(rate)),
            "ulaw" => Ok(Codec::Ulaw(rate)),
            _ => bail!("unsupported audio format {s}"),
        }
    }
    fn rate(self) -> u32 {
        match self {
            Codec::Pcm(r) | Codec::Ulaw(r) => r,
        }
    }
    fn decode(self, bytes: &[u8]) -> Vec<f32> {
        match self {
            Codec::Pcm(_) => bytes
                .chunks_exact(2)
                .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.0)
                .collect(),
            Codec::Ulaw(_) => bytes.iter().map(|&b| ulaw_decode(b) as f32 / 32768.0).collect(),
        }
    }
    fn encode(self, samples: &[f32]) -> Vec<u8> {
        let to_i16 = |s: f32| (s.clamp(-1.0, 1.0) * 32767.0) as i16;
        match self {
            Codec::Pcm(_) => samples.iter().flat_map(|&s| to_i16(s).to_le_bytes()).collect(),
            Codec::Ulaw(_) => samples.iter().map(|&s| ulaw_encode(to_i16(s))).collect(),
        }
    }
}

fn ulaw_decode(b: u8) -> i16 {
    let b = !b;
    let exp = (b >> 4) & 7;
    let mant = (b & 0x0f) as i32;
    let mag = (((mant << 3) + 0x84) << exp) - 0x84;
    (if b & 0x80 != 0 { -mag } else { mag }) as i16
}

fn ulaw_encode(s: i16) -> u8 {
    let sign = if s < 0 { 0x80 } else { 0 };
    let mag = ((s as i32).abs().min(32635) + 0x84) as u32;
    let exp = (31 - mag.leading_zeros()).saturating_sub(7).min(7);
    let mant = (mag >> (exp + 3)) & 0x0f;
    !(sign | (exp << 4) as u8 | mant as u8)
}

// ---------- cpal streams ----------

fn err_fn(e: cpal::Error) {
    eprintln!("audio error: {e}");
}

/// Capture: downmix to mono f32 and push into the ring. Never blocks.
fn input_stream(dev: &Device, cfg: StreamConfig, fmt: SampleFormat, prod: HeapProd<f32>) -> Result<Stream> {
    fn build<T>(dev: &Device, cfg: StreamConfig, mut prod: HeapProd<f32>) -> Result<Stream>
    where
        T: SizedSample + Send + 'static,
        f32: FromSample<T>,
    {
        let ch = cfg.channels as usize;
        let s = dev.build_input_stream::<T, _, _>(
            cfg,
            move |data: &[T], _| {
                // Average at most the first two channels: multichannel devices (BlackHole 16ch)
                // carry the signal there, and averaging silent channels would make it quieter.
                let used = ch.min(2);
                for frame in data.chunks(ch) {
                    let sum: f32 = frame[..used].iter().map(|&s| s.to_sample::<f32>()).sum();
                    let _ = prod.try_push(sum / used as f32); // drop on overflow
                }
            },
            err_fn,
            None,
        )?;
        Ok(s)
    }
    match fmt {
        SampleFormat::F32 => build::<f32>(dev, cfg, prod),
        SampleFormat::I16 => build::<i16>(dev, cfg, prod),
        SampleFormat::U16 => build::<u16>(dev, cfg, prod),
        SampleFormat::I32 => build::<i32>(dev, cfg, prod),
        f => bail!("unsupported input sample format {f}"),
    }
}

/// Playback: pop mono f32 from the ring into every channel. On `flush`, drop the queue.
fn output_stream(
    dev: &Device,
    cfg: StreamConfig,
    fmt: SampleFormat,
    cons: HeapCons<f32>,
    flush: Arc<AtomicBool>,
) -> Result<Stream> {
    fn build<T>(dev: &Device, cfg: StreamConfig, mut cons: HeapCons<f32>, flush: Arc<AtomicBool>) -> Result<Stream>
    where
        T: SizedSample + FromSample<f32> + Send + 'static,
    {
        let ch = cfg.channels as usize;
        let s = dev.build_output_stream::<T, _, _>(
            cfg,
            move |data: &mut [T], _| {
                if flush.swap(false, Ordering::AcqRel) {
                    cons.clear();
                }
                for frame in data.chunks_mut(ch) {
                    let v = T::from_sample(cons.try_pop().unwrap_or(0.0));
                    frame.fill(v);
                }
            },
            err_fn,
            None,
        )?;
        Ok(s)
    }
    match fmt {
        SampleFormat::F32 => build::<f32>(dev, cfg, cons, flush),
        SampleFormat::I16 => build::<i16>(dev, cfg, cons, flush),
        SampleFormat::U16 => build::<u16>(dev, cfg, cons, flush),
        SampleFormat::I32 => build::<i32>(dev, cfg, cons, flush),
        f => bail!("unsupported output sample format {f}"),
    }
}

/// Live audio: the two streams plus the tokio-side ring ends.
struct Audio {
    _streams: (Stream, Stream),
    mic: HeapCons<f32>,
    mic_rate: u32,
    spk: HeapProd<f32>,
    spk_rate: u32,
    flush: Arc<AtomicBool>,
}

fn open_audio(args: &Args) -> Result<Audio> {
    let host = cpal::default_host();
    // (capture device, its config, playback device)
    let (cap_dev, cap_cfg, out_dev) = if args.meeting {
        if !cfg!(windows) {
            bail!("--meeting needs Windows (it records the speakers with WASAPI loopback)");
        }
        let cable = pick(&host, true, Some(&args.cable), "cable device")?;
        let cap = pick(&host, true, args.capture.as_deref(), "capture device")?;
        if cap.to_string() == cable.to_string() {
            bail!("the capture device must be your speakers/headphones, not the cable");
        }
        let cfg = cap.default_output_config()?; // loopback uses the render format
        println!("Agent speaks into : {cable}");
        println!("Agent listens to  : {cap} (loopback)");
        println!("In Zoom/Meet set Microphone = \"CABLE Output\" and Speaker = {cap}.");
        (cap, cfg, cable)
    } else {
        let mic = pick(&host, false, args.mic.as_deref(), "microphone")?;
        let spk = pick(&host, true, args.speaker.as_deref(), "speaker")?;
        let cfg = mic.default_input_config()?;
        println!("Microphone : {mic}");
        println!("Speakers   : {spk}");
        println!("Use headphones for best results (otherwise the agent can hear itself).");
        (mic, cfg, spk)
    };
    let out_cfg = out_dev.default_output_config()?;

    let mic_rate = cap_cfg.sample_rate();
    let spk_rate = out_cfg.sample_rate();
    let (mic_prod, mic) = HeapRb::<f32>::new(mic_rate as usize * 10).split();
    let (spk, spk_cons) = HeapRb::<f32>::new(spk_rate as usize * 120).split();
    let flush = Arc::new(AtomicBool::new(false));

    let cap_fmt = cap_cfg.sample_format();
    let out_fmt = out_cfg.sample_format();
    let ins = input_stream(&cap_dev, cap_cfg.into(), cap_fmt, mic_prod)
        .context("could not open the capture device")?;
    let outs = output_stream(&out_dev, out_cfg.into(), out_fmt, spk_cons, flush.clone())
        .context("could not open the playback device")?;
    ins.play()?;
    outs.play()?;
    Ok(Audio { _streams: (ins, outs), mic, mic_rate, spk, spk_rate, flush })
}

// ---------- conversation ----------

async fn run(args: Args) -> Result<()> {
    let (agent_id, name) = choose_agent(&args);
    let mut audio = if args.say.is_none() { Some(open_audio(&args)?) } else { None };

    let url = format!("wss://api.elevenlabs.io/v1/convai/conversation?agent_id={agent_id}");
    println!("Connecting to {name}…");
    let (ws, _) = tokio_tungstenite::connect_async(url.as_str())
        .await
        .context("could not connect to ElevenLabs")?;
    let (mut tx, mut rx) = ws.split();

    // Set once the server tells us the formats.
    let mut formats: Option<(Codec, Codec)> = None; // (input, output)
    let mut up: Option<Resampler> = None; // mic rate -> agent input rate
    let mut down: Option<Resampler> = None; // agent output rate -> speaker rate
    let mut buf: Vec<f32> = Vec::new();
    let mut res: Vec<f32> = Vec::new();
    let mut tick = tokio::time::interval(Duration::from_millis(100));
    // Echo guard: when the agent's voice was last still queued for playback.
    let mut last_voice = std::time::Instant::now() - Duration::from_secs(10);
    // Audio events up to this id belong to a reply the user interrupted: don't play them.
    let mut cut_id: i64 = -1;

    loop {
        tokio::select! {
            msg = rx.next() => {
                let msg = match msg {
                    None => break,
                    Some(Err(e)) => { eprintln!("connection error: {e}"); break; }
                    Some(Ok(m)) => m,
                };
                let text = match msg {
                    Message::Text(t) => t,
                    Message::Close(f) => {
                        if let Some(f) = f.filter(|f| !f.reason.is_empty()) {
                            println!("({})", f.reason);
                        }
                        break;
                    }
                    _ => continue,
                };
                let v: Value = match serde_json::from_str(&text) { Ok(v) => v, Err(_) => continue };
                match v["type"].as_str().unwrap_or("") {
                    "conversation_initiation_metadata" => {
                        let m = &v["conversation_initiation_metadata_event"];
                        let inp = Codec::parse(m["user_input_audio_format"].as_str().unwrap_or("pcm_16000"))?;
                        let out = Codec::parse(m["agent_output_audio_format"].as_str().unwrap_or("pcm_16000"))?;
                        println!("Connected (conversation {}, in {inp:?}, out {out:?}). Start talking.\n",
                            m["conversation_id"].as_str().unwrap_or("?"));
                        if let Some(a) = &mut audio {
                            a.mic.clear(); // drop audio captured before the call started
                            up = Some(Resampler::new(a.mic_rate, inp.rate()));
                            down = Some(Resampler::new(out.rate(), a.spk_rate));
                        }
                        formats = Some((inp, out));
                        if let Some(say) = &args.say {
                            let m = json!({"type": "user_message", "text": say});
                            if tx.send(Message::text(m.to_string())).await.is_err() { break; }
                        }
                    }
                    "audio" => {
                        let (Some(a), Some((_, out)), Some(d)) = (&mut audio, formats, &mut down) else { continue };
                        if v["audio_event"]["event_id"].as_i64().is_some_and(|id| id <= cut_id) { continue; }
                        let Some(b64) = v["audio_event"]["audio_base_64"].as_str() else { continue };
                        let Ok(bytes) = B64.decode(b64) else { continue };
                        res.clear();
                        d.process(&out.decode(&bytes), &mut res);
                        a.spk.push_slice(&res);
                    }
                    "interruption" => {
                        if let Some(id) = v["interruption_event"]["event_id"].as_i64() { cut_id = cut_id.max(id); }
                        if let Some(a) = &audio { a.flush.store(true, Ordering::Release); }
                    }
                    "user_transcript" => {
                        let t = v["user_transcription_event"]["user_transcript"].as_str().unwrap_or("");
                        if !t.trim().is_empty() { println!("You:   {t}"); }
                    }
                    "agent_response" => {
                        let t = v["agent_response_event"]["agent_response"].as_str().unwrap_or("");
                        println!("{name}: {t}");
                    }
                    "ping" => {
                        let id = v["ping_event"]["event_id"].clone();
                        if tx.send(Message::text(json!({"type": "pong", "event_id": id}).to_string())).await.is_err() { break; }
                    }
                    _ => {}
                }
            }
            _ = tick.tick() => {
                let (Some(a), Some((inp, _)), Some(u)) = (&mut audio, formats, &mut up) else { continue };
                buf.clear();
                buf.extend(a.mic.pop_iter());
                res.clear();
                if buf.is_empty() {
                    // WASAPI loopback delivers nothing while the meeting is silent. Send silence
                    // so the agent can tell the speaker has finished.
                    res.resize(inp.rate() as usize / 10, 0.0);
                } else {
                    u.process(&buf, &mut res);
                }
                if a.spk.occupied_len() > 0 { last_voice = std::time::Instant::now(); }
                if !args.interrupt && last_voice.elapsed() < Duration::from_millis(700) {
                    res.iter_mut().for_each(|v| *v = 0.0); // the agent is talking: it hears nothing
                }
                let chunk = B64.encode(inp.encode(&res));
                if tx.send(Message::text(json!({"user_audio_chunk": chunk}).to_string())).await.is_err() { break; }
            }
            _ = tokio::signal::ctrl_c() => {
                let _ = tx.send(Message::Close(None)).await;
                println!("\nHung up.");
                return Ok(());
            }
        }
    }
    // Let the last words (usually the goodbye) finish playing, up to 3 s.
    if let Some(a) = &audio {
        for _ in 0..30 {
            if a.spk.occupied_len() == 0 { break; }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        tokio::time::sleep(Duration::from_millis(200)).await; // device buffer
    }
    drop(audio);
    println!("\nCall ended.");
    wait_for_enter();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ulaw_roundtrip() {
        for s in [-32000i16, -1000, -10, 0, 10, 1000, 32000] {
            let back = ulaw_decode(ulaw_encode(s)) as i32;
            assert!((back - s as i32).abs() <= (s as i32).abs() / 16 + 8, "{s} -> {back}");
        }
    }

    fn args(extra: &[&str]) -> Args {
        let mut v = vec!["win_tunnel", "--say", "hi"]; // --say: never ask on a terminal
        v.extend_from_slice(extra);
        Args::parse_from(v)
    }

    #[test]
    fn menu_choices() {
        assert_eq!(parse_choice(""), Some(0));
        assert_eq!(parse_choice(" 1 \r\n"), Some(0));
        assert_eq!(parse_choice("2"), Some(1));
        assert_eq!(parse_choice("3\n"), Some(2));
        assert_eq!(parse_choice("DE"), Some(1));
        assert_eq!(parse_choice("4"), Some(3));
        assert_eq!(parse_choice("hi"), Some(3));
        assert_eq!(parse_choice("5"), None);
        assert_eq!(parse_choice("0"), None);
        assert_eq!(parse_choice("german"), None);
    }

    #[test]
    fn agent_choice() {
        assert_eq!(choose_agent(&args(&[])), (AGENTS[0].1.to_string(), "Maria".to_string()));
        assert_eq!(choose_agent(&args(&["--lang", "de"])).1, "Anna");
        assert_eq!(choose_agent(&args(&["--lang", "fr"])).1, "Sophie");
        assert_eq!(choose_agent(&args(&["--lang", "fil"])).1, "Maria");
        assert_eq!(choose_agent(&args(&["--lang", "hi"])).1, "Priya");
        assert_eq!(choose_agent(&args(&["--lang", "hindi"])).1, "Priya");
        assert_eq!(choose_agent(&args(&["--lang", "german"])).1, "Anna");
        // --agent with a known id keeps its name; an unknown id is just "Agent"
        assert_eq!(choose_agent(&args(&["--agent", AGENTS[2].1])).1, "Sophie");
        assert_eq!(choose_agent(&args(&["--agent", "agent_other"])), ("agent_other".to_string(), "Agent".to_string()));
        // --lang and --agent together is an error
        assert!(Args::try_parse_from(["win_tunnel", "--lang", "de", "--agent", "x"]).is_err());
    }

    #[test]
    fn agent_table_is_sane() {
        let mut ids: Vec<_> = AGENTS.iter().map(|a| a.1).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), AGENTS.len());
        assert!(AGENTS.iter().all(|a| a.1.starts_with("agent_") && !a.2.is_empty()));
    }

    #[test]
    fn resample_length_and_tone() {
        // 1 s of 440 Hz at 48 kHz -> 16 kHz: ~16000 samples, tone survives the low-pass.
        let x: Vec<f32> = (0..48000).map(|i| (i as f32 * 440.0 * std::f32::consts::TAU / 48000.0).sin()).collect();
        let mut r = Resampler::new(48000, 16000);
        let mut out = Vec::new();
        for c in x.chunks(4800) { r.process(c, &mut out); }
        assert!((out.len() as i32 - 16000).abs() <= 1, "{}", out.len());
        let peak = out[8000..].iter().fold(0f32, |m, v| m.max(v.abs()));
        assert!(peak > 0.9 && peak < 1.1, "{peak}");
    }
}
