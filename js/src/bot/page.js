// A private page on this computer for typing broker keys, used when an AI app runs the bot kit (no terminal to type in).
// It listens only on 127.0.0.1, needs a random token in the address, and answers only its own host name. Keys typed
// here go straight into this process: never into the AI chat, never to Galore.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Galore: your broker keys</title><style>
body{margin:0;background:#0f1416;color:#e8f0f2;font:16px/1.55 -apple-system,system-ui,sans-serif}
main{max-width:640px;margin:0 auto;padding:40px 22px}h1{font-size:26px;margin:0 0 6px;color:#36D9C6;font-weight:600}
.sub{color:#9fb0b8;margin:0 0 26px}#log{white-space:pre-wrap;color:#cfdade}#log a{color:#36D9C6}
form{margin-top:22px;background:#161d20;border:1px solid #263237;border-radius:14px;padding:18px}
label{display:block;font-weight:600;margin-bottom:10px}input,textarea{width:100%;box-sizing:border-box;background:#0b1012;color:#e8f0f2;border:1px solid #2d3a40;border-radius:10px;padding:12px;font:15px ui-monospace,Menlo,monospace}
textarea{height:150px}button{margin-top:14px;background:#36D9C6;color:#06201d;border:0;border-radius:999px;padding:11px 22px;font-weight:600;font-size:15px;cursor:pointer}
.done{margin-top:22px;padding:16px;border-radius:12px;background:#12302c;color:#bff3ec}.fail{background:#3a1d1d;color:#ffd0d0}</style></head><body><main>
<h1>Your broker keys</h1><p class="sub">Type them here, not in your AI chat. They stay on this computer.</p>
<div id="log"></div><div id="ask"></div></main><script>
const base=location.pathname.replace(/\\/$/,'');let shown=null;
const esc=s=>s.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const link=s=>esc(s).replace(/https:\\/\\/[^\\s<]+/g,u=>'<a href="'+u+'" target="_blank" rel="noopener noreferrer">'+u+'</a>');
async function tick(){let s;try{s=await (await fetch(base+'/state',{cache:'no-store'})).json()}catch{return setTimeout(tick,1500)}
document.getElementById('log').innerHTML=link(s.log.join('\\n'));const box=document.getElementById('ask');
if(s.done){box.innerHTML=s.error?'<div class="done fail">That did not work: '+esc(s.error)+' Ask your AI to run it again.</div>':'<div class="done">All set. You can close this page and go back to your AI.</div>';return}
if(s.question&&s.question.id!==shown){shown=s.question.id;const q=s.question;
box.innerHTML='<form><label for="v">'+esc(q.text.replace(/:\\s*$/,''))+'</label>'+(q.multiline?'<textarea id="v" autocomplete="off" spellcheck="false"></textarea>':'<input id="v" autocomplete="off" spellcheck="false" type="'+(q.secret?'password':'text')+'">')+'<button>Next</button></form>';
const f=box.querySelector('form'),v=box.querySelector('#v');v.focus();f.onsubmit=async e=>{e.preventDefault();f.querySelector('button').disabled=true;
await fetch(base+'/answer',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:q.id,value:v.value})});box.innerHTML='';tick()}}
if(!s.question&&shown!==null){shown=null;box.innerHTML=''}setTimeout(tick,700)}tick();</script></body></html>`;

/**
 * An `ask` for guidedSetup that shows each question on a private local page instead of a terminal. `ask.show(line)`
 * adds a line of guidance to the page; `ask.close()` marks it finished. The page opens on the first question.
 */
export function pageAsk({ browser, out = () => {}, timeoutMs = 30 * 60_000 } = {}) {
  const token = randomBytes(24).toString('base64url');
  const state = { log: [], question: null, done: false, error: null };
  let server, address, pending = null, seq = 0;

  const start = () => server ??= new Promise((resolve, reject) => {
    const s = createServer((req, res) => {
      const host = req.headers.host, prefix = `/${token}`;
      const send = (code, type, body) => { res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' }); res.end(body); };
      if (host !== `127.0.0.1:${s.address().port}` || !(req.url === prefix || req.url.startsWith(prefix + '/'))) return send(404, 'text/plain', 'Not found');
      const path = req.url.slice(prefix.length);
      if (req.method === 'GET' && (path === '' || path === '/')) return send(200, 'text/html; charset=utf-8', PAGE);
      if (req.method === 'GET' && path === '/state') return send(200, 'application/json', JSON.stringify({ log: state.log, done: state.done, error: state.error, question: state.question && { id: state.question.id, text: state.question.text, secret: state.question.secret, multiline: state.question.multiline } }));
      if (req.method === 'POST' && path === '/answer' && /^application\/json\b/.test(req.headers['content-type'] ?? '')) {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', c => { body += c; if (body.length > 64_000) req.destroy(); });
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
      address = `http://127.0.0.1:${s.address().port}/${token}`;
      out(`Opened a private page on this computer for your keys:\n${address}\nType your keys there, not in the chat.`);
      browser(address);
      resolve(s);
    });
  });

  const ask = async (text, secret = false, multiline = false) => {
    await start();
    if (pending) throw new Error('One question at a time.');
    const id = String(++seq);
    state.question = { id, text, secret, multiline };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { if (pending?.id === id) { pending = null; state.question = null; const e = new Error('Nobody answered on the keys page for 30 minutes. Run the same command again.'); void ask.close(e); reject(e); } }, timeoutMs);
      timer.unref?.();
      pending = { id, resolve: v => { clearTimeout(timer); resolve(v); } };
    });
  };
  ask.show = line => { state.log.push(String(line)); if (state.log.length > 400) state.log.shift(); };
  ask.close = async (failure) => {
    if (state.done) return;
    state.done = true;
    if (failure) state.error = String(failure?.message ?? failure).split('\n')[0].slice(0, 300);
    if (!server) return;
    const s = await server;
    // Long enough for the page to see "All set", then the page is gone.
    setTimeout(() => { s.close(); s.closeAllConnections?.(); }, 4000);
  };
  ask.address = () => address;
  return ask;
}
