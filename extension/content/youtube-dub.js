// WebPilot AI — YouTube Video Detection, Floating Dub UI & Synchronized Audio Player.
// Self-contained Shadow DOM UI + Drift-Corrected Audio Sync (never touches YouTube's native controls).

(() => {
  if (window.__webpilotDubLoaded) return;
  window.__webpilotDubLoaded = true;

  const DEFAULT_LANGS = [
    { code: 'hi', name: 'Hindi', nativeName: 'हिन्दी', supported: true },
    { code: 'en', name: 'English', nativeName: 'English', supported: true },
    { code: 'ta', name: 'Tamil', nativeName: 'தமிழ்', supported: true },
    { code: 'te', name: 'Telugu', nativeName: 'తెలుగు', supported: true },
    { code: 'bn', name: 'Bengali', nativeName: 'বাংলা', supported: true },
    { code: 'pa', name: 'Punjabi', nativeName: 'ਪੰਜਾਬੀ', supported: true },
    { code: 'es', name: 'Spanish', nativeName: 'Español', supported: true },
    { code: 'fr', name: 'French', nativeName: 'Français', supported: true },
    { code: 'de', name: 'German', nativeName: 'Deutsch', supported: true },
    { code: 'ja', name: 'Japanese', nativeName: '日本語', supported: true },
    { code: 'ar', name: 'Arabic', nativeName: 'العربية', supported: true },
  ];

  let languages = DEFAULT_LANGS;
  let currentVideo = null;
  let currentState = { status: 'idle', audioMode: 'original', targetLang: 'hi' };
  let drawerOpen = false;
  let autoDubTriggeredFor = '';
  let lastUrl = location.href;

  // ---------- Video detection ----------
  function parseYouTubeLocation(href = location.href) {
    let u;
    try { u = new URL(href); } catch { return null; }
    if (!/youtube\.com$/i.test(u.hostname.replace(/^www\.|^m\./, ''))) return null;
    if (u.pathname === '/watch') {
      const id = u.searchParams.get('v') || '';
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
        return { videoId: id, isShorts: false, canonicalUrl: `https://www.youtube.com/watch?v=${id}` };
      }
    }
    if (u.pathname.startsWith('/shorts/')) {
      const id = u.pathname.split('/')[2] || '';
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
        return { videoId: id, isShorts: true, canonicalUrl: `https://www.youtube.com/shorts/${id}` };
      }
    }
    return null;
  }

  function findActiveVideo(isShorts) {
    if (isShorts) {
      const activeRenderer = document.querySelector('ytd-reel-video-renderer[is-active] video, ytd-shorts video.video-stream');
      if (activeRenderer) return activeRenderer;
    }
    const vids = [...document.querySelectorAll('video.html5-main-video, #movie_player video, video')];
    return vids.find((v) => v.offsetWidth > 0 && v.offsetHeight > 0 && v.readyState > 0)
      || vids.find((v) => v.offsetWidth > 0 && v.offsetHeight > 0)
      || vids[0]
      || null;
  }

  function readVideoMeta(parsed) {
    const video = findActiveVideo(parsed.isShorts);
    const titleEl = parsed.isShorts
      ? document.querySelector('ytd-reel-video-renderer[is-active] h2, h2.ytShortsVideoTitleViewModelShortsVideoTitle')
      : document.querySelector('ytd-watch-metadata h1 yt-formatted-string, #title h1 yt-formatted-string, h1.ytd-video-primary-info-renderer');
    const channelEl = parsed.isShorts
      ? document.querySelector('ytd-reel-video-renderer[is-active] #channel-name a')
      : document.querySelector('ytd-watch-metadata #channel-name a, #owner #channel-name a');
    const title = (titleEl?.textContent || document.title.replace(/\s*-\s*YouTube$/i, '') || '').trim();
    const channel = (channelEl?.textContent || '').trim();

    // Best-effort source language detection from HTML5 tracks or page metadata
    let sourceLangHint = null;
    if (video?.textTracks?.length) {
      for (const tr of video.textTracks) {
        if (tr.language && !/auto/i.test(tr.label || '')) { sourceLangHint = tr.language.split('-')[0].toLowerCase(); break; }
      }
    }
    if (!sourceLangHint) {
      const trackEl = document.querySelector('video track[srclang]');
      if (trackEl?.getAttribute('srclang')) sourceLangHint = trackEl.getAttribute('srclang').split('-')[0].toLowerCase();
    }

    return {
      ...parsed,
      title,
      channel,
      duration: Number.isFinite(video?.duration) ? video.duration : 0,
      sourceLangHint,
      playback: video ? {
        paused: video.paused,
        currentTime: video.currentTime || 0,
        playbackRate: video.playbackRate || 1,
      } : null,
    };
  }

  // ---------- Synchronized Audio Controller ----------
  class SyncAudioController {
    constructor() {
      this.audio = null;
      this.blobUrl = null;
      this.loadedKey = '';
      this.video = null;
      this.boundHandlers = [];
      this.syncTimer = null;
      this.origMuted = null;
      this.origVolume = null;
      this.audioMode = 'original';
      this.volume = 1;
      this.syncStatus = 'Idle';
      this.audioCtx = null;
      this.analyser = null;
      this.waveData = null;
      this.waveRaf = null;
      this.adPaused = false;
    }

    isAdPlaying() {
      const player = document.getElementById('movie_player');
      return !!(player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')));
    }

    attachVideo(videoEl) {
      if (this.video === videoEl) return;
      this.detachVideo();
      this.video = videoEl;
      if (!videoEl) return;

      const on = (evt, fn) => {
        videoEl.addEventListener(evt, fn);
        this.boundHandlers.push([evt, fn]);
      };
      on('play', () => this.onVideoPlay());
      on('playing', () => this.onVideoPlay());
      on('pause', () => this.onVideoPause());
      on('waiting', () => this.onVideoPause());
      on('stalled', () => this.onVideoPause());
      on('ended', () => this.onVideoPause());
      on('seeking', () => this.onVideoSeek());
      on('seeked', () => this.onVideoSeek(true));
      on('ratechange', () => this.onRateChange());
    }

    detachVideo() {
      this.restoreVideoAudio();
      if (this.video) {
        for (const [evt, fn] of this.boundHandlers) this.video.removeEventListener(evt, fn);
      }
      this.boundHandlers = [];
      this.video = null;
    }

    restoreVideoAudio() {
      if (this.video && this.origMuted !== null) {
        this.video.muted = this.origMuted;
        if (this.origVolume !== null) this.video.volume = this.origVolume;
        this.origMuted = null;
        this.origVolume = null;
      }
    }

    muteVideo() {
      if (!this.video) return;
      if (this.origMuted === null) {
        this.origMuted = this.video.muted;
        this.origVolume = this.video.volume;
      }
      this.video.muted = true;
    }

    async loadDubbedAudio(dubbingId, targetLang) {
      const key = `${dubbingId}:${targetLang}`;
      if (this.loadedKey === key && this.audio) return;
      this.unloadAudio(false);

      const blob = await new Promise((resolve, reject) => {
        const port = chrome.runtime.connect({ name: 'wp-dub-audio' });
        const chunks = [];
        let contentType = 'audio/mpeg';
        port.onMessage.addListener((m) => {
          if (m.type === 'meta') contentType = m.contentType || 'audio/mpeg';
          else if (m.type === 'chunk') {
            const bin = atob(m.data);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            chunks.push(arr);
          } else if (m.type === 'done') {
            port.disconnect();
            resolve(new Blob(chunks, { type: contentType }));
          } else if (m.type === 'error') {
            port.disconnect();
            reject(new Error(m.error || 'Failed to stream dubbed audio.'));
          }
        });
        port.onDisconnect.addListener(() => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        });
        port.postMessage({ cmd: 'fetch', dubbingId, targetLang });
      });

      this.blobUrl = URL.createObjectURL(blob);
      const audio = new Audio(this.blobUrl);
      audio.preload = 'auto';
      audio.volume = this.volume;
      await new Promise((resolve, reject) => {
        const ok = () => { cleanup(); resolve(); };
        const bad = () => { cleanup(); reject(new Error('Browser could not decode the dubbed audio track.')); };
        const cleanup = () => {
          audio.removeEventListener('canplay', ok);
          audio.removeEventListener('loadedmetadata', ok);
          audio.removeEventListener('error', bad);
        };
        audio.addEventListener('canplay', ok, { once: true });
        audio.addEventListener('loadedmetadata', ok, { once: true });
        audio.addEventListener('error', bad, { once: true });
      });
      this.audio = audio;
      this.loadedKey = key;
      this.setupAnalyser(audio);
    }

    async loadDubbedBlob(blob, dubbingId, targetLang) {
      const key = `${dubbingId}:${targetLang}`;
      this.unloadAudio(false);
      this.blobUrl = URL.createObjectURL(blob);
      const audio = new Audio(this.blobUrl);
      audio.preload = 'auto';
      audio.volume = this.volume;
      await new Promise((resolve, reject) => {
        const ok = () => { cleanup(); resolve(); };
        const bad = () => { cleanup(); reject(new Error('Browser could not decode the dubbed audio track.')); };
        const cleanup = () => {
          audio.removeEventListener('canplay', ok);
          audio.removeEventListener('loadedmetadata', ok);
          audio.removeEventListener('error', bad);
        };
        audio.addEventListener('canplay', ok, { once: true });
        audio.addEventListener('loadedmetadata', ok, { once: true });
        audio.addEventListener('error', bad, { once: true });
      });
      this.audio = audio;
      this.loadedKey = key;
      this.setupAnalyser(audio);
    }

    setupAnalyser(audio) {
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        this.audioCtx = this.audioCtx || new AC();
        const src = this.audioCtx.createMediaElementSource(audio);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 32;
        src.connect(this.analyser);
        this.analyser.connect(this.audioCtx.destination);
        this.waveData = new Uint8Array(this.analyser.frequencyBinCount);
      } catch {
        this.analyser = null;
      }
    }

    setMode(mode) {
      this.audioMode = mode === 'dubbed' && this.audio ? 'dubbed' : 'original';
      if (this.audioMode === 'dubbed') {
        this.muteVideo();
        this.syncAndPlay();
        this.startLoop();
      } else {
        this.stopLoop();
        if (this.audio) this.audio.pause();
        this.restoreVideoAudio();
        this.syncStatus = 'Original audio';
      }
      renderUI();
      chrome.runtime.sendMessage({ cmd: 'dub:syncUpdate', patch: { audioMode: this.audioMode, syncStatus: this.syncStatus } }).catch(() => {});
    }

    setVolume(val) {
      this.volume = Math.max(0, Math.min(1, Number(val)));
      if (this.audio) this.audio.volume = this.volume;
    }

    onVideoPlay() {
      if (this.audioMode !== 'dubbed' || !this.audio) return;
      if (this.isAdPlaying()) { this.audio.pause(); return; }
      this.muteVideo();
      this.syncAndPlay();
      this.startLoop();
    }

    onVideoPause() {
      if (!this.audio) return;
      this.audio.pause();
      if (this.audioMode === 'dubbed') {
        this.syncStatus = 'Paused';
        renderUI();
      }
    }

    onVideoSeek(isSeeked = false) {
      if (this.audioMode !== 'dubbed' || !this.audio || !this.video) return;
      if (!isSeeked) { this.audio.pause(); return; }
      const target = Math.max(0, Math.min(this.video.currentTime || 0, this.audio.duration || this.video.currentTime || 0));
      this.audio.currentTime = target;
      if (!this.video.paused && !this.isAdPlaying()) this.syncAndPlay();
    }

    onRateChange() {
      if (!this.audio || !this.video) return;
      this.audio.playbackRate = Math.max(0.25, Math.min(4, this.video.playbackRate || 1));
    }

    async syncAndPlay() {
      if (!this.audio || !this.video || this.audioMode !== 'dubbed') return;
      if (this.isAdPlaying()) { this.adPaused = true; this.audio.pause(); return; }
      this.adPaused = false;
      this.muteVideo();
      const vTime = this.video.currentTime || 0;
      if (this.audio.duration && vTime >= this.audio.duration) {
        this.audio.pause();
        this.syncStatus = 'Dub track ended';
        return;
      }
      if (Math.abs((this.audio.currentTime || 0) - vTime) > 0.15) {
        this.audio.currentTime = Math.max(0, Math.min(vTime, this.audio.duration || vTime));
      }
      this.audio.playbackRate = Math.max(0.25, Math.min(4, this.video.playbackRate || 1));
      if (!this.video.paused && this.video.readyState >= 2) {
        try {
          if (this.audioCtx?.state === 'suspended') await this.audioCtx.resume();
          await this.audio.play();
          this.syncStatus = `Synced · ${this.audio.playbackRate}x`;
        } catch {
          this.syncStatus = 'Click play to resume audio';
        }
      }
    }

    startLoop() {
      if (this.syncTimer) return;
      this.syncTimer = setInterval(() => this.checkDrift(), 300);
      this.startWaveLoop();
    }

    stopLoop() {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
      cancelAnimationFrame(this.waveRaf);
      this.waveRaf = null;
    }

    checkDrift() {
      if (this.audioMode !== 'dubbed' || !this.audio || !this.video) return;
      if (this.isAdPlaying()) {
        if (!this.adPaused) { this.adPaused = true; this.audio.pause(); this.syncStatus = 'Paused for ad'; renderUI(); }
        return;
      }
      if (this.adPaused && !this.video.paused) {
        this.adPaused = false;
        this.syncAndPlay();
        return;
      }
      if (!this.video.muted) this.muteVideo();
      if (this.video.paused || this.video.readyState < 2) {
        if (!this.audio.paused) this.audio.pause();
        return;
      }
      const vTime = this.video.currentTime || 0;
      if (this.audio.duration && vTime >= this.audio.duration) {
        if (!this.audio.paused) this.audio.pause();
        return;
      }
      if (this.audio.paused) {
        this.syncAndPlay();
        return;
      }
      const baseRate = Math.max(0.25, Math.min(4, this.video.playbackRate || 1));
      const drift = (this.audio.currentTime || 0) - vTime;
      const abs = Math.abs(drift);
      if (abs > 0.28) {
        this.audio.currentTime = Math.max(0, Math.min(vTime, this.audio.duration || vTime));
        this.audio.playbackRate = baseRate;
        this.syncStatus = 'Resynced';
      } else if (abs > 0.09) {
        this.audio.playbackRate = drift > 0 ? baseRate * 0.96 : baseRate * 1.04;
        this.syncStatus = `Synced (±${Math.round(abs * 1000)}ms)`;
      } else {
        if (this.audio.playbackRate !== baseRate) this.audio.playbackRate = baseRate;
        this.syncStatus = `Synced · ${baseRate}x`;
      }
      updateSyncBadge();
    }

    startWaveLoop() {
      const step = () => {
        if (this.audioMode !== 'dubbed' || !this.audio || this.audio.paused) return;
        updateWaveBars(this.analyser, this.waveData);
        this.waveRaf = requestAnimationFrame(step);
      };
      this.waveRaf = requestAnimationFrame(step);
    }

    unloadAudio(restore = true) {
      this.stopLoop();
      if (this.audio) {
        this.audio.pause();
        this.audio.src = '';
        this.audio = null;
      }
      if (this.blobUrl) {
        URL.revokeObjectURL(this.blobUrl);
        this.blobUrl = null;
      }
      this.loadedKey = '';
      this.analyser = null;
      this.audioMode = 'original';
      if (restore) this.restoreVideoAudio();
    }
  }

  const player = new SyncAudioController();

  // ---------- Shadow DOM Floating UI ----------
  let host = null, shadow = null, uiRefs = {};

  function ensureHost() {
    if (host && host.isConnected) return;
    host = document.createElement('div');
    host.id = 'webpilot-dub-host';
    host.style.cssText = 'position:fixed;top:72px;right:18px;z-index:2147483000;font-family:"Google Sans","Inter",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;';
    shadow = host.attachShadow({ mode: 'open' });
    const logoUrl = chrome.runtime.getURL('sidepanel/assets/logo.png');
    shadow.innerHTML = `
      <style>
        :host { all: initial; font-family: "Google Sans", "Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
        * { box-sizing: border-box; }
        [hidden] { display: none !important; }
        .wrap {
          --bg: rgba(255, 255, 255, .88);
          --bg-2: rgba(246, 244, 255, .94);
          --line: rgba(116, 92, 230, .20);
          --text: #161428;
          --text-2: #5b5678;
          --accent: #6344f5;
          --accent-2: #7c5cff;
          --accent-soft: rgba(99, 68, 245, .12);
          --ok: #10b981;
          --danger: #e11d48;
          --danger-soft: rgba(225, 29, 72, .11);
          --shadow: 0 12px 34px rgba(24, 18, 60, .18), 0 1px 0 rgba(255,255,255,.8) inset;
          display: flex; flex-direction: column; align-items: flex-end; gap: 8px;
          color: var(--text); font-size: 12.5px;
        }
        .wrap.dark {
          --bg: rgba(18, 16, 30, .86);
          --bg-2: rgba(28, 25, 48, .92);
          --line: rgba(167, 139, 250, .24);
          --text: #f3f2ff;
          --text-2: #aca6ca;
          --accent: #7c5cff;
          --accent-2: #9880ff;
          --accent-soft: rgba(124, 92, 255, .20);
          --ok: #34d399;
          --danger: #fb7185;
          --danger-soft: rgba(251, 113, 133, .16);
          --shadow: 0 14px 36px rgba(0, 0, 0, .48), 0 1px 0 rgba(255,255,255,.10) inset;
        }
        .fab {
          display: inline-flex; align-items: center; gap: 8px;
          padding: 7px 13px 7px 9px; border-radius: 999px;
          border: 1px solid var(--line); background: var(--bg); color: var(--text);
          box-shadow: var(--shadow); backdrop-filter: blur(18px) saturate(160%);
          cursor: pointer; font: 600 12px/1 inherit; letter-spacing: -.01em;
          transition: transform .16s ease, border-color .16s ease, box-shadow .16s ease;
        }
        .fab:hover { transform: translateY(-1px); border-color: var(--accent); }
        .fab img { width: 20px; height: 20px; object-fit: contain; }
        .fab .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--text-2); opacity: .5; }
        .fab.processing .dot { background: var(--accent); opacity: 1; animation: pulse 1.1s infinite; }
        .fab.dubbed .dot { background: var(--ok); opacity: 1; box-shadow: 0 0 0 3px rgba(16,185,129,.22); }
        @keyframes pulse { 50% { opacity: .35; transform: scale(.85); } }

        .card {
          width: 316px; border-radius: 18px; padding: 14px;
          border: 1px solid var(--line); background: var(--bg); color: var(--text);
          box-shadow: var(--shadow); backdrop-filter: blur(22px) saturate(180%);
          animation: popIn .2s cubic-bezier(.22,.8,.24,1);
        }
        @keyframes popIn { from { opacity: 0; transform: translateY(-6px) scale(.97); } to { opacity: 1; transform: none; } }
        .hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
        .hd-l { display: flex; align-items: center; gap: 8px; min-width: 0; }
        .hd-l img { width: 22px; height: 22px; flex: none; }
        .hd-ttl { font-weight: 700; font-size: 13px; white-space: nowrap; }
        .hd-acts { display: flex; gap: 4px; }
        .icon-btn {
          border: 1px solid transparent; background: transparent; color: var(--text-2);
          width: 26px; height: 26px; border-radius: 8px; display: grid; place-items: center; cursor: pointer;
        }
        .icon-btn:hover { background: var(--accent-soft); color: var(--text); }

        .vmeta {
          padding: 9px 10px; border-radius: 12px; border: 1px solid var(--line);
          background: var(--bg-2); margin-bottom: 10px;
        }
        .vtitle { font-weight: 600; font-size: 12px; line-height: 1.3; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
        .vsub { display: flex; justify-content: space-between; gap: 6px; margin-top: 5px; font-size: 10.5px; color: var(--text-2); }

        label.lbl { display: block; font-size: 11px; font-weight: 600; color: var(--text-2); margin-bottom: 5px; }
        select {
          width: 100%; padding: 8px 10px; border-radius: 11px; border: 1px solid var(--line);
          background: var(--bg-2); color: var(--text); font: 500 12.5px inherit; outline: none; margin-bottom: 10px;
        }
        select:focus { border-color: var(--accent); }

        .btn-row { display: flex; gap: 7px; }
        .btn {
          flex: 1; padding: 8px 12px; border-radius: 11px; border: 1px solid var(--line);
          background: var(--bg-2); color: var(--text); font: 600 12px inherit; cursor: pointer;
          transition: filter .15s, transform .12s;
        }
        .btn:hover { filter: brightness(1.06); }
        .btn:active { transform: scale(.97); }
        .btn.primary {
          border: 0; color: #fff;
          background: linear-gradient(135deg, var(--accent-2), var(--accent));
          box-shadow: 0 5px 15px rgba(99, 68, 245, .32);
        }
        .btn.danger { background: var(--danger-soft); color: var(--danger); border-color: rgba(225,29,72,.3); }
        .btn:disabled { opacity: .55; cursor: default; }

        .stage {
          display: flex; align-items: center; gap: 8px; margin-top: 10px;
          padding: 8px 10px; border-radius: 11px; background: var(--accent-soft); font-size: 11.5px;
        }
        .spin {
          width: 13px; height: 13px; border: 2px solid var(--accent); border-right-color: transparent;
          border-radius: 50%; animation: rot .7s linear infinite; flex: none;
        }
        @keyframes rot { to { transform: rotate(360deg); } }

        .player {
          margin-top: 10px; padding: 10px; border-radius: 13px;
          border: 1px solid var(--line); background: var(--bg-2);
        }
        .seg {
          display: grid; grid-template-columns: 1fr 1fr; gap: 3px; padding: 3px;
          border-radius: 999px; border: 1px solid var(--line); background: var(--bg); margin-bottom: 9px;
        }
        .seg button {
          border: 0; background: transparent; color: var(--text-2); padding: 6px;
          border-radius: 999px; font: 600 11.5px inherit; cursor: pointer; transition: background .16s, color .16s;
        }
        .seg button.active {
          background: linear-gradient(135deg, var(--accent-2), var(--accent)); color: #fff;
        }
        .wave-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
        .bars { display: flex; align-items: center; gap: 3px; height: 22px; }
        .bar { width: 3px; height: 5px; border-radius: 99px; background: var(--accent); transition: height 80ms linear; opacity: .85; }
        .sync-txt { font-size: 11px; color: var(--text-2); white-space: nowrap; }
        .vol-row { display: flex; align-items: center; gap: 8px; margin-top: 8px; font-size: 11px; color: var(--text-2); }
        .vol-row input[type="range"] { flex: 1; accent-color: var(--accent); }

        .err {
          margin-top: 10px; padding: 9px 10px; border-radius: 11px;
          background: var(--danger-soft); color: var(--danger); font-size: 11.5px; line-height: 1.4;
        }
        .err-acts { display: flex; gap: 6px; margin-top: 8px; }
        .link-btn {
          margin-top: 8px; width: 100%; border: 0; background: transparent; color: var(--text-2);
          font: 500 11px inherit; cursor: pointer; text-align: center; padding: 4px;
        }
        .link-btn:hover { color: var(--accent-2); }
      </style>
      <div class="wrap" id="wrap">
        <button class="fab" id="fab" title="Dub this video with WebPilot AI">
          <img src="${logoUrl}" alt="" />
          <span>Dub with WebPilot</span>
          <span class="dot"></span>
        </button>
        <div class="card" id="card" hidden>
          <div class="hd">
            <div class="hd-l">
              <img src="${logoUrl}" alt="" />
              <span class="hd-ttl">AI Video Dubbing</span>
            </div>
            <div class="hd-acts">
              <button class="icon-btn" id="openPanel" title="Open WebPilot Side Panel">↗</button>
              <button class="icon-btn" id="closeCard" title="Collapse">✕</button>
            </div>
          </div>
          <div class="vmeta">
            <div class="vtitle" id="vtitle">Detecting video…</div>
            <div class="vsub">
              <span id="vsource">Source: Auto-detect</span>
              <span id="vidid"></span>
            </div>
          </div>
          <label class="lbl" for="langSel">Target language</label>
          <select id="langSel"></select>
          <div class="btn-row">
            <button class="btn primary" id="startBtn">Start Dubbing</button>
            <button class="btn danger" id="cancelBtn" hidden>Cancel</button>
          </div>
          <div class="stage" id="stageBox" hidden>
            <span class="spin"></span>
            <span id="stageText">Preparing video…</span>
          </div>
          <div class="player" id="playerBox" hidden>
            <div class="seg">
              <button id="modeDubbed" type="button">Dubbed Audio</button>
              <button id="modeOriginal" type="button">Original Audio</button>
            </div>
            <div class="wave-row">
              <div class="bars" id="bars">${'<span class="bar"></span>'.repeat(10)}</div>
              <span class="sync-txt" id="syncTxt">Ready</span>
            </div>
            <div class="vol-row">
              <span>Dub volume</span>
              <input id="volSlider" type="range" min="0" max="1" step="0.05" value="1" />
            </div>
          </div>
          <div class="err" id="errBox" hidden>
            <div id="errText"></div>
            <div class="err-acts">
              <button class="btn" id="retryBtn" type="button">Retry</button>
              <button class="btn" id="uploadBtn" type="button" hidden>Upload audio/video</button>
            </div>
          </div>
          <input id="fileInput" type="file" accept="audio/*,video/*" hidden />
          <button class="link-btn" id="manualUploadLink" type="button">Or upload an authorized audio/video file instead</button>
        </div>
      </div>
    `;

    const q = (id) => shadow.getElementById(id);
    uiRefs = {
      wrap: q('wrap'), fab: q('fab'), card: q('card'), vtitle: q('vtitle'), vsource: q('vsource'),
      vidid: q('vidid'), langSel: q('langSel'), startBtn: q('startBtn'), cancelBtn: q('cancelBtn'),
      stageBox: q('stageBox'), stageText: q('stageText'), playerBox: q('playerBox'),
      modeDubbed: q('modeDubbed'), modeOriginal: q('modeOriginal'), syncTxt: q('syncTxt'),
      bars: [...q('bars').querySelectorAll('.bar')], volSlider: q('volSlider'),
      errBox: q('errBox'), errText: q('errText'), retryBtn: q('retryBtn'), uploadBtn: q('uploadBtn'),
      fileInput: q('fileInput'), manualUploadLink: q('manualUploadLink'),
    };

    uiRefs.fab.addEventListener('click', () => { drawerOpen = !drawerOpen; renderUI(); });
    q('closeCard').addEventListener('click', () => { drawerOpen = false; renderUI(); });
    q('openPanel').addEventListener('click', () => chrome.runtime.sendMessage({ cmd: 'dub:openSidePanel' }));
    uiRefs.langSel.addEventListener('change', () => savePreferredLang(uiRefs.langSel.value));
    uiRefs.startBtn.addEventListener('click', () => triggerDubbing());
    uiRefs.cancelBtn.addEventListener('click', () => chrome.runtime.sendMessage({ cmd: 'dub:cancel' }));
    uiRefs.retryBtn.addEventListener('click', () => triggerDubbing());
    uiRefs.uploadBtn.addEventListener('click', () => uiRefs.fileInput.click());
    uiRefs.manualUploadLink.addEventListener('click', () => uiRefs.fileInput.click());
    uiRefs.fileInput.addEventListener('change', onFileChosen);
    uiRefs.modeDubbed.addEventListener('click', () => switchAudioMode('dubbed'));
    uiRefs.modeOriginal.addEventListener('click', () => switchAudioMode('original'));
    uiRefs.volSlider.addEventListener('input', () => player.setVolume(uiRefs.volSlider.value));

    populateLanguages();
    document.documentElement.appendChild(host);
  }

  function populateLanguages() {
    if (!uiRefs.langSel) return;
    const prev = uiRefs.langSel.value || currentState.targetLang || 'hi';
    uiRefs.langSel.innerHTML = languages.map((l) =>
      `<option value="${l.code}" ${l.supported === false ? 'disabled' : ''}>${l.name} (${l.nativeName})${l.supported === false ? ' — unavailable' : ''}</option>`
    ).join('');
    if ([...uiRefs.langSel.options].some((o) => o.value === prev)) uiRefs.langSel.value = prev;
  }

  async function savePreferredLang(lang) {
    currentState.targetLang = lang;
    const { settings = {} } = await chrome.storage.local.get('settings');
    settings.dubLang = lang;
    await chrome.storage.local.set({ settings });
  }

  async function triggerDubbing(fileObj = null) {
    if (!currentVideo) return;
    const targetLang = uiRefs.langSel?.value || currentState.targetLang || 'hi';
    const payload = {
      cmd: 'dub:start',
      videoId: currentVideo.videoId,
      videoUrl: currentVideo.canonicalUrl,
      title: currentVideo.title,
      sourceLang: currentVideo.sourceLangHint || 'auto',
      targetLang,
    };
    if (fileObj) {
      if (fileObj.size > 120 * 1024 * 1024) {
        currentState = { ...currentState, status: 'error', error: 'Selected file is larger than 120 MB.' };
        renderUI();
        return;
      }
      const buf = await fileObj.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 8192) {
        bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + 8192, bytes.length)));
      }
      payload.fileBase64 = btoa(bin);
      payload.fileName = fileObj.name;
      payload.fileType = fileObj.type || 'audio/mpeg';
    }
    chrome.runtime.sendMessage(payload);
  }

  function onFileChosen(e) {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (f) triggerDubbing(f);
  }

  function switchAudioMode(mode) {
    player.setMode(mode);
    chrome.runtime.sendMessage({ cmd: 'dub:setAudioMode', audioMode: mode }).catch(() => {});
  }

  function updateSyncBadge() {
    if (uiRefs.syncTxt) uiRefs.syncTxt.textContent = player.syncStatus;
  }

  function updateWaveBars(analyser, waveData) {
    if (!uiRefs.bars?.length) return;
    if (analyser && waveData) {
      analyser.getByteFrequencyData(waveData);
      uiRefs.bars.forEach((b, i) => {
        const v = waveData[i % waveData.length] || 0;
        b.style.height = `${Math.max(4, Math.round((v / 255) * 20))}px`;
      });
    } else {
      const t = Date.now() / 160;
      uiRefs.bars.forEach((b, i) => {
        b.style.height = `${Math.round(6 + Math.abs(Math.sin(t + i * 0.7)) * 13)}px`;
      });
    }
  }

  function renderUI() {
    if (!host || !uiRefs.wrap) return;
    const isDark = document.documentElement.hasAttribute('dark') || window.matchMedia('(prefers-color-scheme: dark)').matches;
    uiRefs.wrap.classList.toggle('dark', isDark);

    const visible = !!currentVideo;
    host.hidden = !visible;
    if (!visible) return;

    uiRefs.card.hidden = !drawerOpen;
    uiRefs.vtitle.textContent = currentVideo.title || 'YouTube Video';
    uiRefs.vsource.textContent = `Original: ${(currentState.sourceLanguage || currentVideo.sourceLangHint || 'Auto').toUpperCase()}`;
    uiRefs.vidid.textContent = currentVideo.isShorts ? 'Shorts' : currentVideo.videoId;

    const busy = currentState.status === 'processing';
    const ready = currentState.status === 'ready';
    const hasErr = currentState.status === 'error';

    uiRefs.fab.classList.toggle('processing', busy);
    uiRefs.fab.classList.toggle('dubbed', ready && player.audioMode === 'dubbed');
    uiRefs.startBtn.disabled = busy;
    uiRefs.startBtn.textContent = ready ? 'Re-dub Video' : 'Start Dubbing';
    uiRefs.cancelBtn.hidden = !busy;
    uiRefs.stageBox.hidden = !busy;
    uiRefs.stageText.textContent = currentState.stage || 'Processing…';

    uiRefs.playerBox.hidden = !ready || !player.audio;
    uiRefs.modeDubbed.classList.toggle('active', player.audioMode === 'dubbed');
    uiRefs.modeOriginal.classList.toggle('active', player.audioMode !== 'dubbed');
    updateSyncBadge();

    uiRefs.errBox.hidden = !hasErr;
    uiRefs.errText.textContent = currentState.error || '';
    uiRefs.uploadBtn.hidden = !currentState.canUploadFallback;
  }

  async function applyState(st) {
    if (!st) return;
    currentState = st;
    if (st.targetLang && uiRefs.langSel && [...uiRefs.langSel.options].some((o) => o.value === st.targetLang)) {
      uiRefs.langSel.value = st.targetLang;
    }
    if (st.status === 'ready' && st.dubbingId && st.targetLang) {
      const wantKey = `${st.dubbingId}:${st.targetLang}`;
      if (player.loadedKey !== wantKey) {
        try {
          await player.loadDubbedAudio(st.dubbingId, st.targetLang);
          player.setMode('dubbed');
          chrome.runtime.sendMessage({ cmd: 'dub:setAudioMode', audioMode: 'dubbed' }).catch(() => {});
        } catch (e) {
          currentState = { ...st, status: 'error', error: e.message || 'Audio playback failed.' };
        }
      } else if (st.audioMode && st.audioMode !== player.audioMode) {
        player.setMode(st.audioMode);
      }
    }
    renderUI();
  }

  // ---------- Navigation & Lifecycle ----------
  async function syncPageVideo() {
    const parsed = parseYouTubeLocation(location.href);
    if (!parsed) {
      if (currentVideo) {
        currentVideo = null;
        player.unloadAudio(true);
        player.detachVideo();
        renderUI();
      }
      return;
    }

    ensureHost();
    const meta = readVideoMeta(parsed);
    const changed = !currentVideo || currentVideo.videoId !== meta.videoId;
    currentVideo = meta;
    const vidEl = findActiveVideo(parsed.isShorts);
    if (vidEl) player.attachVideo(vidEl);

    if (changed) {
      player.unloadAudio(true);
      currentState = { status: 'idle', audioMode: 'original', targetLang: uiRefs.langSel?.value || 'hi' };
      renderUI();

      // Load user's saved preferred language + autoDub setting + validated languages
      const [{ settings = {} }, langRes] = await Promise.all([
        chrome.storage.local.get('settings'),
        chrome.runtime.sendMessage({ cmd: 'dub:getLanguages' }).catch(() => null),
      ]);
      if (langRes?.ok && Array.isArray(langRes.data?.languages)) {
        languages = langRes.data.languages;
        populateLanguages();
      }
      if (settings.dubLang && uiRefs.langSel) uiRefs.langSel.value = settings.dubLang;

      const res = await chrome.runtime.sendMessage({ cmd: 'dub:videoDetected', video: meta }).catch(() => null);
      if (res?.ok && res.data) applyState(res.data);

      if (settings.autoDub && autoDubTriggeredFor !== meta.videoId) {
        autoDubTriggeredFor = meta.videoId;
        drawerOpen = true;
        triggerDubbing();
      }
    } else {
      renderUI();
    }
  }

  let directChunks = [], directMime = 'audio/mpeg';

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.cmd === 'dub:state' && msg.state) {
      applyState(msg.state);
      return;
    }
    if (msg.cmd === 'dub:audioDirectStart') {
      directChunks = [];
      directMime = msg.contentType || 'audio/mpeg';
      sendResponse({ ok: true });
      return;
    }
    if (msg.cmd === 'dub:audioDirectChunk') {
      const bin = atob(msg.data);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      directChunks.push(arr);
      sendResponse({ ok: true });
      return;
    }
    if (msg.cmd === 'dub:audioDirectDone') {
      const blob = new Blob(directChunks, { type: directMime });
      directChunks = [];
      player.loadDubbedBlob(blob, msg.dubbingId, msg.targetLang).then(() => {
        player.setMode('dubbed');
        currentState = { ...currentState, status: 'ready', dubbingId: msg.dubbingId, targetLang: msg.targetLang, audioMode: 'dubbed' };
        renderUI();
      }).catch((e) => {
        currentState = { ...currentState, status: 'error', error: e.message };
        renderUI();
      });
      sendResponse({ ok: true });
      return;
    }
    if (msg.cmd === 'dub:control') {
      if (msg.op === 'setAudioMode') switchAudioMode(msg.audioMode);
      else if (msg.op === 'setVolume') {
        if (uiRefs.volSlider) uiRefs.volSlider.value = msg.volume;
        player.setVolume(msg.volume);
      } else if (msg.op === 'seek' && typeof msg.time === 'number') {
        const t = Math.max(0, msg.time);
        if (player.video) player.video.currentTime = t;
        if (player.audio && player.audioLoaded) {
          try { player.audio.currentTime = t; } catch {}
        }
      } else if (msg.op === 'openDrawer') {
        drawerOpen = true;
        renderUI();
      }
      sendResponse({ ok: true });
      return;
    }
    if (msg.cmd === 'dub:probe') {
      const parsed = parseYouTubeLocation(location.href);
      sendResponse({
        ok: true,
        video: parsed ? readVideoMeta(parsed) : null,
        audioMode: player.audioMode,
        syncStatus: player.syncStatus,
        currentTime: player.video ? player.video.currentTime : 0,
        paused: player.video ? player.video.paused : true,
      });
      return;
    }
  });

  window.addEventListener('yt-navigate-finish', () => setTimeout(syncPageVideo, 250));
  window.addEventListener('yt-page-data-updated', () => setTimeout(syncPageVideo, 250));
  window.addEventListener('popstate', () => setTimeout(syncPageVideo, 250));
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      setTimeout(syncPageVideo, 300);
    } else if (currentVideo) {
      const vidEl = findActiveVideo(currentVideo.isShorts);
      if (vidEl && player.video !== vidEl) player.attachVideo(vidEl);
    }
  }, 900);

  setTimeout(syncPageVideo, 400);
})();
