// Sending email from a company address (<slug>@openpolsia.com) through
// Resend. Used by the AI's sendMail tool, approved email_reply cards and the
// sign-up confirmation. Every sent email is stored in the company's email
// table, which is also what the daily limit counts.

/** Max emails a day per company, to protect deliverability for all. */
export const DAILY_EMAIL_LIMIT = 20;

export interface MailSender {
  sql: any;
  resendApiKey: string;
  companySlug: string;
  companyName: string;
}

export type SendResult =
  | { sent: true; resend_id: string; email_id: string }
  | { error: string; details?: string };

export async function sendCompanyEmail(
  from: MailSender,
  mail: { to: string; subject: string; body: string }
): Promise<SendResult> {
  const sql = from.sql;
  const fromAddr = `${from.companySlug}@openpolsia.com`;
  const to = String(mail.to || "").trim();

  const addr = (to.match(/[^\s<>@]+@[^\s<>@]+/)?.[0] || "").toLowerCase();
  if (!addr) return { error: "Not sent: no valid recipient address." };
  const today = new Date().toISOString().slice(0, 10);
  const sentToday = ([...sql.exec(
    "SELECT COUNT(*) AS n FROM email WHERE from_addr = ? AND created_at >= ?",
    fromAddr,
    today
  )][0] as any).n;
  if (sentToday >= DAILY_EMAIL_LIMIT) {
    return { error: `Not sent: this company already sent ${DAILY_EMAIL_LIMIT} emails today (the daily limit). Try again tomorrow.` };
  }

  const resendRes = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${from.resendApiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      from: `${from.companyName} <${fromAddr}>`,
      to: [to],
      subject: mail.subject,
      text: mail.body
    })
  });

  if (!resendRes.ok) {
    const err = await resendRes.text();
    return { error: "Failed to send email", details: err.slice(0, 500) };
  }

  const emailId = crypto.randomUUID();
  sql.exec(
    "INSERT INTO email (id, subject, body, from_addr, to_addr, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    emailId,
    mail.subject,
    mail.body,
    fromAddr,
    to,
    new Date().toISOString()
  );

  const resendData = (await resendRes.json()) as any;
  return { sent: true, resend_id: String(resendData?.id ?? ""), email_id: emailId };
}
