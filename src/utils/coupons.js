export function couponDiscount(coupon) {
  const discount = Number(coupon?.discountPercent) || 0;
  return Math.min(90, Math.max(0, Math.round(discount)));
}

export function couponFinalCost(coupon) {
  const pointsCost = Number(coupon?.pointsCost) || 0;
  const discount = couponDiscount(coupon);
  if (!discount) return pointsCost;
  return Math.max(1, Math.ceil(pointsCost * (1 - discount / 100)));
}
