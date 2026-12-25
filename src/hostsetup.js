// ============================================================================
// LunaCore - host first-run setup: state, tray strings, pairing dialog (main)
// ----------------------------------------------------------------------------
// docs/done_docs/DONE_REMOTE_HOST_PLAN.md, "Host runtime". A new host needs two things before
// it does anything for the phone:
//
//   login   the GitHub PKCE browser login of the HUD (src/cloudauth.js, the
//           session in safeStorage)
//   pair    a phone's passkey in host-keys.local.json (src/hostpairing.js)
//
// Until both are done the tray says "Needs setup" and src/hostmain.js neither
// heartbeats nor claims commands. Strings follow the system language (pl/en).
// ============================================================================

'use strict';

const { resolvePlatform } = require('./platform');

/** Human-readable OS label for host registration UI and logs. */
function hostPlatformLabel(platform) {
  const p = resolvePlatform(platform);
  if (p === 'darwin') return 'macOS';
  if (p === 'win32') return 'Windows';
  return 'Linux';
}

/** 'no-cloud' | 'login' | 'pair' | 'ready'. */
function decideSetup({ configured, loggedIn, paired }) {
  if (!configured) return 'no-cloud';
  if (!loggedIn) return 'login';
  if (!paired) return 'pair';
  return 'ready';
}

const STRINGS = {
  pl: {
    needsSetup: 'Wymaga konfiguracji',
    stateNoCloud: 'Brak konfiguracji chmury (config/cloud.local.json)',
    stateLogin: 'Zaloguj sie do chmury (GitHub)',
    statePair: 'Sparuj telefon',
    stateReady: 'Chmura: zalogowano · telefon sparowany',
    login: 'Zaloguj przez GitHub',
    pair: 'Sparuj telefon',
    pairOpen: 'Parowanie otwarte (10 min)',
    forget: 'Zapomnij wszystkie telefony',
    makeDefault: 'Ustaw ten komputer jako domyslny host',
    openLog: 'Otworz log',
    stop: 'Zatrzymaj',
    pairTitle: 'LunaCore: parowanie telefonu',
    pairMessage: 'Kod: {code}',
    pairDetail: '{label} chce sterowac tym komputerem ({machine}). Potwierdz tylko, jesli telefon pokazuje ten sam kod.',
    pairConfirm: 'Potwierdz',
    pairReject: 'Odrzuc',
    qrTitle: 'Sparuj telefon',
    qrLabel: 'Kod QR do sparowania telefonu',
    qrStep1: 'Otworz LunaCore na telefonie.',
    qrStep2: 'Menu -> Sparuj komputer -> Skanuj kod.',
    qrStep3: 'Zatwierdz Face ID i kliknij Potwierdz tutaj.',
    qrNoCamera: 'Nie masz aparatu? Uzyj 6 cyfr',
    qrMessage: 'Czy Twoj telefon pokazuje {code}?',
    qrDetail: '{label} zeskanowal kod QR i bedzie sterowac komputerem {machine}. Jesli Twoj telefon pokazuje inne cyfry albo nie pokazuje zadnych, to czyjs inny telefon: kliknij Odrzuc.',
    leakedTitle: 'LunaCore: parowanie przerwane',
    leakedMessage: 'Dwa telefony uzyly tego samego kodu QR, wiec zaden nie zostal sparowany. Jesli to nie Ty, ktos mogl widziec ekran. Sprobuj ponownie z nowym kodem.',
    pairHintTitle: 'LunaCore: sparuj telefon',
    pairHint: 'Na telefonie otworz menu -> Sparuj komputer -> Bez aparatu i wpisz nazwe tego komputera: {machine}. Okno parowania jest otwarte przez 10 minut.',
    forgetTitle: 'LunaCore: zapomnij telefony',
    forgetMessage: 'Usunac wszystkie sparowane telefony i ich sesje? Telefon trzeba bedzie sparowac od nowa.',
    forgetConfirm: 'Usun',
    forgetFailed: 'Nie udalo sie usunac kluczy - telefony nadal sa sparowane. ({error})',
    pairCancel: 'Zamknij parowanie',
    cancel: 'Anuluj',
  },
  en: {
    needsSetup: 'Needs setup',
    stateNoCloud: 'No cloud config (config/cloud.local.json)',
    stateLogin: 'Log in to the cloud (GitHub)',
    statePair: 'Pair a phone',
    stateReady: 'Cloud: logged in · phone paired',
    login: 'Log in with GitHub',
    pair: 'Pair a phone',
    pairOpen: 'Pairing open (10 min)',
    forget: 'Forget all phones',
    makeDefault: 'Make this the default host',
    openLog: 'Open log',
    stop: 'Stop',
    pairTitle: 'LunaCore: pair a phone',
    pairMessage: 'Code: {code}',
    pairDetail: '{label} wants to control this computer ({machine}). Confirm only if the phone shows the same code.',
    pairConfirm: 'Confirm',
    pairReject: 'Reject',
    qrTitle: 'Pair a phone',
    qrLabel: 'QR code to pair a phone',
    qrStep1: 'Open LunaCore on the phone.',
    qrStep2: 'Menu -> Pair a host -> Scan the code.',
    qrStep3: 'Approve with Face ID, then click Confirm here.',
    qrNoCamera: 'No camera? Use 6 digits',
    qrMessage: 'Does your phone show {code}?',
    qrDetail: '{label} scanned the QR code and will control {machine}. If your phone shows other digits, or none, this is someone else\'s phone: click Reject.',
    leakedTitle: 'LunaCore: pairing stopped',
    leakedMessage: 'Two phones used the same QR code, so neither was paired. If that was not you, someone may have seen the screen. Try again with a new code.',
    pairHintTitle: 'LunaCore: pair a phone',
    pairHint: 'On the phone open menu -> Pair a host -> No camera and enter this computer\'s name: {machine}. Pairing stays open for 10 minutes.',
    forgetTitle: 'LunaCore: forget phones',
    forgetMessage: 'Remove every paired phone and its sessions? The phone has to be paired again.',
    forgetConfirm: 'Remove',
    forgetFailed: 'Could not remove the keys - the phones are still paired. ({error})',
    pairCancel: 'Close pairing',
    cancel: 'Cancel',
  },
};

/** An Electron locale ("pl", "pl-PL", "en-US") -> 'pl' | 'en'. */
const langOf = (locale) => (typeof locale === 'string' && locale.toLowerCase().startsWith('pl') ? 'pl' : 'en');

/** The string `key` in `lang`, {name} placeholders filled. */
function hostText(lang, key, vars = {}) {
  const table = STRINGS[lang] || STRINGS.en;
  const text = Object.hasOwn(table, key) ? table[key] : STRINGS.en[key] || key;
  return text.replace(/\{(\w+)\}/g, (m, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : m));
}

const STATE_KEYS = { 'no-cloud': 'stateNoCloud', login: 'stateLogin', pair: 'statePair', ready: 'stateReady' };

/** The tray's status line for a setup state. */
const setupLine = (lang, state) => hostText(lang, STATE_KEYS[state] || 'needsSetup');

/** "123456" -> "123 456": easier to compare at a glance. */
const spacedCode = (code) => `${code.slice(0, 3)} ${code.slice(3)}`;

/**
 * The confirm dialog on this machine's screen. Resolves true only on Confirm.
 * On macOS (`darwin`), brings a dock-hidden headless host app to the foreground
 * before showing the alert, and omits Windows-only `noLink`.
 * `qr`: the phone proved it saw the QR code, so the digits are only a double check.
 * @param {{dialog: object, lang: string, machine: string, code: string, label: string, qr?: boolean,
 *   app?: {focus?: Function}, platform?: string}} opts
 */
async function confirmPairing({ dialog, lang, machine, code, label, qr = false, app, platform = process.platform }) {
  const targetPlatform = resolvePlatform(platform);
  if (targetPlatform === 'darwin' && app && typeof app.focus === 'function') {
    app.focus({ steal: true });
  }
  const { response } = await dialog.showMessageBox({
    type: 'question',
    title: hostText(lang, 'pairTitle'),
    message: hostText(lang, qr ? 'qrMessage' : 'pairMessage', { code: spacedCode(code), label }),
    detail: hostText(lang, qr ? 'qrDetail' : 'pairDetail', { label, machine, code: spacedCode(code) }),
    buttons: [hostText(lang, 'pairConfirm'), hostText(lang, 'pairReject')],
    defaultId: 1,
    cancelId: 1,
    ...(targetPlatform === 'win32' ? { noLink: true } : {}),
  });
  return response === 0;
}

/** The QR window's strings (src/hostpairwindow.js). */
function pairWindowText(lang, machine) {
  const tx = (key) => hostText(lang, key);
  return { lang, machine, title: tx('qrTitle'), qrLabel: tx('qrLabel'), steps: [tx('qrStep1'), tx('qrStep2'), tx('qrStep3')], noCamera: tx('qrNoCamera') };
}

module.exports = { pairWindowText, decideSetup, hostText, langOf, setupLine, spacedCode, confirmPairing, hostPlatformLabel, STRINGS };
