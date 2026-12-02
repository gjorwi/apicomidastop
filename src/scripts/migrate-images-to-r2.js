import 'dotenv/config';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { Business, Product } from '../models/index.js';
import {
  BUSINESS_COVER_VARIANTS,
  BUSINESS_LOGO_VARIANTS,
  PRODUCT_IMAGE_VARIANTS,
  isStorageConfigured,
  uploadImageVariants,
} from '../utils/storage.js';

const DATA_URL_PATTERN = /^data:image\/(jpeg|jpg|png|webp);base64,/i;
const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const limitArg = [...args].find((arg) => arg.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.split('=')[1]) : 0;

function isDataImage(value) {
  return typeof value === 'string' && DATA_URL_PATTERN.test(value);
}

async function runPool(items, concurrency, worker) {
  let index = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length || 1) },
    async () => {
      while (index < items.length) {
        const current = index;
        index += 1;
        await worker(items[current], current);
      }
    },
  );
  await Promise.all(runners);
}

async function migrateBusinesses() {
  const filter = {
    $or: [
      { coverImage: { $regex: '^data:image/' } },
      { logoImage: { $regex: '^data:image/' } },
    ],
  };
  let query = Business.find(filter).select(
    '_id coverImage logoImage coverImageUrl logoImageUrl',
  );
  if (limit > 0) query = query.limit(limit);
  const businesses = await query.lean();

  let migrated = 0;
  const failures = [];

  await runPool(businesses, 2, async (business) => {
    const updates = {};
    let touched = false;

    try {
      if (!business.coverImageUrl && isDataImage(business.coverImage)) {
        touched = true;
        if (dryRun) {
          console.log(`[dry-run] Portada de negocio ${business._id}`);
        } else {
          const variants = await uploadImageVariants(business.coverImage, {
            folder: 'negocios',
            baseName: String(business._id),
            variants: BUSINESS_COVER_VARIANTS,
          });
          updates.coverImage = '';
          updates.coverImageUrl = variants['portada-detalle']?.url || '';
          updates.coverCardUrl = variants['portada-card']?.url || '';
          updates.coverImageKey = variants['portada-detalle']?.key || '';
          updates.coverCardKey = variants['portada-card']?.key || '';
        }
      }

      if (!business.logoImageUrl && isDataImage(business.logoImage)) {
        touched = true;
        if (dryRun) {
          console.log(`[dry-run] Logo de negocio ${business._id}`);
        } else {
          const variants = await uploadImageVariants(business.logoImage, {
            folder: 'negocios',
            baseName: String(business._id),
            variants: BUSINESS_LOGO_VARIANTS,
          });
          updates.logoImage = '';
          updates.logoImageUrl = variants.logo?.url || '';
          updates.logoImageKey = variants.logo?.key || '';
        }
      }

      if (!dryRun && Object.keys(updates).length > 0) {
        await Business.updateOne({ _id: business._id }, { $set: updates });
      }
      if (touched) migrated += 1;
    } catch (error) {
      failures.push({ id: String(business._id), error: error.message });
    }
  });

  return { total: businesses.length, migrated, failures };
}

async function migrateProducts() {
  let query = Product.find({
    image: { $regex: '^data:image/' },
    $or: [
      { imageUrl: '' },
      { imageUrl: null },
      { imageUrl: { $exists: false } },
    ],
  }).select('_id image imageUrl');
  if (limit > 0) query = query.limit(limit);
  const products = await query.lean();

  let migrated = 0;
  const failures = [];

  await runPool(products, 2, async (product) => {
    try {
      if (dryRun) {
        console.log(`[dry-run] Imagen de plato ${product._id}`);
        migrated += 1;
        return;
      }

      const variants = await uploadImageVariants(product.image, {
        folder: 'platos',
        baseName: String(product._id),
        variants: PRODUCT_IMAGE_VARIANTS,
      });
      await Product.updateOne(
        { _id: product._id },
        {
          $set: {
            image: '',
            imageUrl: variants.detalle?.url || '',
            cardImageUrl: variants.card?.url || '',
            imageKey: variants.detalle?.key || '',
            cardImageKey: variants.card?.key || '',
          },
        },
      );
      migrated += 1;
    } catch (error) {
      failures.push({ id: String(product._id), error: error.message });
    }
  });

  return { total: products.length, migrated, failures };
}

async function main() {
  if (!isStorageConfigured()) {
    throw new Error(
      'Faltan R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET o R2_PUBLIC_BASE_URL en api/.env.',
    );
  }

  await connectDB();

  console.log(
    `Migrando imágenes a Cloudflare R2${dryRun ? ' (dry-run)' : ''}${
      limit ? `, límite ${limit} por colección` : ''
    }...`,
  );

  const businesses = await migrateBusinesses();
  const products = await migrateProducts();

  console.log('\nResumen:');
  console.log(
    `- Negocios: ${businesses.migrated}/${businesses.total} migrados, ${businesses.failures.length} fallos.`,
  );
  console.log(
    `- Platos: ${products.migrated}/${products.total} migrados, ${products.failures.length} fallos.`,
  );

  const failures = [...businesses.failures, ...products.failures];
  if (failures.length) {
    console.log('\nFallos:');
    for (const failure of failures) {
      console.log(`- ${failure.id}: ${failure.error}`);
    }
  }

  await mongoose.disconnect();
  if (failures.length) process.exitCode = 1;
}

main().catch(async (error) => {
  console.error('Error migrando imágenes:', error.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
