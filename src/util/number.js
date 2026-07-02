// Phone-number normalization and dial-policy checks.

const EMERGENCY = /^(911|112|999|000|111|110|119|118|117|115)$/;
// Final E.164 check: country code starts 1-9, then 6–14 more digits (7–15 total).
const E164 = /^[1-9]\d{6,14}$/;

/**
 * Normalize a phone number from common human formats to E.164 (`+<digits>`).
 *
 * Accepts, e.g.:
 *   +1 (310) 555-1234     1-310-555-1234       +44 20 1234 5678
 *   (310) 555.1234        tel:+13105551234     310 555 1234
 *   011 44 20 1234 5678   (NANP intl access)   00 44 20 1234 5678 (intl access)
 *
 * Country code handling when there's no leading `+`:
 *   - `011…` / `00…` international access codes are converted to `+`.
 *   - Otherwise, if DEFAULT_COUNTRY_CODE is set, a national/local number gets it
 *     prepended (a single national trunk `0` is dropped first). Numbers that
 *     already start with that country code are left as-is.
 *   - With no default set, the digits are assumed to already include the CC.
 *
 * @param {string} raw
 * @param {{defaultCc?: string}} [opts]
 * @returns {string} E.164, e.g. "+13105551234"
 */
export function normalizeNumber(raw, { defaultCc = process.env.DEFAULT_COUNTRY_CODE || '' } = {}) {
  const s = String(raw ?? '').trim().replace(/^tel:/i, '');
  const hasPlus = /^\+/.test(s);
  const digits = s.replace(/\D/g, '');

  if (!digits) throw new Error('No digits found. Try e.g. +13105551234.');
  if (EMERGENCY.test(digits)) throw new Error('Emergency numbers are not allowed.');

  const cc = String(defaultCc).replace(/\D/g, '');
  let e164;
  if (hasPlus) {
    e164 = digits; // '+' stripped — the remaining digits are CC + number
  } else if (digits.startsWith('011')) {
    e164 = digits.slice(3); // NANP international access code
  } else if (digits.startsWith('00')) {
    e164 = digits.slice(2); // international access code (most of the world)
  } else if (cc && !(digits.startsWith(cc) && !digits.startsWith('0'))) {
    e164 = cc + digits.replace(/^0/, ''); // national/local -> +CC<national>
  } else {
    e164 = digits; // already includes the country code
  }

  if (!E164.test(e164)) {
    throw new Error(
      `Invalid number "${raw}". Use international format, e.g. +13105551234` +
        (cc ? ', or a local number.' : '.'),
    );
  }
  return `+${e164}`;
}

/**
 * Enforce the ALLOWED_DIAL_PREFIXES policy (comma-separated E.164 prefixes
 * without +). Empty list = allow all.
 * @param {string} number normalized (with leading +)
 * @param {string[]} allowedPrefixes
 */
export function isPrefixAllowed(number, allowedPrefixes) {
  if (!allowedPrefixes || allowedPrefixes.length === 0) return true;
  const digits = number.replace(/^\+/, '');
  return allowedPrefixes.some((p) => digits.startsWith(p));
}
