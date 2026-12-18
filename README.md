# win_tunnel

Talk to an AI voice agent that speaks **Filipino (Maria)**, **German (Anna)**, **French (Sophie)** or **Hindi (Priya)**, from your laptop or inside a
Zoom/Meet/Teams call. It is one file, with no install and no account. The agent hangs up on its own when
its task is done (or after two minutes).

**Google Meet, any computer:** use the bookmark at **https://geekofycoder.github.io/win_tunnel/**: nothing to
install. It adds an "AI agent (win_tunnel)" microphone to Meet; pick it, click **Start call**, and the agent talks with
the people in the call. Pick the agent from the dropdown on the panel, and drag the panel by its top bar to move it. The rest of this file is the Windows app, for Zoom, Teams and other desktop apps.

**Windows app:** download `win_tunnel.exe` from the
[latest release](https://github.com/geekofycoder/win_tunnel/releases/latest).

Needs Windows 10 or 11. The first time you run it, Windows may show **"Windows protected your
PC"**, because the file is not signed: click **More info → Run anyway**.

## Talk to an agent on your laptop

1. Put on headphones. Without them, the agent hears itself and stops mid-sentence.
2. Double-click `win_tunnel.exe` (or run it in a terminal). Press **1** (Filipino), **2** (German), **3** (French) or **4** (Hindi), then Enter.
3. Speak when it says **"Start talking."** What you say and what the agent says appear as text.
4. Press **Ctrl+C** to hang up.

## Put the agent into a meeting (Windows)

One-time setup: install **VB-Audio Virtual Cable** (free, vb-audio.com/Cable), then reboot if
it asks.

1. Run `win_tunnel.exe --meeting` in a terminal.
2. In Zoom/Meet/Teams, set the audio:
   - **Microphone:** `CABLE Output (VB-Audio Virtual Cable)`
   - **Speaker:** your headphones (the device win_tunnel says it "listens to")
3. Other people in the meeting talk, and the agent answers them.

Notes:
- You will **not** hear the agent on your own machine. The others hear it. Use a second device
  to check.
- Your own voice does not reach the meeting while the microphone is set to the cable.
- If win_tunnel listens to the wrong device, run `win_tunnel.exe --list-devices`, then
  `win_tunnel.exe --meeting --capture "part of the name"`.

## All options

```
win_tunnel                       talk on this laptop (default mic + speakers); asks 1/2/3 for the language
win_tunnel --lang de             skip the question: fil (Maria), de (Anna), fr (Sophie) or hi (Priya)
win_tunnel --mic "USB" --speaker "Headphones"
win_tunnel --meeting             the agent in a meeting via the virtual cable
win_tunnel --meeting --cable "CABLE Input" --capture "Headphones"
win_tunnel --list-devices        show device names
win_tunnel --agent <id>          use another (public) ElevenLabs agent (instead of --lang)
```

Device names match on any part of the name, ignoring case.

## How the Meet bookmark works (developers)

`docs/` is the GitHub Pages site. `docs/index.html` builds the bookmark; on meet.google.com it fetches `docs/meet.js`
and runs it through a Trusted Types policy. `meet.js` wraps `enumerateDevices`/`getUserMedia` to offer a virtual
microphone fed by the agent's voice (Web Audio), listens to the call through the `<audio>` elements Meet plays the other
people on, and talks to the agent over the same ElevenLabs WebSocket as the Rust app. No key is used: the agent is public.

## Build (developers)

```
cargo build --release --target x86_64-pc-windows-gnu   # from a Mac, needs mingw-w64
cargo run                                               # Mac standalone test
```
