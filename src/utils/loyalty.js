import {
  Achievement,
  Business,
  Category,
  CouponPurchase,
  PointTransaction,
  Product,
  Rating,
  User,
  UserAchievement,
} from '../models/index.js';
import {
  ACHIEVEMENT_CATALOG,
  ACHIEVEMENT_CODES,
} from './achievement-catalog.js';
import { buildCategoryRanking } from './scoring.js';

export const POINTS_WELCOME = 10;
export const POINTS_FIRST_BUSINESS_RATING = 20;
export const POINTS_RATING = 10;
export const MAX_BUSINESSES_PER_DAY = 2;
// Solo el primer voto de cada escaneo acredita puntos. El máximo diario
// supone dos negocios nuevos por día.
export const MAX_DAILY_RATING_POINTS =
  MAX_BUSINESSES_PER_DAY * POINTS_FIRST_BUSINESS_RATING;

const DAY_MS = 24 * 60 * 60 * 1000;
const TIER_RESET_MONTHS = {
  facil: 1,
  intermedio: 2,
  epico: 3,
  secreto: 3,
};

function achievementCycle(tier, date = new Date()) {
  const parts = caracasParts(date);
  const months = TIER_RESET_MONTHS[tier] || 1;
  const bucket = Math.floor(parts.month / months);
  const start = new Date(Date.UTC(parts.year, bucket * months, 1, 4, 0, 0, 0));
  return {
    key: `${parts.year}-${String(bucket + 1).padStart(2, '0')}`,
    start,
    months,
  };
}

function isWithinAchievementCycle(value, cycle) {
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return false;
  const end = new Date(cycle.start);
  end.setUTCMonth(end.getUTCMonth() + cycle.months);
  return time >= cycle.start.getTime() && time < end.getTime();
}

function caracasDayKey(date) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Caracas',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(date));
}

function caracasParts(date) {
  const shifted = new Date(new Date(date).getTime() - 4 * 60 * 60 * 1000);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(),
    hour: shifted.getUTCHours(),
  };
}

function weekendStartKey(parts) {
  if (parts.weekday !== 0 && parts.weekday !== 6) return null;
  const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  if (parts.weekday === 0) date.setUTCDate(date.getUTCDate() - 1);
  return date.getTime();
}

function maxConsecutiveWeekends(keys) {
  const sorted = [...new Set(keys)].sort((a, b) => a - b);
  let best = 0;
  let streak = 0;
  let previous = null;
  for (const key of sorted) {
    if (previous !== null && key - previous === 7 * DAY_MS) {
      streak += 1;
    } else {
      streak = 1;
    }
    if (streak > best) best = streak;
    previous = key;
  }
  return best;
}

function addToSetMap(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

function maxSetSize(map) {
  let max = 0;
  for (const set of map.values()) {
    if (set.size > max) max = set.size;
  }
  return max;
}

export function getCaracasDayBounds(date = new Date()) {
  const shifted = new Date(date.getTime() - 4 * 60 * 60 * 1000);
  const start = new Date(
    Date.UTC(
      shifted.getUTCFullYear(),
      shifted.getUTCMonth(),
      shifted.getUTCDate(),
      4,
      0,
      0,
      0,
    ),
  );
  return {
    start,
    end: new Date(start.getTime() + 24 * 60 * 60 * 1000),
  };
}

async function creditPoints({
  userId,
  amount,
  type,
  business = null,
  rating = null,
  achievement = null,
  purchase = null,
  cycleKey = null,
  description = '',
}) {
  if (!amount) return null;

  try {
    await PointTransaction.create({
      user: userId,
      amount,
      type,
      business,
      rating,
      achievement,
      purchase,
      cycleKey,
      description,
    });
  } catch (error) {
    if (error?.code === 11000) return null;
    throw error;
  }

  return User.findByIdAndUpdate(
    userId,
    { $inc: { points: amount } },
    { new: true },
  );
}

export async function awardWelcomePoints(userId) {
  return creditPoints({
    userId,
    amount: POINTS_WELCOME,
    type: 'welcome',
    description: 'Bienvenida a comidasTop',
  });
}

export async function awardRatingPoints({
  userId,
  businessId,
  ratingId,
  firstBusinessRating,
}) {
  const amount = firstBusinessRating
    ? POINTS_FIRST_BUSINESS_RATING
    : POINTS_RATING;

  let user = await creditPoints({
    userId,
    amount,
    type: firstBusinessRating ? 'rating_first_business' : 'rating',
    business: businessId,
    rating: ratingId,
    description: firstBusinessRating
      ? 'Primera puntuación en este negocio'
      : 'Puntuación de un plato',
  });

  if (!user && firstBusinessRating) {
    user = await creditPoints({
      userId,
      amount: POINTS_RATING,
      type: 'rating',
      business: businessId,
      rating: ratingId,
      description: 'Puntuación de un plato',
    });
  }

  return { user, pointsEarned: amount };
}

export async function seedAchievements() {
  if (!ACHIEVEMENT_CATALOG.length) return;
  await Promise.all(
    ACHIEVEMENT_CATALOG.map((achievement) =>
      Achievement.updateOne(
        { code: achievement.code },
        {
          $set: {
            title: achievement.title,
            description: achievement.description,
            icon: achievement.icon,
            tier: achievement.tier,
            hidden: achievement.hidden,
            requirementType: achievement.requirementType,
            requirementValue: achievement.requirementValue,
            order: achievement.order,
          },
          $setOnInsert: {
            isActive: true,
            rewardPoints: achievement.rewardPoints,
          },
        },
        { upsert: true },
      ),
    ),
  );
}

function ratingTime(rating) {
  return new Date(rating.scanAt || rating.createdAt);
}

async function buildAchievementStats(userId, since = null) {
  const dateFilter = since
    ? {
        $or: [
          { scanAt: { $gte: since } },
          { scanAt: null, createdAt: { $gte: since } },
        ],
      }
    : {};
  const ratingFilter = since
    ? { user: userId, ...dateFilter }
    : { user: userId };
  const usedCouponFilter = since
    ? {
        user: userId,
        status: 'used',
        $or: [
          { acceptedAt: { $gte: since } },
          { acceptedAt: null, updatedAt: { $gte: since } },
        ],
      }
    : { user: userId, status: 'used' };

  const [ratings, user, usedCoupon, categories, products, allRatings] =
    await Promise.all([
      Rating.find(ratingFilter)
        .select('product business visit score scanAt createdAt')
        .lean(),
      User.findById(userId).select('favorites').lean(),
      CouponPurchase.exists(usedCouponFilter),
      Category.find({ isActive: true }).select('key name average').lean(),
      Product.find({}).select('categoryKey isActive').lean(),
      Rating.find(dateFilter)
        .select('product business user score scanAt createdAt')
        .lean(),
    ]);

  ratings.sort((a, b) => ratingTime(a) - ratingTime(b));

  const productMap = new Map(
    products.map((product) => [String(product._id), product]),
  );
  const businessSet = new Set();
  const categorySet = new Set();
  const visitProducts = new Map();
  const businessProducts = new Map();
  const businessDays = new Map();
  const categoryProducts = new Map();
  const dayBusinesses = new Map();
  const fiveStarProducts = new Set();
  const weekendKeys = new Set();
  const userFirstByBusiness = new Map();
  const ratedProducts = new Set();
  let earlyRating = false;
  let lateRating = false;
  let mondayOrTuesday = false;
  let lowRating = false;

  for (const rating of ratings) {
    const parts = caracasParts(ratingTime(rating));
    const day = caracasDayKey(ratingTime(rating));
    const businessId = String(rating.business);
    const productId = String(rating.product);
    const product = productMap.get(productId);
    const category = product?.categoryKey;

    businessSet.add(businessId);
    ratedProducts.add(productId);
    if (category) categorySet.add(category);

    if (rating.visit) {
      addToSetMap(visitProducts, String(rating.visit), productId);
    }
    addToSetMap(businessProducts, businessId, productId);
    addToSetMap(businessDays, businessId, day);
    if (category) addToSetMap(categoryProducts, category, productId);
    addToSetMap(dayBusinesses, day, businessId);

    if (rating.score === 5) fiveStarProducts.add(productId);
    if (parts.hour < 10) earlyRating = true;
    if (parts.hour >= 21) lateRating = true;
    if (parts.weekday === 1 || parts.weekday === 2) mondayOrTuesday = true;
    if (rating.score <= 2) lowRating = true;

    const weekend = weekendStartKey(parts);
    if (weekend !== null) weekendKeys.add(weekend);

    if (!userFirstByBusiness.has(businessId)) {
      userFirstByBusiness.set(businessId, ratingTime(rating));
    }
  }

  let podiumCategories = 0;
  if (categorySet.size) {
    const podium = new Set();
    for (const category of categories) {
      if (!categorySet.has(category.key)) continue;
      const ranking = buildCategoryRanking({
        products,
        ratings: allRatings,
        categories,
        categoryKey: category.key,
      });
      const top = ranking[0];
      if (top && ratedProducts.has(String(top.product._id))) {
        podium.add(category.key);
      }
    }
    podiumCategories = podium.size;
  }

  let pioneer = 0;
  if (businessSet.size) {
    const businesses = await Business.find({
      _id: { $in: [...businessSet] },
    })
      .select('createdAt')
      .lean();
    const createdByBusiness = new Map(
      businesses.map((business) => [
        String(business._id),
        new Date(business.createdAt).getTime(),
      ]),
    );
    const ratingsByBusiness = new Map();
    for (const rating of allRatings) {
      if (!rating.user) continue;
      addToSetMap(ratingsByBusiness, String(rating.business), rating);
    }

    for (const [businessId, firstRating] of userFirstByBusiness) {
      const createdAt = createdByBusiness.get(businessId);
      if (!createdAt) continue;
      if (firstRating.getTime() - createdAt > 90 * DAY_MS) continue;
      const earlyUsers = new Set(
        [...(ratingsByBusiness.get(businessId) || new Set())]
          .filter((rating) => ratingTime(rating) <= firstRating)
          .map((rating) => String(rating.user)),
      );
      if (earlyUsers.size > 0 && earlyUsers.size <= 5) {
        pioneer = 1;
        break;
      }
    }
  }

  return {
    'primer-bocado': ratings.length ? 1 : 0,
    'doble-anuncio': [...visitProducts.values()].some(
      (productsInVisit) => productsInVisit.size >= 2,
    )
      ? 1
      : 0,
    'cazador-ofertas': usedCoupon ? 1 : 0,
    'buen-ojo': (user?.favorites || []).length,
    'explorador-inicial': businessSet.size,
    'explorador-coriano': businessSet.size,
    'todoterreno-gastronomico': categorySet.size,
    'cliente-fiel': maxSetSize(businessDays),
    'catador-menu': maxSetSize(businessProducts),
    'racha-fin-semana': maxConsecutiveWeekends(weekendKeys),
    madrugador: earlyRating ? 1 : 0,
    noctambulo: lateRating ? 1 : 0,
    'conquistador-coro': businessSet.size,
    'juez-supremo': ratings.length,
    'cazador-podios': podiumCategories,
    'pionero-local': pioneer,
    'especialista-categoria': maxSetSize(categoryProducts),
    'doble-ronda': [...dayBusinesses.values()].some(
      (businessesInDay) => businessesInDay.size >= 2,
    )
      ? 1
      : 0,
    'salvavidas-lunes': mondayOrTuesday ? 1 : 0,
    'critico-exigente': lowRating ? 1 : 0,
    'amor-primera-vista': fiveStarProducts.size,
  };
}

export async function evaluateAchievements(userId) {
  const achievements = await Achievement.find({
    isActive: true,
    code: { $in: ACHIEVEMENT_CODES },
  })
    .sort({ order: 1, createdAt: 1 })
    .lean();
  if (!achievements.length) return [];

  const now = new Date();
  const unlocked = [];
  const statsByCycle = new Map();

  // Los registros antiguos pueden no tener cycleKey. Se cargan una sola vez
  // para reconocerlos y no volver a otorgar el mismo logro dentro del ciclo.
  const records = await UserAchievement.find({
    user: userId,
    achievement: { $in: achievements.map((achievement) => achievement._id) },
  }).lean();
  const recordsByAchievement = new Map();
  for (const record of records) {
    const key = String(record.achievement);
    if (!recordsByAchievement.has(key)) {
      recordsByAchievement.set(key, []);
    }
    recordsByAchievement.get(key).push(record);
  }

  for (const achievement of achievements) {
    const cycle = achievementCycle(achievement.tier, now);
    const cacheKey = cycle.start.getTime();
    if (!statsByCycle.has(cacheKey)) {
      statsByCycle.set(
        cacheKey,
        await buildAchievementStats(userId, cycle.start),
      );
    }
    const stats = statsByCycle.get(cacheKey);
    const count = stats[achievement.code] ?? 0;
    const progress = Math.min(count, achievement.requirementValue);

    const cycleRecords =
      recordsByAchievement.get(String(achievement._id)) || [];
    const currentRecord = cycleRecords.find(
      (record) => record.cycleKey === cycle.key,
    );
    const unlockedInCycle = cycleRecords.find(
      (record) =>
        record.unlockedAt &&
        isWithinAchievementCycle(record.unlockedAt, cycle),
    );

    if (unlockedInCycle) {
      if (currentRecord && !currentRecord.unlockedAt) {
        // Si ya existe el registro del ciclo pero quedó bloqueado, se
        // sincroniza con el desbloqueo legado sin volver a dar puntos.
        await UserAchievement.updateOne(
          { _id: currentRecord._id },
          {
            $set: {
              progress: Math.max(currentRecord.progress || 0, progress),
              unlockedAt: unlockedInCycle.unlockedAt,
              rewardGrantedAt:
                unlockedInCycle.rewardGrantedAt || unlockedInCycle.unlockedAt,
            },
          },
        );
      } else if (!currentRecord) {
        await UserAchievement.updateOne(
          { _id: unlockedInCycle._id },
          { $set: { cycleKey: cycle.key, cycleStart: cycle.start } },
        ).catch(() => {});
      }
      continue;
    }

    const record = await UserAchievement.findOneAndUpdate(
      { user: userId, achievement: achievement._id, cycleKey: cycle.key },
      {
        $max: { progress },
        $setOnInsert: {
          user: userId,
          achievement: achievement._id,
          cycleKey: cycle.key,
          cycleStart: cycle.start,
        },
      },
      { upsert: true, new: true },
    );

    if (!record.unlockedAt && count >= achievement.requirementValue) {
      const claimed = await UserAchievement.findOneAndUpdate(
        {
          user: userId,
          achievement: achievement._id,
          cycleKey: cycle.key,
          unlockedAt: null,
        },
        { $set: { progress, unlockedAt: now, rewardGrantedAt: now } },
        { new: true },
      );

      if (claimed) {
        if (achievement.rewardPoints > 0) {
          await creditPoints({
            userId,
            amount: achievement.rewardPoints,
            type: 'achievement',
            achievement: achievement._id,
            cycleKey: cycle.key,
            description: `Logro: ${achievement.title}`,
          });
        }
        unlocked.push({
          id: String(achievement._id),
          code: achievement.code,
          title: achievement.title,
          icon: achievement.icon,
          rewardPoints: achievement.rewardPoints,
          cycleKey: cycle.key,
          resetMonths: cycle.months,
        });
      }
    }
  }

  return unlocked;
}

export async function getPointsSummary(userId) {
  const [user, history] = await Promise.all([
    User.findById(userId).select('points').lean(),
    PointTransaction.find({ user: userId })
      .sort({ createdAt: -1 })
      .limit(100)
      .lean(),
  ]);

  return {
    points: user?.points || 0,
    history: history.map((transaction) => ({
      id: String(transaction._id),
      type: transaction.type,
      amount: transaction.amount,
      description: transaction.description,
      createdAt: transaction.createdAt,
    })),
  };
}

export async function getAchievementsForUser(userId) {
  const [achievements, userAchievements] = await Promise.all([
    Achievement.find({
      isActive: true,
      code: { $in: ACHIEVEMENT_CODES },
    })
      .sort({ order: 1, createdAt: 1 })
      .lean(),
    UserAchievement.find({ user: userId }).lean(),
  ]);
  const unlockedMap = new Map(
    userAchievements.map((item) => [
      `${String(item.achievement)}:${item.cycleKey || ''}`,
      item,
    ]),
  );

  return achievements.map((achievement) => {
    const cycle = achievementCycle(achievement.tier);
    const record = unlockedMap.get(
      `${String(achievement._id)}:${cycle.key}`,
    );
    const unlocked = Boolean(record?.unlockedAt);
    const masked = achievement.hidden && !unlocked;
    return {
      id: String(achievement._id),
      code: achievement.code,
      title: masked ? '???' : achievement.title,
      description: masked
        ? 'Logro secreto. Sigue explorando comidasTop para descubrirlo.'
        : achievement.description,
      icon: masked ? '❓' : achievement.icon,
      tier: achievement.tier,
      hidden: achievement.hidden,
      requirementType: masked ? null : achievement.requirementType,
      requirementValue: masked ? 1 : achievement.requirementValue,
      rewardPoints: achievement.rewardPoints,
      progress: masked ? 0 : record?.progress || 0,
      unlockedAt: record?.unlockedAt || null,
      cycleKey: cycle.key,
      cycleStart: cycle.start,
      resetMonths: cycle.months,
    };
  });
}

export { creditPoints };
