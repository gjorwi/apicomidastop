import { AppConfig } from '../models/index.js';

const CONFIG_KEY = 'platform';

export const DEFAULT_SCAN_RADIUS_METERS = 15;
// El modo "próximamente" queda activo por defecto hasta que un
// administrador lo desactive desde el panel. Se puede desactivar de entrada
// con COMING_SOON=false en el entorno de la API.
export const DEFAULT_COMING_SOON_ENABLED = process.env.COMING_SOON !== 'false';

function normalizeRadius(value) {
  const radius = Number(value);
  if (!Number.isFinite(radius) || radius < 1 || radius > 500) {
    return DEFAULT_SCAN_RADIUS_METERS;
  }
  return radius;
}

function normalizeBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function serializeConfig(config) {
  return {
    scanRadiusMeters: normalizeRadius(config?.scanRadiusMeters),
    comingSoonEnabled: normalizeBoolean(
      config?.comingSoonEnabled,
      DEFAULT_COMING_SOON_ENABLED,
    ),
    updatedAt: config?.updatedAt || null,
    updatedBy: config?.updatedBy ? String(config.updatedBy) : null,
  };
}

export async function getPlatformSettings() {
  const config = await AppConfig.findOne({ key: CONFIG_KEY }).lean();
  return serializeConfig(config);
}

export async function updatePlatformSettings({
  scanRadiusMeters,
  comingSoonEnabled,
  updatedBy,
} = {}) {
  const updates = { updatedBy: updatedBy || null };

  if (scanRadiusMeters !== undefined) {
    updates.scanRadiusMeters = normalizeRadius(scanRadiusMeters);
  }
  if (typeof comingSoonEnabled === 'boolean') {
    updates.comingSoonEnabled = comingSoonEnabled;
  }

  const config = await AppConfig.findOneAndUpdate(
    { key: CONFIG_KEY },
    {
      $set: updates,
      $setOnInsert: { key: CONFIG_KEY },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  ).lean();

  return serializeConfig(config);
}
