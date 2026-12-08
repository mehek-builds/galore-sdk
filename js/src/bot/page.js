// A private page on this computer for typing broker keys, used when an AI app runs the bot kit (no terminal to type in).
// It listens only on 127.0.0.1, needs a random token in the address, and answers only its own host name. Keys typed
// here go straight into this process: never into the AI chat, never to Galore.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { LOCK_CSS, LOCK_JS, EYE_ICONS } from './key-locks.js';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Galore: your broker keys</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Plus+Jakarta+Sans:wght@400;500;600&display=swap"><style>
:root{color-scheme:dark;--bg:#141414;--card:#1a1a1a;--line:#292929;--tx:#fafafa;--tx2:#d4d4d4;--tx4:#8a8f93;--teal:#36D9C6;--well:#111}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(1000px 520px at 50% -8%,#0D7F7B38,transparent 70%) no-repeat,var(--bg);color:var(--tx);font:15px/1.55 "Plus Jakarta Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
.top{display:flex;justify-content:space-between;align-items:center;height:64px;padding:0 24px;border-bottom:1px solid rgba(250,250,250,.06)}
.word{font:32px/1 "Instrument Serif",Georgia,serif;color:var(--tx);letter-spacing:-.01em}.lock{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--tx4)}
main{display:flex;justify-content:center;padding:32px 16px 64px}.card{width:100%;max-width:600px;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:32px}
.head{display:flex;align-items:center;gap:16px}.logo{width:48px;height:48px;border-radius:12px;background:#fff;flex:none;display:grid;place-items:center;overflow:hidden}.logo img{width:100%;height:100%;object-fit:contain}
h1{margin:0;font-size:28px;line-height:36px;font-weight:600;letter-spacing:-.02em;background:linear-gradient(180deg,#fff 0%,#D7F9EE 45%,#36D9C6 100%);-webkit-background-clip:text;background-clip:text;-webkit-text-fill-color:transparent}
.sub{margin:12px 0 0;color:var(--tx2)}
section{margin-top:32px;padding-top:24px;border-top:1px solid var(--line)}h2{display:flex;align-items:center;gap:12px;margin:0 0 16px;font-size:16px;font-weight:600}
.num{width:24px;height:24px;border-radius:50%;background:rgba(54,217,198,.12);color:var(--teal);display:grid;place-items:center;font-size:12px;font-weight:600;flex:none}
.btn{display:inline-flex;align-items:center;gap:8px;height:44px;padding:0 20px;border-radius:999px;border:1px solid var(--line);background:rgba(250,250,250,.04);color:var(--tx);text-decoration:none;font-weight:600;font-size:14.5px}.btn:hover{border-color:var(--teal)}
ol{list-style:none;margin:16px 0 0;padding:0;display:flex;flex-direction:column;gap:12px;counter-reset:s}ol li{display:flex;gap:12px;color:var(--tx2);counter-increment:s}
ol li::before{content:counter(s);flex:none;width:22px;height:22px;margin-top:1px;border-radius:50%;border:1px solid rgba(250,250,250,.18);display:grid;place-items:center;font-size:11.5px;font-weight:600;color:var(--tx4)}
.note{margin:16px 0 0;padding:12px 16px;border-radius:12px;background:rgba(54,217,198,.06);border:1px solid rgba(54,217,198,.18);color:var(--tx2);font-size:14px}
.status{margin:0 0 16px;padding:12px 16px;display:flex;flex-direction:column;gap:8px;border-radius:12px;background:var(--well);border:1px solid var(--line);font-size:14px;color:var(--tx2)}.status p{margin:0}code{font:13.5px ui-monospace,Menlo,monospace;padding:2px 6px;border-radius:6px;background:rgba(250,250,250,.06);color:var(--tx)}.status a,.note a{color:var(--teal)}
.saved{display:flex;flex-direction:column;gap:8px;margin:0 0 16px}.saved div{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--tx4)}.saved svg{color:var(--teal)}
.prog{display:flex;align-items:center;gap:8px;margin:0 0 16px;font-size:13px;color:var(--tx4)}.dots{display:flex;gap:4px}.dots i{width:24px;height:4px;border-radius:2px;background:var(--line)}.dots i.on{background:var(--teal)}
label{display:block;font-weight:600;margin:0 0 4px}.hint{margin:0 0 12px;font-size:13.5px;color:var(--tx4)}
input,textarea{width:100%;background:var(--well);color:var(--tx);border:1px solid #333;border-radius:12px;padding:12px 16px;font:15px ui-monospace,SFMono-Regular,Menlo,monospace;outline:none}input{height:48px}textarea{height:160px;resize:vertical}input:focus,textarea:focus{border-color:var(--teal)}
button{margin-top:16px;height:44px;padding:0 24px;background:var(--teal);color:#06201d;border:0;border-radius:999px;font:600 14.5px "Plus Jakarta Sans",system-ui,sans-serif;cursor:pointer}button:disabled{opacity:.5}
.end{text-align:center;padding:16px 0 8px}.end .ring{width:56px;height:56px;margin:0 auto 16px;border-radius:50%;display:grid;place-items:center;background:rgba(54,217,198,.12);color:var(--teal)}.end.bad .ring{background:rgba(242,113,107,.12);color:#F2716B}
.end h2{display:block;margin:0 0 8px;font-size:20px}.end p{margin:0;color:var(--tx2)}
@media(max-width:560px){.card{padding:24px 20px;border-radius:16px}h1{font-size:24px;line-height:32px}.top{padding:0 16px}.lock span{display:none}}
${LOCK_CSS}
</style></head><body><header class="top"><span class="word">galore</span><span class="lock"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg><span>Private page on this computer</span></span></header>
<main><div class="card" id="app"></div></main><script>
${LOCK_JS}
const base=location.pathname.replace(/\\/$/,'');let shown=null,last='';
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const link=s=>esc(s).replace(/https:\\/\\/[^\\s<]+/g,u=>/^https:\\/\\/127\\.0\\.0\\.1/.test(u)?'<code>'+u+'</code>':'<a href="'+u+'" target="_blank" rel="noopener noreferrer">'+(u.length>48?'open this link':u)+'</a>');
const tick_=\`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>\`;
function head(g){return '<div class="head">'+(g&&g.logo?'<span class="logo"><img src="'+esc(g.logo)+'" alt=""></span>':'')+'<h1>'+(g?'Connect '+esc(g.name):'Your broker keys')+'</h1></div><p class="sub">Type your keys here, not in your AI chat. They stay on this computer.</p>'}
const lockField=(q,f)=>q.secret||q.multiline?'<span class="lockbox" data-lock>'+f+'<span class="locks" aria-hidden="true"></span><button type="button" class="eye" data-reveal aria-label="Show key" aria-pressed="false">${EYE_ICONS}</button></span>':f;
function render(s){const g=s.guide;let h=head(g);
if(s.done){h+='<section><div class="end'+(s.error?' bad':'')+'"><div class="ring">'+(s.error?'<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>':tick_.replace(/16/g,'26'))+'</div><h2>'+(s.error?'That did not work':esc(g?g.name:'Your broker')+' is set up')+'</h2><p>'+(s.error?esc(s.error)+' Ask your AI to run it again.':'Go back to your AI. You can close this page.')+'</p></div></section>';return h}
if(g){h+='<section><h2><span class="num">1</span>Get your keys</h2><a class="btn" href="'+esc(g.where)+'" target="_blank" rel="noopener noreferrer">Open '+esc(g.name)+' <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M7 17 17 7M8 7h9v9"/></svg></a><ol>'+g.steps.map(x=>'<li><span>'+link(x)+'</span></li>').join('')+'</ol>'+(g.note?'<p class="note">'+link(g.note)+'</p>':'')+'</section>'}
h+='<section'+(g?'':' style="border:0;margin-top:24px;padding:0"')+'>'+(g?'<h2><span class="num">2</span>Paste them here</h2>':'');
if(s.saved.length)h+='<div class="saved">'+s.saved.map(x=>'<div>'+tick_+esc(x)+' saved</div>').join('')+'</div>';
const log=s.log.map(x=>x.trim()).filter(Boolean);if(log.length)h+='<div class="status">'+log.map(x=>'<p>'+link(x)+'</p>').join('')+'</div>';
const q=s.question;if(q){if(q.total>1)h+='<div class="prog"><span class="dots">'+Array.from({length:q.total},(_,i)=>'<i class="'+(i<q.n?'on':'')+'"></i>').join('')+'</span>Key '+q.n+' of '+q.total+'</div>';
h+='<form><label for="v">'+esc(q.text.replace(/:\\s*$/,''))+'</label>'+(q.hint?'<p class="hint">'+link(q.hint)+'</p>':'')+lockField(q,q.multiline?'<textarea id="v" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></textarea>':'<input id="v" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" type="'+(q.secret?'password" data-secret="1':'text')+'">')+'<button>Next</button></form>'}
else h+='<p class="hint">Working…</p>';return h+'</section>'}
async function tick(){let s;try{s=await (await fetch(base+'/state',{cache:'no-store'})).json()}catch{return setTimeout(tick,1500)}
const key=JSON.stringify([s.guide&&s.guide.name,s.saved,s.log,s.question&&s.question.id,s.done,s.error]);
if(key!==last){last=key;const app=document.getElementById('app');app.innerHTML=render(s);window.galoreLock(app);const f=app.querySelector('form');
if(f){const v=f.querySelector('#v'),q=s.question;v.focus();f.onsubmit=async e=>{e.preventDefault();f.querySelector('button:not([data-reveal])').disabled=true;
await fetch(base+'/answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:q.id,value:v.value})});tick()}}}
if(!s.done)setTimeout(tick,700)}tick();</script></body></html>`;

/**
 * An `ask` for guidedSetup that shows each question on a private local page instead of a terminal. `ask.show(line)`
 * adds a status line (sign-in messages); `ask.guide(g)` sets the broker's how-to; `ask.close()` marks it finished. The page opens on the first question.
 */
/**
 * @typedef {{ id: string, text: string, secret: boolean, multiline: boolean, hint: string, n: number, total: number }} PageQuestion
 * @typedef {{ guide: { name?: string, logo?: string, where?: string, steps?: string[], note?: string } | null, saved: string[], log: string[], question: PageQuestion | null, done: boolean, error: string | null }} PageState
 */

/**
 * @param {{ browser?: (url: string) => void, out?: (line: string) => void, timeoutMs?: number }} [options]
 * @returns {import('./guides.js').Ask & { address: () => string | undefined }}
 */
export function pageAsk({ browser, out = () => {}, timeoutMs = 30 * 60_000 } = {}) {
  const token = randomBytes(24).toString('base64url');
  /** @type {PageState} */
  const state = { guide: null, saved: [], log: [], question: null, done: false, error: null };
  /** @type {Promise<import('node:http').Server> | undefined} */
  let server;
  /** @type {string | undefined} */
  let address;
  /** @type {{ id: string, resolve: (value: string) => void } | null} */
  let pending = null;
  let seq = 0;

  const start = () => server ??= new Promise((resolve, reject) => {
    const s = createServer((req, res) => {
      const host = req.headers.host, prefix = `/${token}`;
      /** @param {number} code @param {string} type @param {string} body */
      const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.end(body); };
      const bound = s.address();
      const url = req.url ?? '';
      if (!bound || typeof bound === 'string' || host !== `127.0.0.1:${bound.port}` || !(url === prefix || url.startsWith(prefix + '/'))) return send(404, 'text/plain', 'Not found');
      const path = url.slice(prefix.length);
      if (req.method === 'GET' && (path === '' || path === '/')) return send(200, 'text/html; charset=utf-8', PAGE);
      if (req.method === 'GET' && path === '/state') return send(200, 'application/json', JSON.stringify({ guide: state.guide, saved: state.saved, log: state.log, done: state.done, error: state.error, question: state.question && { id: state.question.id, text: state.question.text, secret: state.question.secret, multiline: state.question.multiline, hint: state.question.hint, n: state.question.n, total: state.question.total } }));
      if (req.method === 'POST' && path === '/answer' && /^application\/json\b/.test(req.headers['content-type'] ?? '')) {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', (/** @type {string} */ c) => { body += c; if (body.length > 64_000) req.destroy(); });
        req.on('end', () => {
          let a; try { a = JSON.parse(body); } catch { return send(400, 'text/plain', 'Bad answer'); }
          if (!pending || a?.id !== state.question?.id || typeof a.value !== 'string') return send(409, 'text/plain', 'That question has passed');
          const p = pending; pending = null; state.question = null;
          p.resolve(a.value.trim());
          send(200, 'application/json', '{}');
        });
        return;
      }
      send(404, 'text/plain', 'Not found');
    });
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const listening = s.address();
      if (!listening || typeof listening === 'string') throw new TypeError('The keys page has no port.');
      address = `http://127.0.0.1:${listening.port}/${token}`;
      out(`Opened a private page on this computer for your keys:\n${address}\nType your keys there, not in the chat.`);
      if (!browser) throw new TypeError('browser is not a function');
      browser(address);
      resolve(s);
    });
  });

  /** @type {import('./guides.js').Ask & { address: () => string | undefined }} */
  const ask = async (/** @type {string} */ text, secret = false, multiline = false, { hint = '', n = 0, total = 0, label = '' } = {}) => {
    await start();
    if (pending) throw new Error('One question at a time.');
    const id = String(++seq);
    state.question = { id, text, secret, multiline, hint, n, total };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (pending?.id === id) { pending = null; state.question = null; const e = new Error('Nobody answered on the keys page for 30 minutes. Run the same command again.'); void ask.close?.(e); reject(e); } }, timeoutMs);
      timer.unref?.();
      pending = { id, resolve: (/** @type {string} */ v) => { clearTimeout(timer); if (label && v) state.saved.push(label); resolve(v); } };
    });
  };
  /** The broker's how-to, shown as steps with a button to the broker's page. */
  ask.guide = (/** @type {PageState['guide']} */ g) => { state.guide = g; };
  ask.show = (/** @type {string} */ line) => { state.log.push(String(line)); if (state.log.length > 400) state.log.shift(); };
  ask.close = async (/** @type {unknown} */ failure) => {
    if (state.done) return;
    state.done = true;
    if (failure) {
      const reason = typeof failure === 'object' && failure !== null && 'message' in failure && failure.message != null ? failure.message : failure;
      state.error = String(reason).split('\n')[0]?.slice(0, 300) ?? '';
    }
    if (!server) return;
    const s = await server;
    // Long enough for the page to see "All set", then the page is gone.
    setTimeout(() => { s.close(); s.closeAllConnections?.(); }, 4000);
  };
  ask.address = () => address;
  return ask;
}
