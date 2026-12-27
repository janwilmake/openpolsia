// The passkey ceremonies in the browser (stepup.ts has the design and the
// server side), one source for every page that runs them:
// - the verify page (/approvals/verify), with its own nonce;
// - Confirm with the check in place (24 December 2026: one click and the
//   system's prompt, where it took the verify page and a second click): on an
//   approval page without a check, the Confirm button (decision=approve) runs
//   the check here, for the page's purpose (a check for that one alone, or a
//   general one), then sends the form as it is. Nothing is trusted from the
//   page: the POST is checked as before (hasStepup, useStepup), only the
//   cookie is made first. No WebAuthn or no submitter: the form goes as
//   before, to the verify page. A failure: one line, with the verify page;
//   the dashboard's own switches (passkeyHere) go there at once;
// - the "both sites" offer after a check with a passkey from before.
// No imports: the dashboard loads it too.

/** b2u, u2b, post, cred, create(both), check(purpose); local: ask for this
 *  host's own rp_id (a browser without related origins) */
const CEREMONY_JS = `var b2u=function(b){return btoa(String.fromCharCode.apply(null,new Uint8Array(b))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')};
var u2b=function(s){return Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'==='.slice((s.length+3)%4)),function(c){return c.charCodeAt(0)})};
function post(p,b){return fetch('/approvals/passkey/'+p,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(b||{})}).then(function(r){return r.json().then(function(j){if(!r.ok){var e=new Error(j.error||r.status);e.site=j.site;e.ours=true;throw e}return j})})}
// Related origins (one passkey for both sites): known up front where the browser says, else a SecurityError asks again for this host's own
var local=false;if(PublicKeyCredential.getClientCapabilities)PublicKeyCredential.getClientCapabilities().then(function(c){if(c&&c.relatedOrigins===false)local=true},function(){});
var again=function(e,rp){return e&&e.name==='SecurityError'&&!local&&rp&&rp!==location.hostname};
function cred(c){if(c.toJSON)return c.toJSON();var r=c.response,o={id:c.id,rawId:b2u(c.rawId),type:c.type,clientExtensionResults:c.getClientExtensionResults(),authenticatorAttachment:c.authenticatorAttachment,response:{clientDataJSON:b2u(r.clientDataJSON)}};
if(r.attestationObject){o.response.attestationObject=b2u(r.attestationObject);o.response.transports=r.getTransports?r.getTransports():[]}else{o.response.authenticatorData=b2u(r.authenticatorData);o.response.signature=b2u(r.signature);if(r.userHandle)o.response.userHandle=b2u(r.userHandle)}return o}
// both: one for both sites, never this host's own instead
function create(both){return post('register/options',{local:local&&!both}).then(function(x){var o=x.options;var pk=PublicKeyCredential.parseCreationOptionsFromJSON?PublicKeyCredential.parseCreationOptionsFromJSON(o):Object.assign({},o,{challenge:u2b(o.challenge),user:Object.assign({},o.user,{id:u2b(o.user.id)}),excludeCredentials:(o.excludeCredentials||[]).map(function(c){return Object.assign({},c,{id:u2b(c.id)})})});
return navigator.credentials.create({publicKey:pk}).then(function(c){return post('register/verify',{challengeId:x.challengeId,response:cred(c)})},function(e){if(!both&&again(e,o.rp&&o.rp.id)){local=true;return create()}throw e})})}
function check(purpose){return post('auth/options',{purpose:purpose,local:local}).then(function(x){var o=x.options;var pk=PublicKeyCredential.parseRequestOptionsFromJSON?PublicKeyCredential.parseRequestOptionsFromJSON(o):Object.assign({},o,{challenge:u2b(o.challenge),allowCredentials:(o.allowCredentials||[]).map(function(c){return Object.assign({},c,{id:u2b(c.id)})})});
return navigator.credentials.get({publicKey:pk}).then(function(c){return post('auth/verify',{challengeId:x.challengeId,response:cred(c)})},function(e){if(again(e,o.rpId)){local=true;return check(purpose)}throw e})})}`;

const js = (v: unknown) => JSON.stringify(v ?? null).replace(/</g, "\\u003c");
const NO_PASSKEYS = "!window.PublicKeyCredential||!navigator.credentials||!window.fetch";

/** The verify page's script (stepup.ts verifyPage): create (the first or one
 *  more), check, or both: a check for the passkeys, then one for both sites */
export function verifyPageJs(p: { next: string; purpose: string | null; site: string | null; mode: "create" | "check" | "both"; host: string }): string {
  return `(function(){
var next=${js(p.next)},purpose=${js(p.purpose)},site=${js(p.site)},mode=${js(p.mode)},host=${js(p.host)};
var rm=function(id){var e=document.getElementById(id);if(e)e.remove()};
// A failed try: this page on firmkit.ai too (a browser or password manager that refuses another site's passkey here)
var msg=function(t,ok,to,browser){var m=document.getElementById('msg');m.textContent=t;m.className=ok?'ok':'err';if(to){var a=document.createElement('a');a.href=to+location.pathname+location.search;a.textContent=(mode==='create'?'Add it on ':'Approve on ')+to.replace('https://','');m.appendChild(document.createTextNode(' '));m.appendChild(a);m.appendChild(document.createTextNode(browser?', or use Chrome, Safari or Edge.':'.'))}};
if(${NO_PASSKEYS}){rm('go');rm('hint');rm('own');msg('This browser can\\'t use passkeys. Approve on a device with a passkey (e.g. your phone).');return}
${CEREMONY_JS}
var cant='This browser can\\'t use one passkey on both sites (Chrome, Safari and Edge can). Yours for '+host+' keeps working.';
// Only another site's passkey (#away, from the server) and the browser says it can't use that here: where it can
var aw=document.getElementById('away');if(aw&&mode==='check'&&PublicKeyCredential.getClientCapabilities)PublicKeyCredential.getClientCapabilities().then(function(c){if(c&&c.relatedOrigins===false){aw.hidden=false;rm('go');rm('hint');rm('own')}},function(){});
if(mode==='both'&&PublicKeyCredential.getClientCapabilities)PublicKeyCredential.getClientCapabilities().then(function(c){if(c&&c.relatedOrigins===false){rm('go');msg(cant)}},function(){});
var run=function(){msg('');(mode==='both'?check(purpose).then(function(){return create(true)}):mode==='create'?create():check(purpose)).then(function(r){msg(r.readyAt?(mode==='both'?'Added. It works on both sites from '+r.ready+'; until then, the one you have.':r.ready?'Added. It can approve from '+r.ready+'.':'Added.'):'Verified.',true);setTimeout(function(){location.href=next},r.ready?2500:400)},function(e){msg((e&&e.name==='NotAllowedError')?'Cancelled, or no passkey was found. Try again, or approve on a device with a passkey (e.g. your phone).':mode==='both'&&e&&e.name==='SecurityError'?cant:e&&e.site?e.message:'That didn\\'t work: '+(e&&e.message||e),false,mode==='both'?null:(e&&e.site)||site,!!(e&&e.site))})};
document.getElementById('go').addEventListener('click',run);
// A passkey of this site only, next to both sites' one: the browser asks for one site's at a time
var own=document.getElementById('own');if(own)own.addEventListener('click',function(){local=true;run()});
})();`;
}

/** Confirm with the check in place, on an approval page without one.
 *  purpose: the confirmation the check is for alone (null: a general one);
 *  verify: the verify page, for when it fails; marked: only forms marked
 *  data-passkey (the inbox, where a post's needs none), else every Confirm;
 *  away: only another site's passkey (the page's hidden .stepup-away says
 *  where it works): shown, and Confirm as before, where the browser can't.
 *  ms: how long one check lets the page go on (the inbox stays open for more
 *  than one decision); without it the page is left with the first. */
export function checkInPlaceJs(p: { purpose: string | null; verify: string; marked: boolean; away?: boolean; ms?: number }): string {
  return `(function(){
if(${NO_PASSKEYS}||!window.SubmitEvent||!('submitter' in SubmitEvent.prototype))return;
var purpose=${js(p.purpose)},verify=${js(p.verify)},marked=${p.marked ? "true" : "false"},away=${p.away ? "true" : "false"},ms=${p.ms ?? 0},done=0,busy=false,off=false;
${CEREMONY_JS}
var there=function(){var w=document.querySelectorAll('.stepup-away');for(var i=0;i<w.length;i++)w[i].hidden=false};
if(away&&PublicKeyCredential.getClientCapabilities)PublicKeyCredential.getClientCapabilities().then(function(c){if(c&&c.relatedOrigins===false){off=true;there()}},function(){});
// Confirm asks for it now: the line that sent the founder to the verify page first goes
var bs=document.querySelectorAll('.stepup');for(var i=0;i<bs.length;i++)bs[i].remove();
var say=function(f,t){var m=f.nextElementSibling;if(!m||!m.classList.contains('stepup-say')){m=document.createElement('p');m.className='can stepup-say';m.setAttribute('role','status');f.parentNode.insertBefore(m,f.nextSibling)}m.textContent=t+' ';var a=document.createElement('a');a.href=verify;a.textContent='Use the passkey page';m.appendChild(a);m.appendChild(document.createTextNode('.'))};
document.addEventListener('submit',function(ev){var f=ev.target,s=ev.submitter;
if(Date.now()<done||off||!s||s.name!=='decision'||s.value!=='approve'||(marked&&!f.hasAttribute('data-passkey')))return;
ev.preventDefault();if(busy)return;busy=true;s.disabled=true;
check(purpose).then(function(){done=ms?Date.now()+ms:Infinity;busy=false;s.disabled=false;if(f.requestSubmit)f.requestSubmit(s);else{var h=document.createElement('input');h.type='hidden';h.name=s.name;h.value=s.value;f.appendChild(h);f.submit()}},function(e){busy=false;s.disabled=false;if(away&&e&&e.site)there();say(f,e&&e.name==='NotAllowedError'?'Cancelled, or no passkey was found.':e&&e.ours?String(e.message):'That didn\\'t work.')})});
})();`;
}

/** The "both sites" offer goes where the browser can't make one passkey for both */
export const BOTH_SITES_JS = `(function(){var gone=function(){var o=document.querySelectorAll('.both');for(var i=0;i<o.length;i++)o[i].remove()};
if(!window.PublicKeyCredential||!navigator.credentials)return gone();
if(PublicKeyCredential.getClientCapabilities)PublicKeyCredential.getClientCapabilities().then(function(c){if(c&&c.relatedOrigins===false)gone()},function(){});
})();`;

/** For the dashboard's switches that answer {verify, purpose} (the chat
 *  switch, Get paid's account for all): passkeyHere(purpose) checks in place
 *  and resolves, or rejects (the caller goes to the verify page then) */
export const PASSKEY_HERE_SCRIPT = `var passkeyHere=(function(){if(${NO_PASSKEYS})return function(){return Promise.reject(new Error('no passkeys'))};
${CEREMONY_JS}
return check})();`;
