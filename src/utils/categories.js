const MAX_CATEGORY_KEYS = 8;

export function normalizeCategoryKeys(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const keys = [];

  for (const item of value) {
    const key = String(item || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
    if (keys.length >= MAX_CATEGORY_KEYS) break;
  }

  return keys;
}

export function categoryKeysFromBusiness(business) {
  const stored = normalizeCategoryKeys(business?.categoryKeys);
  if (stored.length) return stored;
  return normalizeCategoryKeys(business?.categoryKey ? [business.categoryKey] : []);
}

export function primaryCategoryKey(keys) {
  return (
    normalizeCategoryKeys(keys).find((key) => key !== 'otro') || 'otro'
  );
}
