// Is an answer to the daily ideas a "stop"? In our six languages, by a plain
// rule: a short answer, or a short line on top of a longer one, with one of
// these words in it. A missed stop costs a complaint. A wrong one
// ("cancel the shop idea") costs little: what they wrote is kept, and they
// get one email with the way back (replies.ts).

/** Letters and digits only, without accents: "Arrêtez !" is "arretez" */
export const plain = (s: string): string =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const WORDS = [
  // English
  "stop(p|pen|ping|s|zetten|t)?|unsubscribe|opt(ing)? out|cancel|quit|no more|any ?more|enough|(turn|switch) (\\w+ ){0,4}off|(remove|delete) (me|my e ?mail)|take me off|leave me alone",
  // Dutch
  "niet meer|genoeg|afmelden|meld (me|mij) af|uitschrijven|schrijf (me|mij) uit|opzeggen|annuleren|ophouden|houd? op|uitzetten|zet (\\w+ ){0,4}uit|(haal|verwijder|schrap|gooi) (me|mij)",
  // German
  "nicht mehr|genug|reicht|abmelden|melde? mich ab|abbestellen|bestelle? ab|austragen|aufhoren|hor(t|en sie)? auf|beende(n|t)?|kundigen|abschalten|ausschalten|(schalte?|stelle?) (\\w+ ){0,4}(ab|aus)|(streich|losch|entfern|nimm|nehmt|trag)(e|en sie|t)? mich",
  // French
  "plus jamais|assez|suffit|arrete[rsz]?|stoppe[rsz]?|annule[rz]?|cesse[rz]?|desactive[rz]?|desabonne[rz]?|desabonnement|desinscri(re|vez|s|ption)|(supprime|retire|enleve)[rz]? moi|me (supprimer|retirer|desabonner)|laisse[rz]? moi tranquille",
  // Spanish
  "no mas|basta|baja|suficiente|para(d|r)?l[ao]s?|parad|parar|pare[mn]?|para ya|detener|deten|cancela(r|d)?(l[ao]s?)?|cancele[mn]?|deja(r|d|n)? de|dejen de|desactiv(a|ar|alo|alos|alas|e|en)|apaga(r|lo|los)?|desuscri\\w+|(borra|elimina|quita|saca)(d|r)?me|no me (envi|mand|escrib)\\w+ mas",
  // Portuguese
  "nao mais|nao quero mais|chega|para de|deix(ar|e|em) de|sair|desativ(a|ar|e|em)|deslig(a|ar|ue|uem)|descadastr\\w+|desinscrev\\w+|me (remov|tir|exclu|apagu|descadastr)\\w+|(remova|retire|exclua|apague) me|nao me (envi|mand)\\w+ mais",
  // "Stuur me niks", "schick mir nichts"
  "(stuur|schick\\w*|send) (me |mij |mir )?(niks|niets|nichts|nothing)"
];
/** "No more emails", "geen mails meer", "mail me niet meer": a no within a few words of mail */
const NO = "(?:no|not|dont|don t|never|geen|niet|nooit|kein|keine|nicht|nie|plus|pas|sin|nunca|nao|sem)";
const MAIL = "(?:e?mails?|mailtjes?|mailen|mailing|emailing|messages?|berichten|nachrichten|courriels?|correos?|mensajes|mensagens)";
const STOP = new RegExp(`\\b(?:${WORDS.join("|")}|${NO}(?: \\w+){0,4} ${MAIL}|${MAIL}(?: \\w+){0,3} ${NO})\\b`);

const count = (s: string) => (s ? s.split(" ").length : 0);

/** Is this new text (no quoted email in it) a stop? All of it when it is
 *  short, or a short line on top of a longer text or a signature */
export function isStop(text: string): boolean {
  const all = plain(text);
  if (count(all) <= 12 && STOP.test(all)) return true;
  return text
    .split("\n")
    .map(plain)
    .filter(Boolean)
    .slice(0, 3)
    .some((line) => count(line) <= 6 && STOP.test(line));
}
