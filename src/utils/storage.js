import { createHash } from 'node:crypto';
import {
  DeleteObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import sharp from 'sharp';

const ACCOUNT_ID = process.env.R2_ACCOUNT_ID || '';
const ACCOUNT_ID_IS_VALID = /^[0-9a-f]{32}$/i.test(ACCOUNT_ID);
const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || '';
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || '';
const BUCKET = process.env.R2_BUCKET || 'comidastop-media';
const PUBLIC_BASE_URL = (
  process.env.R2_PUBLIC_BASE_URL || 'https://media.comidastop.app'
).replace(/\/+$/, '');
const EXPLICIT_ENDPOINT = (process.env.R2_ENDPOINT || '').replace(/\/+$/, '');
const DERIVED_ENDPOINT = ACCOUNT_ID_IS_VALID
  ? `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`
  : '';
const ENDPOINT = EXPLICIT_ENDPOINT || DERIVED_ENDPOINT;
const REGION = process.env.R2_REGION || 'auto';
const BASE_FOLDER = (process.env.R2_FOLDER || 'comidastop')
  .replace(/^\/+|\/+$/g, '');

const DATA_URL_PATTERN = /^data:image\/(jpeg|jpg|png|webp);base64,([\s\S]+)$/i;
const ALLOWED_FORMATS = new Set(['jpeg', 'png', 'webp']);
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_SIDE = 6000;

export const PRODUCT_IMAGE_VARIANTS = [
  { name: 'detalle', maxSide: 1200, quality: 78 },
  { name: 'card', maxSide: 480, quality: 72 },
];

export const BUSINESS_COVER_VARIANTS = [
  { name: 'portada-detalle', maxSide: 1200, quality: 78 },
  { name: 'portada-card', maxSide: 800, quality: 72 },
];

export const BUSINESS_LOGO_VARIANTS = [
  { name: 'logo', maxSide: 300, quality: 82 },
];

let client = null;

export function isStorageConfigured() {
  return Boolean(
    ENDPOINT &&
      ACCESS_KEY_ID &&
      SECRET_ACCESS_KEY &&
      BUCKET &&
      PUBLIC_BASE_URL,
  );
}

export function getStorageStatus() {
  const missing = [];
  if (!EXPLICIT_ENDPOINT && !ACCOUNT_ID_IS_VALID) {
    missing.push(
      ACCOUNT_ID
        ? 'R2_ACCOUNT_ID (debe ser el ID de 32 caracteres hex, no un token)'
        : 'R2_ACCOUNT_ID',
    );
  }
  if (!ACCESS_KEY_ID) missing.push('R2_ACCESS_KEY_ID');
  if (!SECRET_ACCESS_KEY) missing.push('R2_SECRET_ACCESS_KEY');
  if (!BUCKET) missing.push('R2_BUCKET');
  if (!PUBLIC_BASE_URL) missing.push('R2_PUBLIC_BASE_URL');

  return {
    configured: isStorageConfigured(),
    bucket: BUCKET,
    publicBaseUrl: PUBLIC_BASE_URL,
    missing,
    error: missing.length ? `Configuración R2 incompleta: ${missing.join(', ')}` : null,
  };
}

export async function checkStorageConnection() {
  if (!isStorageConfigured()) {
    return {
      ok: false,
      error: getStorageStatus().error || 'R2 no está configurado.',
    };
  }

  try {
    await getClient().send(new HeadBucketCommand({ Bucket: BUCKET }));
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      status: error.$metadata?.httpStatusCode || null,
      code: error.name || null,
      error: error.message || 'No se pudo conectar con R2.',
    };
  }
}

function getClient() {
  if (!client) {
    client = new S3Client({
      region: REGION,
      endpoint: ENDPOINT,
      credentials: {
        accessKeyId: ACCESS_KEY_ID,
        secretAccessKey: SECRET_ACCESS_KEY,
      },
    });
  }
  return client;
}

function parseDataUrl(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(DATA_URL_PATTERN);
  if (!match) return null;

  try {
    const buffer = Buffer.from(match[2], 'base64');
    if (!buffer.length || buffer.length > MAX_SOURCE_BYTES) return null;
    return buffer;
  } catch {
    return null;
  }
}

function sanitizeKeySegment(value) {
  return String(value || '')
    .trim()
    .replace(/[^a-zA-Z0-9/_.-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^\/+|\/+$/g, '');
}

function buildPublicUrl(key) {
  const encodedKey = key
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `${PUBLIC_BASE_URL}/${encodedKey}`;
}

async function putObject(key, buffer) {
  await getClient().send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: buffer,
      ContentType: 'image/webp',
      CacheControl: 'public, max-age=31536000, immutable',
    }),
  );
}

/**
 * Genera una o más versiones WebP y las guarda en Cloudflare R2.
 * Cada versión usa una clave con hash de contenido para que el CDN
 * nunca sirva una imagen vieja después de un reemplazo.
 */
export async function uploadImageVariants(
  dataUrl,
  { folder, baseName, variants },
) {
  if (!isStorageConfigured()) {
    throw new Error('El almacenamiento R2 no está configurado.');
  }
  if (!Array.isArray(variants) || variants.length === 0) {
    throw new Error('No se indicaron variantes de imagen.');
  }

  const source = parseDataUrl(dataUrl);
  if (!source) {
    throw new Error(
      'La imagen no es válida. Usa JPG, PNG o WebP de menos de 500 KB.',
    );
  }

  let metadata;
  try {
    metadata = await sharp(source).metadata();
  } catch {
    throw new Error('No se pudo leer la imagen. Usa otra foto.');
  }

  if (!ALLOWED_FORMATS.has(metadata.format)) {
    throw new Error('La imagen debe ser JPG, PNG o WebP.');
  }
  if (
    !metadata.width ||
    !metadata.height ||
    metadata.width > MAX_SOURCE_SIDE ||
    metadata.height > MAX_SOURCE_SIDE
  ) {
    throw new Error('La imagen es demasiado grande. Usa una foto más pequeña.');
  }

  const safeFolder = sanitizeKeySegment(
    [BASE_FOLDER, folder].filter(Boolean).join('/'),
  );
  const safeBaseName = sanitizeKeySegment(baseName);
  if (!safeBaseName) {
    throw new Error('No se pudo identificar la imagen.');
  }

  const settled = await Promise.allSettled(
    variants.map(async (variant) => {
      const { data: buffer, info } = await sharp(source)
        .rotate()
        .resize({
          width: variant.maxSide,
          height: variant.maxSide,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: variant.quality })
        .toBuffer({ resolveWithObject: true });

      const hash = createHash('sha256')
        .update(buffer)
        .digest('hex')
        .slice(0, 12);
      const key = sanitizeKeySegment(
        `${safeFolder}/${safeBaseName}/${variant.name}-${hash}.webp`,
      );

      await putObject(key, buffer);

      return {
        name: variant.name,
        key,
        url: buildPublicUrl(key),
        width: info.width,
        height: info.height,
        bytes: info.size,
      };
    }),
  );

  const failed = settled.find((item) => item.status === 'rejected');
  if (failed) {
    await destroyStorageImages(
      settled
        .filter((item) => item.status === 'fulfilled')
        .map((item) => item.value.key),
    );
    throw failed.reason;
  }

  return Object.fromEntries(
    settled
      .filter((item) => item.status === 'fulfilled')
      .map((item) => [item.value.name, item.value]),
  );
}

export async function destroyStorageImages(keys = []) {
  if (!isStorageConfigured()) return;

  const uniqueKeys = [...new Set(keys.filter(Boolean))];
  await Promise.all(
    uniqueKeys.map((key) =>
      getClient()
        .send(
          new DeleteObjectCommand({
            Bucket: BUCKET,
            Key: key,
          }),
        )
        .catch((error) => {
          console.error(
            `No se pudo eliminar la imagen ${key} de R2:`,
            error.message,
          );
        }),
    ),
  );
}
