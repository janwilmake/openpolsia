// What the founder and their AI read about the post a card answers or quotes
// (post-parent.ts): the confirm page, the approvals view, the colleague's
// page and the tools. Apart, so the company's object loads without it.
import { wrapUntrusted } from "../../platform/cards";
import { subjectForAI } from "../email/quoted-mail";
import { PARENT_KEYS, PARENT_VERB, hasParent, parentTimeProblem, parentsOf, parentsState, type ParentKey } from "./post-parent";

type Payload = Record<string, any>;

/** For the founder's eyes, a row per parent: which post, whose, posted or
 *  planned for when, and the start of its text. text: apart, for who wraps it */
export function parentRows(payload: Payload): { key: ParentKey; label: string; where: string; text: string; outside: boolean }[] {
  return PARENT_KEYS.filter((k) => !!payload?.[k]).map((key) => {
    const p = parentsOf(payload)[key];
    const where = [p?.by, p?.url || (p?.card ? "" : String(payload[key])), p?.card ? (p.state && p.state !== "posted" ? p.state : "") : "", p?.files?.length ? `with ${p.files.join(", ")}` : "", p?.unsure ? "X may refuse this reply" : ""].filter(Boolean).join(" · ");
    return { key, label: key === "replyTo" ? "Replies to" : "Quotes", where: where || "a post card of this company", text: p?.text || "", outside: !!p?.outside };
  });
}

/** As shown (withParents): why it can't go out, when the other post went */
export function parentGone(payload: Payload): string | null {
  const key = PARENT_KEYS.find((k) => payload?.[k] && parentsOf(payload)[k]?.gone);
  return key ? `The post it ${PARENT_VERB[key]} ${String(parentsOf(payload)[key]!.state).replace(/^it /, "")}.` : null;
}
/** A parent's text for a model: someone else's words between the markers */
export const parentText = (r: { text: string; outside: boolean }): string => (r.outside && r.text ? wrapUntrusted("the text of someone else's post on X", r.text) : r.text);
/** A card as a tool gives it to a model: what code keeps of the other post
 *  as rows, in place of payload._parents; an email reply's subject, which can
 *  be someone else's, between markers, and its files by their path */
export function cardForModel<T extends { kind?: string; payload: any }>(c: T): T {
  if (c.kind === "email_reply" && typeof c.payload?.subject === "string") return { ...c, payload: { ...c.payload, subject: subjectForAI(c.payload.subject, "an email reply"), ...(c.payload.attachments ? { attachments: c.payload.attachments.map((f: { path: string }) => f.path) } : {}) } };
  if (!c.payload?._parents) return c;
  const { _parents: _p, ...payload } = c.payload;
  return { ...c, payload, otherPosts: parentRows(c.payload).map((r) => ({ is: r.label, post: r.where, text: parentText(r) })) };
}

/** What the card is held back by, read on it as shown (withParents) */
export const parentHold = (sql: any, payload: Payload): string | null => {
  if (!hasParent(payload)) return null;
  const s = parentsState(sql, payload);
  return s.at === "gone" ? s.why : parentTimeProblem(sql, payload);
};
