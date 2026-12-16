export function normalizeCedula(value) {
  return String(value || '')
    .replace(/[^0-9a-zA-Z]/g, '')
    .toUpperCase();
}

export function isValidCedula(value) {
  const normalized = normalizeCedula(value);
  return normalized.length >= 5 && normalized.length <= 15;
}
