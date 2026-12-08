// Padlock key fields for the local keys page, the same as connect.trygalore.com (covered-order-gate
// src/connections/key-locks.ts): each letter shows as it is typed, then turns into a padlock as soon as the next one
// arrives, the cursor moves or 0.85 s pass. The real value stays in the form field. Keep the two in step.

/** Closed eye while the key is hidden, open eye while it shows. */
export const EYE_ICONS = '<svg class="eye-shut" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10.5c2.4 3.4 5.4 5 9 5s6.6-1.6 9-5"/><path d="M5.6 13.6 4 15.8M9.6 15.3l-.6 2.6M14.4 15.3l.6 2.6M18.4 13.6l1.6 2.2"/></svg><svg class="eye-open" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>';

export const LOCK_CSS = `.lockbox{position:relative;display:block}
.lockbox input,.lockbox textarea{width:100%;padding-right:48px}
.lockbox:not(.open) input,.lockbox:not(.open) textarea{color:transparent;-webkit-text-fill-color:transparent;caret-color:transparent}
.lockbox:not(.open) input::selection,.lockbox:not(.open) textarea::selection{background:transparent}
.lockbox input::placeholder,.lockbox textarea::placeholder{-webkit-text-fill-color:rgba(250,250,250,.32);color:rgba(250,250,250,.32)}
.lockbox>button.eye{position:absolute;right:6px;top:6px;width:32px;height:28px;margin:0;padding:0;display:grid;place-items:center;background:transparent;border:0;border-radius:8px;color:rgba(250,250,250,.5);cursor:pointer;transition:color .15s,background .15s}
.lockbox>button.eye:hover{color:var(--tx,#fafafa);background:rgba(250,250,250,.06)}.lockbox>button.eye:focus-visible{outline:2px solid var(--teal,#36D9C6);outline-offset:1px}
.lockbox>button.eye svg{grid-area:1/1;transition:opacity .18s ease,transform .22s ease}
.lockbox .eye-open{opacity:0;transform:scaleY(.2)}.lockbox.open .eye-open{opacity:1;transform:none}.lockbox.open .eye-shut{opacity:0;transform:scaleY(.2)}.lockbox.open>button.eye{color:var(--teal,#36D9C6)}
.locks{position:absolute;overflow:hidden;pointer-events:none;display:flex;align-items:center;flex-wrap:nowrap;color:var(--teal,#36D9C6)}
.lockbox.multi .locks{flex-wrap:wrap;align-items:flex-start;align-content:flex-start}
.lockbox.open .locks{display:none}
.locks .lk{position:relative;flex:none;display:inline-grid;place-items:center;width:.92em;height:1.35em;border-radius:3px}
.locks .lk::before{content:"";grid-area:1/1;width:.7em;height:.84em;background:currentColor;-webkit-mask:url("data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 14'%3E%3Cpath d='M3.2 6.2V4.3a2.8 2.8 0 0 1 5.6 0v1.9' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round'/%3E%3Crect x='1' y='6' width='10' height='8' rx='2'/%3E%3C/svg%3E") center/contain no-repeat;mask:url("data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 12 14'%3E%3Cpath d='M3.2 6.2V4.3a2.8 2.8 0 0 1 5.6 0v1.9' fill='none' stroke='black' stroke-width='1.7' stroke-linecap='round'/%3E%3Crect x='1' y='6' width='10' height='8' rx='2'/%3E%3C/svg%3E") center/contain no-repeat;transition:opacity .2s ease .06s,transform .34s cubic-bezier(.2,1.45,.4,1) .04s}
.locks .lk .ch{grid-area:1/1;font-style:normal;font-size:.95em;line-height:1;color:var(--tx,#fafafa);white-space:pre;opacity:0;transform:scale(.5);filter:blur(3px);transition:opacity .16s ease,transform .2s ease,filter .16s ease}
.locks .lk.show::before{opacity:0;transform:scale(.35) rotate(-8deg);transition:none}
.locks .lk.show .ch{opacity:1;transform:none;filter:none;transition:none}
.locks .lk.sel{background:rgba(54,217,198,.28)}
.locks .cr{flex:none;width:1.5px;height:1.15em;margin:0 -.75px;background:var(--tx,#fafafa);animation:lkblink 1s steps(1) infinite}
@keyframes lkblink{50%{opacity:0}}
@media(prefers-reduced-motion:reduce){.locks .lk::before,.locks .lk .ch{transition:none!important}.locks .cr{animation:none}}
.lockbox>button.eye{top:10px}`;

export const LOCK_JS = `;(()=>{const lock=box=>{if(box.dataset.ready)return;box.dataset.ready='1';const f=box.querySelector('input,textarea'),o=box.querySelector('.locks');if(!f||!o)return;if(f.tagName==='TEXTAREA')box.classList.add('multi');let prev='',nodes=[],cr=document.createElement('i');cr.className='cr';let live=[],at=-1,tm=0;const settle=gap=>{clearTimeout(tm);const l=live;live=[];l.forEach((n,i)=>{const go=()=>{n.classList.remove('show');setTimeout(()=>{if(!n.classList.contains('show')&&n.firstChild)n.firstChild.textContent='';},400);};gap?setTimeout(go,i*gap):go();});};
const place=()=>{const cs=getComputedStyle(f),px=k=>parseFloat(cs[k])||0;o.style.top=f.offsetTop+px('borderTopWidth')+px('paddingTop')+'px';o.style.left=f.offsetLeft+px('borderLeftWidth')+px('paddingLeft')+'px';o.style.width=Math.max(0,f.clientWidth-px('paddingLeft')-px('paddingRight'))+'px';o.style.height=Math.max(0,f.clientHeight-px('paddingTop')-px('paddingBottom'))+'px';o.style.fontSize=cs.fontSize;};
const sync=()=>{const v=f.value;if(v!==prev){let a=0;while(a<v.length&&a<prev.length&&v[a]===prev[a])a++;let b=0;while(b<v.length-a&&b<prev.length-a&&v[v.length-1-b]===prev[prev.length-1-b])b++;nodes.splice(a,prev.length-a-b).forEach(n=>n.remove());settle(0);const add=[],frag=document.createDocumentFragment(),n=v.length-a-b;for(let i=0;i<n;i++){const s=document.createElement('i'),c=document.createElement('b');s.className='lk show';c.className='ch';c.textContent=v[a+i];s.appendChild(c);add.push(s);frag.appendChild(s);}o.insertBefore(frag,nodes[a]||null);nodes.splice(a,0,...add);prev=v;live=add;at=a+n;clearTimeout(tm);if(n)tm=setTimeout(()=>settle(n>1?Math.min(14,600/n):0),n>1?260:850);}
o.querySelectorAll('.lk.sel').forEach(n=>n.classList.remove('sel'));const s=f.selectionStart??v.length,e=f.selectionEnd??s,focused=document.activeElement===f;if(live.length&&(!focused||s!==e||e!==at))settle(0);if(focused&&s===e){o.insertBefore(cr,nodes[s]||null);}else cr.remove();if(focused)for(let i=s;i<e;i++)nodes[i]&&nodes[i].classList.add('sel');
const t=cr.parentNode===o?cr:nodes[Math.max(0,e-1)];if(t){if(t.offsetLeft<o.scrollLeft)o.scrollLeft=t.offsetLeft;else if(t.offsetLeft+t.offsetWidth>o.scrollLeft+o.clientWidth)o.scrollLeft=t.offsetLeft+t.offsetWidth-o.clientWidth;if(t.offsetTop<o.scrollTop)o.scrollTop=t.offsetTop;else if(t.offsetTop+t.offsetHeight>o.scrollTop+o.clientHeight)o.scrollTop=t.offsetTop+t.offsetHeight-o.clientHeight;}};
const soon=()=>requestAnimationFrame(sync);f.addEventListener('input',sync);['focus','blur','keyup','pointerup','select','change'].forEach(k=>f.addEventListener(k,soon));document.addEventListener('selectionchange',()=>{if(document.activeElement===f)soon();});
if(window.ResizeObserver)new ResizeObserver(()=>{place();sync();}).observe(f);addEventListener('resize',place);addEventListener('pageshow',()=>{place();sync();});place();sync();};
window.galoreLock=root=>root.querySelectorAll('[data-lock]').forEach(lock);
document.addEventListener('click',e=>{const r=e.target.closest('.lockbox [data-reveal]');if(!r)return;const box=r.closest('.lockbox'),f=box.querySelector('input,textarea'),open=box.classList.toggle('open');if(f.tagName==='INPUT'&&f.dataset.secret)f.type=open?'text':'password';r.setAttribute('aria-label',open?'Hide key':'Show key');r.setAttribute('aria-pressed',String(open));});})();`;
