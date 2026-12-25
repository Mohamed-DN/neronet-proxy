import RFB from './novnc/core/rfb.js';
import KeyTable from './novnc/core/input/keysym.js';
import keysyms from './novnc/core/input/keysymdef.js';

const words = {
  en: {
    title: 'This computer’s screen', start: 'You will see it here, in the browser. If somebody is at the computer, they are asked first.',
    connect: 'Connect', again: 'Try again', connecting: 'Connecting…', waiting: 'The question is on the computer’s screen now. Somebody there has to say yes.',
    control: 'You are using this computer', watch: 'You are only watching',
    keyboard: 'Keyboard', real: 'Real size', leave: 'Leave', over: 'Not connected',
    busy: 'Somebody else is connected, or is being asked for right now.', wait: 'You asked a short while ago and nobody said yes. You can ask again in {n} min.',
    no: 'Nobody there said yes.', 'not-allowed': 'This computer is not shared with you. Ask whoever it belongs to.',
    'no-screen': 'You may come in, but the screen of this computer cannot be shown now. It may be switched off or locked.',
    'ended-here': 'Somebody at the computer ended the visit.', 'access-ended': 'Your access to this computer has ended.',
    'no-window': 'The computer could not show the window that says somebody is connected, so the visit was closed.',
    unconfirmed: 'NeroNet cannot confirm right now that you may be here, so the visit was closed. Try again in a moment.',
    'screen-ended': 'The computer stopped showing its screen.', left: 'You left.', stopped: 'The computer stopped sharing its screen.',
    lost: 'The connection was lost. Check that NeroNet is on.',
  },
  it: {
    title: 'Lo schermo di questo computer', start: 'Lo vedrai qui, nel browser. Se qualcuno è davanti al computer, prima glielo chiediamo.',
    connect: 'Collegati', again: 'Riprova', connecting: 'Collegamento in corso…', waiting: 'La domanda è ora sullo schermo del computer. Qualcuno lì deve dire di sì.',
    control: 'Stai usando questo computer', watch: 'Stai solo guardando',
    keyboard: 'Tastiera', real: 'Grandezza reale', leave: 'Esci', over: 'Non sei collegato',
    busy: 'C’è già un’altra persona collegata, o qualcuno sta chiedendo proprio ora.', wait: 'Hai chiesto da poco e nessuno ha detto di sì. Puoi chiedere di nuovo tra {n} min.',
    no: 'Nessuno lì ha detto di sì.', 'not-allowed': 'Questo computer non è condiviso con te. Chiedi a chi appartiene.',
    'no-screen': 'Puoi entrare, ma ora lo schermo di questo computer non si può mostrare. Forse è spento o bloccato.',
    'ended-here': 'Qualcuno al computer ha chiuso la visita.', 'access-ended': 'Il tuo accesso a questo computer è finito.',
    'no-window': 'Il computer non è riuscito ad aprire la finestra che avvisa che qualcuno è collegato, quindi la visita è stata chiusa.',
    unconfirmed: 'In questo momento NeroNet non può confermare che puoi stare qui, quindi la visita è stata chiusa. Riprova tra poco.',
    'screen-ended': 'Il computer non mostra più lo schermo.', left: 'Sei uscito.', stopped: 'Il computer non condivide più lo schermo.',
    lost: 'La connessione è caduta. Controlla che NeroNet sia acceso.',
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
