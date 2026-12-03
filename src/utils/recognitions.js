import QRCode from 'qrcode';
import sharp from 'sharp';
import { Business, Category, RankingSnapshot } from '../models/index.js';

export function clientBaseUrl() {
  const configured =
    process.env.PUBLIC_CLIENT_URL || process.env.CLIENT_ORIGIN || '';
  const first = String(configured)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean)[0];
  return (first || 'https://comidastop.app').replace(/\/+$/, '');
}

export function recognitionPath({ slug, period, categoryKey }) {
  return `/premio/${encodeURIComponent(slug)}/${encodeURIComponent(
    period,
  )}/${encodeURIComponent(categoryKey)}`;
}

export function recognitionVerifyUrl(params) {
  return `${clientBaseUrl()}${recognitionPath(params)}`;
}

function recognitionFromSnapshot(snapshot, category, slug) {
  const top = snapshot?.rankings?.[0];
  if (!top) return null;
  return {
    period: snapshot.period,
    categoryKey: snapshot.categoryKey,
    category: category?.name || snapshot.categoryKey,
    categoryImage: category?.image || '',
    productId: top.product ? String(top.product) : null,
    productName: top.productName || '',
    score: top.score ?? null,
    ratingsCount: top.ratingsCount ?? 0,
    position: 1,
    verifyPath: recognitionPath({
      slug,
      period: snapshot.period,
      categoryKey: snapshot.categoryKey,
    }),
    verifyUrl: recognitionVerifyUrl({
      slug,
      period: snapshot.period,
      categoryKey: snapshot.categoryKey,
    }),
  };
}

export async function getBusinessRecognitions(business, options = {}) {
  if (!business?._id || !business?.slug) return [];

  const snapshots = await RankingSnapshot.find({
    'rankings.0.business': business._id,
  })
    .select('period categoryKey rankings')
    .sort({ period: -1, categoryKey: 1 })
    .lean();
  if (!snapshots.length) return [];

  const categories =
    options.categories ||
    (await Category.find({ isActive: true })
      .select('key name image')
      .lean());
  const categoryMap = new Map(
    categories.map((category) => [String(category.key), category]),
  );

  return snapshots
    .map((snapshot) =>
      recognitionFromSnapshot(
        snapshot,
        categoryMap.get(String(snapshot.categoryKey)),
        business.slug,
      ),
    )
    .filter(Boolean);
}

export async function getRecognitionVerification({
  slug,
  period,
  categoryKey,
}) {
  if (!slug || !period || !categoryKey) return null;

  const [business, snapshot, category] = await Promise.all([
    Business.findOne({ slug: String(slug), status: 'approved' })
      .select('slug name emoji')
      .lean(),
    RankingSnapshot.findOne({
      period: String(period),
      categoryKey: String(categoryKey),
    }).lean(),
    Category.findOne({ key: String(categoryKey) })
      .select('key name image')
      .lean(),
  ]);

  if (!business || !snapshot) return null;
  const top = snapshot.rankings?.[0];
  if (!top || String(top.business) !== String(business._id)) return null;

  const recognition = recognitionFromSnapshot(
    snapshot,
    category,
    business.slug,
  );
  if (!recognition) return null;

  return {
    verified: true,
    business: {
      id: business.slug,
      name: business.name,
      emoji: business.emoji || '🍽️',
    },
    category: {
      key: String(categoryKey),
      name: category?.name || String(categoryKey),
      image: category?.image || '',
    },
    recognition: {
      ...recognition,
      publishedAt: snapshot.updatedAt || snapshot.createdAt || null,
    },
  };
}

function escapeXml(value) {
  return String(value ?? '').replace(/[<>&'"]/g, (character) => {
    switch (character) {
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '&':
        return '&amp;';
      case "'":
        return '&apos;';
      default:
        return '&quot;';
    }
  });
}

function wrapText(value, maxLength = 22, maxLines = 2) {
  const words = String(value || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const lines = [];
  let current = '';

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (next.length > maxLength && current) {
      lines.push(current);
      current = word;
      if (lines.length === maxLines) break;
    } else {
      current = next;
    }
  }
  if (lines.length < maxLines && current) lines.push(current);
  return lines.slice(0, maxLines);
}

function formatPeriod(period) {
  if (!period) return '';
  const [year, month] = String(period).split('-').map(Number);
  if (!year || !month) return String(period);
  const label = new Intl.DateTimeFormat('es-VE', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 1)));
  return label.charAt(0).toLocaleUpperCase('es-VE') + label.slice(1);
}

export async function buildRecognitionImage(verification) {
  const { business, recognition } = verification;
  const categoryLines = wrapText(recognition.category, 24, 2);
  const categoryText = categoryLines
    .map(
      (line, index) =>
        `<text x="540" y="${500 + index * 76}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="66" font-weight="800" fill="#231C18">${escapeXml(
          line,
        )}</text>`,
    )
    .join('');
  const businessName = String(business.name || '').slice(0, 38);
  const productName = String(recognition.productName || '').slice(0, 48);
  const periodLabel = formatPeriod(recognition.period);
  const verifyHost = recognition.verifyUrl.replace(/^https?:\/\//, '');
  const verifyHostShort =
    verifyHost.length > 54 ? `${verifyHost.slice(0, 51)}…` : verifyHost;

  const qrBuffer = await QRCode.toBuffer(recognition.verifyUrl, {
    type: 'png',
    width: 220,
    margin: 0,
    errorCorrectionLevel: 'M',
    color: { dark: '#231C18', light: '#FFFFFF' },
  });

  const svg = `
    <svg width="1080" height="1080" viewBox="0 0 1080 1080" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="premioBg" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#FBF6F1" />
          <stop offset="100%" stop-color="#F3EBE2" />
        </linearGradient>
        <linearGradient id="medal" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#F4B63F" />
          <stop offset="100%" stop-color="#E09A20" />
        </linearGradient>
      </defs>
      <rect width="1080" height="1080" fill="url(#premioBg)" />
      <circle cx="1010" cy="80" r="240" fill="#C9410F" opacity="0.10" />
      <circle cx="60" cy="1030" r="200" fill="#F4B63F" opacity="0.20" />
      <rect x="54" y="54" width="972" height="972" rx="52" fill="#FFFFFF" opacity="0.58" stroke="#C9410F" stroke-opacity="0.12" stroke-width="2" />

      <text x="540" y="132" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="26" font-weight="700" letter-spacing="8" fill="#C9410F">COMIDASTOP</text>
      <text x="540" y="168" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" letter-spacing="5" fill="#8A6A48">RECONOCIMIENTO OFICIAL</text>

      <circle cx="540" cy="292" r="84" fill="url(#medal)" />
      <circle cx="540" cy="292" r="66" fill="#FFF7E8" opacity="0.35" />
      <text x="540" y="326" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="92" font-weight="800" fill="#231C18">1</text>

      <text x="540" y="424" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="38" font-weight="800" letter-spacing="7" fill="#C9410F">PRIMER LUGAR</text>
      ${categoryText}

      <text x="540" y="${categoryLines.length > 1 ? 690 : 650}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="44" font-weight="700" fill="#231C18">${escapeXml(
        businessName,
      )}</text>
      <text x="540" y="${categoryLines.length > 1 ? 742 : 702}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="29" font-weight="600" fill="#6A5A4E">${escapeXml(
        productName,
      )}</text>
      <text x="540" y="${categoryLines.length > 1 ? 792 : 752}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="25" font-weight="600" fill="#8A6A48">${escapeXml(
        periodLabel,
      )}</text>

      <line x1="90" y1="824" x2="720" y2="824" stroke="#C9410F" stroke-opacity="0.18" stroke-width="2" />
      <text x="90" y="880" font-family="Arial, Helvetica, sans-serif" font-size="22" font-weight="700" fill="#231C18">Reconocimiento verificado por comidasTop</text>
      <text x="90" y="918" font-family="Arial, Helvetica, sans-serif" font-size="19" fill="#6A5A4E">Escanea el QR o visita:</text>
      <text x="90" y="952" font-family="Arial, Helvetica, sans-serif" font-size="19" font-weight="600" fill="#C9410F">${escapeXml(
        verifyHostShort,
      )}</text>

      <rect x="760" y="790" width="250" height="250" rx="22" fill="#FFFFFF" stroke="#C9410F" stroke-opacity="0.15" stroke-width="2" />
      <text x="90" y="1000" font-family="Arial, Helvetica, sans-serif" font-size="18" fill="#8A6A48">Ganador por competición · Ranking mensual</text>
    </svg>
  `;

  const base = await sharp(Buffer.from(svg)).png().toBuffer();
  return sharp(base)
    .composite([{ input: qrBuffer, left: 775, top: 805 }])
    .png()
    .toBuffer();
}
