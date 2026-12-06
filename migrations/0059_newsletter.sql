-- The newsletter (src/capabilities/email/newsletter.ts; 0058 is #186's): the company's
-- postal address, shown in every newsletter's footer (CAN-SPAM and the EU
-- ask for it). Without one, sendToList refuses. Set with updateCompany
-- postalAddress. Subscribers, drafts and sends live in the company's
-- Durable Object (list_subscriber, newsletter, newsletter_send).
ALTER TABLE company ADD COLUMN postal_address TEXT;
