// The words and the one check for the "enter your code again" step. The server asks for a fresh authenticator code (MFA_REQUIRED) before it confirms a
// payment, issues a document or imports customers; the sign-in module can check a new code without signing the person out.
import type { CodeOutcome } from '../state/session.tsx';

/** Six digits and nothing else. The browser's own pattern check says the same; this is the check the code is sent through. */
export const isSixDigits = (code: string): boolean => /^[0-9]{6}$/.test(code);

/** What to tell the person after a code was checked. Null means it worked. */
export function codeMessage(o: CodeOutcome): string | null {
  switch (o) {
    case 'ok': return null;
    case 'bad_code': return 'That code is not right. Wait for the newest code in your authenticator app and try again.';
    case 'offline': return 'You are offline. Connect to the internet and try again.';
    case 'no_factor': return 'This account has no authenticator app, so the code cannot be checked here.';
    case 'error': return 'Could not check the code. Try again.';
  }
}
