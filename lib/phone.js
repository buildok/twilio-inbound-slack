// A phone number as typed by a person is not an identifier. The same line
// arrives from Twilio as +14155550142 and sits in the CRM as (415) 555-0142,
// 415.555.0142, 1-415-555-0142 or 00 1 415 555 0142.
//
// Everything is reduced to E.164 before it is compared. A value that cannot be
// reduced with confidence returns null, and null never matches anything:
// an unparsed number costs a manual triage, a wrongly parsed one attaches a
// stranger's message to a client.

export function normalizePhone(raw, { defaultCountry = '1' } = {}) {
  if (raw == null) return null;
  let s = String(raw).trim();
  if (!s) return null;

  // "ext. 12", "x12", "#12" belong to a desk, not to the line.
  s = s.replace(/\s*(?:ext\.?|x|#)\s*\d+\s*$/i, '');

  let international = s.startsWith('+');
  // "+44 (0)20 ..." shows the trunk zero for local callers; it is not dialled
  // from abroad and is not part of the number.
  if (international) s = s.replace(/\(0\)/g, '');
  let digits = s.replace(/\D/g, '');

  if (!international && digits.startsWith('00')) {
    international = true;
    digits = digits.slice(2);
  }

  if (!international) {
    if (defaultCountry === '1') {
      // North America: ten digits, optionally led by the country code.
      if (digits.length === 10) digits = '1' + digits;
      else if (!(digits.length === 11 && digits.startsWith('1'))) return null;
    } else if (digits.startsWith('0')) {
      // Most other plans: a national number carries a trunk 0 that the
      // international form drops.
      digits = defaultCountry + digits.slice(1);
    } else {
      return null;
    }
  }

  if (digits.length < 8 || digits.length > 15) return null;
  return '+' + digits;
}
