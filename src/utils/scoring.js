const BAYESIAN_PRIOR_WEIGHT = 10;
export const MIN_RATINGS_FOR_RANKING = 5;
const RATING_WINDOW_DAYS = 365;

export function getPeriod(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas',
    year: 'numeric',
    month: '2-digit',
  }).formatToParts(date);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}`;
}

export function getPreviousPeriod(date = new Date()) {
  const [year, month] = getPeriod(date).split('-').map(Number);
  const previous = new Date(Date.UTC(year, month - 2, 1));
  return `${previous.getUTCFullYear()}-${String(
    previous.getUTCMonth() + 1,
  ).padStart(2, '0')}`;
}

export function getPreviousPeriodEnd(date = new Date()) {
  const [year, month] = getPeriod(date).split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, 1, 4, 0, 0, 0) - 1);
}

export function periodLabel(period) {
  if (!period) return '';
  const [year, month] = period.split('-').map(Number);
  return new Intl.DateTimeFormat('es-VE', {
    month: 'long',
    year: 'numeric',
  }).format(new Date(year, month - 1, 1));
}

export function recencyWeight(date, now = new Date()) {
  const ageMs = now.getTime() - new Date(date).getTime();
  const days = ageMs / (1000 * 60 * 60 * 24);
  if (days <= 90) return 1;
  if (days <= 365) return 0.5;
  return 0.25;
}

function ratingDate(rating) {
  return new Date(rating.scanAt || rating.updatedAt || rating.createdAt);
}

function latestRatingPerRater(ratings) {
  const latest = new Map();
  ratings.forEach((rating, index) => {
    const identity = rating.user
      ? `user:${String(rating.user)}`
      : rating.deviceId
        ? `device:${rating.deviceId}`
        : `rating:${rating._id || index}`;
    const previous = latest.get(identity);
    if (!previous || ratingDate(rating) > ratingDate(previous)) {
      latest.set(identity, rating);
    }
  });
  return [...latest.values()];
}

export function computeProductMetrics(
  product,
  ratings = [],
  categoryAverage = 4.2,
  asOf = new Date(),
) {
  const now = new Date(asOf);
  const windowStart = new Date(now.getTime() - RATING_WINDOW_DAYS * 24 * 60 * 60 * 1000);
  // A re-rating in a later month replaces that rater's earlier score instead
  // of counting as another independent opinion.
  const ratingsAtAsOf = ratings.filter((rating) => ratingDate(rating) <= now);
  const latestRatings = latestRatingPerRater(ratingsAtAsOf);
  const validRatings = latestRatings.filter(
    (rating) => ratingDate(rating) >= windowStart,
  );

  if (!validRatings.length) {
    return {
      averageScore: null,
      score: null,
      ratingsCount: 0,
      totalRatings: latestRatings.length,
    };
  }

  let weightedSum = 0;
  let weightTotal = 0;
  for (const rating of validRatings) {
    const weight = recencyWeight(ratingDate(rating), now);
    weightedSum += rating.score * weight;
    weightTotal += weight;
  }

  const rawAverage = weightedSum / weightTotal;
  const adjustedScore =
    (weightTotal / (weightTotal + BAYESIAN_PRIOR_WEIGHT)) * rawAverage +
    (BAYESIAN_PRIOR_WEIGHT / (weightTotal + BAYESIAN_PRIOR_WEIGHT)) * categoryAverage;

  return {
    averageScore: Number(rawAverage.toFixed(2)),
    score: Number(adjustedScore.toFixed(2)),
    ratingsCount: validRatings.length,
    totalRatings: latestRatings.length,
  };
}

export function computeBusinessMetrics({
  business,
  products,
  ratings,
  categories,
}) {
  const activeProducts = products.filter((product) => product.isActive !== false);
  const ratingsByProduct = new Map();

  for (const rating of ratings) {
    const key = String(rating.product);
    if (!ratingsByProduct.has(key)) ratingsByProduct.set(key, []);
    ratingsByProduct.get(key).push(rating);
  }

  const categoryMap = new Map(categories.map((category) => [category.key, category]));
  const productMetrics = activeProducts.map((product) => {
    const category = categoryMap.get(product.categoryKey);
    const metrics = computeProductMetrics(
      product,
      ratingsByProduct.get(String(product._id)) || [],
      category?.average ?? 4.2,
    );
    return { product, metrics, category };
  });

  const ratedProducts = productMetrics.filter(
    (item) => item.metrics.score !== null,
  );
  const score = ratedProducts.length
    ? ratedProducts.reduce((total, item) => total + item.metrics.score, 0) /
      ratedProducts.length
    : null;

  const categoryScores = categories
    .map((category) => {
      const items = ratedProducts.filter(
        (item) => item.product.categoryKey === category.key,
      );
      if (!items.length) return null;
      return {
        id: category.key,
        label: category.name,
        score:
          items.reduce((total, item) => total + item.metrics.score, 0) /
          items.length,
        productsCount: items.length,
      };
    })
    .filter(Boolean);

  const declaredCategoryKeys = Array.isArray(business?.categoryKeys)
    ? business.categoryKeys.filter(Boolean)
    : [];
  const offeredCategoryKeys = new Set(
    [
      ...declaredCategoryKeys,
      business?.categoryKey,
      ...activeProducts.map((product) => product.categoryKey),
    ].filter(Boolean),
  );
  const offeredCategories = categories
    .filter((category) => offeredCategoryKeys.has(category.key))
    .map((category) => ({ id: category.key, label: category.name }));

  return {
    score: score === null ? null : Number(score.toFixed(2)),
    ratingsCount: ratedProducts.reduce(
      (total, item) => total + item.metrics.ratingsCount,
      0,
    ),
    ratedProducts: ratedProducts.length,
    activeProducts: activeProducts.length,
    availableProducts: activeProducts.filter((product) => product.isAvailable).length,
    categories: categoryScores,
    offeredCategories,
    productMetrics,
  };
}

export function buildCategoryRanking({
  products,
  ratings,
  categories,
  categoryKey,
  minRatings = MIN_RATINGS_FOR_RANKING,
  includeUnrated = false,
  asOf = new Date(),
}) {
  const category = categories.find((item) => item.key === categoryKey);
  const ratingsByProduct = new Map();
  for (const rating of ratings) {
    const key = String(rating.product);
    if (!ratingsByProduct.has(key)) ratingsByProduct.set(key, []);
    ratingsByProduct.get(key).push(rating);
  }

  return products
    .filter(
      (product) =>
        product.categoryKey === categoryKey &&
        product.isActive !== false &&
        new Date(product.createdAt || 0) <= asOf,
    )
    .map((product) => {
      const metrics = computeProductMetrics(
        product,
        ratingsByProduct.get(String(product._id)) || [],
        category?.average ?? 4.2,
        asOf,
      );
      return { product, metrics };
    })
    .filter(
      (item) =>
        includeUnrated
          ? true
          : item.metrics.score !== null &&
            item.metrics.ratingsCount >= minRatings,
    )
    .sort((a, b) => {
      const aRated = a.metrics.score !== null;
      const bRated = b.metrics.score !== null;
      if (aRated !== bRated) return aRated ? -1 : 1;

      if (aRated) {
        const scoreDifference = b.metrics.score - a.metrics.score;
        if (scoreDifference) return scoreDifference;

        const ratingsDifference =
          b.metrics.ratingsCount - a.metrics.ratingsCount;
        if (ratingsDifference) return ratingsDifference;
      }

      const aCreatedAt = new Date(a.product.createdAt || 0).getTime();
      const bCreatedAt = new Date(b.product.createdAt || 0).getTime();
      return (
        aCreatedAt - bCreatedAt ||
        String(a.product._id).localeCompare(String(b.product._id))
      );
    })
    .map((item, index) => ({
      position: index + 1,
      product: item.product,
      metrics: item.metrics,
    }));
}

/**
 * Devuelve, para cada negocio, las posiciones que ocupa en cada categoría
 * según su mejor plato puntuado. Solo considera categorías con platos
 * puntuados, de modo que un negocio no aparezca como "#1" en una categoría
 * donde todavía no tiene puntuaciones.
 */
export function buildBusinessCategoryPositions({
  products,
  ratings,
  categories,
  minRatings = 1,
  asOf = new Date(),
}) {
  const positionsByBusiness = new Map();

  for (const category of categories) {
    const ranking = buildCategoryRanking({
      products,
      ratings,
      categories,
      categoryKey: category.key,
      minRatings,
      asOf,
    });
    const seenBusinesses = new Set();

    for (const entry of ranking) {
      const businessId = String(entry.product.business);
      if (seenBusinesses.has(businessId)) continue;
      seenBusinesses.add(businessId);

      if (!positionsByBusiness.has(businessId)) {
        positionsByBusiness.set(businessId, []);
      }
      positionsByBusiness.get(businessId).push({
        categoryKey: category.key,
        categoryLabel: category.name,
        position: entry.position,
        productName: entry.product.name,
        score: entry.metrics.score ?? null,
      });
    }
  }

  for (const positions of positionsByBusiness.values()) {
    positions.sort(
      (a, b) =>
        a.position - b.position ||
        a.categoryLabel.localeCompare(b.categoryLabel, 'es'),
    );
  }

  return positionsByBusiness;
}
