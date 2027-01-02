-- What a company calls its phone number ("Support line"), from buying it or
-- later (src/capabilities/phone/phone-name.ts): shown with the number in the
-- phone's status and our inbox app. NULL: no name. Goes with the number's row.
ALTER TABLE phone_number ADD COLUMN name TEXT;
