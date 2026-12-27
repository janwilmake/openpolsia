// The list on /approvals in the browser (approvals.ts): a decision goes on to
// the next card at once and is sent in the background, the same form to the
// same address, asking for JSON (approvals.ts answerJson). By nonce, fetches
// to us only. Without it the forms work as they are: a page per decision.
// - Nothing is called done, or not done, before the server says so. When the
//   decision itself got no answer, that it still waits proves nothing: it may
//   be on its way (settle). After SURE we say we don't know, with its card
//   back (the server decides once, so trying again is safe), and go on asking.
// - One line says what runs, then what came of the last one (one line, so the
//   buttons stay where they are); all of them are under the cards.
// - What didn't happen brings its card back, as the server has it now, with
//   why; what can't be tried again stays as a line on top.
// - Sent is sent: the request outlives the page (keepalive, and the server
//   goes on: handleApprovals), and what was still running is kept in this
//   browser, so its result shows at the next visit.
// - For PAUSE ms after another card shows, however it came there (look),
//   nothing can be decided: the second half of a double click would land on
//   its button.
// - The passkey's own script (passkey-client.ts) comes first: it stops the
//   submit until there is a check, then sends the form again.
import { INBOX_PATH } from "./confirmations";

export const INBOX_JS = `(function(){
var deck=document.getElementById('all'),runs=document.getElementById('runs');
if(!deck||!runs||!window.fetch||!window.URLSearchParams||!window.SubmitEvent||!('submitter' in SubmitEvent.prototype))return;
var PAUSE=700,SURE=10000,OVER=60000,KEY='approvals',jobs={},had=[],moved=0,good=0,start=+runs.getAttribute('data-n')||0;
var kept=document.getElementById('caught'),end=kept?kept.content.firstElementChild:document.querySelector('.caught');
var each=function(l,f){Array.prototype.forEach.call(l,f)},cards=function(){return deck.querySelectorAll('.c')};
var saved=function(){try{var l=JSON.parse(localStorage.getItem(KEY));return Array.isArray(l)?l:[]}catch(e){return[]}};
var save=function(id,no,on){try{var l=saved().filter(function(x){return x[0]!==id});if(on)l.push([id,no,Date.now()]);localStorage.setItem(KEY,JSON.stringify(l.slice(-50)))}catch(e){}};
var line=function(cls){var p=document.createElement('p');p.className='done '+cls;runs.appendChild(p);return p};
var wait=line('wait'),ok=runs.querySelector('.done:not(.wait)')||line('ok');wait.hidden=true;ok.hidden=!ok.textContent;
var unsay=function(id){each(runs.querySelectorAll('.bad'),function(b){if(b.getAttribute('data-id')===id)b.remove()})};
var shown=function(c){return !!c&&c.getClientRects().length>0};
var seen=function(){return [].filter.call(cards(),shown).map(function(c){return c.id}).join()},was=seen();
var look=function(){var k=seen();if(k!==was){was=k;moved=Date.now()}};
var all=document.createElement('details');all.className='past';all.innerHTML='<summary></summary><div></div>';
var said=function(html){had.unshift(html);ok.innerHTML=html;var p=document.createElement('p');p.innerHTML=html;all.lastChild.insertBefore(p,all.lastChild.firstChild)};
if(ok.textContent)said(ok.innerHTML);

// Everything that counts: left, the bar, where Later goes, the bell, what still runs, the end
function paint(){
look();
var cs=cards(),n=cs.length,ids=Object.keys(jobs).filter(function(i){return !jobs[i].unsure}),lost=ids.some(function(i){return jobs[i].lost}),sent=start+good+ids.length;
each(cs,function(c,i){
var next=cs[(i+1)%n].id,bar=c.querySelector('.bar i'),left=c.querySelector('.bar+span'),later=c.querySelector('.later');
if(bar)bar.style.width=Math.round(100*(sent+.5)/(sent+n))+'%';if(left)left.textContent=n+' left';if(later)later.setAttribute('href','#'+next);
each(c.querySelectorAll('input[name=next]'),function(x){x.value=i+1<n?next:''});each(c.querySelectorAll('input[name=n]'),function(x){x.value=Math.min(99,start+good)})});
// (the next card's pictures load ahead)
if(n>1)each(cs[([].findIndex.call(cs,shown)+1)%n].querySelectorAll('img'),function(i){i.loading='eager'});
var bell=document.querySelector('.opn-bell');if(bell){var w=deck.querySelectorAll('.c:not([data-old])').length,b=bell.querySelector('.opn-n');bell.setAttribute('aria-label','Approvals, '+w+' waiting');if(b){b.textContent=w;b.style.display=w?'':'none'}}
wait.hidden=!ids.length;ok.hidden=!wait.hidden||!ok.textContent;wait.textContent=lost?'No answer yet, still checking\\u2026':ids.length>1?ids.length+' still running\\u2026':ids.length?(jobs[ids[0]].no?'Declining: ':'')+jobs[ids[0]].title+'\\u2026':'';
if(had.length>(ok.hidden?0:1)){all.firstChild.textContent='Just decided ('+had.length+')';if(!all.isConnected)deck.parentNode.insertBefore(all,deck.parentNode.querySelector('.deck>.foot'))}else all.remove();
if(!end)return;
if(n){end.remove();return}
var done=start+good,clean=!ids.length&&!runs.querySelector('.bad');
end.querySelector('h2').textContent=clean?"You're all caught up":'Nothing else waits';
end.querySelector('p').textContent=ids.length?'':done?done+' decided just now.':clean?'Nothing waits for you.':'';
each(end.querySelectorAll('.bits'),function(b){b.hidden=!clean||!good&&!start});
if(!end.isConnected)deck.parentNode.insertBefore(end,deck.nextSibling)}

var made=function(html){var t=document.createElement('template');t.innerHTML=html;return t.content.firstElementChild};
var note=function(c,html){var p=c.querySelector('.failed');if(!p){p=document.createElement('p');p.className='can failed';p.setAttribute('role','alert');var h=c.querySelector('h2');h.parentNode.insertBefore(p,h)}p.innerHTML=html};
var bad=function(j,html){unsay(j.id);var p=line('bad');p.setAttribute('data-id',j.id);p.innerHTML=html};

// It still waits: its card again, as it is now, with why
function back(j,a){
var c=document.getElementById(j.id),now=a.card&&made(a.card);
if(c){if(now)c.innerHTML=now.innerHTML}else{c=now||j.card;if(c)deck.appendChild(c)}
if(!c)return bad(j,a.why);
note(c,a.why||'Not done. Try again.');c.querySelector('.failed').classList.toggle('unsure',!!j.unsure);unsay(j.id);
if(shown(c)){moved=Date.now();return}
bad(j,'');var p=runs.lastChild;p.classList.toggle('unsure',!!j.unsure);p.textContent=j.title+(j.unsure?': no answer yet, it may have gone through. ':': not done. ');var l=document.createElement('a');l.href='#'+j.id;l.textContent='Open';p.appendChild(l)}

// A card leaves; where one is shown at a time, the next one shows
function leave(c){
var next=c.nextElementSibling||deck.firstElementChild,one=shown(c)&&location.hash!=='#all';
c.remove();if(next===c)return null;
if(one)location.replace('#'+next.id);return next}
function drop(j){var c=document.getElementById(j.id);if(c&&deck.contains(c)){j.card=c;leave(c)}unsay(j.id);j.unsure=false}
function doubt(j,a){if(j.unsure)return;j.unsure=true;back(j,{card:a&&a.card,why:"No answer yet: we don't know if this went through. Still checking."})}

// What the server says of it. own: its answer to the decision itself.
// tried: how long ago one was last taken up and didn't work out; without it,
// a decision that got no answer can still arrive until OVER
function settle(j,a,own){
if(jobs[j.id]!==j)return;
if(a.state==='running'){j.lost=false;j.ran=true;if(j.unsure)drop(j);paint();return ask(j)}
if(a.state==='waiting'&&!own&&!j.ran&&!(a.tried<=Date.now()-j.sent)&&Date.now()-j.at<OVER)return lost(j,a);
if(j.unsure&&a.state!=='waiting'&&a.state!=='out')drop(j);
j.unsure=false;delete jobs[j.id];if(a.state!=='out')save(j.id,j.no,false);
if(a.state==='waiting'||a.state==='out')back(j,a);
else if(a.state==='done'&&(a.was==='declined')===!!j.no){good++;said(a.html)}
// (another account's in this browser: nothing to say)
else if(a.state!=='unknown'||!j.old)bad(j,a.state==='done'?'Already handled. '+a.html:a.why);
paint()}
function lost(j,a){if(jobs[j.id]!==j)return;j.lost=true;j.at=j.at||Date.now();if(Date.now()-j.at>=SURE)doubt(j,a);paint();ask(j)}

var json=function(r){return r.json().then(function(a){if(!a||!a.state)throw new Error('no answer');return a})};
var HEAD={Accept:'application/json'};
// No answer, or not yet: ask what came of it, less and less often
function read(j){fetch('${INBOX_PATH}/'+encodeURIComponent(j.id),{credentials:'same-origin',headers:HEAD}).then(json).then(function(a){settle(j,a)},function(){lost(j)})}
function ask(j){clearTimeout(j.timer);j.timer=setTimeout(function(){if(jobs[j.id]===j)read(j)},j.ms=Math.min(j.lost&&!j.unsure?4000:15000,(j.ms||500)*2))}
window.addEventListener('online',function(){Object.keys(jobs).forEach(function(i){if(jobs[i].lost){jobs[i].ms=0;ask(jobs[i])}})});

document.addEventListener('submit',function(ev){if(deck.contains(ev.target)&&ev.submitter&&ev.submitter.name==='decision'){look();if(Date.now()-moved<PAUSE){ev.preventDefault();ev.stopImmediatePropagation()}}},true);
document.addEventListener('submit',function(ev){
var f=ev.target,s=ev.submitter,c=deck.contains(f)&&f.closest('.c');
if(ev.defaultPrevented||!c||!s||s.name!=='decision')return;
ev.preventDefault();if(jobs[c.id]&&!jobs[c.id].unsure)return;
var body=new URLSearchParams(new FormData(f)),j={id:c.id,no:s.value==='reject',card:c,title:c.querySelector('h2').textContent,sent:Date.now()};
body.delete('next');body.set('decision',s.value);
jobs[j.id]=j;save(j.id,j.no,true);unsay(j.id);
var old=c.querySelector('.failed');if(old)old.remove();
fetch(f.getAttribute('action'),{method:'POST',credentials:'same-origin',keepalive:true,headers:HEAD,body:body}).then(json).then(function(a){settle(j,a,true)},function(){lost(j)});
var next=leave(c);moved=Date.now();
paint();
var h=next?next.querySelector('h2'):end&&end.querySelector('h2');if(h){h.tabIndex=-1;h.focus({preventScroll:true})}});
window.addEventListener('hashchange',function(){each(runs.querySelectorAll('.bad'),function(b){if(shown(document.getElementById(b.getAttribute('data-id'))))b.remove()});paint()});

// A picture's link ran out while the page was open: the card again, if it still says the same
document.addEventListener('error',function(ev){
var m=ev.target,c=m&&/^(IMG|VIDEO)$/.test(m.tagName)&&deck.contains(m)&&m.closest('.c');
if(!c||c.again)return;c.again=true;
fetch('${INBOX_PATH}/'+c.id,{credentials:'same-origin',headers:HEAD}).then(json).then(function(a){
var now=a.card&&made(a.card);if(!now||!c.isConnected)return;
var of=function(x){return ['seen','to'].map(function(k){var i=x.querySelector('input[name='+k+']');return i?i.value:''}).join()};
if(of(now)===of(c)){c.querySelector('.msg').replaceWith(now.querySelector('.msg'));paint()}}).catch(function(){})},true);

// Still running when the page was left: what came of it
saved().forEach(function(x){if(!x||typeof x[0]!=='string')return;
var c=document.getElementById(x[0]),now=Date.now(),j=jobs[x[0]]={id:x[0],no:!!x[1],old:true,sent:+x[2]||now,title:c?c.querySelector('h2').textContent:'The last one'};
// (it may have left just before the page did; not one of long ago)
j.at=now-j.sent>10*OVER?j.sent:Math.max(j.sent,now-OVER/2);if(c&&deck.contains(c)){j.card=c;leave(c)}read(j)});
paint();
})();`;
