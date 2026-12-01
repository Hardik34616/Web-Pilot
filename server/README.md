# WebPilot AI — ElevenLabs Dubbing Backend

Secure Node.js proxy for ElevenLabs Dubbing API v1. Keeps `ELEVENLABS_API_KEY` strictly on the server so extension JavaScript never touches or exposes credentials.

## Setup

1. Copy `.env.example` to `.env` (or export `ELEVENLABS_API_KEY` in your shell):
   ```powershell
   Copy-Item .env.example .env
   ```
2. Set `ELEVENLABS_API_KEY=your_key_here` in `.env` (or `$env:ELEVENLABS_API_KEY="..."`).
3. Start the server (Node 20+):
   ```powershell
   node index.mjs
   ```

The server listens on `http://127.0.0.1:8787` by default.
