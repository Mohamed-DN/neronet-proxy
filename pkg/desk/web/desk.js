import RFB from './novnc/core/rfb.js';
import KeyTable from './novnc/core/input/keysym.js';
import keysyms from './novnc/core/input/keysymdef.js';

const words = {
  en: {
    title: 'This computer’s screen', start: 'The screen is shown here, in the browser. If someone is at the computer, they are asked for approval first.',
    connect: 'Connect', again: 'Try again', connecting: 'Connecting…', waiting: 'Waiting for approval on the computer.',
    control: 'Remote control', watch: 'View only',
    keyboard: 'Keyboard', real: 'Actual size', leave: 'Disconnect', over: 'Not connected',
    busy: 'Another user is connected or waiting for approval.', wait: 'Your last request wasn’t approved. You can try again in {n} min.',
    no: 'Request not approved.', 'not-allowed': 'You don’t have access to this computer. Contact its owner.',
    'no-screen': 'Screen unavailable. The computer may be locked or its screen may be off.',
    'ended-here': 'Session ended on the remote computer.', 'access-ended': 'Your access to this computer has expired or was revoked.',
    'no-window': 'Session ended: the computer couldn’t show the connection notice.',
    unconfirmed: 'Session ended: NeroNet can’t verify your access. Try again in a moment.',
    'screen-ended': 'The computer stopped sending its screen.', left: 'Session ended.', stopped: 'Screen sharing stopped.',
    lost: 'Connection lost. Check that NeroNet is on.',
  },
  it: {
    title: 'Schermo di questo computer', start: 'Lo schermo viene mostrato qui, nel browser. Se un utente è al computer, prima viene chiesta la sua approvazione.',
    connect: 'Connetti', again: 'Riprova', connecting: 'Connessione in corso…', waiting: 'In attesa di approvazione sul computer.',
    control: 'Controllo remoto', watch: 'Solo visualizzazione',
    keyboard: 'Tastiera', real: 'Dimensioni reali', leave: 'Disconnetti', over: 'Non connesso',
    busy: 'Un altro utente è connesso o in attesa di approvazione.', wait: 'La richiesta precedente non è stata approvata. Potrai riprovare tra {n} min.',
    no: 'Richiesta non approvata.', 'not-allowed': 'Non hai accesso a questo computer. Contatta il proprietario.',
    'no-screen': 'Schermo non disponibile. Il computer potrebbe essere bloccato o avere lo schermo spento.',
    'ended-here': 'Sessione terminata dal computer remoto.', 'access-ended': 'Il tuo accesso a questo computer è scaduto o è stato revocato.',
    'no-window': 'Sessione terminata: il computer non ha potuto mostrare l’avviso di connessione.',
    unconfirmed: 'Sessione terminata: NeroNet non può verificare il tuo accesso. Riprova tra poco.',
    'screen-ended': 'Il computer ha interrotto la trasmissione dello schermo.', left: 'Sessione terminata.', stopped: 'Condivisione dello schermo interrotta.',
    lost: 'Connessione interrotta. Controlla che NeroNet sia attivo.',
  },
};
const lang = navigator.language.startsWith('it') ? 'it' : 'en';
const say = words[lang];
const $ = (id) => document.getElementById(id);
document.documentElement.lang = lang;
$('keyboard').textContent = say.keyboard;
$('size').textContent = say.real;
$('leave').textContent = say.leave;

let rfb = null;

function card(title, text, button) {
  $('screen').hidden = $('tools').hidden = $('mode').hidden = true;
  $('card').hidden = false;
  $('title').textContent = title;
  $('text').textContent = text;
  $('connect').hidden = !button;
  $('connect').textContent = button || '';
}

function connect() {
  card(say.title, say.connecting);
  const ws = new WebSocket(`ws://${location.host}/screen`);
  ws.binaryType = 'arraybuffer';
  let over = false;
  const end = (why) => {
    if (over) return;
    const [reason, n] = why.split(' ');
    over = true;
    rfb = null;
    release();
    // noVNC leaves an error box of its own behind; the card says it instead.
    $('screen').replaceChildren();
    card(say.over, (Object.hasOwn(say, reason) ? say[reason] : say.lost).replace('{n}', n), say.again);
    $('connect').focus();
  };
  ws.addEventListener('close', (e) => end(e.reason || 'lost'));
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    const { state, control } = JSON.parse(e.data);
    if (state === 'waiting') card(say.title, say.waiting);
    if (state === 'open') show(ws, control, end);
  };
}

function show(ws, control, end) {
  $('card').hidden = true;
  $('screen').hidden = $('tools').hidden = $('mode').hidden = false;
  $('mode').textContent = control ? say.control : say.watch;
  document.querySelectorAll('.for-control').forEach((b) => { b.hidden = !control; });
  // From here on noVNC handles the messages. It has to be made in this very step: the screen's greeting comes next.
  rfb = new RFB($('screen'), ws, { shared: true });
  rfb.viewOnly = !control;
  rfb.background = '#161617';
  size(false);
  rfb.addEventListener('disconnect', () => setTimeout(() => end('lost'), 500));
}

function size(real) {
  $('size').setAttribute('aria-pressed', String(real));
  if (!rfb) return;
  rfb.scaleViewport = !real;
  rfb.clipViewport = real;
  rfb.dragViewport = real && rfb.viewOnly;
}

// --- the keys a phone does not have ---------------------------------------------------------------------------------

const holding = { ctrl: KeyTable.XK_Control_L, alt: KeyTable.XK_Alt_L };

function release() {
  for (const id of Object.keys(holding)) $(id).setAttribute('aria-pressed', 'false');
}

function press(keysym) {
  if (!rfb) return;
  const held = Object.keys(holding).filter((id) => $(id).getAttribute('aria-pressed') === 'true');
  for (const id of held) rfb.sendKey(holding[id], null, true);
  rfb.sendKey(keysym);
  for (const id of held) rfb.sendKey(holding[id], null, false);
  release();
}

// A press on a button takes the keyboard away from the screen, or closes the one of a phone. Give it back.
let phoneTyping = false;
const back = () => (phoneTyping ? $('typing').focus() : rfb?.focus());

for (const id of Object.keys(holding)) {
  $(id).addEventListener('click', () => {
    $(id).setAttribute('aria-pressed', String($(id).getAttribute('aria-pressed') !== 'true'));
    back();
  });
}
$('tab').addEventListener('click', () => { press(KeyTable.XK_Tab); back(); });
$('esc').addEventListener('click', () => { press(KeyTable.XK_Escape); back(); });
$('cad').addEventListener('click', () => { rfb?.sendCtrlAltDel(); back(); });
$('size').addEventListener('click', () => size($('size').getAttribute('aria-pressed') !== 'true'));
$('leave').addEventListener('click', () => rfb?.disconnect());
$('connect').addEventListener('click', connect);

// A phone shows its keyboard only for a text field, and sends what was typed instead of which key. The field always
// holds a few characters, so that there is something for the delete key to take away.
const typing = $('typing');
const filler = '\u00a0'.repeat(8);
let before = filler;
const refill = () => { typing.value = before = filler; typing.setSelectionRange(filler.length, filler.length); };
$('keyboard').addEventListener('click', () => { phoneTyping = true; refill(); typing.focus(); });
$('screen').addEventListener('pointerdown', () => { phoneTyping = false; });
typing.addEventListener('input', () => {
  const now = typing.value;
  let same = 0;
  while (same < now.length && same < before.length && now[same] === before[same]) same += 1;
  for (let i = same; i < before.length; i += 1) press(KeyTable.XK_BackSpace);
  for (const c of now.slice(same)) press(c === '\n' ? KeyTable.XK_Return : keysyms.lookup(c.codePointAt(0)));
  before = now;
  // Not while a word is being put together: the keyboard would lose it.
  if (now.length < 4 || now.length > 200) refill();
});

card(say.title, say.start, say.connect);
