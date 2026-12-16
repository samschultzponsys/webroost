/*
 * Signed-out detection. Single sign-on sessions (Outlook, ConnectWise,
 * Linkus…) expire now and then, and a tray app that is signed out looks just
 * like one with nothing new. When an app sits on a sign-in page for a while
 * without you looking at it, WebRoost says so with a notification.
 */
import { looksLikeAuth, OriginMatcher } from './origins';

/**
 * Runs in the page: true when it shows a visible password field or a typical
 * "sign in" form, which is how most sites' own login pages look.
 */
export const SIGNIN_PROBE = `(() => {
  const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden'; };
  if ([...document.querySelectorAll('input[type=password]')].some(visible)) return true;
  const user = [...document.querySelectorAll('input[type=email], input[autocomplete=username], input[name*=user i], input[name*=login i]')].some(visible);
  const button = [...document.querySelectorAll('button, input[type=submit], [role=button]')]
    .some((b) => visible(b) && /^\\s*(sign|log)\\s*-?\\s*in\\b|^\\s*next\\s*$/i.test(b.innerText || b.value || ''));
  return user && button;
})()`;

/**
 * Is this URL a sign-in page for the app? Either the identity provider's own
 * page (outside the app's allowed origins), or a login path on the app's own
 * site, or any page of the app that shows a login form (`formSeen`).
 */
export function isSignInPage(url: string, matcher: OriginMatcher, formSeen = false): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  if (!matcher.matches(url)) return looksLikeAuth(url);
  if (formSeen) return true;
  return /\/(login|signin|sign-in|logon|auth\/login|account\/login|user\/login)(\/|$|\.|\?)/i.test(u.pathname);
}
