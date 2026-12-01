// WebPilot AI — ElevenLabs Voice Mode Controller (STT Scribe v1 + Flash v2.5 TTS + Audio-Reactive 3D Orb).
// Reuses the ElevenLabs API key already saved in the Dub tab — zero duplicate key prompts.

const ELEVEN_BASE = 'https://api.elevenlabs.io/v1';
const DEFAULT_VOICE_ID = 'w2VczpnpJO48HDyBg1xV'; // Amay - Professional Indian English
const $ = (s) => document.querySelector(s);

export function initVoiceAgent({
  getSettings,
  isRunning,
  hasPendingApproval,
  answerPendingApproval,
  hasPendingCommit,
  onPendingCommitUtterance,
  onDeveloperUtterance,
  onRunGoal,
  onStopTask,
  onClearChat,
  onShowTab,
  onSetTheme,
}) {
  let active = false;
  let muted = false;
  let paused = false;
  let phase = 'idle'; // idle | nokey | permission | listening | speech | transcribing | working | speaking | paused | muted | error
  let micStream = null;
  let audioCtx = null;
  let micAnalyser = null;
  let ttsAnalyser = null;
  let freqBuf = null;
  let timeBuf = null;
  let mediaRecorder = null;
  let chunks = [];
  let utteranceAborted = false;
  let currentAudio = null;
  let currentAudioUrl = null;
  let rafId = null;
  let cachedVoiceId = DEFAULT_VOICE_ID;

  // VAD state (dual-threshold hysteresis + slow-decay envelope so full multi-clause sentences aren't clipped)
  let ambientRms = 0.006;
  let speechEnvelope = 0;
  let speechOnFrames = 0;
  let speechDetected = false;
  let speechStartAt = 0;
  let lastLoudAt = 0;
  let listenStartedAt = 0;
  let smoothedAmp = 0;
  const SILENCE_COMMIT_MS = 2400;
  const MAX_UTTERANCE_MS = 45000;

  const getKey = () => String(getSettings().elevenLabsKey || '').trim();

  function setStatus(nextPhase, label, subtext) {
    phase = nextPhase;
    const stage = $('#voiceStage');
    if (stage) stage.dataset.phase = nextPhase;
    const stateEl = $('#voiceStateText');
    if (stateEl && label != null) stateEl.textContent = label;
    const pillText = $('#voiceComposerText');
    if (pillText && label != null) pillText.textContent = label;
    const heardEl = $('#voiceHeard');
    if (subtext !== undefined && heardEl) {
      if (subtext) {
        heardEl.textContent = subtext;
        heardEl.hidden = false;
      } else {
        heardEl.hidden = true;
      }
    }
    const keyBanner = $('#voiceNoKeyBanner');
    if (keyBanner) keyBanner.hidden = nextPhase !== 'nokey';
    updateButtons();
  }

  function updateButtons() {
    const muteBtn = $('#voiceMuteBtn');
    const pauseBtn = $('#voicePauseBtn');
    const commitBtn = $('#voiceCommitBtn');
    if (muteBtn) {
      muteBtn.classList.toggle('is-on', muted);
      muteBtn.title = muted ? 'Unmute microphone' : 'Mute microphone';
      muteBtn.setAttribute('aria-pressed', String(muted));
    }
    if (pauseBtn) {
      pauseBtn.classList.toggle('is-on', paused);
      pauseBtn.title = paused ? 'Resume Voice Mode' : 'Pause Voice Mode';
      pauseBtn.setAttribute('aria-pressed', String(paused));
    }
    if (commitBtn) {
      commitBtn.disabled = phase === 'transcribing' || phase === 'nokey' || phase === 'permission';
    }
  }

  function ensureAudioCtx() {
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      audioCtx = new AC();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  }

  function pickRecorderMime() {
    const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', ''];
    return candidates.find((m) => !m || MediaRecorder.isTypeSupported(m)) || '';
  }

  function cleanupTts() {
    if (currentAudio) {
      try { currentAudio.pause(); } catch {}
      currentAudio = null;
    }
    if (currentAudioUrl) {
      try { URL.revokeObjectURL(currentAudioUrl); } catch {}
      currentAudioUrl = null;
    }
    ttsAnalyser = null;
  }

  function stopMic() {
    utteranceAborted = true;
    try {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    } catch {}
    mediaRecorder = null;
    if (micStream) {
      micStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
      micStream = null;
    }
    micAnalyser = null;
  }

  async function resolveFallbackVoiceId(apiKey) {
    try {
      const r = await fetch(`${ELEVEN_BASE}/voices`, { headers: { 'xi-api-key': apiKey } });
      if (!r.ok) return DEFAULT_VOICE_ID;
      const d = await r.json();
      const voices = Array.isArray(d.voices) ? d.voices : [];
      if (voices[0]?.voice_id) return voices[0].voice_id;
    } catch {}
    return DEFAULT_VOICE_ID;
  }

  async function transcribeBlob(blob) {
    const key = getKey();
    if (!key) throw new Error('Add your ElevenLabs API key in the Dub tab first.');
    const fd = new FormData();
    const ext = (blob.type || '').includes('ogg') ? 'ogg' : 'webm';
    fd.set('model_id', 'scribe_v1');
    fd.set('tag_audio_events', 'false');
    fd.set('file', new File([blob], `voice-command.${ext}`, { type: blob.type || 'audio/webm' }));

    const r = await fetch(`${ELEVEN_BASE}/speech-to-text`, {
      method: 'POST',
      headers: { 'xi-api-key': key },
      body: fd,
    });
    if (!r.ok) {
      let msg = `ElevenLabs STT error (${r.status})`;
      try {
        const j = await r.json();
        msg = j.detail?.message || j.error?.message || j.message || msg;
      } catch {}
      throw new Error(msg);
    }
    const data = await r.json();
    return String(data.text || '').trim();
  }

  async function speakText(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    if (!clean || !active) return;
    const key = getKey();
    if (!key) return;

    cleanupTts();
    // Pause recording while speaking so WebPilot doesn't hear itself
    pauseRecordingForTts();
    setStatus('speaking', 'Speaking…');

    try {
      const ttsCall = (vid) => fetch(`${ELEVEN_BASE}/text-to-speech/${encodeURIComponent(vid)}?output_format=mp3_44100_128`, {
        method: 'POST',
        headers: {
          'xi-api-key': key,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: clean.slice(0, 500),
          model_id: 'eleven_flash_v2_5',
          voice_settings: { stability: 0.45, similarity_boost: 0.78 },
        }),
      });
      let r = await ttsCall(cachedVoiceId);
      if (!r.ok && cachedVoiceId === DEFAULT_VOICE_ID) {
        const fb = await resolveFallbackVoiceId(key);
        if (fb && fb !== cachedVoiceId) {
          cachedVoiceId = fb;
          r = await ttsCall(fb);
        }
      }
      if (!r.ok) return;
      if (!active) return;

      const blob = await r.blob();
      currentAudioUrl = URL.createObjectURL(blob);
      const audio = new Audio(currentAudioUrl);
      currentAudio = audio;

      try {
        const ctx = ensureAudioCtx();
        const src = ctx.createMediaElementSource(audio);
        ttsAnalyser = ctx.createAnalyser();
        ttsAnalyser.fftSize = 128;
        ttsAnalyser.smoothingTimeConstant = 0.75;
        src.connect(ttsAnalyser);
        ttsAnalyser.connect(ctx.destination);
      } catch {
        // Fallback: audio still plays even if analyser attach fails
      }

      await new Promise((resolve) => {
        audio.onended = resolve;
        audio.onerror = resolve;
        audio.play().catch(resolve);
      });
    } catch {
      // Non-fatal: voice response failed, still keep Voice Mode alive
    } finally {
      cleanupTts();
      if (active && !paused && !muted && !isRunning()) {
        beginUtteranceRecording();
      }
    }
  }

  function pauseRecordingForTts() {
    utteranceAborted = true;
    try {
      if (mediaRecorder && mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    } catch {}
    mediaRecorder = null;
  }

  function beginUtteranceRecording() {
    if (!active || muted || paused || !micStream) return;
    if (phase === 'speaking' || phase === 'transcribing') return;
    try {
      if (mediaRecorder && mediaRecorder.state === 'recording') return;
    } catch {}

    chunks = [];
    utteranceAborted = false;
    speechDetected = false;
    speechEnvelope = 0;
    speechOnFrames = 0;
    speechStartAt = 0;
    listenStartedAt = performance.now();
    lastLoudAt = listenStartedAt;

    const mimeType = pickRecorderMime();
    try {
      mediaRecorder = mimeType ? new MediaRecorder(micStream, { mimeType }) : new MediaRecorder(micStream);
    } catch {
      mediaRecorder = new MediaRecorder(micStream);
    }

    mediaRecorder.ondataavailable = (e) => {
      if (e.data && e.data.size > 0) chunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      const aborted = utteranceAborted;
      const hadSpeech = speechDetected;
      const recorded = chunks;
      chunks = [];
      mediaRecorder = null;
      if (aborted || !active || !recorded.length) return;
      if (!hadSpeech && performance.now() - listenStartedAt < 400) return;
      const blob = new Blob(recorded, { type: mimeType || 'audio/webm' });
      if (blob.size < 1200) {
        if (active && !muted && !paused && !isRunning()) beginUtteranceRecording();
        return;
      }
      await handleRecordedUtterance(blob);
    };

    mediaRecorder.start(200);
    if (!isRunning()) setStatus('listening', 'Listening…');
  }

  function commitCurrentUtterance() {
    if (!active) return;
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      speechDetected = true;
      utteranceAborted = false;
      mediaRecorder.stop();
    } else if (phase === 'speaking') {
      cleanupTts();
      if (!muted && !paused) beginUtteranceRecording();
    } else if (!muted && !paused && micStream) {
      beginUtteranceRecording();
    }
  }

  async function handleRecordedUtterance(blob) {
    setStatus('transcribing', 'Transcribing voice…');
    try {
      const text = await transcribeBlob(blob);
      if (!active) return;
      if (!text || /^(\[.*\]|\(.*\)|\.+)$/.test(text)) {
        setStatus('listening', 'Listening…', '');
        if (!paused && !muted && !isRunning()) beginUtteranceRecording();
        return;
      }
      setStatus(isRunning() ? 'working' : 'listening', isRunning() ? 'Executing command…' : 'Heard command', `“${text}”`);
      await routeVoiceCommand(text);
    } catch (e) {
      setStatus('error', 'Voice error', e.message || String(e));
      setTimeout(() => {
        if (active && !paused && !muted && !isRunning()) beginUtteranceRecording();
      }, 2200);
    }
  }

  async function routeVoiceCommand(rawText) {
    const low = rawText.toLowerCase().replace(/[.!?,]+$/g, '').trim();

    // 1. Exit commands
    if (/^(exit|close|stop|end|quit)\s+(voice(\s+mode)?|call)$|^(goodbye|bye bye|hang up)$/.test(low)) {
      await speakText('Closing voice mode.');
      stop();
      return;
    }

    // 2. Pending approval dialog voice shortcut
    if (hasPendingApproval && hasPendingApproval()) {
      if (/\b(approve|yes|confirm|allow|go ahead|continue|proceed)\b/.test(low)) {
        answerPendingApproval('approve');
        setStatus('working', 'Approved — continuing…');
        return;
      }
      if (/\b(skip)\b/.test(low)) {
        answerPendingApproval('skip');
        setStatus('working', 'Skipped step…');
        return;
      }
      if (/\b(stop|cancel|deny|no)\b/.test(low)) {
        answerPendingApproval('stop');
        await speakText('Stopped the task.');
        return;
      }
    }

    // 2b. Pending Developer Mode commit review voice shortcut
    if (hasPendingCommit && hasPendingCommit() && onPendingCommitUtterance && (await onPendingCommitUtterance(rawText))) {
      return;
    }

    // 3. Running task interruption
    if (/^(stop|cancel)(\s+(the\s+)?(task|agent|this))?$/.test(low)) {
      if (isRunning()) {
        onStopTask?.();
        await speakText('Stopping the task.');
      } else {
        await speakText('Nothing is running right now.');
      }
      return;
    }

    // 4. Mic / Voice controls
    if (/^(pause|pause listening)$/.test(low)) {
      togglePause(true);
      return;
    }
    if (/^(mute|mute mic|mute microphone)$/.test(low)) {
      toggleMute(true);
      return;
    }
    if (/^(clear|reset)(\s+the)?\s*(chat|log|history)$/.test(low)) {
      onClearChat?.();
      await speakText('Cleared the chat.');
      return;
    }

    // 5. Theme & tab navigation voice commands
    if (/dark mode|switch to dark|enable dark/.test(low)) {
      onSetTheme?.('dark');
      await speakText('Switched to dark mode.');
      return;
    }
    if (/light mode|switch to light|enable light/.test(low)) {
      onSetTheme?.('light');
      await speakText('Switched to light mode.');
      return;
    }
    const tabMatch = low.match(/(?:open|go to|switch to|show)\s+(?:the\s+)?(dub|dubbing|profile|workflows?|settings?)(?:\s+tab)?$/);
    if (tabMatch) {
      const map = { dub: 'dub', dubbing: 'dub', profile: 'profile', workflow: 'workflows', workflows: 'workflows', setting: 'settings', settings: 'settings' };
      const targetTab = map[tabMatch[1]];
      onShowTab?.(targetTab);
      await speakText(`Opened the ${targetTab} tab.`);
      return;
    }

    // 5b. Conversational Developer Mode (commit classification, review/approve/edit, README, freshness, PR summary)
    if (onDeveloperUtterance && (await onDeveloperUtterance(rawText))) {
      return;
    }

    // 6. Standard WebPilot Agent instruction!
    if (isRunning()) {
      await speakText('I am still working on the current task. Say stop to cancel it.');
      return;
    }

    setStatus('working', 'Running task…', `“${rawText}”`);
    await onRunGoal?.(rawText);
    // notifyTaskFinished() handles speaking completion + resuming listening
  }

  async function ensureMicrophone() {
    if (micStream && micStream.getTracks().some((t) => t.readyState === 'live')) return true;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const ctx = ensureAudioCtx();
      const src = ctx.createMediaStreamSource(micStream);
      micAnalyser = ctx.createAnalyser();
      micAnalyser.fftSize = 128;
      micAnalyser.smoothingTimeConstant = 0.72;
      src.connect(micAnalyser);
      freqBuf = new Uint8Array(micAnalyser.frequencyBinCount);
      timeBuf = new Uint8Array(micAnalyser.fftSize);
      return true;
    } catch (e) {
      const errMsg = String(e?.message || e?.name || '');
      if (/NotAllowedError|Permission|Dismissed/i.test(errMsg)) {
        setStatus('permission', 'Enable microphone access', 'Allow microphone in the permission tab that just opened.');
        chrome.tabs?.create?.({ url: chrome.runtime.getURL('sidepanel/mic-permission.html') });
      } else {
        setStatus('error', 'Microphone unavailable', errMsg || 'Could not access your microphone.');
      }
      return false;
    }
  }

  function startRenderLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    const waveCanvas = $('#voiceWave');
    const pillCanvas = $('#voicePillWave');
    let t = 0;

    const frame = () => {
      if (!active) return;
      t += 0.045;

      // Compute active amplitude (from TTS analyser when speaking, mic analyser when listening, else gentle pulse)
      let instantAmp = 0;
      const analyser = (phase === 'speaking' && ttsAnalyser) ? ttsAnalyser : (!muted && !paused && micAnalyser ? micAnalyser : null);

      if (analyser && timeBuf) {
        if (!freqBuf || freqBuf.length !== analyser.frequencyBinCount) freqBuf = new Uint8Array(analyser.frequencyBinCount);
        if (timeBuf.length !== analyser.fftSize) timeBuf = new Uint8Array(analyser.fftSize);
        analyser.getByteTimeDomainData(timeBuf);
        analyser.getByteFrequencyData(freqBuf);

        let sum = 0;
        for (let i = 0; i < timeBuf.length; i++) {
          const v = (timeBuf[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / timeBuf.length);
        instantAmp = Math.min(1, rms * 5.2);

        // Dual-threshold hysteresis VAD during live mic listening so natural mid-sentence pauses aren't clipped
        if (phase === 'listening' || phase === 'speech') {
          const now = performance.now();
          // Smooth envelope: fast attack on syllables, slow decay across brief word gaps
          const alpha = rms > speechEnvelope ? 0.55 : 0.12;
          speechEnvelope += (rms - speechEnvelope) * alpha;

          // Calibrate background noise ONLY when genuinely quiet (never let speech inflate threshold)
          if (!speechDetected && rms < 0.018) {
            ambientRms = Math.min(0.015, Math.max(0.003, ambientRms * 0.94 + rms * 0.06));
          }

          const startThresh = Math.max(0.013, ambientRms * 2.2);
          const sustainThresh = Math.max(0.0065, ambientRms * 1.35);

          if (!speechDetected) {
            if (rms > startThresh) {
              speechOnFrames++;
              if (speechOnFrames >= 3) {
                speechDetected = true;
                speechStartAt = now;
                lastLoudAt = now;
                setStatus('speech', 'Hearing you…');
                const pillText = $('#voiceComposerText');
                if (pillText) pillText.textContent = 'Listening… (tap ■ to send)';
              }
            } else {
              speechOnFrames = Math.max(0, speechOnFrames - 1);
            }
          } else {
            if (rms > sustainThresh || speechEnvelope > sustainThresh) {
              lastLoudAt = now;
            } else {
              const spokenFor = lastLoudAt - speechStartAt;
              const silentFor = now - lastLoudAt;
              if ((spokenFor >= 400 && silentFor >= SILENCE_COMMIT_MS) || (now - speechStartAt >= MAX_UTTERANCE_MS)) {
                if (mediaRecorder && mediaRecorder.state === 'recording') {
                  mediaRecorder.stop();
                }
              }
            }
          }
        }
      } else if (phase === 'transcribing' || phase === 'working') {
        instantAmp = 0.22 + 0.1 * Math.sin(t * 2.2);
      } else if (phase === 'listening') {
        instantAmp = 0.08 + 0.04 * Math.sin(t * 1.4);
      }

      smoothedAmp += (instantAmp - smoothedAmp) * 0.22;

      // Drive 3D orb CSS custom properties
      const orbStage = $('#voiceOrbStage');
      if (orbStage) {
        orbStage.style.setProperty('--voice-amp', smoothedAmp.toFixed(3));
      }

      drawEqualizer(waveCanvas, freqBuf, smoothedAmp, t, phase, muted || paused);
      drawPillRibbon(pillCanvas, smoothedAmp, t, phase);
      rafId = requestAnimationFrame(frame);
    };
    rafId = requestAnimationFrame(frame);
  }

  function drawEqualizer(canvas, bins, amp, t, curPhase, isQuiet) {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 240;
    const h = canvas.clientHeight || 42;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const bars = 29;
    const gap = w / bars;
    const barW = Math.max(2.6, Math.min(3.8, gap * 0.48));
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0.0, 'rgba(96, 165, 250, 0.28)');
    grad.addColorStop(0.24, '#60a5fa');
    grad.addColorStop(0.5, '#8b5cf6');
    grad.addColorStop(0.76, '#ec4899');
    grad.addColorStop(1.0, 'rgba(236, 72, 153, 0.28)');
    ctx.fillStyle = grad;

    const mid = (bars - 1) / 2;
    for (let i = 0; i < bars; i++) {
      const normDist = Math.abs(i - mid) / mid; // 0 center .. 1 edges
      const env = Math.pow(Math.cos(normDist * Math.PI * 0.5), 1.45);
      let binVal = 0.14;
      if (!isQuiet && bins && bins.length) {
        const idx = Math.floor(normDist * Math.min(20, bins.length - 1));
        binVal = (bins[idx] || 0) / 255;
      }
      const wave = 0.22 + 0.16 * Math.sin(t * 2.4 - Math.abs(i - mid) * 0.55);
      const energy = isQuiet ? 0.1 : Math.min(1, 0.14 + (binVal * 0.72 + amp * 0.55 + (curPhase === 'working' || curPhase === 'transcribing' ? wave : wave * 0.35)));
      const barH = Math.max(3.5, (h - 6) * env * energy);
      const x = i * gap + (gap - barW) * 0.5;
      const y = (h - barH) * 0.5;
      ctx.beginPath();
      ctx.roundRect(x, y, barW, barH, barW / 2);
      ctx.fill();
    }
  }

  function drawPillRibbon(canvas, amp, t, curPhase) {
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = canvas.clientWidth || 160;
    const h = canvas.clientHeight || 34;
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
      canvas.width = w * dpr;
      canvas.height = h * dpr;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isQuiet = curPhase === 'paused' || curPhase === 'muted' || curPhase === 'nokey';
    const scaleY = isQuiet ? 2.5 : (4 + amp * 10);

    for (let layer = 0; layer < 2; layer++) {
      ctx.beginPath();
      const midY = h * 0.52;
      const freq = layer === 0 ? 0.036 : 0.048;
      const speed = layer === 0 ? t * 1.45 : -t * 1.1;
      for (let x = 0; x <= w; x += 3) {
        const u = x / w;
        const env = Math.sin(u * Math.PI);
        const y = midY + Math.sin(x * freq + speed) * scaleY * env * (layer === 0 ? 1 : 0.65);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      const grad = ctx.createLinearGradient(0, 0, w, h);
      if (layer === 0) {
        grad.addColorStop(0, 'rgba(96, 165, 250, 0.04)');
        grad.addColorStop(0.5, 'rgba(139, 92, 246, 0.42)');
        grad.addColorStop(1, 'rgba(236, 72, 153, 0.04)');
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2;
      } else {
        grad.addColorStop(0, 'rgba(56, 189, 248, 0.02)');
        grad.addColorStop(0.5, 'rgba(56, 189, 248, 0.34)');
        grad.addColorStop(1, 'rgba(168, 85, 247, 0.02)');
        ctx.strokeStyle = grad;
        ctx.lineWidth = 1.4;
      }
      ctx.stroke();
    }
  }

  async function start() {
    onShowTab?.('agent');
    active = true;
    paused = false;
    muted = false;
    document.body.classList.add('voice-mode');
    startRenderLoop();

    if (!getKey()) {
      setStatus('nokey', 'Add API key in Dub tab', 'Voice Mode uses your ElevenLabs key saved in the Dub tab.');
      return;
    }

    setStatus('listening', 'Connecting mic…', '');
    const ok = await ensureMicrophone();
    if (ok && active && !paused && !muted) {
      beginUtteranceRecording();
    }
  }

  function stop() {
    active = false;
    paused = false;
    muted = false;
    document.body.classList.remove('voice-mode');
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    stopMic();
    cleanupTts();
    setStatus('idle', 'Ready', '');
  }

  function toggleMute(forceMute) {
    muted = typeof forceMute === 'boolean' ? forceMute : !muted;
    if (muted) {
      pauseRecordingForTts();
      cleanupTts();
      setStatus('muted', 'Microphone muted');
    } else if (!paused && active) {
      if (!getKey()) {
        setStatus('nokey', 'Add API key in Dub tab');
        return;
      }
      ensureMicrophone().then((ok) => {
        if (ok && active && !muted && !paused) beginUtteranceRecording();
      });
    }
    updateButtons();
  }

  function togglePause(forcePause) {
    paused = typeof forcePause === 'boolean' ? forcePause : !paused;
    if (paused) {
      pauseRecordingForTts();
      cleanupTts();
      setStatus('paused', 'Paused');
    } else if (!muted && active) {
      if (!getKey()) {
        setStatus('nokey', 'Add API key in Dub tab');
        return;
      }
      ensureMicrophone().then((ok) => {
        if (ok && active && !muted && !paused) beginUtteranceRecording();
      });
    }
    updateButtons();
  }

  async function notifyTaskFinished(status, summaryText) {
    if (!active) return;
    const prefix = {
      achieved: 'Done.',
      completed: 'Task complete.',
      stopped: 'Stopped.',
      'needs-help': 'I need your help.',
      blocked: 'I cannot complete this here.',
      error: 'Something went wrong.',
    }[status] || 'Finished.';
    const spoken = summaryText ? `${prefix} ${summaryText}` : prefix;
    setStatus('listening', prefix, summaryText || '');
    if (!muted && !paused && getKey()) {
      await speakText(spoken);
    } else if (!paused && !muted && active) {
      beginUtteranceRecording();
    }
  }

  async function notifyNeedsUser(question) {
    if (!active) return;
    setStatus('waiting', 'Waiting for you…', question);
    if (!muted && !paused && getKey()) {
      await speakText(question);
    }
  }

  // Wire UI listeners
  $('#voiceBtn')?.addEventListener('click', () => (active ? stop() : start()));
  $('#voiceEndBtn')?.addEventListener('click', stop);
  $('#voiceMuteBtn')?.addEventListener('click', () => toggleMute());
  $('#voicePauseBtn')?.addEventListener('click', () => togglePause());
  $('#voiceCommitBtn')?.addEventListener('click', commitCurrentUtterance);
  $('#voiceSendMirror')?.addEventListener('click', commitCurrentUtterance);
  $('#voiceGoDubBtn')?.addEventListener('click', () => {
    stop();
    onShowTab?.('dub');
    setTimeout(() => $('#dubApiKey')?.focus(), 80);
  });

  chrome.runtime.onMessage?.addListener((msg) => {
    if (msg?.cmd === 'voice:micGranted' && active) {
      ensureMicrophone().then((ok) => {
        if (ok && active && !muted && !paused) beginUtteranceRecording();
      });
    }
  });

  return {
    isActive: () => active,
    start,
    stop,
    onSettingsUpdated() {
      if (!active) return;
      if (getKey() && phase === 'nokey') {
        ensureMicrophone().then((ok) => {
          if (ok && active && !muted && !paused) beginUtteranceRecording();
        });
      }
    },
    notifyTaskFinished,
    notifyNeedsUser,
    speak: (text) => (!muted && !paused && active ? speakText(text) : Promise.resolve()),
  };
}
