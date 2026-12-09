// /mkb: the Dutch page for MKB companies with a team (10+ people, revenue
// already). The buyer is the owner or office manager, the users the team.
// The point: keep your tools (Microsoft 365, Google, your bookkeeping);
// the team's Claude builds the small tools nobody gets to, on the
// company's own domain, and moves things here only when the owner wants.
//
// Every fact is the product's own: roles and free seats (members.ts), the
// activity (audit.ts), approvals for live money and posts (mcp.ts), the
// owner's wallet at cost + 10% (pricing.ts, public/pricing.html), a
// subdomain by a record at the current DNS provider (domain-setup.ts),
// the trash (trash.ts), the export (account.ts), what you take with you
// and the DPA (public/security.html, public/dpa.html), /status and /call.
// Not claimed, because it isn't there: SSO or Microsoft sign-in, per-person
// build rights, an audit log page, EU data residency, certifications,
// monthly invoices.
//
// Written naming OpenPolsia like the other guides (brandText makes it
// Firmkit on firmkit.ai). Not linked from the landing page: the footer
// and the sitemap list it.
import { CLIENTS } from "./clients";
import { MARK, appLd, faqBlock, faqLd, floatsOf, hero, heroMock, icon, page, section, urlFor, type FooterLinks } from "./site-kit";

/** Add to Claude, counted as this page's (?ref=mkb) */
export const MKB_ADD = `https://claude.ai/customize/connectors?modal=add-custom-connector&amp;connectorName=Open%20Polsia&amp;connectorUrl=${encodeURIComponent(urlFor("mkb"))}`;
/** The workshop starts with a call (worker.ts: /call, the booking app) */
const WORKSHOP = "/call";

const TOOLS: [ic: string, name: string, what: string][] = [
  ["pay", "Offertecalculator", "Een prijs op maat in een paar klikken."],
  ["files", "Intakeformulier", "Aanvragen komen compleet binnen."],
  ["lock", "Klantportaal", "Klanten loggen in en zien hun status."],
  ["calendar", "Planning", "Wie doet wat, en wanneer."],
  ["mail", "Mailroutine", "Inkomende mail gesorteerd, een concept-antwoord klaar."],
  ["grid", "Voorraadlijst", "De gedeelde Excel, maar dan als app."]
];

const STEPS: [title: string, text: string][] = [
  ["Voeg OpenPolsia toe aan Claude", "Eén keer. Nodig daarna je team uit per e-mail."],
  ["Een collega vraagt het", "Gewoon in Claude: “Maak een intakeformulier voor nieuwe klanten.”"],
  ["Live op je eigen domein", "Bijvoorbeeld tools.jouwbedrijf.nl. Een paar records bij je huidige DNS-provider; je DNS verhuist niet."]
];

const CONTROL: string[] = [
  "Rollen: lid, admin en eigenaar. Plaatsen zijn gratis.",
  "Elke wijziging wordt vastgelegd, met wie hem deed.",
  "Live betalingen en posts wachten op akkoord.",
  "Verwijderd? Zeven dagen terug te zetten.",
  "Het gebruik betaal jij, tot een maximum dat jij kiest."
];

const FAQ: [string, string][] = [
  [
    "Waar staat onze data?",
    'Bij Cloudflare, versleuteld. Wat waar staat en welke partijen wat krijgen: de <a href="/security">securitypagina</a>. Wachtwoorden en sleutels gaan via een eenmalige link, nooit via de chat. Storingen zie je op <a href="/status">de statuspagina</a>.'
  ],
  ["Is er een verwerkersovereenkomst?", 'Ja. Hij hoort bij de voorwaarden; tekenen hoeft niet. Lees hem op <a href="/dpa">/dpa</a> (Engels).'],
  [
    "Wat kost het?",
    "Je betaalt gebruik, niet per persoon. Bedrijven en plaatsen zijn gratis; het gebruik kost de kostprijs + 10%, de eerste {{FREE_ALLOWANCE_USD}} per maand is gratis. De wallet van de eigenaar betaalt voor het hele team. Apps met code vragen één keer een kaart. Claude zelf is een apart abonnement bij Anthropic."
  ],
  [
    "Wie mag wat?",
    "Een lid bouwt apps en zet ze live. Een admin beheert ook instellingen, domeinen en het team. De eigenaar regelt het geld. Elke wijziging staat in de activiteit, met wie hem deed: vraag Claude ernaar."
  ],
  [
    "Wat als we stoppen?",
    "Je bestaande tools staan nog waar ze stonden: er is niets verhuisd. Wat je hier bouwde neem je mee: een export van je gegevens, je repo's, je bestanden en je domein. En OpenPolsia is open source."
  ]
];

export function mkbPage(footer: FooterLinks): string {
  const claude = CLIENTS.find((c) => c.path === "/claude")!;
  const body = `
${hero({
  colors: ["#9ad3b4", "#2f5d46", "#0b1711"],
  chip: `<span class="tile">${icon("user")}</span><span>Voor het mkb</span><span class="plus">·</span><span class="us">${MARK}OpenPolsia</span>`,
  h1: "Houd je tools. Het Claude van je team bouwt wat ontbreekt.",
  lead: "En verhuist dingen pas als jij dat wilt.",
  bullets: ["Een collega vraagt het, Claude bouwt het", "Live op je eigen domein, zoals tools.jouwbedrijf.nl", "Microsoft 365, Google en je boekhouding blijven"],
  ctas: `<a class="btn btn-w" href="${WORKSHOP}">${icon("calendar")}Plan een workshop</a><a class="btn btn-o" href="${MKB_ADD}" target="_blank" rel="noopener">Toevoegen aan Claude</a>`,
  hint: "Workshop: in 2 uur bouwen we met je team je eerste tool. Je plant eerst een gesprek van 20 minuten.",
  visual: heroMock({
    client: "Claude",
    logo: claude.logo,
    ui: claude.ui,
    ask: "Maak een offertecalculator voor ons team, op tools.jouwbedrijf.nl.",
    rows: [
      ["site", "deployApp", "Offertecalculator gebouwd", "Preview klaar", "ok"],
      ["domain", "setupDomain", "Op je eigen domein", "tools.jouwbedrijf.nl", "ok"],
      ["user", "members", "Team uitgenodigd", "Per e-mail", "ok"]
    ],
    floats: floatsOf([
      ["pay", "Offertes"],
      ["calendar", "Planning"],
      ["mail", "Mail"],
      ["files", "Formulieren"],
      ["lock", "Klantportaal"],
      ["domain", "Je eigen domein"]
    ])
  })
})}
${section({
  h2: "Wat je team bouwt",
  sub: "De kleine tools waar niemand aan toekomt. Nu in Excel, Zapier of bij een freelancer.",
  body: `<div class="caps mkb-tools">${TOOLS.map(([ic, name, what]) => `<div class="cap"><span class="cap-ic">${icon(ic)}</span><span><b>${name}</b><small>${what}</small></span></div>`).join("")}</div>`
})}
${section({
  h2: "Hoe het werkt",
  body: `<div class="grid g3">${STEPS.map(([t, p], i) => `<div class="card"><span class="num">${i + 1}</span><h3>${t}</h3><p>${p}</p></div>`).join("")}</div>`,
  cls: "mkb-steps"
})}
${section({
  h2: "Je tools blijven",
  body: `<p class="mkb-p">Claude gebruikt Microsoft 365, Google en je boekhouding via hun eigen connectors, naast die van OpenPolsia. Iets hierheen verhuizen kan later, als jij dat wilt.</p>`
})}
${section({
  h2: "Jij houdt de controle",
  body: `<ul class="mkb-list">${CONTROL.map((c) => `<li>${icon("check")}<span>${c}</span></li>`).join("")}</ul>`
})}
${section({ h2: "Vragen", body: faqBlock(FAQ) })}
  <div class="band"><div class="wrap">
    <div><h2>Plan een workshop</h2><p>In 2 uur bouwen we met je team je eerste tool.</p></div>
    <a class="btn btn-ink" href="${WORKSHOP}">${icon("calendar")}Plan een workshop</a>
  </div></div>`;
  const description = "Houd je tools. Het Claude van je team bouwt wat ontbreekt: offertecalculator, intakeformulier, klantportaal. Live op je eigen domein, betaald per gebruik.";
  return page({
    path: "/mkb",
    lang: "nl",
    title: "OpenPolsia voor het mkb: Claude bouwt de tools die je team mist",
    description,
    body,
    footer,
    css: CSS,
    ld: [appLd("/mkb", description), faqLd(FAQ)]
  });
}

const CSS = `
.mkb-tools{grid-template-columns:repeat(3,minmax(0,1fr))}
.mkb-steps .card .num{margin-bottom:14px}
.mkb-p{font-size:18px;line-height:1.55;margin-top:16px;max-width:36em}
.mkb-list{list-style:none;margin-top:20px;display:grid;gap:12px;max-width:40em}
.mkb-list li{display:flex;gap:12px;align-items:flex-start;font-size:17px;line-height:1.45}
.mkb-list .ico{width:22px;height:22px;padding:3px;border-radius:50%;background:var(--leaf);color:var(--forest);stroke-width:3;margin-top:1px}
@media (max-width:1020px){.mkb-tools{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (max-width:680px){.mkb-tools{grid-template-columns:1fr}}
`;
