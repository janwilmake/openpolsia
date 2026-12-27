// The look of everything the founder approves on our site: /approvals (one
// card at a time) and the confirm pages under it and /mcp/approve (not yet
// wallet, invite, transfer and secret links). Style only: the pages' words,
// fields and buttons stay as their files make them (confirm-in-chat.ts reads
// those); the scripts are the passkey's (stepup.ts) and the list's
// (approvals-client.ts). The panel in the AI's chat (mcp/mcp-apps/
// approvals.html) has the same look.
import { LOGOS_CSS, TOKENS_CSS } from "./site-kit";

export const APPROVAL_CSS = `${TOKENS_CSS}${LOGOS_CSS}
:root{--sheet:#f7f5ef;--msg:#fff;--press:#1c1b17;--onpress:#f7f5ef;--round:rgba(255,255,255,.72);--back:radial-gradient(120% 70% at 0 0,#e6eee4 0,transparent 60%),radial-gradient(110% 80% at 100% 8%,#a9c4b2 0,transparent 62%),linear-gradient(170deg,#c9dacd,#dfe7d9 55%,#b7cdbd)}
@media (prefers-color-scheme:dark){:root{--sheet:#1b1f1a;--msg:#242923;--press:#ecebe5;--onpress:#14130f;--round:rgba(236,235,229,.12);--back:radial-gradient(120% 70% at 0 0,#24372c 0,transparent 60%),radial-gradient(110% 80% at 100% 8%,#2f5d46 0,transparent 58%),linear-gradient(170deg,#16211a,#101510 60%,#1b2a20)}}
@view-transition{navigation:auto}
body.ap{min-height:100vh;min-height:100dvh;background:var(--back) fixed;color:var(--ink);font-family:var(--sans)}
.ap .opn{border-bottom:0}
.ap main{max-width:600px;margin:20px auto 48px;padding:26px 24px 24px;border-radius:28px;background:var(--sheet);box-shadow:var(--shadow)}
.ap main.deck{padding:0 16px;background:none;box-shadow:none;border-radius:0}
.ap h1,.ap h2{font:700 27px/1.15 var(--serif);letter-spacing:-.5px;margin:0 0 6px;overflow-wrap:anywhere;text-wrap:balance}
.ap .muted{color:var(--muted);margin-bottom:16px}
.ap .can{margin-bottom:12px}
.ap ul.gone{list-style:none;padding:4px 16px;margin:0 0 14px;border-radius:18px;background:var(--msg);overflow-wrap:anywhere}
.ap ul.gone>li{padding:10px 0}
.ap ul.gone>li+li{border-top:1px solid var(--rule)}
.ap ul.gone strong{font-weight:500;color:var(--muted)}
.ap .box{border:0;border-radius:18px;padding:13px 16px;margin-bottom:14px;background:var(--leaf)}
.ap .actions{display:flex;align-items:center;gap:10px;margin-top:18px}
.ap button{font:600 15px/1.2 var(--sans);min-height:52px;padding:8px 22px;border:0;border-radius:999px;background:var(--round);color:var(--ink);box-shadow:0 1px 2px rgba(20,19,15,.1)}
.ap button.primary{flex:1;background:var(--press);color:var(--onpress);font-size:16px}
.ap button:hover{filter:brightness(1.06)}
.ap button:active{transform:scale(.98)}
.ap :is(button,a,summary):focus-visible{outline:2px solid var(--forest);outline-offset:3px}
.ap main:not(.deck) button:not(.primary){background:var(--leaf);box-shadow:none}
.ap .opn button{all:unset;cursor:pointer;color:var(--opn-muted);text-decoration:underline;text-underline-offset:2px;font-size:13px;white-space:nowrap}
/* A post: as it goes out */
.ap .msg{border-radius:22px;background:var(--msg);padding:16px 18px;margin:0 0 14px}
.ap .msg ul.gone{padding:0;margin:0;background:none;border-radius:0;font-size:13.5px}
.ap .msg ul.gone>li{display:flex;gap:10px;padding:5px 0;border:0}
.ap .msg ul.gone strong{flex:none;min-width:74px}
.ap .msg ul.gone.with{display:grid;gap:8px;margin-top:12px}
.ap .msg ul.gone.with>li{display:block;padding:0}
.ap .nets{display:flex;gap:8px;margin:0 0 8px}
.ap .nets .tile{width:36px;height:36px;border-radius:10px;border:1px solid var(--rule);box-shadow:none}
.ap .nets .logo{width:19px;height:19px}
.ap .lbl{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.ap .said{padding:12px 0 0;margin:10px 0 0;border-top:1px solid var(--rule);font-size:16px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.ap .msg img,.ap .msg video{display:block;width:100%;max-height:420px;object-fit:contain;border-radius:14px;background:var(--leaf)}
.ap .cap{display:block;margin:5px 2px 0;font-size:12.5px;color:var(--muted)}
.ap .fine{color:var(--muted);font-size:13px;margin:0 0 12px}
/* The deck: one card, the rest behind it. Later goes on to the next
   (#its id), See all shows every one (#all) */
.ap .c{scroll-margin-top:200px;margin:0 0 40px}
@supports selector(:has(a)){
/* One card: go to the very top, with the last one's result in view */
.ap .c{scroll-margin-top:100vh}
.ap .c{display:none}
.ap .deck-in:not(:has(.c:target)) .c:first-of-type,.ap .c:target,.ap #all:target .c{display:block}
.ap #all:target :is(.later,.c+.c .top,.top a),.ap .c:only-child :is(.later,.top a){display:none}
}
.ap .top{display:flex;align-items:center;gap:14px;margin:0 4px 20px;font-size:14px}
.ap .bar{flex:1;height:4px;border-radius:4px;background:var(--round);overflow:hidden}
.ap .bar i{display:block;height:100%;border-radius:4px;background:var(--press)}
.ap .top a{color:inherit;text-underline-offset:3px}
.ap .sheet{position:relative;border-radius:28px;background:var(--sheet);padding:22px 18px 14px;box-shadow:var(--shadow)}
.ap .sheet>:is(h2,.muted){padding:0 6px}
.ap .more:not(:only-child) .sheet::before,.ap .more:not(:only-child) .sheet::after{content:"";position:absolute;z-index:-1;left:18px;right:18px;top:-8px;height:60px;border-radius:26px 26px 0 0;background:var(--sheet);opacity:.75}
.ap .more:not(:only-child) .sheet::after{left:36px;right:36px;top:-15px;opacity:.45}
.ap .deck form[method=post]{display:contents}
.ap .deck form[method=get]{display:flex;align-items:center;gap:10px;margin-top:18px}
.ap .deck .actions{margin:18px 0 0}
.ap .deck :is(button.no,a.later){order:-1;position:relative;flex:none;width:58px;height:58px;padding:0;border-radius:50%;background:var(--round);color:var(--ink);font-size:0;text-decoration:none;box-shadow:0 1px 2px rgba(20,19,15,.1)}
.ap .deck a.later{order:2}
.ap .deck :is(button.no,a.later)::before{position:absolute;inset:0;display:grid;place-items:center;font:400 21px/1 var(--sans);content:"\\2715";content:"\\2715"/""}
.ap .deck a.later::before{content:"\\2192";content:"\\2192"/""}
.ap .deck button.primary{min-height:58px}
.ap .more .sheet .box:last-child{margin-bottom:6px}
.ap .done{margin:0 4px 18px;padding:11px 16px;border-radius:16px;background:var(--round);font-size:14px;overflow-wrap:anywhere}
.ap .done.wait{color:var(--muted)}
.ap .past{margin:0 10px;font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.ap .past summary{cursor:pointer;text-align:center}
.ap .past a{color:inherit}
.ap #runs{margin-bottom:18px}
.ap #runs .done{margin-bottom:8px}
.ap .failed{margin:0 6px 10px;font-weight:600}
.ap :is(.done.bad,.failed){color:#b3261e}
@media (prefers-color-scheme:dark){.ap :is(.done.bad,.failed){color:#ffb4a9}}
.ap :is(.done,.failed).unsure{color:var(--muted)}
.ap h2:focus{outline:0}
.ap .caught{position:relative;display:grid;justify-items:center;text-align:center;padding:clamp(90px,20vh,190px) 12px 40px}
.ap .caught h2{font-size:36px;margin:22px 0 8px}
.ap .caught .face{display:grid;place-items:center;width:104px;height:104px;border-radius:50%;background:var(--sheet);box-shadow:var(--shadow)}
.ap .caught .face svg{width:58px;height:58px}
.ap .caught .go{margin-top:clamp(40px,12vh,120px);min-width:min(320px,100%);padding:18px 26px;border-radius:999px;background:var(--press);color:var(--onpress);font-weight:600;text-decoration:none}
.ap .bits{position:absolute;left:50%;top:clamp(140px,calc(20vh + 50px),240px);pointer-events:none}
.ap .bits i{position:absolute;width:var(--w);height:var(--h);border-radius:var(--q);background:var(--k);transform:translate(var(--x),var(--y)) rotate(var(--r))}
.ap .foot{text-align:center;font-size:13px;margin:28px 0}
.ap .foot a{color:var(--muted)}
.ap .sheet .foot{margin:12px 0 4px}
@media (max-width:640px){
.ap main:not(.deck){margin:12px;padding:22px 16px 16px;border-radius:26px}
.ap main.deck{padding:0 12px;margin-top:10px}
.ap .sheet{padding:20px 12px 8px}
/* The buttons stay in reach of the thumb, when the card is one text: files, a thread, a first comment or a consent are scrolled past first (as on the confirm pages) */
.ap .deck .sheet:not(:has(.with,.fine,.said~.said)) .actions{position:sticky;bottom:max(12px,env(safe-area-inset-bottom));z-index:2}
.ap .deck :is(button.no,a.later){background:var(--sheet);box-shadow:var(--shadow)}
.ap .deck button.primary{box-shadow:var(--shadow)}
}
@media (prefers-reduced-motion:no-preference){
.ap .sheet{animation:ap-in .28s cubic-bezier(.2,.8,.3,1)}
@keyframes ap-in{from{transform:translateY(14px) scale(.985);opacity:.4}}
.ap .bits i{animation:ap-pop .9s cubic-bezier(.12,.8,.25,1) both}
@keyframes ap-pop{from{transform:translate(0,0) rotate(0) scale(.2);opacity:0}25%{opacity:1}}
.ap .caught .face{animation:ap-face .7s cubic-bezier(.3,1.6,.5,1)}
@keyframes ap-face{from{transform:scale(.6) rotate(-14deg)}}
}
`;

/** The confetti around "all caught up": strips, dots and squares in a ring
 *  that fits a phone (no script: each piece's place is in its style) */
export function confettiHTML(): string {
  const colours = ["#2f5d46", "#e0a63a", "#d9694a", "#5b8def", "#8fc3a5", "#b86fb0"];
  const shapes = ["12px;--h:5px;--q:1px", "6px;--h:6px;--q:50%", "8px;--h:8px;--q:2px", "5px;--h:13px;--q:3px"];
  let out = "";
  for (let i = 0; i < 60; i++) {
    const a = i * 2.39996;
    const far = 0.5 + ((i * 37) % 50) / 100;
    const x = Math.round(Math.cos(a) * far * 168);
    const y = Math.round(Math.sin(a) * far * 250);
    // Not over the face and the words under it
    if ((Math.abs(x) < 165 && y > 50 && y < 205) || Math.hypot(x, y) < 70) continue;
    out += `<i style="--x:${x}px;--y:${y}px;--r:${(i * 71) % 360}deg;--k:${colours[i % 6]};--w:${shapes[(i * 3 + (i >> 2)) % 4]}"></i>`;
  }
  return `<div class="bits" aria-hidden="true">${out}</div>`;
}

/** One of our pages (mcp-consent.ts page) in this look. */
export async function approvalLook(r: Response): Promise<Response> {
  if (!/^text\/html/i.test(r.headers.get("content-type") || "")) return r;
  const html = await r.text();
  return new Response(html.replace("</style></head><body>", () => `${APPROVAL_CSS}</style></head><body class="ap">`), { status: r.status, headers: r.headers });
}
