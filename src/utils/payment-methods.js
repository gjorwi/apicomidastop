export const PAYMENT_METHODS = [
  'binance',
  'pago-movil',
  'efectivo',
  'zelle',
  'paypal',
];

export function normalizePaymentMethods(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const key = String(item || '').trim().toLowerCase();
    if (!PAYMENT_METHODS.includes(key) || seen.has(key)) continue;
    seen.add(key);
    result.push(key);
  }
  return result;
}
