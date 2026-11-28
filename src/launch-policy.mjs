export function isPhone({ userAgentData, userAgent }) {
  if (userAgentData?.mobile) return true;
  return /iPhone|iPod|Android.*Mobile|Windows Phone/i.test(userAgent);
}

// Keep a tap across the one reload that installs cross-origin isolation on Pages.
export function resumeAfterReload(store, key, navigation, now) {
  try {
    const until = Number(store.getItem(key));
    store.removeItem(key);
    return navigation === 'reload' && until > now && until <= now + 120000;
  } catch { return false; }
}

export function rememberReload(store, key, now) {
  try {
    store.setItem(key, String(now + 120000));
    return true;
  } catch { return false; }
}
