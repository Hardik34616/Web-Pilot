// Safety rules: every action is classified before it runs.
//   routine   — typing, scrolling, waiting, ordinary choices, reading/copying text, tab switching
//   important — clicks, navigation, accepting terms, filling a generated password
//   sensitive — payments / deletion, submit buttons the goal didn't ask for, protected profile fields
//   blocked   — CAPTCHAs, card / bank / government ID numbers, non-generated passwords, unverified OTPs

import { GENERATED_PASSWORD_KEY } from './planner.js';

// Money or destruction: always needs explicit approval, in every mode.
const CRITICAL = /\b(pay|payment|purchase|buy|checkout|place order|order now|delete|remove account|deactivate|close account|transfer|send money|donate|withdraw|confirm payment)\b/i;
// Final submissions: allowed automatically only when the goal asks for them.
const FINAL = /\b(submit|register|sign ?up|create (an |my )?account|join|apply|finish|complete|confirm|send|book|enrol|enroll|subscribe|verify)\b/i;
const NAV_SAFE = /\b(next|continue|back|previous|prev|proceed to step|save (and|&) continue|go to step)\b/i;
const TERMS = /\b(terms|agree|accept|consent|privacy|policy|conditions|declare|declaration)\b/i;
const HARD_SECRET = /\b(captcha|cvv|cvc|card number|credit card|debit card|atm pin|upi pin|security code|aadhaar|ssn|pan number|account number|routing|ifsc)\b/i;
const OTP_SECRET = /\b(otp|one.time|verification code|verify code|passcode|email code|2fa|mfa)\b/i;

const GOAL_SUBMITS = /\b(solve|submit|sign ?up|register|create (an |a |my )?account|make (an |a )?account|apply|enrol|enroll|book|send|complete (the |my )?(registration|application|form|booking|order|process)|join|verify|(till|until|up ?to|upto|to) (the )?(last|final|end|payment) (step|page|stage)?|all the way|end.to.end|finish (it|everything|the process))\b/i;
const GOAL_HOLDS = /\b(don'?t|do not|without|before) submit|prepare|ready (for|to) submi|review before/i;

/** Does the user's goal itself authorize final submit / sign-up clicks? */
export const goalAuthorizesSubmit = (goal) => GOAL_SUBMITS.test(goal || '') && !GOAL_HOLDS.test(goal || '');

export function isHardSecretField(el) {
  if (!el) return false;
  return /^cc-/.test(el.autocomplete || '') || HARD_SECRET.test(el.label || '');
}

export function isOtpField(el) {
  if (!el) return false;
  return (el.autocomplete || '') === 'one-time-code' || OTP_SECRET.test(`${el.label || ''} ${el.placeholder || ''} ${el.name || ''}`);
}

export function isSecretField(el) {
  return isHardSecretField(el) || isOtpField(el);
}

export function classify(action, el, { askKeys = [], goal = '', codeEditor = false, autoOtp = true, clipboard = '' } = {}) {
  const label = el?.label || '';
  const text = `${label} ${action.description || ''}`;

  if (action.type === 'fill' || action.type === 'select' || action.type === 'choose' || action.type === 'paste') {
    if (isHardSecretField(el)) {
      return { level: 'blocked', reason: 'WebPilot never types CAPTCHAs, card, bank or ID numbers — ask the user (ask_user) instead' };
    }
    if (isOtpField(el)) {
      const fromCopiedOtp = !!autoOtp && (action.otp === true || (clipboard && (!action.value || action.value === clipboard)));
      if (!fromCopiedOtp) {
        return { level: 'blocked', reason: 'WebPilot only fills OTPs retrieved automatically from your Gmail (or ask_user)' };
      }
      return { level: 'routine', reason: 'pastes verification OTP retrieved from your Gmail' };
    }
    if (el?.inputType === 'password') {
      if (action.profileKey !== GENERATED_PASSWORD_KEY) return { level: 'blocked', reason: 'only a WebPilot-generated password can be typed into password fields' };
      return { level: 'important', reason: 'fills a new secure password (shown to you)' };
    }
    if (action.profileKey && askKeys.includes(action.profileKey)) {
      return { level: 'sensitive', reason: `uses protected profile field “${action.profileKey}”` };
    }
    return { level: action.sensitive ? 'sensitive' : 'routine', reason: action.sensitive ? 'marked sensitive by the planner' : '' };
  }

  if (action.type === 'click' || action.type === 'press') {
    if (CRITICAL.test(label) || (action.sensitive && CRITICAL.test(text))) {
      return { level: 'sensitive', reason: 'payment, purchase or deletion' };
    }
    // On a coding judge, submitting / running code is the normal workflow, not a risky final submission.
    if (codeEditor && /\b(submit|run|test|execute|check)\b/i.test(label)) return { level: 'important', reason: 'submits your code to the judge' };
    // Submitting an OTP verification step after auto-OTP retrieval is routine/intended when authorized or part of OTP verification.
    if (action.otp) return { level: 'routine', reason: 'submits the verification OTP' };
    const isFinal = (FINAL.test(label) && !NAV_SAFE.test(label)) || action.sensitive;
    if (isFinal && action.type === 'click') {
      return goalAuthorizesSubmit(goal)
        ? { level: 'important', reason: 'final submit — your goal asked for it' }
        : { level: 'sensitive', reason: 'final submit that your goal did not ask for' };
    }
    return { level: action.type === 'press' ? 'routine' : 'important', reason: action.type === 'press' ? '' : 'clicks a button or link' };
  }

  if (action.type === 'check' || action.type === 'uncheck') {
    if (TERMS.test(label)) return { level: 'important', reason: 'accepts terms or a declaration' };
    return { level: 'routine', reason: '' };
  }

  if (action.type === 'download') {
    return /\b(download|save|get|fetch|pdf|notification|file|document|form|admit card|syllabus|result)\b/i.test(goal)
      ? { level: 'important', reason: 'downloads a file you asked for' }
      : { level: 'sensitive', reason: 'downloads a file your command did not mention' };
  }
  if (action.type === 'navigate' || action.type === 'open_tab') return { level: 'important', reason: `opens ${action.url || 'new tab'}` };
  if (action.type === 'close_tab') return { level: 'routine', reason: 'closes tab' };
  if (action.type === 'switch_tab') return { level: 'routine', reason: 'switches tab' };
  if (action.type === 'fetch_email_otp') return { level: 'routine', reason: 'retrieves verification OTP from Gmail' };
  if (action.type === 'back') return { level: 'important', reason: 'goes back a page' };
  return { level: 'routine', reason: '' }; // scroll, wait, media, ask_user, read_text, copy
}

/** Does this mode require the user to approve an action of this level? */
export function needsApproval(mode, level) {
  if (mode === 'step') return true;
  if (mode === 'review') return level !== 'routine';
  return level === 'sensitive'; // Full Auto still never pays or deletes on its own
}
