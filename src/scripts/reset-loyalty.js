import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import {
  Business,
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

const args = new Set(process.argv.slice(2));
const dryRun = !args.has('--confirm');
const keepRankings = args.has('--keep-rankings');

function emptyRecognition() {
  return {
    position: null,
    categoryKey: null,
    productName: null,
    period: null,
    status: null,
  };
}

async function collectCounts() {
  const [
    users,
    pointTransactions,
    userAchievements,
    couponPurchases,
    ratings,
    visits,
    visitCodes,
    rankingSnapshots,
  ] = await Promise.all([
    User.countDocuments({}),
    PointTransaction.countDocuments({}),
    UserAchievement.countDocuments({}),
    CouponPurchase.countDocuments({}),
    Rating.countDocuments({}),
    Visit.countDocuments({}),
    VisitCode.countDocuments({}),
    RankingSnapshot.countDocuments({}),
  ]);

  return {
    users,
    pointTransactions,
    userAchievements,
    couponPurchases,
    ratings,
    visits,
    visitCodes,
    rankingSnapshots,
  };
}

function printSummary(title, counts) {
  console.log(`\n${title}`);
  console.log(`- Usuarios encontrados: ${counts.users}`);
  console.log(`- Movimientos de puntos: ${counts.pointTransactions}`);
  console.log(`- Logros de usuario: ${counts.userAchievements}`);
  console.log(`- Compras de cupones: ${counts.couponPurchases}`);
  console.log(`- Votos/calificaciones: ${counts.ratings}`);
  console.log(`- Visitas/escaneos: ${counts.visits}`);
  console.log(`- Códigos de entrega: ${counts.visitCodes}`);
  console.log(
    `- Capturas de rankings: ${counts.rankingSnapshots} ${
      keepRankings ? '(se conservarán)' : '(se borrarán)'
    }`,
  );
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

async function run() {
  await connectDB();
  const counts = await collectCounts();
  printSummary(
    dryRun
      ? 'Simulación del reset de fidelización'
      : 'Reset de fidelización',
    counts,
  );

  if (dryRun) {
    console.log(
      '\nModo simulación. No se modificó nada. Ejecuta con --confirm para borrar los datos.',
    );
    await mongoose.disconnect();
    return;
  }

  const restoredCoupons = await restoreCouponStock();

  const [
    pointResult,
    achievementResult,
    purchaseResult,
    ratingResult,
    visitResult,
    visitCodeResult,
    userResult,
    businessResult,
    snapshotResult,
  ] = await Promise.all([
    PointTransaction.deleteMany({}),
    UserAchievement.deleteMany({}),
    CouponPurchase.deleteMany({}),
    Rating.deleteMany({}),
    Visit.deleteMany({}),
    VisitCode.deleteMany({}),
    User.updateMany({}, { $set: { points: 0 } }),
    Business.updateMany({}, { $set: { recognition: emptyRecognition() } }),
    keepRankings
      ? Promise.resolve({ deletedCount: 0 })
      : RankingSnapshot.deleteMany({}),
  ]);

  console.log('\nReset completado:');
  console.log(`- Movimientos borrados: ${pointResult.deletedCount || 0}`);
  console.log(`- Logros borrados: ${achievementResult.deletedCount || 0}`);
  console.log(`- Compras de cupones borradas: ${purchaseResult.deletedCount || 0}`);
  console.log(`- Votos borrados: ${ratingResult.deletedCount || 0}`);
  console.log(`- Visitas borradas: ${visitResult.deletedCount || 0}`);
  console.log(`- Códigos de entrega borrados: ${visitCodeResult.deletedCount || 0}`);
  console.log(`- Cupones con stock restaurado: ${restoredCoupons}`);
  console.log(`- Usuarios con puntos en 0: ${userResult.modifiedCount || 0}`);
  console.log(`- Negocios con reconocimiento limpiado: ${businessResult.modifiedCount || 0}`);
  console.log(`- Capturas de rankings borradas: ${snapshotResult.deletedCount || 0}`);

  await mongoose.disconnect();
}

run().catch(async (error) => {
  console.error('No se pudo ejecutar el reset:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
