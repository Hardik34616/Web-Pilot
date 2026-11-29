// Automatic email OTP retrieval & tab/Gmail orchestration for WebPilot AI.

const OTP_FIELD_RE = /\b(otp|one.?time|verification code|verify code|passcode|security code|auth code|2fa|mfa|6[- ]?digit|4[- ]?digit)\b/i;
const SMS_ONLY_RE = /\b(sms|text message|whatsapp|mobile number|phone number|on your phone)\b/i;
const EMAIL_HINT_RE = /\b(e-?mail|gmail|inbox|mail)\b/i;
const OTP_EMAIL_RE = /\b(otp|verification|verify|passcode|security code|one[- ]?time|login code|sign[- ]?in code|auth(?:entication)? code|confirm(?:ation)? code|pin)\b/i;
const VERIFY_BTN_RE = /^(verify|submit|confirm|continue|proceed|next|validate|done|complete|check code|verify otp|verify code)\b/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
const brandOf = (host) => {
  const parts = String(host || '').split('.').filter(Boolean);
  if (parts.length >= 2) return parts[parts.length - 2];
  return parts[0] || '';
};

/** Detect whether the current snapshot is waiting for an OTP (and find the field + verify button). */
export function detectOtpScreen(snap) {
  if (!snap || !Array.isArray(snap.elements)) return null;
  if (/mail\.google\.com|accounts\.google\.com/i.test(snap.url || '')) return null;
  const pageText = `${snap.title || ''} ${(snap.headings || []).join(' ')} ${snap.popupText || ''} ${snap.text || ''}`;

  const fields = snap.elements.filter((e) => ['text', 'editable'].includes(e.kind) || (e.kind === 'text' && e.inputType === 'password'));
  const otpEl = fields.find((e) => {
    const meta = `${e.label || ''} ${e.placeholder || ''} ${e.name || ''}`;
    return OTP_FIELD_RE.test(meta);
  });

  if (!otpEl) {
    // Also detect explicit OTP headings with a single generic empty code input or 4-6 digit boxes.
    const hasOtpCopy = OTP_FIELD_RE.test(pageText);
    if (!hasOtpCopy) return null;
    const emptyText = fields.filter((e) => e.empty && !/search|email|user|name|phone/i.test(`${e.label} ${e.placeholder} ${e.name}`));
    if (!emptyText.length) return null;
    const isSmsOnly = SMS_ONLY_RE.test(pageText) && !EMAIL_HINT_RE.test(pageText);
    if (isSmsOnly) return { needed: false, channel: 'phone' };
    const submitEl = findVerifyButton(snap.elements);
    return { needed: true, channel: 'email', otpEl: emptyText[0], submitEl };
  }

  // Only trigger if the OTP input is still empty (or partially filled).
  if (!otpEl.empty && String(otpEl.value || '').trim().length >= 4) return null;
  const isSmsOnly = SMS_ONLY_RE.test(pageText) && !EMAIL_HINT_RE.test(pageText);
  if (isSmsOnly) return { needed: false, channel: 'phone' };

  return { needed: true, channel: 'email', otpEl, submitEl: findVerifyButton(snap.elements) };
}

function findVerifyButton(elements) {
  const btns = elements.filter((e) => e.kind === 'button');
  return btns.find((b) => VERIFY_BTN_RE.test((b.label || '').trim()))
    || btns.find((b) => /\b(verify|submit|confirm|continue)\b/i.test(b.label || '') && !/resend|back|cancel|edit/i.test(b.label || ''))
    || null;
}

/** Infer the target Gmail / email address (supports masked hints like "y***3@gmail.com"). */
export function inferTargetEmail({ instruction = '', profile = {}, steps = [], snapshot = {} } = {}) {
  const text = `${snapshot.popupText || ''} ${snapshot.text || ''}`;
  const fullEmails = [];
  const collect = (s) => {
    const matches = String(s || '').match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) || [];
    for (const m of matches) fullEmails.push(m.toLowerCase());
  };
  collect(instruction);
  for (let i = steps.length - 1; i >= 0; i--) collect(steps[i]);
  collect(text);
  if (profile.email) collect(profile.email);

  const gmail = fullEmails.find((e) => /@(gmail|googlemail)\.com$/i.test(e));
  if (gmail) return gmail;
  if (fullEmails.length) return fullEmails[0];

  const masked = text.match(/([a-z0-9][a-z0-9.*_-]{1,24}@[a-z0-9.-]+\.[a-z]{2,})/i);
  return masked ? masked[1].toLowerCase() : '';
}

/** Match an actual email against a target (exact or masked pattern like "a***b@gmail.com"). */
export function emailMatches(candidate, target) {
  const c = String(candidate || '').trim().toLowerCase();
  const t = String(target || '').trim().toLowerCase();
  if (!c || !t) return false;
  if (c === t) return true;
  if (!t.includes('*')) return false;
  const [cUser, cDom] = c.split('@');
  const [tUser, tDom] = t.split('@');
  if (!cUser || !tUser || cDom !== tDom) return false;
  const re = new RegExp('^' + tUser.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*') + '$', 'i');
  return re.test(cUser);
}

/** Extract the most likely 4–8 character OTP from email text. */
export function extractOtpFromText(text, siteHint = '', excludeOtps = []) {
  const raw = String(text || '');
  if (!raw.trim()) return '';
  const excluded = new Set((excludeOtps || []).map((x) => String(x || '').trim().toUpperCase()));
  const brand = brandOf(siteHint).toLowerCase();

  // Normalize spaced/hyphenated 6-digit codes when clearly labeled (e.g. "code: 123 456" or "OTP is 123-456")
  const candidates = [];
  const add = (code, idx, baseScore) => {
    const cleanCode = code.replace(/[\s-]+/g, '');
    if (cleanCode.length < 4 || cleanCode.length > 8) return;
    if (excluded.has(cleanCode.toUpperCase())) return;
    if (/^(19\d\d|20[0-3]\d)$/.test(cleanCode) && baseScore < 40) return; // avoid bare years

    const before = raw.slice(Math.max(0, idx - 60), idx).toLowerCase();
    const after = raw.slice(idx, Math.min(raw.length, idx + code.length + 45)).toLowerCase();
    const win = `${before} ${after}`;

    // Reject obvious dates, times, prices, phone numbers, zip codes
    if (/[/$₹€£]\s*$/.test(before) || /^\s*[%]/.test(after)) return;
    if (/\b(year|copyright|©|invoice|order #|zip|postal|pincode|tel|phone|port)\b/i.test(before.slice(-24))) return;
    if (/^\d{4}$/.test(cleanCode) && /[-/]\d{1,2}[-/]?$/.test(before)) return;

    let score = baseScore;
    if (/\b(otp|one[- ]?time(?: password| passcode| code)?|verification code|verify(?:ing)? code|security code|passcode|login code|sign[- ]?in code|auth(?:entication)? code|pin)\b/i.test(win)) score += 60;
    if (/\b(code|token|pin)\s*(?:is|:|=|-)\s*$/i.test(before)) score += 50;
    if (/\b(enter|use|type|paste)\b/i.test(before)) score += 20;
    if (/\b(expires?|valid for|minutes?|mins?|seconds?)\b/i.test(after)) score += 25;
    if (brand && win.includes(brand)) score += 15;
    if (cleanCode.length === 6 && /^\d{6}$/.test(cleanCode)) score += 18;
    else if (/^\d{4,8}$/.test(cleanCode)) score += 10;

    candidates.push({ code: cleanCode, score, idx });
  };

  // Pattern 1: grouped 3+3 or 4-4 numeric codes right after code/otp keywords
  const groupedRe = /\b(\d{3}[\s-]\d{3})\b/g;
  let m;
  while ((m = groupedRe.exec(raw))) {
    const before = raw.slice(Math.max(0, m.index - 45), m.index).toLowerCase();
    if (/\b(otp|code|pin|passcode|verify|verification)\b/.test(before)) add(m[1], m.index, 30);
  }

  // Pattern 2: standalone 4–8 digit numbers
  const numRe = /\b(\d{4,8})\b/g;
  while ((m = numRe.exec(raw))) add(m[1], m.index, 15);

  // Pattern 3: alphanumeric 5–8 char codes (must contain at least 1 digit & 1 uppercase letter) explicitly preceded by code/otp keywords
  const alphaRe = /(?:otp|code|passcode|pin|token)\s*(?:is|:|=)?\s*([A-Z0-9]{5,8})\b/gi;
  while ((m = alphaRe.exec(raw))) {
    const c = m[1];
    if (/\d/.test(c) && /[A-Z]/i.test(c)) add(c, m.index, 45);
  }

  if (!candidates.length) return '';
  // Prefer highest score; if two strong OTP candidates are close in score (e.g. a stacked thread), pick the latest (last) one.
  candidates.sort((a, b) => {
    if (a.score >= 60 && b.score >= 60 && Math.abs(b.score - a.score) <= 15) return b.idx - a.idx;
    return b.score - a.score || b.idx - a.idx;
  });
  return candidates[0].score >= 35 ? candidates[0].code : '';
}

/** Score visible inbox rows for relevance to OTPs, strictly prioritizing the latest email by time. */
export function pickOtpEmailRow(rows, siteHint = '', seenIds = new Set()) {
  const brand = brandOf(siteHint).toLowerCase();
  const scored = [];
  rows.forEach((r, i) => {
    if (!r.id || seenIds.has(r.id)) return;
    const hay = `${r.sender || ''} ${r.subject || ''} ${r.snippet || ''} ${r.text || ''}`;
    let score = 0;
    if (OTP_EMAIL_RE.test(hay)) score += 50;
    if (/\b\d{4,8}\b/.test(hay)) score += 20; // snippet often previews the OTP itself!
    if (brand && hay.toLowerCase().includes(brand)) score += 35;
    if (r.unread) score += 10;
    if (score >= 30) {
      scored.push({
        row: r,
        score,
        ts: Number(r.timestampMs) || 0,
        idx: Number.isFinite(r.idx) ? r.idx : i,
      });
    }
  });
  // Strictly newest by timestamp first, then top inbox row order (0 is newest), then relevance score.
  scored.sort((a, b) => {
    if (a.ts && b.ts && a.ts !== b.ts) return b.ts - a.ts;
    if (a.idx !== b.idx) return a.idx - b.idx;
    return b.score - a.score;
  });
  return scored[0]?.row || null;
}

/** Wait for a tab to finish loading (best-effort, capped). */
async function waitTabLoad(tabId, timeoutMs = 10000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) return false;
    if (t.status === 'complete') return true;
    await sleep(250);
  }
  return true;
}

/** Switch Gmail account (/mail/u/0..3/) if targetEmail is specified and doesn't match current account. */
async function ensureGmailAccount({ gmailTabId, targetEmail, inject, send, addMsg, setActivity }) {
  await waitTabLoad(gmailTabId, 10000);
  await inject(gmailTabId);
  let scan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0);
  if (!scan.signedIn) return scan;
  if (!targetEmail || emailMatches(scan.activeEmail, targetEmail)) return scan;

  setActivity('busy', `Switching Gmail account`);
  addMsg('system', `Gmail is on ${scan.activeEmail || 'another account'} — looking for ${targetEmail}…`);

  // 1. If switcher links are not in DOM yet, click the Google Account avatar button to reveal them.
  if (!scan.accountUrls.some((a) => emailMatches(a.email, targetEmail)) && scan.accountBtnId) {
    await send(gmailTabId, { cmd: 'execute', action: { type: 'click', target: scan.accountBtnId } }, 0).catch(() => {});
    await sleep(700);
    scan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0).catch(() => scan);
  }

  const known = scan.accountUrls.find((a) => emailMatches(a.email, targetEmail) && /\/mail\/u\/\d+/.test(a.href || ''));
  if (known) {
    await chrome.tabs.update(gmailTabId, { url: known.href });
    await waitTabLoad(gmailTabId, 10000);
    await sleep(900);
    await inject(gmailTabId);
    return await send(gmailTabId, { cmd: 'gmail_scan' }, 0);
  }

  // 2. Otherwise probe /mail/u/1, /mail/u/2, /mail/u/3 cleanly.
  for (let u = 1; u <= 3; u++) {
    await chrome.tabs.update(gmailTabId, { url: `https://mail.google.com/mail/u/${u}/#inbox` });
    await waitTabLoad(gmailTabId, 9000);
    await sleep(800);
    const curTab = await chrome.tabs.get(gmailTabId).catch(() => null);
    if (!curTab || !new RegExp(`/mail/u/${u}(?:/|$|#)`).test(curTab.url || '')) break; // no account at index u
    await inject(gmailTabId);
    const nextScan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0).catch(() => null);
    if (nextScan?.signedIn && emailMatches(nextScan.activeEmail, targetEmail)) {
      addMsg('system', `Switched Gmail to ${nextScan.activeEmail}.`);
      return nextScan;
    }
  }

  // Fallback back to /u/0 if target account wasn't found among logged-in sessions.
  await chrome.tabs.update(gmailTabId, { url: 'https://mail.google.com/mail/u/0/#inbox' });
  await waitTabLoad(gmailTabId, 9000);
  await sleep(700);
  await inject(gmailTabId);
  return await send(gmailTabId, { cmd: 'gmail_scan' }, 0);
}

/**
 * Full 6-step Gmail OTP automation:
 * 1. Open Gmail in a new Chrome tab (or reuse existing Gmail tab)
 * 2. Switch to matching Gmail account if multiple are logged in
 * 3. Find & read the latest OTP email (polling briefly for arrival)
 * 4. Extract & copy the OTP
 * 5. Return to the original website tab (closing temporary Gmail tab)
 * 6. Paste & submit the OTP
 */
export async function runEmailOtpFlow({
  tabId,
  instruction = '',
  profile = {},
  steps = [],
  originSnap = null,
  excludeOtps = [],
  inject,
  send,
  snapshotTab,
  perform,
  addMsg,
  setActivity,
  setClipboard,
  writeClipboard,
  stopCheck = () => false,
}) {
  const originTabId = tabId;
  const snap = originSnap || await snapshotTab(originTabId);
  const siteHint = hostOf(snap.url);
  const targetEmail = inferTargetEmail({ instruction, profile, steps, snapshot: snap });

  // 1. Open Gmail in a new Chrome tab (unless one is already open, though opening a clean tab is default).
  setActivity('busy', 'Opening Gmail');
  addMsg('system', `Opening Gmail in a new tab${targetEmail ? ` (for ${targetEmail})` : ''}…`);
  const gmailTab = await chrome.tabs.create({ url: 'https://mail.google.com/mail/u/0/#inbox', active: true });
  const gmailTabId = gmailTab.id;
  let otp = '';
  let emailSubject = '';

  try {
    // 2. Switch to the right Gmail account if needed
    let scan = await ensureGmailAccount({ gmailTabId, targetEmail, inject, send, addMsg, setActivity });
    if (!scan.signedIn) {
      return { ok: false, reason: 'Gmail is not signed in. Please sign in to Gmail or enter the OTP manually.', originTabId };
    }

    // 3. Poll inbox up to ~18s for the latest OTP email
    setActivity('busy', 'Checking Gmail for OTP');
    const seenRows = new Set();
    for (let round = 0; round < 5 && !stopCheck(); round++) {
      if (round > 0) {
        if (scan.refreshId) {
          await send(gmailTabId, { cmd: 'execute', action: { type: 'click', target: scan.refreshId } }, 0).catch(() => {});
        }
        await sleep(3200);
        await inject(gmailTabId);
        scan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0);
      }

      // First check if a snippet itself already contains an unmistakable OTP or open the matching row
      const row = pickOtpEmailRow(scan.rows || [], siteHint, seenRows);
      if (!row) continue;

      seenRows.add(row.id);
      emailSubject = row.subject || row.sender || 'OTP email';
      setActivity('busy', 'Reading OTP email');

      await send(gmailTabId, { cmd: 'execute', action: { type: 'click', target: row.id } }, 0);
      await sleep(1100);
      await inject(gmailTabId);
      let threadScan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0);
      if (threadScan.collapsedLastId) {
        await send(gmailTabId, { cmd: 'execute', action: { type: 'click', target: threadScan.collapsedLastId } }, 0).catch(() => {});
        await sleep(600);
        threadScan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0).catch(() => threadScan);
      }

      const excludedSet = new Set((excludeOtps || []).map((x) => String(x || '').trim().toUpperCase()));
      let copiedByGmailBtn = false;
      // 1. Prefer Gmail's built-in "Copy code" smart card button when present
      if (threadScan.copyCodeId) {
        await send(gmailTabId, { cmd: 'execute', action: { type: 'click', target: threadScan.copyCodeId } }, 0).catch(() => {});
        await sleep(300);
        copiedByGmailBtn = true;
        const smart = threadScan.smartCode && !excludedSet.has(threadScan.smartCode.toUpperCase()) ? threadScan.smartCode : '';
        if (smart) { otp = smart; break; }
        try {
          const clipTxt = (await navigator.clipboard.readText()).trim();
          if (/^[A-Za-z0-9]{4,8}$/.test(clipTxt) && !excludedSet.has(clipTxt.toUpperCase())) { otp = clipTxt; break; }
        } catch {}
      }

      // 2. Otherwise extract from the newest message body in the thread
      const bodyText = threadScan.messageText || await send(gmailTabId, { cmd: 'read_text', mode: 'gmail_message' }, 0).catch(() => '');
      otp = extractOtpFromText(bodyText, siteHint, excludeOtps);
      if (!otp && !copiedByGmailBtn) otp = extractOtpFromText(`${row.subject || ''} ${row.snippet || ''}`, siteHint, excludeOtps);
      if (otp || copiedByGmailBtn) {
        if (!otp && copiedByGmailBtn) otp = '__CLIPBOARD__';
        break;
      }
      if (threadScan.backId) {
        await send(gmailTabId, { cmd: 'execute', action: { type: 'click', target: threadScan.backId } }, 0).catch(() => {});
        await sleep(700);
      } else {
        await chrome.tabs.goBack(gmailTabId).catch(() => {});
        await sleep(700);
      }
      scan = await send(gmailTabId, { cmd: 'gmail_scan' }, 0).catch(() => scan);
    }

    if (!otp) {
      return { ok: false, reason: 'Could not find a recent OTP email in Gmail. Check your inbox or Spam folder and enter the code.', originTabId };
    }

    // 4. Copy the extracted OTP to Windows clipboard (unless Gmail's Copy code button already copied it)
    if (otp !== '__CLIPBOARD__') {
      setClipboard(otp);
      if (writeClipboard) await writeClipboard(otp, gmailTabId);
      else { try { await navigator.clipboard.writeText(otp); } catch {} }
      addMsg('system', `Copied latest OTP (${otp.length} chars) from “${emailSubject.slice(0, 50)}”.`);
    } else {
      addMsg('system', `Used Gmail’s “Copy code” button for “${emailSubject.slice(0, 50)}”.`);
    }
  } finally {
    // 5. Return to the original website tab and close the temporary Gmail tab
    await chrome.tabs.update(originTabId, { active: true }).catch(() => {});
    await chrome.tabs.remove(gmailTabId).catch(() => {});
    await sleep(450);
  }

  // 6. Paste and submit the OTP on the original tab
  setActivity('busy', 'Pasting OTP');
  const backSnap = await snapshotTab(originTabId);
  const screen = detectOtpScreen(backSnap);
  if (!screen?.otpEl) {
    return { ok: true, otp, pasted: false, reason: `Copied OTP (${otp}) to your clipboard — paste it into the verification field.`, originTabId };
  }

  await perform({ type: 'paste', target: screen.otpEl.id, otp: true }, otp === '__CLIPBOARD__' ? '' : otp, originTabId);
  await sleep(350);

  // Check if pasting into split boxes auto-submitted the page already; otherwise click Verify/Submit
  const afterPaste = await snapshotTab(originTabId).catch(() => null);
  const stillNeeds = afterPaste ? detectOtpScreen(afterPaste) : null;
  if (stillNeeds?.otpEl || !afterPaste) {
    const btn = stillNeeds?.submitEl || screen.submitEl;
    if (btn) {
      setActivity('busy', `Submitting OTP`);
      await perform({ type: 'click', target: btn.id, otp: true }, null, originTabId);
    } else {
      await perform({ type: 'press', target: screen.otpEl.id, key: 'Enter', otp: true }, null, originTabId);
    }
  }

  return { ok: true, otp, pasted: true, emailSubject, originTabId };
}
