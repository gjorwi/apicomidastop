import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { getResetCounts, resetPlatformData } from '../utils/reset.js';

const args = new Set(process.argv.slice(2));
const dryRun = !args.has('--confirm');
const includeClients = !args.has('--keep-clients');
const deleteEvents = !args.has('--keep-events');
const keepRankings = args.has('--keep-rankings');

function printSummary(title, counts) {
  console.log(`\n${title}`);
  console.log(`- Clientes a eliminar: ${counts.clients}${includeClients ? '' : ' (se conservarán)'}`);
  console.log(`- Negocios existentes: ${counts.businesses} (no se tocan)`);
  console.log(`- Votos/calificaciones: ${counts.ratings}`);
  console.log(`- Visitas/escaneos: ${counts.visits}`);
  console.log(`- Códigos de entrega: ${counts.visitCodes}`);
  console.log(`- Eventos de vistas/compartidos: ${counts.events}${deleteEvents ? '' : ' (se conservarán)'}`);
  console.log(`- Movimientos de puntos: ${counts.pointTransactions}`);
  console.log(`- Logros de usuario: ${counts.userAchievements}`);
  console.log(`- Compras de cupones: ${counts.couponPurchases}`);
  console.log(
    `- Capturas de rankings: ${counts.rankingSnapshots} ${
      keepRankings ? '(se conservarán)' : '(se borrarán)'
    }`,
  );
}

async function run() {
  await connectDB();
  const counts = await getResetCounts();
  printSummary(
    dryRun
      ? 'Simulación del reset de actividad y clientes'
      : 'Reset de actividad y clientes',
    counts,
  );

  if (dryRun) {
    console.log(
      '\nModo simulación. No se modificó nada. Ejecuta con --confirm para borrar los datos.',
    );
    console.log(
      'Opciones: --keep-clients, --keep-events, --keep-rankings.',
    );
    await mongoose.disconnect();
    return;
  }

  const result = await resetPlatformData({
    includeClients,
    deleteEvents,
    keepRankings,
  });

  console.log('\nReset completado:');
  console.log(`- Clientes eliminados: ${result.deleted.clients}`);
  console.log(`- Votos borrados: ${result.deleted.ratings}`);
  console.log(`- Visitas borradas: ${result.deleted.visits}`);
  console.log(`- Códigos de entrega borrados: ${result.deleted.visitCodes}`);
  console.log(`- Eventos borrados: ${result.deleted.events}`);
  console.log(`- Movimientos de puntos borrados: ${result.deleted.pointTransactions}`);
  console.log(`- Logros borrados: ${result.deleted.userAchievements}`);
  console.log(`- Compras de cupones borradas: ${result.deleted.couponPurchases}`);
  console.log(`- Capturas de rankings borradas: ${result.deleted.rankingSnapshots}`);
  console.log(`- Cupones con stock restaurado: ${result.restoredCoupons}`);
  console.log(
    `- Usuarios restantes con puntos en 0: ${result.updated.remainingUsersWithZeroPoints}`,
  );
  console.log(
    `- Negocios con reconocimiento limpiado: ${result.updated.businessesWithRecognitionCleared}`,
  );

  await mongoose.disconnect();
}

run().catch(async (error) => {
  console.error('No se pudo ejecutar el reset:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exitCode = 1;
});
