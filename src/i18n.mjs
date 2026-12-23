// Server-side locale for strings that reach the user: connectivity-test
// reports, model-list labels, error messages and the vision transcription.
//
// The panel owns the authoritative locale (DSH's setting may be absent, in
// which case the browser decides), so it passes `lang` with every request and
// the hub calls setLang(). The host's durable setting seeds the initial value
// for paths with no request behind them, such as the pasted-image pre-step.

let LANG = 'en';

export function setLang(lang) {
  if (lang === 'zh' || lang === 'en') LANG = lang;
  return LANG;
}

export function getLang() { return LANG; }

/**
 * Read DSH's durable locale preference. DSH 0.3 exposes only
 * SettingsForms.describe(); older builds exposed settings.get(name).
 * @param settings Host settings service, if any.
 * @returns the stored language id, or undefined when unset/unreadable.
 */
export function localePreferenceFromSettings(settings) {
  try {
    const forms = settings?.describe?.();
    if (Array.isArray(forms)) {
      const pref = forms.find((entry) => entry?.ns === 'locale')?.value?.preference;
      if (typeof pref === 'string' && pref !== '') return pref;
    }
  } catch { /* unreadable settings form */ }
  try {
    const pref = settings?.get?.('locale')?.preference;
    if (typeof pref === 'string' && pref !== '') return pref;
  } catch { /* older settings shape unavailable */ }
  return undefined;
}

/** Pick the string for the active locale. Both branches are cheap literals. */
export function tr(zh, en) { return LANG === 'zh' ? zh : en; }
