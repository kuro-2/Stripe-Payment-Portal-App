// The thank-you page, for any app that doesn't have its own. It wears the look of the app the guest came from and
// asks the portal how the payment stands; the address alone never decides what it says.
import { h, icon, money, post } from './common.js';
const q = new URLSearchParams(location.search), left = q.get('payment') === 'left', id = q.get('payment_id') || '';
const side = h('aside.side'), box = h('div.stack.rise', { role: 'status' });
document.getElementById('app').append(h('div.split', side, h('main.do', box)));

/** Black or white words, whichever reads better on this colour. */
const inkOn = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => { const c = parseInt(hex.slice(i, i + 2), 16) / 255; return c <= .03928 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; }); return .2126 * r + .7152 * g + .0722 * b > .3 ? '#151515' : '#ffffff'; };
let home = null;
function dress(d) {
  const l = d.look || {}, bg = l.background || '#171717';
  side.style.background = bg;
  side.style.color = l.photo ? '#ffffff' : inkOn(bg);
  // a picture that doesn't load is simply left out
  const pic = (src, cls, alt = '') => { const i = h(`img.${cls}`, { src, alt, referrerPolicy: 'no-referrer' }); i.addEventListener('error', () => i.remove()); return i; };
  side.replaceChildren(...[l.photo && pic(l.photo, 'cover'), h('div.tag', l.logo ? pic(l.logo, 'logo', d.app) : [l.icon && pic(l.icon, 'icon'), h('strong', d.restaurant)])].filter(Boolean));
  side.classList.toggle('pictured', !!l.photo);
  home = l.home || null;
}

const hint = h('p.mute');
// a page may only close itself when the app opened it, so say what to do when the browser refuses
const close = () => { window.close(); setTimeout(() => { hint.textContent = 'Your app is still open. Close this page or switch back to it.'; }, 300); };
const wayBack = () => [home ? h('a.btn.main.big', { href: home }, 'Back to the app') : h('button.main.big', { onclick: close }, 'Back to the app'), hint];
function show(title, mark, head, text, ...more) {
  document.title = title;
  box.replaceChildren(icon(...mark), h('h1.dot', head), h('p.lead', text), ...more, ...wayBack());
}
const trail = (n) => h('ol.trail', ['Payment sent', n > 1 ? 'Payment confirmed' : 'Confirming your payment', 'Follow it in the app'].map((t, i) => h(i < n ? 'li.done' : i === n ? 'li.now' : 'li', t)));
const nothing = (text) => show('Nothing was charged', ['back', 'mark'], 'Nothing was charged', text);
const LEFT = 'You left the payment page before paying. Go back to the app to try again.';
const unsure = () => show('Payment', ['clock', 'mark'], 'Back to the app', 'The app shows how your payment went. It updates by itself as soon as the payment is confirmed.');

function tell(d) {
  const sum = money(d.amount, d.currency);
  if (d.late) return show('Your money is coming back', ['back', 'mark'], 'Your money is coming back', `The payment arrived after the time was up, so ${sum} goes back to your card by itself.`);
  if (d.status === 'paid') return show('Thank you', ['check', 'mark good'], 'Thank you', `You paid ${sum} to ${d.restaurant}.`, trail(3), d.mode === 'test' && h('p.note', 'This was a test. No real money moved.'));
  if (d.status === 'refunded') return show('Refunded', ['back', 'mark'], 'Refunded', `${d.restaurant} sent the money back to your card. Banks usually show it within 5 to 10 days.`);
  if (d.status === 'failed') return nothing('The payment didn\'t go through. Go back to the app to try again.');
  if (d.status === 'expired') return nothing('The payment page has closed. Go back to the app to try again.');
  if (left) return nothing(LEFT);
  return show('One moment', ['clock', 'mark'], 'Confirming your payment', 'This takes a few seconds. You don\'t have to do anything.', trail(1));
}

async function start() {
  let shown = null;
  // say something at once; the answer replaces it
  dress({ app: 'Payments', restaurant: 'Payments' });
  left ? nothing(LEFT) : show('One moment', ['clock', 'mark'], 'Confirming your payment', 'This takes a few seconds. You don\'t have to do anything.', trail(1));
  for (let i = 0; i < 12; i++) {
    let d = null;
    try { d = await post('/functions/v1/pay/page', { payment_id: id }); } catch (e) { if (e.status && e.status !== 429 && e.status < 500) break; }
    if (d) {
      if (!shown) dress(d);
      if (shown !== d.status) tell(d);
      shown = d.status;
      if (d.status !== 'waiting' || left) return;
    }
    await new Promise((ok) => setTimeout(ok, 2500));
  }
  if (!left) unsure();
}
start();
