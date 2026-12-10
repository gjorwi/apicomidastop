import { randomInt } from 'node:crypto';
import { VisitCode } from '../models/index.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const DEFAULT_VALIDITY_HOURS = 24;
const MAX_VALIDITY_HOURS = 168;
const MAX_USES = 100;

export function normalizeVisitCode(value) {
  return String(value || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function generateVisitCode() {
  let code = '';
  for (let index = 0; index < CODE_LENGTH; index += 1) {
    code += CODE_ALPHABET[randomInt(0, CODE_ALPHABET.length)];
  }
  return code;
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export async function createVisitCode({
  businessId,
  createdBy = null,
  note = '',
  validityHours = DEFAULT_VALIDITY_HOURS,
  maxUses = 1,
}) {
  const hours = clampNumber(
    validityHours,
    DEFAULT_VALIDITY_HOURS,
    1,
    MAX_VALIDITY_HOURS,
  );
  const uses = clampNumber(maxUses, 1, 1, MAX_USES);
  const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000);
  const normalizedNote = String(note || '').trim().slice(0, 160);

  for (let attempt = 0; attempt < 12; attempt += 1) {
    try {
      return await VisitCode.create({
        business: businessId,
        code: generateVisitCode(),
        status: 'active',
        uses: 0,
        maxUses: uses,
        expiresAt,
        note: normalizedNote,
        createdBy,
      });
    } catch (error) {
      if (error?.code === 11000) continue;
      throw error;
    }
  }

  throw new Error('No se pudo generar un código único. Intenta de nuevo.');
}

export function serializeVisitCode(visitCode, now = new Date()) {
  if (!visitCode) return null;
  const status =
    visitCode.status === 'active' && visitCode.expiresAt <= now
      ? 'expired'
      : visitCode.status;
  return {
    id: String(visitCode._id),
    code: visitCode.code,
    status,
    uses: visitCode.uses || 0,
    maxUses: visitCode.maxUses || 1,
    expiresAt: visitCode.expiresAt,
    note: visitCode.note || '',
    createdAt: visitCode.createdAt,
    usedAt: visitCode.usedAt || null,
  };
}
