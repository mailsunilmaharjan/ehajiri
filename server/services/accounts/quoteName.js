/* A Sales Quotation shows the customer's CURRENT name.
 *
 * acc_docs.party_name is the name as it was when the quotation was saved. When the customer is renamed afterwards,
 * the quotation (screen, list, PDF, print, share) must follow:
 *   made for an Accounts customer  -> that customer's name now   (Accounts › Customers)
 *   made for a Contact             -> that contact's name now    (Staff › Contact)
 *   neither, or the record is gone -> the saved name
 * Quotations only: orders, bills and returns keep the name they were issued with.
 */

/** SQL expression for the name to show; `d` is the acc_docs alias. */
export const currentNameSql = (d = 'd') => `CASE WHEN ${d}.doc_type = 'QT' THEN COALESCE(
  (SELECT NULLIF(TRIM(cl.name), '') FROM acc_ledgers cl WHERE cl.id = ${d}.party_id),
  (SELECT NULLIF(TRIM(CASE WHEN cc.contact_info = 'company' THEN COALESCE(NULLIF(cc.company_name, ''), cc.person_name) ELSE cc.person_name END), '')
     FROM staff_contacts cc WHERE ${d}.party_id IS NULL AND cc.id = ${d}.contact_id),
  ${d}.party_name) ELSE ${d}.party_name END`;

/** Puts the selected `current_name` onto a row. "Attn." follows too when it was the customer's own name (a personal contact). */
export function applyCurrentName(row) {
  const now = row.current_name;
  delete row.current_name;
  if (now && now !== row.party_name) {
    if (row.qt_attn && row.qt_attn === row.party_name) row.qt_attn = now;
    row.party_name = now;
  }
  return row;
}
