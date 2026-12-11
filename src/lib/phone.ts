import { COUNTRIES } from "@/lib/countries";

// Dial codes sorted longest-first so "+1268" wins over "+1".
const DIAL_CODES = Array.from(new Set(COUNTRIES.map((c) => c.phone.replace(/\D/g, "")).filter(Boolean))).sort(
  (a, b) => b.length - a.length
);

/**
 * Transfermit wants `customer.phone` as "<country code> <local number>",
 * digits only, no "+", max 18 chars (e.g. "44 7463590620").
 * Accepts what customers actually type: "+44 7463 590620", "0044…", "07463 590620".
 * Returns null when there are too few digits to be a real number.
 */
export function toTransfermitPhone(raw: string | undefined | null, countryCode: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  let digits = trimmed.replace(/\D/g, "");
  const international = trimmed.startsWith("+") || digits.startsWith("00");
  if (digits.startsWith("00")) digits = digits.slice(2);

  let cc: string | undefined;
  let local: string;

  if (international) {
    cc = DIAL_CODES.find((code) => digits.startsWith(code));
    local = cc ? digits.slice(cc.length) : digits;
  } else {
    cc = COUNTRIES.find((c) => c.code === countryCode)?.phone.replace(/\D/g, "");
    local = digits;
    // Number already starts with the country code but without "+" (e.g. "447463590620").
    if (cc && local.startsWith(cc) && local.length > 10) local = local.slice(cc.length);
  }

  local = local.replace(/^0+/, ""); // national trunk prefix
  if (local.length < 6) return null;

  const formatted = cc ? `${cc} ${local}` : local;
  return formatted.slice(0, 18);
}
