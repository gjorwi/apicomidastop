import {
  Business,
  BusinessEvent,
  Coupon,
  CouponPurchase,
  PointTransaction,
  RankingSnapshot,
  Rating,
  User,
  UserAchievement,
  Visit,
  VisitCode,
} from '../models/index.js';

function emptyRecognition() {
  return {
    position: null,
    categoryKey: null,
    productName: null,
    period: null,
    status: null,
  };
}

export async function getResetCounts() {
  const [
    clients,
    businesses,
    ratings,
    visits,
    visitCodes,
    events,
    pointTransactions,
    userAchievements,
    couponPurchases,
    rankingSnapshots,
  ] = await Promise.all([
    User.countDocuments({ role: 'client' }),
    Business.countDocuments({}),
    Rating.countDocuments({}),
    Visit.countDocuments({}),
    VisitCode.countDocuments({}),
    BusinessEvent.countDocuments({}),
    PointTransaction.countDocuments({}),
    UserAchievement.countDocuments({}),
    CouponPurchase.countDocuments({}),
    RankingSnapshot.countDocuments({}),
  ]);

  return {
    clients,
    businesses,
    ratings,
    visits,
    visitCodes,
    events,
    pointTransactions,
    userAchievements,
    couponPurchases,
    rankingSnapshots,
  };
}

async function restoreCouponStock() {
  const grouped = await CouponPurchase.aggregate([
    { $group: { _id: '$coupon', purchases: { $sum: 1 } } },
    { $match: { _id: { $ne: null } } },
  ]);
  if (!grouped.length) return 0;

  const operations = grouped.map((item) => ({
    updateOne: {
      filter: { _id: item._id },
      update: { $inc: { stock: item.purchases } },
    },
  }));
  const result = await Coupon.bulkWrite(operations, { ordered: false });
  return result.modifiedCount || 0;
}

/**
 * Limpia la actividad de clientes, puntos, puntuaciones, logros, cupones y
 * rankings. Por defecto también elimina las cuentas de clientes y las métricas
 * de vistas/compartidos. Nunca elimina negocios, productos, menús, cupones ni
 * cuentas de administración o negocios.
 */
export async function resetPlatformData({
  includeClients = true,
  deleteEvents = true,
  keepRankings = false,
} = {}) {
  const before = await getResetCounts();
  const restoredCoupons = await restoreCouponStock();

  const [
    pointResult,
    achievementResult,
    purchaseResult,
    ratingResult,
    visitResult,
    visitCodeResult,
    eventResult,
    snapshotResult,
  ] = await Promise.all([
    PointTransaction.deleteMany({}),
    UserAchievement.deleteMany({}),
    CouponPurchase.deleteMany({}),
    Rating.deleteMany({}),
    Visit.deleteMany({}),
    VisitCode.deleteMany({}),
    deleteEvents
      ? BusinessEvent.deleteMany({})
      : Promise.resolve({ deletedCount: 0 }),
    keepRankings
      ? Promise.resolve({ deletedCount: 0 })
      : RankingSnapshot.deleteMany({}),
  ]);

  const [userResult, businessResult] = await Promise.all([
    User.updateMany({ role: { $ne: 'client' } }, { $set: { points: 0 } }),
    Business.updateMany({}, { $set: { recognition: emptyRecognition() } }),
  ]);

  const clientResult = includeClients
    ? await User.deleteMany({ role: 'client' })
    : { deletedCount: 0 };

  return {
    before,
    restoredCoupons,
    deleted: {
      clients: clientResult.deletedCount || 0,
      ratings: ratingResult.deletedCount || 0,
      visits: visitResult.deletedCount || 0,
      visitCodes: visitCodeResult.deletedCount || 0,
      events: eventResult.deletedCount || 0,
      pointTransactions: pointResult.deletedCount || 0,
      userAchievements: achievementResult.deletedCount || 0,
      couponPurchases: purchaseResult.deletedCount || 0,
      rankingSnapshots: snapshotResult.deletedCount || 0,
    },
    updated: {
      remainingUsersWithZeroPoints: userResult.modifiedCount || 0,
      businessesWithRecognitionCleared: businessResult.modifiedCount || 0,
    },
  };
}
