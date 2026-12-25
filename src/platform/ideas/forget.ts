/** A company is deleted or changes owner: its daily ideas (their links and
 *  codes stop working) and facts go, so a new owner never sees the old
 *  one's. On its own: members.ts and companies.ts load nothing more for it. */
export const forgetCompanyIdeas = (db: D1Database, companyId: string): Promise<unknown> =>
  db.batch([
    // An email about it (an idea, or what its routines did) that the mail provider didn't confirm isn't tried again
    db.prepare(`UPDATE ideas_email SET mail = NULL WHERE mail IS NOT NULL AND (id IN (SELECT email_id FROM idea WHERE company_id = ?1) OR EXISTS (SELECT 1 FROM json_each(mail, '$.companies') WHERE value = ?1))`).bind(companyId),
    db.prepare(`DELETE FROM idea WHERE company_id = ?`).bind(companyId),
    db.prepare(`DELETE FROM ideas_fact WHERE company_id = ?`).bind(companyId),
    // An email that waits for its morning and is about it
    db.prepare(`DELETE FROM ideas_taste WHERE email IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(email, '$.ideas') WHERE json_extract(value, '$.company') = ?)`).bind(companyId)
  ]);
