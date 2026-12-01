const statusEl = document.getElementById('status');
const grantBtn = document.getElementById('grantBtn');

async function requestMic() {
  statusEl.textContent = 'Waiting for Chrome microphone permission prompt…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    statusEl.textContent = 'Microphone enabled! Returning to WebPilot Voice Mode…';
    chrome.runtime.sendMessage({ cmd: 'voice:micGranted' }).catch(() => {});
    setTimeout(() => window.close(), 700);
  } catch (e) {
    statusEl.textContent = `Permission not granted (${e.message || e.name}). Click "Allow Microphone" and choose Allow in Chrome's address bar.`;
  }
}

grantBtn.addEventListener('click', requestMic);
requestMic();
