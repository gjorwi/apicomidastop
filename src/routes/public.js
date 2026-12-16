import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import {
  BUSINESS_EVENT_TYPES,
  Business,
  BusinessEvent,
  BusinessRequest,
  Category,
  PointTransaction,
  Product,
  Promotion,
  Rating,
  RankingSnapshot,
  SupportMessage,
  User,
  Visit,
  VisitCode,
} from '../models/index.js';
import {
  optionalAuth,
  requireAuth,
  requireRole,
} from '../middleware/auth.js';
import { asyncHandler } from '../utils/async-handler.js';
import {
  MAX_BUSINESSES_PER_DAY,
  awardRatingPoints,
  evaluateAchievements,
  getCaracasDayBounds,
} from '../utils/loyalty.js';
import { distanceInMeters, isValidCoordinates } from '../utils/geo.js';
import { getPlatformSettings } from '../utils/settings.js';
import {
  buildBusinessCategoryPositions,
  buildCategoryRanking,
  computeBusinessMetrics,
  computeProductMetrics,
  getPeriod,
  getPreviousPeriod,
} from '../utils/scoring.js';
import { categoryKeysFromBusiness, normalizeCategoryKeys } from '../utils/categories.js';
import { isValidCedula, normalizeCedula } from '../utils/identity.js';
import { normalizePaymentMethods } from '../utils/payment-methods.js';
import {
  serializeBusiness,
  serializeCategory,
  serializeProduct,
  serializeRequest,
  serializeVisit,
} from '../utils/serializers.js';
import {
  buildRecognitionImage,
  getBusinessRecognitions,
  getRecognitionVerification,
} from '../utils/recognitions.js';
import { normalizeVisitCode } from '../utils/visit-codes.js';

const router = Router();

const TERMS_VERSION = '2026-12';
const MAX_COVER_LENGTH = 700_000;
const VISIT_MAX_VOTES = 2;
const VISIT_TTL_MS = 24 * 60 * 60 * 1000;

const eventLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: 'Demasiados eventos. Intenta de nuevo más tarde.' },
});

const codeLookupLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    message: 'Demasiados intentos con códigos. Espera un minuto e intenta de nuevo.',
  },
});

async function expireStaleVisits(businessId, deviceId) {
  await Visit.updateMany(
    {
      business: businessId,
      deviceId,
      status: 'active',
      expiresAt: { $lte: new Date() },
    },
    { $set: { status: 'expired' } },
  );
}

async function getCurrentRatingsForBusiness(businessId, userId) {
  if (!userId) return {};

  const ratings = await Rating.find({
    business: businessId,
    period: getPeriod(),
    user: userId,
  })
    .select('product score comment revisionCount')
    .lean();

  return Object.fromEntries(
    ratings.map((rating) => {
      const revisionCount = Number(rating.revisionCount) || 0;
      return [
        String(rating.product),
        {
          id: String(rating._id),
          score: rating.score,
          comment: rating.comment || '',
          revisionCount,
          canRevise: revisionCount < 1,
        },
      ];
    }),
  );
}

async function rollbackVisitVote(visitId) {
  const visit = await Visit.findOneAndUpdate(
    {
      _id: visitId,
      votesUsed: { $gt: 0 },
      closedAt: null,
    },
    { $inc: { votesUsed: -1 } },
    { new: true },
  );

  if (visit && visit.status === 'used' && visit.votesUsed < visit.maxVotes) {
    visit.status = 'active';
    await visit.save();
  }
}

async function getCatalog() {
  const [categories, businesses, products, ratings] = await Promise.all([
    Category.find({ isActive: true }).sort({ order: 1, name: 1 }).lean(),
    Business.find({ status: 'approved' }).lean(),
    Product.find({ isActive: true }).lean(),
    Rating.find({}).lean(),
  ]);

  return { categories, businesses, products, ratings };
}

function businessMetrics(business, products, ratings, categories) {
  return computeBusinessMetrics({
    business,
    products: products.filter(
      (product) => String(product.business) === String(business._id),
    ),
    ratings: ratings.filter(
      (rating) => String(rating.business) === String(business._id),
    ),
    categories,
  });
}

router.get(
  '/config',
  asyncHandler(async (_req, res) => {
    const settings = await getPlatformSettings();
    res.set('Cache-Control', 'no-store');
    res.json({
      config: {
        comingSoonEnabled: settings.comingSoonEnabled,
      },
    });
  }),
);

router.get(
  '/categories',
  asyncHandler(async (_req, res) => {
    const { categories, businesses, products, ratings } = await getCatalog();
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );
    const approvedBusinessIds = new Set(
      businesses.map((business) => String(business._id)),
    );
    const availableProducts = products.filter((product) =>
      approvedBusinessIds.has(String(product.business)),
    );

    const items = categories.map((category) => {
      const ranking = buildCategoryRanking({
        products: availableProducts,
        ratings,
        categories,
        categoryKey: category.key,
        includeUnrated: true,
      }).slice(0, 1);
      const top = ranking[0];
      const business = top
        ? businessMap.get(String(top.product.business))
        : null;
      const categoryProducts = availableProducts.filter(
        (product) => product.categoryKey === category.key,
      );
      return {
        ...serializeCategory(category),
        available: categoryProducts.length > 0,
        productCount: categoryProducts.length,
        businessCount: new Set(
          categoryProducts.map((product) => String(product.business)),
        ).size,
        top: top
          ? {
              product: serializeProduct(top.product, business, top.metrics),
              business: business
                ? serializeBusiness(business, {}, category, {
                    publicView: true,
                  })
                : null,
              score: top.metrics.score,
              ratingsCount: top.metrics.ratingsCount,
            }
          : null,
      };
    });

    res.json({ categories: items });
  }),
);

router.get(
  '/promotions',
  asyncHandler(async (_req, res) => {
    const now = new Date();
    const promotions = await Promotion.find({ isActive: true })
      .sort({ order: 1, createdAt: -1 })
      .lean();
    const activePromotions = promotions.filter(
      (promotion) =>
        (!promotion.startsAt || promotion.startsAt <= now) &&
        (!promotion.endsAt || promotion.endsAt >= now),
    );
    const productIds = activePromotions.map((promotion) => promotion.product);
    const [products, businesses] = await Promise.all([
      Product.find({ _id: { $in: productIds }, isActive: true }).lean(),
      Business.find({ status: 'approved' }).lean(),
    ]);
    const productMap = new Map(
      products.map((product) => [String(product._id), product]),
    );
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );

    const businessAds = businesses
      .filter((business) => business.featuredAd?.isActive)
      .map((business) => ({
        id: `business-${business._id}`,
        type: 'business',
        title: business.name,
        note: String(business.description || business.zone || '').trim(),
        badge: 'Publicidad',
        emoji: business.emoji || '🍽️',
        businessId: business.slug,
        businessName: business.name,
        logoImage: business.logoImageUrl || business.logoImage || '',
        coverImage: business.coverCardUrl || business.coverImage || '',
        order: Number(business.featuredAd?.position) || 1,
      }));

    const productPromotions = activePromotions
      .filter((promotion) => productMap.has(String(promotion.product)))
      .map((promotion) => {
        const product = productMap.get(String(promotion.product));
        const business = businessMap.get(String(promotion.business));
        return {
          id: String(promotion._id),
          type: 'product',
          title: promotion.title,
          note: promotion.note || '',
          badge: promotion.badge || 'Oferta',
          emoji: promotion.emoji || product.emoji || '🍽️',
          tone: promotion.tone || 'accent',
          price: promotion.price,
          originalPrice: promotion.originalPrice,
          productId: String(product._id),
          businessId: business?.slug || '',
          businessName: business?.name || '',
          order: Number(promotion.order) || 0,
        };
      });

    const shuffledAds = [...businessAds];
    for (let index = shuffledAds.length - 1; index > 0; index -= 1) {
      const randomIndex = Math.floor(Math.random() * (index + 1));
      [shuffledAds[index], shuffledAds[randomIndex]] = [
        shuffledAds[randomIndex],
        shuffledAds[index],
      ];
    }

    const items = [
      ...shuffledAds,
      ...productPromotions.sort((a, b) => a.order - b.order),
    ];

    res.json({ promotions: items });
  }),
);

router.get(
  '/businesses',
  asyncHandler(async (req, res) => {
    const { open, category, q } = req.query;
    const { categories, businesses, products, ratings } = await getCatalog();
    const categoryMap = new Map(categories.map((item) => [item.key, item]));
    const approvedBusinessIds = new Set(
      businesses.map((business) => String(business._id)),
    );
    const availableProducts = products.filter((product) =>
      approvedBusinessIds.has(String(product.business)),
    );
    const categoryPositionsByBusiness = buildBusinessCategoryPositions({
      products: availableProducts,
      ratings,
      categories,
      minRatings: 1,
    });
    const normalizedQuery = String(q || '').toLowerCase().trim();

    const items = businesses
      .filter((business) => {
        if (open === '1' && !business.isOpen) return false;
        if (category && category !== 'todos') {
          const declaredCategories = categoryKeysFromBusiness(business);
          const hasCategory =
            declaredCategories.includes(category) ||
            products.some(
              (product) =>
                String(product.business) === String(business._id) &&
                product.categoryKey === category,
            );
          if (!hasCategory) return false;
        }
        if (!normalizedQuery) return true;
        return `${business.name} ${business.municipality} ${business.parish} ${business.sector} ${business.zone} ${business.address}`
          .toLowerCase()
          .includes(normalizedQuery);
      })
      .map((business) => {
        const metrics = businessMetrics(business, products, ratings, categories);
        const categoryPositions =
          categoryPositionsByBusiness.get(String(business._id)) || [];
        const topPosition = categoryPositions[0] || null;
        const item = serializeBusiness(
          business,
          metrics,
          categoryMap.get(business.categoryKey),
          { publicView: true },
        );
        item.categoryPositions = categoryPositions;
        item.categoryPosition = topPosition?.position ?? null;
        item.categoryLabel = topPosition?.categoryLabel || item.category;
        return item;
      })
      .sort((a, b) => (b.score || 0) - (a.score || 0));

    res.json({ businesses: items });
  }),
);

router.post(
  '/businesses/:slug/events',
  eventLimiter,
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { type, productId, deviceId, channel } = req.body || {};

    if (!BUSINESS_EVENT_TYPES.includes(type)) {
      return res.status(400).json({ message: 'Tipo de evento no válido.' });
    }
    if (type === 'dish_share' && !productId) {
      return res.status(400).json({ message: 'Falta el plato compartido.' });
    }

    const business = await Business.findOne({
      slug: req.params.slug,
      status: 'approved',
    })
      .select('_id')
      .lean();
    if (!business) {
      return res.status(404).json({ message: 'Establecimiento no encontrado.' });
    }

    let product = null;
    if (type === 'dish_share') {
      if (!/^[a-f0-9]{24}$/i.test(String(productId))) {
        return res.status(400).json({ message: 'El plato no es válido.' });
      }
      product = await Product.findOne({
        _id: productId,
        business: business._id,
        isActive: true,
      })
        .select('_id')
        .lean();
      if (!product) {
        return res.status(400).json({ message: 'El plato no pertenece al negocio.' });
      }
    }

    if (req.user && req.user.role !== 'client') {
      return res.status(204).end();
    }

    const normalizedDeviceId = String(deviceId || '').trim().slice(0, 120);
    if (!req.user && !normalizedDeviceId) {
      return res.status(400).json({ message: 'Falta identificar el dispositivo.' });
    }

    await BusinessEvent.create({
      business: business._id,
      product: product?._id || null,
      type,
      user: req.user?._id || null,
      deviceId: normalizedDeviceId,
      channel: String(channel || '').trim().slice(0, 40),
    });

    return res.status(201).json({ ok: true });
  }),
);

router.get(
  '/businesses/:slug',
  asyncHandler(async (req, res) => {
    const business = await Business.findOne({
      slug: req.params.slug,
      status: 'approved',
    }).lean();
    if (!business) {
      return res.status(404).json({ message: 'Establecimiento no encontrado.' });
    }

    const [categories, products, ratings] = await Promise.all([
      Category.find({ isActive: true }).lean(),
      Product.find({ business: business._id, isActive: true }).lean(),
      Rating.find({ business: business._id }).lean(),
    ]);
    const categoryMap = new Map(categories.map((item) => [item.key, item]));
    const metrics = computeBusinessMetrics({
      business,
      products,
      ratings,
      categories,
    });
    const metricsMap = new Map(
      metrics.productMetrics.map((item) => [
        String(item.product._id),
        item.metrics,
      ]),
    );

    const catalog = await getCatalog();
    const approvedBusinessIds = new Set(
      catalog.businesses.map((item) => String(item._id)),
    );
    const availableCatalogProducts = catalog.products.filter((product) =>
      approvedBusinessIds.has(String(product.business)),
    );
    const positionsByProduct = new Map();
    for (const categoryItem of catalog.categories) {
      const ranking = buildCategoryRanking({
        products: availableCatalogProducts,
        ratings: catalog.ratings,
        categories: catalog.categories,
        categoryKey: categoryItem.key,
        minRatings: 1,
      });
      for (const entry of ranking) {
        positionsByProduct.set(String(entry.product._id), {
          position: entry.position,
          categoryLabel: categoryItem.name,
        });
      }
    }

    const categoryPositionsByBusiness = buildBusinessCategoryPositions({
      products: availableCatalogProducts,
      ratings: catalog.ratings,
      categories: catalog.categories,
      minRatings: 1,
    });
    const categoryPositions =
      categoryPositionsByBusiness.get(String(business._id)) || [];
    const topPosition = categoryPositions[0] || null;
    const primaryCategoryLabel =
      categoryMap.get(business.categoryKey)?.name || business.categoryKey;
    const recognitions = await getBusinessRecognitions(business, {
      categories,
    });

    return res.json({
      business: {
        ...serializeBusiness(
          business,
          metrics,
          categoryMap.get(business.categoryKey),
          { withCover: true, withLogo: true, publicView: true },
        ),
        categoryPositions,
        categoryPosition: topPosition?.position ?? null,
        categoryLabel: topPosition?.categoryLabel || primaryCategoryLabel,
        recognitions,
      },
      products: products.map((product) =>
        serializeProduct(
          product,
          business,
          metricsMap.get(String(product._id)),
          positionsByProduct.get(String(product._id)) || null,
        ),
      ),
    });
  }),
);

router.post(
  '/businesses/:slug/scan',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const deviceId = String(req.body?.deviceId || '').trim();
    const location = req.body?.location;
    const code = normalizeVisitCode(req.body?.code || req.body?.codigo);

    if (!deviceId) {
      return res.status(400).json({
        message: 'No pudimos identificar este dispositivo. Recarga la página e intenta de nuevo.',
      });
    }

    const [business, settings] = await Promise.all([
      Business.findOne({
        slug: req.params.slug,
        status: 'approved',
      }).lean(),
      getPlatformSettings(),
    ]);
    if (!business) {
      return res.status(404).json({ message: 'Establecimiento no encontrado.' });
    }

    const supportsGps = business.hasPhysicalLocation !== false;
    const supportsDeliveryCode =
      business.hasDelivery === true || business.validationMode === 'delivery_code';
    const useDeliveryCode =
      supportsDeliveryCode && (Boolean(code) || !supportsGps);
    const validationMode = useDeliveryCode ? 'delivery_code' : 'gps';
    const now = new Date();
    const scanRadiusMeters = settings.scanRadiusMeters;
    let distance = null;
    let visitCode = null;

    if (validationMode === 'delivery_code') {
      if (req.user?.role !== 'client') {
        return res.status(401).json({
          message: 'Inicia sesión para validar el código de entrega.',
        });
      }
      if (!code) {
        return res.status(400).json({
          message: 'Ingresa el código de entrega que te envió el negocio.',
        });
      }

      visitCode = await VisitCode.findOne({
        business: business._id,
        code,
      });
      if (!visitCode) {
        return res.status(409).json({
          message:
            'El código de entrega no es válido. Verifícalo e intenta de nuevo.',
        });
      }
      if (visitCode.status !== 'active') {
        return res.status(409).json({
          message:
            'Este código ya fue usado, venció o fue revocado. Pide uno nuevo al negocio.',
        });
      }
      if (visitCode.expiresAt <= now) {
        await VisitCode.updateOne(
          { _id: visitCode._id },
          { $set: { status: 'expired' } },
        );
        return res.status(409).json({
          message: 'Este código de entrega venció. Pide uno nuevo al negocio.',
        });
      }
      if ((visitCode.uses || 0) >= visitCode.maxUses) {
        await VisitCode.updateOne(
          { _id: visitCode._id },
          { $set: { status: 'used' } },
        );
        return res.status(409).json({
          message: 'Este código de entrega ya alcanzó su límite de usos.',
        });
      }
    } else {
      if (!isValidCoordinates(location)) {
        return res.status(400).json({
          message:
            'Activa la ubicación del dispositivo para validar que estás en el local.',
        });
      }
      if (!isValidCoordinates(business.location)) {
        return res.status(409).json({
          message:
            'Este establecimiento todavía no tiene una ubicación validada para habilitar las votaciones.',
        });
      }

      distance = distanceInMeters(location, business.location);
      if (distance === null || distance > scanRadiusMeters) {
        return res.status(403).json({
          message: `No pudimos confirmar tu visita: debes estar a menos de ${scanRadiusMeters} m del local.`,
          distanceMeters: distance === null ? null : Math.round(distance),
          radiusMeters: scanRadiusMeters,
        });
      }
    }

    await expireStaleVisits(business._id, deviceId);

    const activeFilter = {
      business: business._id,
      status: 'active',
      expiresAt: { $gt: now },
    };
    if (req.user) {
      activeFilter.$or = [{ user: req.user._id }, { deviceId }];
    } else {
      activeFilter.deviceId = deviceId;
    }

    const existingVisit = await Visit.findOne(activeFilter).sort({
      createdAt: -1,
    });
    if (existingVisit) {
      const votesRemaining = Math.max(
        0,
        (existingVisit.maxVotes ?? VISIT_MAX_VOTES) -
          (existingVisit.votesUsed ?? 0),
      );
      const nextValidationMessage =
        validationMode === 'delivery_code'
          ? 'Podrás validar un nuevo código de entrega cuando venza la visita de 24 horas.'
          : 'Podrás volver a escanear cuando venza la visita de 24 horas.';
      return res.status(409).json({
        code: 'ACTIVE_VISIT',
        message: existingVisit.closedAt
          ? `Finalizaste la votación de este local. ${nextValidationMessage}`
          : votesRemaining > 0
            ? `Ya tienes una visita activa en este local y te quedan ${votesRemaining} votos. Usa el botón de votación pendiente para puntuar.`
            : `Ya usaste los votos de tu visita a este local. ${nextValidationMessage}`,
        visit: serializeVisit(existingVisit),
        votesRemaining: existingVisit.closedAt ? 0 : votesRemaining,
      });
    }

    if (validationMode === 'delivery_code') {
      const consumed = await VisitCode.findOneAndUpdate(
        {
          _id: visitCode._id,
          business: business._id,
          status: 'active',
          uses: { $lt: visitCode.maxUses },
          expiresAt: { $gt: now },
        },
        {
          $inc: { uses: 1 },
          $set: { usedBy: req.user._id, usedAt: now },
        },
        { new: true },
      );
      if (!consumed) {
        return res.status(409).json({
          message:
            'Este código de entrega ya fue usado o venció. Pide uno nuevo al negocio.',
        });
      }
      visitCode = consumed;
      if ((consumed.uses || 0) >= consumed.maxUses) {
        await VisitCode.updateOne(
          { _id: consumed._id },
          { $set: { status: 'used' } },
        );
      }
    }

    let visit;
    try {
      visit = await Visit.create({
        business: business._id,
        user: req.user?._id || null,
        deviceId,
        lat: validationMode === 'gps' ? location.lat : null,
        lng: validationMode === 'gps' ? location.lng : null,
        distanceMeters:
          validationMode === 'gps' && distance !== null
            ? Math.round(distance)
            : null,
        validationMethod: validationMode,
        visitCode: visitCode?._id || null,
        status: 'active',
        votesUsed: 0,
        maxVotes: VISIT_MAX_VOTES,
        expiresAt: new Date(now.getTime() + VISIT_TTL_MS),
      });
    } catch (error) {
      if (validationMode === 'delivery_code' && visitCode) {
        await VisitCode.updateOne(
          { _id: visitCode._id },
          {
            $inc: { uses: -1 },
            $set: { status: 'active', usedBy: null, usedAt: null },
          },
        );
      }
      if (error?.code !== 11000) throw error;
      return res.status(409).json({
        code: 'ACTIVE_VISIT',
        message:
          'Ya tienes una visita activa en este local. Usa el botón de votación pendiente o espera a que venza.',
      });
    }

    return res.status(201).json({
      verified: true,
      validationMethod: validationMode,
      distanceMeters:
        validationMode === 'gps' && distance !== null
          ? Math.round(distance)
          : null,
      radiusMeters: validationMode === 'gps' ? scanRadiusMeters : null,
      visit: serializeVisit(visit),
      ratings: await getCurrentRatingsForBusiness(
        business._id,
        req.user?.role === 'client' ? req.user._id : null,
      ),
    });
  }),
);

router.get(
  '/businesses/:slug/scan',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const deviceId = String(req.query.deviceId || '').trim();
    if (!deviceId) {
      return res.status(400).json({
        message: 'No pudimos identificar este dispositivo. Recarga la página e intenta de nuevo.',
      });
    }

    const [business, settings] = await Promise.all([
      Business.findOne({
        slug: req.params.slug,
        status: 'approved',
      }).lean(),
      getPlatformSettings(),
    ]);
    if (!business) {
      return res.status(404).json({ message: 'Establecimiento no encontrado.' });
    }

    await expireStaleVisits(business._id, deviceId);

    const filter = {
      business: business._id,
      status: 'active',
      expiresAt: { $gt: new Date() },
    };
    if (req.user) {
      filter.$or = [{ user: req.user._id }, { deviceId }];
    } else {
      filter.deviceId = deviceId;
    }

    const [visit, ratings] = await Promise.all([
      Visit.findOne(filter).sort({ createdAt: -1 }),
      getCurrentRatingsForBusiness(
        business._id,
        req.user?.role === 'client' ? req.user._id : null,
      ),
    ]);

    return res.json({
      visit: visit ? serializeVisit(visit) : null,
      radiusMeters: settings.scanRadiusMeters,
      ratings,
    });
  }),
);

router.get(
  '/products',
  asyncHandler(async (req, res) => {
    const { category, q, open } = req.query;
    const { categories, businesses, products, ratings } = await getCatalog();
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );
    const categoryMap = new Map(categories.map((item) => [item.key, item]));
    const normalizedQuery = String(q || '').toLowerCase().trim();

    const ratingsByProduct = new Map();
    for (const rating of ratings) {
      const key = String(rating.product);
      if (!ratingsByProduct.has(key)) ratingsByProduct.set(key, []);
      ratingsByProduct.get(key).push(rating);
    }

    const positionsByProduct = new Map();
    for (const categoryItem of categories) {
      const ranking = buildCategoryRanking({
        products,
        ratings,
        categories,
        categoryKey: categoryItem.key,
        minRatings: 1,
      });
      for (const entry of ranking) {
        positionsByProduct.set(String(entry.product._id), {
          position: entry.position,
          categoryLabel: categoryItem.name,
        });
      }
    }

    const items = products
      .filter((product) => {
        const business = businessMap.get(String(product.business));
        if (!business) return false;
        if (category && category !== 'todos' && product.categoryKey !== category) {
          return false;
        }
        if (open === '1' && !business.isOpen) return false;
        if (!normalizedQuery) return true;
        return `${product.name} ${product.description} ${business.name} ${business.zone}`
          .toLowerCase()
          .includes(normalizedQuery);
      })
      .map((product) => {
        const business = businessMap.get(String(product.business));
        const metrics = computeProductMetrics(
          product,
          ratingsByProduct.get(String(product._id)) || [],
          categoryMap.get(product.categoryKey)?.average ?? 4.2,
        );
        return serializeProduct(
          product,
          business,
          metrics,
          positionsByProduct.get(String(product._id)) || null,
        );
      })
      .sort(
        (a, b) =>
          (b.score || 0) - (a.score || 0) ||
          (b.ratingsCount || 0) - (a.ratingsCount || 0),
      );

    res.json({ products: items });
  }),
);

router.get(
  '/products/:id',
  asyncHandler(async (req, res) => {
    const product = await Product.findById(req.params.id).lean();
    if (!product) {
      return res.status(404).json({ message: 'Plato no encontrado.' });
    }
    const [business, category, ratings] = await Promise.all([
      Business.findById(product.business).lean(),
      Category.findOne({ key: product.categoryKey }).lean(),
      Rating.find({ product: product._id }).lean(),
    ]);
    if (!business || business.status !== 'approved') {
      return res.status(404).json({ message: 'Plato no disponible.' });
    }
    const metrics = computeProductMetrics(
      product,
      ratings,
      category?.average ?? 4.2,
    );
    return res.json({
      product: serializeProduct(product, business, metrics),
      business: serializeBusiness(business, {}, category, {
        withCover: true,
        withLogo: true,
        publicView: true,
      }),
      category: category ? serializeCategory(category) : null,
    });
  }),
);

router.get(
  '/rankings/:categoryKey',
  asyncHandler(async (req, res) => {
    const { categories, businesses, products, ratings } = await getCatalog();
    const category = categories.find((item) => item.key === req.params.categoryKey);
    if (!category) {
      return res.status(404).json({ message: 'Categoría no encontrada.' });
    }
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );
    const approvedBusinessIds = new Set(
      businesses.map((business) => String(business._id)),
    );
    const availableProducts = products.filter((product) =>
      approvedBusinessIds.has(String(product.business)),
    );

    const previousPeriod = getPreviousPeriod();
    const previousSnapshot = await RankingSnapshot.findOne({
      categoryKey: category.key,
      period: previousPeriod,
    }).lean();

    let previousRanking = [];
    if (previousSnapshot?.rankings?.length) {
      const productIds = previousSnapshot.rankings
        .map((item) => item.product)
        .filter(Boolean);
      const snapshotBusinessIds = previousSnapshot.rankings
        .map((item) => item.business)
        .filter(Boolean);
      const [snapshotProducts, snapshotBusinesses] = await Promise.all([
        Product.find({ _id: { $in: productIds } }).lean(),
        Business.find({ _id: { $in: snapshotBusinessIds } }).lean(),
      ]);
      const snapshotProductMap = new Map(
        snapshotProducts.map((product) => [String(product._id), product]),
      );
      const snapshotBusinessMap = new Map(
        snapshotBusinesses.map((business) => [
          String(business._id),
          business,
        ]),
      );

      previousRanking = previousSnapshot.rankings.map((item) => {
        const business = item.business
          ? snapshotBusinessMap.get(String(item.business))
          : null;
        const storedProduct = item.product
          ? snapshotProductMap.get(String(item.product))
          : null;
        const product = storedProduct
          ? { ...storedProduct, name: item.productName || storedProduct.name }
          : {
              _id: item.product,
              business: item.business,
              categoryKey: category.key,
              name: item.productName || 'Plato',
              description: '',
              emoji: '🍽️',
              prices: {},
              price: null,
              isActive: false,
              isAvailable: false,
            };

        const serializedProduct = serializeProduct(
          product,
          business,
          {
            score: item.score ?? null,
            averageScore: item.score ?? null,
            ratingsCount: item.ratingsCount ?? 0,
            totalRatings: item.ratingsCount ?? 0,
          },
        );
        serializedProduct.businessName =
          item.businessName || business?.name || 'Establecimiento';

        return {
          position: item.position,
          product: serializedProduct,
          business: business
            ? serializeBusiness(business, {}, category, {
                publicView: true,
              })
            : null,
        };
      });
    }

    const currentRanking = buildCategoryRanking({
      products: availableProducts,
      ratings,
      categories,
      categoryKey: category.key,
      includeUnrated: true,
    }).slice(0, 3);
    const podiums = {
      previous: {
        available: previousRanking.length > 0,
        source: 'published',
        period: previousSnapshot?.rankings?.length
          ? previousSnapshot.period
          : previousPeriod,
        ranking: previousRanking,
      },
      current: {
        available: true,
        source: 'live',
        period: getPeriod(),
        ranking: currentRanking.map((item) => {
          const business = businessMap.get(String(item.product.business));
          return {
            position: item.position,
            product: serializeProduct(item.product, business, item.metrics),
            business: business
              ? serializeBusiness(business, {}, category, {
                  publicView: true,
                })
              : null,
          };
        }),
      },
    };
    const defaultPodium = podiums.previous.available
      ? podiums.previous
      : podiums.current;

    return res.json({
      category: serializeCategory(category),
      ranking: defaultPodium.ranking,
      podiumSource: defaultPodium.source,
      podiumPeriod: defaultPodium.period,
      podiums,
    });
  }),
);

router.get(
  '/ratings/:productId',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const { deviceId, period } = req.query;
    const identity =
      req.user?.role === 'client'
        ? { user: req.user._id }
        : deviceId
          ? { deviceId }
          : null;
    if (!identity) return res.json({ rating: null });

    const rating = await Rating.findOne({
      product: req.params.productId,
      period: period || getPeriod(),
      ...identity,
    }).lean();
    res.json({
      rating: rating
        ? {
            id: String(rating._id),
            productId: String(rating.product),
            score: rating.score,
            period: rating.period,
            revisionCount: Number(rating.revisionCount) || 0,
            canRevise: (Number(rating.revisionCount) || 0) < 1,
            updatedAt: rating.updatedAt,
          }
        : null,
    });
  }),
);

router.post(
  '/ratings',
  requireAuth,
  requireRole('client'),
  asyncHandler(async (req, res) => {
    const { productId, deviceId, score, visitId } = req.body || {};
    const numericScore = Number(score);
    const normalizedDeviceId = String(deviceId || '').trim();
    const normalizedVisitId = String(visitId || '').trim();
    const comment = String(req.body?.comment || '').trim().slice(0, 500);

    if (!productId || !normalizedDeviceId) {
      return res
        .status(400)
        .json({ message: 'Faltan el plato o el identificador del dispositivo.' });
    }
    if (
      normalizedVisitId &&
      !/^[a-f0-9]{24}$/i.test(normalizedVisitId)
    ) {
      return res.status(400).json({ message: 'El escaneo indicado no es válido.' });
    }
    if (!Number.isInteger(numericScore) || numericScore < 1 || numericScore > 5) {
      return res
        .status(400)
        .json({ message: 'La puntuación debe ser un entero entre 1 y 5.' });
    }
    if (numericScore <= 2 && !comment) {
      return res.status(400).json({
        message:
          'Para puntuar con 1 o 2 estrellas debes escribir un comentario explicando qué se debe corregir.',
      });
    }

    const product = await Product.findById(productId).lean();
    if (!product || product.isActive === false) {
      return res.status(404).json({ message: 'Plato no encontrado.' });
    }
    const business = await Business.findById(product.business).lean();
    if (!business || business.status !== 'approved') {
      return res.status(404).json({ message: 'Establecimiento no disponible.' });
    }

    const now = new Date();
    const period = getPeriod(now);
    const [userRating, deviceRating, previousUserRating] = await Promise.all([
      Rating.findOne({
        product: product._id,
        period,
        user: req.user._id,
      }).lean(),
      Rating.findOne({
        product: product._id,
        period,
        deviceId: normalizedDeviceId,
      }).lean(),
      Rating.findOne({
        product: product._id,
        period: { $lt: period },
        user: req.user._id,
      })
        .select('_id period')
        .sort({ period: -1 })
        .lean(),
    ]);

    if (
      deviceRating &&
      String(deviceRating.user || '') !== String(req.user._id)
    ) {
      return res.status(409).json({
        message:
          'Este dispositivo ya puntuó este plato este mes con otra cuenta.',
      });
    }

    if (
      userRating &&
      deviceRating &&
      String(userRating._id) !== String(deviceRating._id)
    ) {
      return res.status(409).json({
        message:
          'La cuenta y el dispositivo tienen puntuaciones distintas para este plato este mes.',
      });
    }

    const existingRating = userRating || deviceRating;
    const existingRevisionCount = Number(existingRating?.revisionCount) || 0;
    if (existingRating && existingRevisionCount >= 1) {
      return res.status(409).json({
        message:
          'Ya cambiaste tu puntuación de este plato este mes. Podrás volver a valorarlo el próximo mes.',
        rating: {
          score: existingRating.score,
          revisionCount: existingRevisionCount,
          canRevise: false,
        },
      });
    }
    if (existingRating && existingRating.score === numericScore) {
      return res.status(409).json({
        message: 'Elige una puntuación distinta para cambiar tu voto.',
      });
    }

    const { start: dayStart, end: dayEnd } = getCaracasDayBounds();
    const businessesToday = await Rating.distinct('business', {
      user: req.user._id,
      $or: [
        { createdAt: { $gte: dayStart, $lt: dayEnd } },
        { updatedAt: { $gte: dayStart, $lt: dayEnd } },
      ],
    });
    const alreadyRatedThisBusiness = businessesToday.some(
      (businessId) => String(businessId) === String(business._id),
    );
    if (
      !alreadyRatedThisBusiness &&
      businessesToday.length >= MAX_BUSINESSES_PER_DAY
    ) {
      return res.status(409).json({
        message: `Solo puedes puntuar ${MAX_BUSINESSES_PER_DAY} negocios distintos por día. Vuelve mañana para puntuar otro local.`,
      });
    }

    const firstBusinessRating = !(await PointTransaction.exists({
      user: req.user._id,
      business: business._id,
      type: 'rating_first_business',
    }));

    await expireStaleVisits(business._id, normalizedDeviceId);

    const visitFilter = {
      business: business._id,
      status: 'active',
      closedAt: null,
      expiresAt: { $gt: now },
      $or: [{ user: req.user._id }, { deviceId: normalizedDeviceId }],
    };
    if (normalizedVisitId) visitFilter._id = normalizedVisitId;

    const activeVisit = await Visit.findOne(visitFilter).lean();
    if (!activeVisit) {
      return res.status(403).json({
        message:
          'Escanea el QR del local y permite tu ubicación para validar la visita antes de puntuar.',
      });
    }
    if ((activeVisit.votesUsed ?? 0) >= (activeVisit.maxVotes ?? VISIT_MAX_VOTES)) {
      return res.status(409).json({
        message:
          'Ya usaste los 2 votos de este escaneo. Escanea el QR nuevamente para seguir puntuando otros platos.',
      });
    }

    const visit = await Visit.findOneAndUpdate(
      {
        _id: activeVisit._id,
        status: 'active',
        expiresAt: { $gt: now },
        votesUsed: { $lt: activeVisit.maxVotes ?? VISIT_MAX_VOTES },
      },
      { $inc: { votesUsed: 1 } },
      { new: true },
    );

    if (!visit) {
      return res.status(409).json({
        message:
          'Ya usaste los 2 votos de este escaneo. Escanea el QR nuevamente para seguir puntuando otros platos.',
      });
    }

    let rating;
    const revised = Boolean(existingRating);
    try {
      if (existingRating) {
        rating = await Rating.findOneAndUpdate(
          {
            _id: existingRating._id,
            period,
            user: req.user._id,
            $or: [
              { revisionCount: { $lt: 1 } },
              { revisionCount: { $exists: false } },
            ],
          },
          {
            $set: {
              score: numericScore,
              comment,
              visit: activeVisit._id,
              scanAt: activeVisit.createdAt || now,
            },
            $inc: { revisionCount: 1 },
          },
          { new: true },
        );

        if (!rating) {
          await rollbackVisitVote(visit._id);
          return res.status(409).json({
            message:
              'Ya cambiaste tu puntuación de este plato este mes. Podrás volver a valorarlo el próximo mes.',
          });
        }
      } else {
        rating = await Rating.create({
          product: product._id,
          business: business._id,
          visit: activeVisit._id,
          deviceId: normalizedDeviceId,
          period,
          scanAt: activeVisit.createdAt || now,
          score: numericScore,
          comment,
          user: req.user._id,
        });
      }
    } catch (error) {
      await rollbackVisitVote(visit._id);
      if (error?.code === 11000) {
        return res.status(409).json({
          message:
            'Ya registraste una puntuación de este plato este mes. Puedes cambiarla una vez durante el mes.',
        });
      }
      throw error;
    }

    // Basarse en el contador actualizado atómicamente evita que dos votos
    // simultáneos de una misma visita acrediten puntos los dos.
    const isFirstVoteOfVisit = visit.votesUsed === 1;

    if (visit.votesUsed >= visit.maxVotes) {
      visit.status = 'used';
      await visit.save();
    }

    let pointsEarned = 0;
    let pointsBalance = 0;
    let achievementsUnlocked = [];
    try {
      if (isFirstVoteOfVisit) {
        const pointsResult = await awardRatingPoints({
          userId: req.user._id,
          businessId: business._id,
          ratingId: rating._id,
          firstBusinessRating,
        });
        pointsEarned = pointsResult.user ? pointsResult.pointsEarned : 0;
      }
      achievementsUnlocked = await evaluateAchievements(req.user._id);
      const updatedUser = await User.findById(req.user._id)
        .select('points')
        .lean();
      pointsBalance = updatedUser?.points || 0;
    } catch (loyaltyError) {
      console.error('No se pudieron registrar los puntos:', loyaltyError.message);
    }

    const [category, ratings] = await Promise.all([
      Category.findOne({ key: product.categoryKey }).lean(),
      Rating.find({ product: product._id }).lean(),
    ]);
    const metrics = computeProductMetrics(
      product,
      ratings,
      category?.average ?? 4.2,
    );

    return res.status(201).json({
      rating: {
        id: String(rating._id),
        productId: String(product._id),
        score: rating.score,
        comment: rating.comment || '',
        period: rating.period,
        revisionCount: Number(rating.revisionCount) || 0,
        canRevise: (Number(rating.revisionCount) || 0) < 1,
        revised,
        replacesPrevious: Boolean(previousUserRating),
      },
      visit: serializeVisit(visit),
      product: serializeProduct(product, business, metrics),
      pointsEarned,
      pointsBalance,
      achievementsUnlocked,
    });
  }),
);

router.patch(
  '/ratings/:productId/comment',
  requireAuth,
  requireRole('client'),
  asyncHandler(async (req, res) => {
    const productId = String(req.params.productId || '');
    if (!/^[a-f\d]{24}$/i.test(productId)) {
      return res.status(400).json({ message: 'Plato no válido.' });
    }

    const comment = String(req.body?.comment || '').trim().slice(0, 500);
    const rating = await Rating.findOneAndUpdate(
      {
        product: productId,
        user: req.user._id,
        period: getPeriod(),
      },
      { $set: { comment } },
      { new: true },
    );
    if (!rating) {
      return res.status(404).json({
        message:
          'No encontramos tu puntuación de este plato este mes. Vota primero para dejar tu sugerencia.',
      });
    }

    const revisionCount = Number(rating.revisionCount) || 0;
    return res.json({
      rating: {
        id: String(rating._id),
        productId: String(rating.product),
        score: rating.score,
        comment: rating.comment || '',
        revisionCount,
        canRevise: revisionCount < 1,
      },
    });
  }),
);

router.post(
  '/business-requests',
  asyncHandler(async (req, res) => {
    const {
      businessName,
      ownerName,
      cedula,
      email,
      phone,
      whatsapp,
      categoryKey,
      categoryKeys,
      categoryOther,
      municipality,
      parish,
      sector,
      address,
      location,
      hasPhysicalLocation,
      hasDelivery,
      paymentMethods,
      coverImage,
      termsAccepted,
      description,
      hours,
    } = req.body || {};

    const requestedCategoryKeys = normalizeCategoryKeys(
      Array.isArray(categoryKeys) && categoryKeys.length
        ? categoryKeys
        : categoryKey
          ? [categoryKey]
          : [],
    );
    const resolvedCategoryKey =
      categoryKey &&
      categoryKey !== 'otro' &&
      requestedCategoryKeys.includes(categoryKey)
        ? categoryKey
        : requestedCategoryKeys.find((key) => key !== 'otro') || 'otro';
    const otherCategory = requestedCategoryKeys.includes('otro');
    const lat = location?.lat;
    const lng = location?.lng;

    if (
      !businessName ||
      !ownerName ||
      !email ||
      !phone ||
      !whatsapp ||
      !requestedCategoryKeys.length ||
      !municipality ||
      !parish ||
      !address ||
      typeof hasPhysicalLocation !== 'boolean' ||
      (hasPhysicalLocation && typeof hasDelivery !== 'boolean') ||
      !coverImage
    ) {
      return res.status(400).json({
        message: 'Completa los datos obligatorios de la solicitud.',
      });
    }
    if (otherCategory && String(categoryOther || '').trim().length < 2) {
      return res.status(400).json({
        message: 'Escribe el tipo de negocio en la opción "Otro".',
      });
    }
    if (!isValidCedula(cedula)) {
      return res.status(400).json({
        message: 'Escribe una cédula válida del responsable.',
      });
    }
    const realCategoryKeys = requestedCategoryKeys.filter(
      (key) => key !== 'otro',
    );
    if (realCategoryKeys.length) {
      const validCategories = await Category.countDocuments({
        key: { $in: realCategoryKeys },
        isActive: true,
      });
      if (validCategories !== realCategoryKeys.length) {
        return res.status(400).json({ message: 'Categoría no válida.' });
      }
    }
    if (
      typeof lat !== 'number' ||
      typeof lng !== 'number' ||
      !Number.isFinite(lat) ||
      !Number.isFinite(lng) ||
      lat < -90 ||
      lat > 90 ||
      lng < -180 ||
      lng > 180
    ) {
      return res.status(400).json({
        message: 'Indica la ubicación del negocio en el mapa o con tu ubicación actual.',
      });
    }
    if (
      !/^data:image\/(jpeg|png|webp);base64,/.test(String(coverImage)) ||
      String(coverImage).length > MAX_COVER_LENGTH
    ) {
      return res.status(400).json({
        message: 'La foto de portada debe ser JPG, PNG o WebP y pesar menos de 500 KB.',
      });
    }
    if (termsAccepted !== true) {
      return res.status(400).json({
        message: 'Debes aceptar los términos y la política de privacidad.',
      });
    }

    const existing = await BusinessRequest.findOne({
      email: String(email).toLowerCase(),
      status: 'pending',
    });
    if (existing) {
      return res.status(409).json({
        message: 'Ya existe una solicitud pendiente con ese correo.',
      });
    }

    const normalizedSector = String(sector || '').trim();
    const request = await BusinessRequest.create({
      businessName: String(businessName).trim(),
      ownerName: String(ownerName).trim(),
      cedula: normalizeCedula(cedula),
      email: String(email).toLowerCase().trim(),
      phone: String(phone).trim(),
      whatsapp: String(whatsapp).trim(),
      categoryKey: resolvedCategoryKey,
      categoryKeys: requestedCategoryKeys,
      categoryOther: otherCategory ? String(categoryOther).trim() : '',
      municipality: String(municipality).trim(),
      parish: String(parish).trim(),
      sector: normalizedSector,
      zone: normalizedSector || String(parish).trim() || String(municipality).trim(),
      address: String(address).trim(),
      location: { lat, lng },
      hasPhysicalLocation,
      hasDelivery: hasPhysicalLocation ? hasDelivery : true,
      paymentMethods: normalizePaymentMethods(paymentMethods),
      coverImage,
      description: String(description || '').trim(),
      hours: String(hours || '').trim(),
      terms: { acceptedAt: new Date(), version: TERMS_VERSION },
    });

    return res.status(201).json({ request: serializeRequest(request) });
  }),
);

router.post(
  '/support-messages',
  optionalAuth,
  asyncHandler(async (req, res) => {
    const subject = String(req.body?.subject || '').trim().slice(0, 160);
    const message = String(req.body?.message || '').trim().slice(0, 4000);
    if (!subject || !message) {
      return res.status(400).json({
        message: 'El asunto y el mensaje son obligatorios.',
      });
    }

    const user = req.user || null;
    const fallbackName = String(req.body?.name || '').trim().slice(0, 120);
    const fallbackEmail = String(req.body?.email || '')
      .toLowerCase()
      .trim()
      .slice(0, 160);
    const name = String(user?.name || fallbackName || '').trim();
    const email = String(user?.email || fallbackEmail || '').trim().toLowerCase();
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({
        message: 'Completa tu nombre y un correo válido.',
      });
    }

    const source =
      user?.role === 'business'
        ? 'business'
        : user?.role === 'client'
          ? 'client'
          : 'visitor';
    const supportMessage = await SupportMessage.create({
      source,
      user: user?._id || null,
      business: source === 'business' ? user?.business || null : null,
      name,
      email,
      subject,
      message,
    });

    return res.status(201).json({
      message:
        'Mensaje enviado. El equipo de soporte lo revisará y te responderá por correo.',
      supportMessage: {
        id: String(supportMessage._id),
        subject: supportMessage.subject,
        status: supportMessage.status,
        createdAt: supportMessage.createdAt,
      },
    });
  }),
);

router.get(
  '/recognitions/:slug/:period/:categoryKey/image',
  asyncHandler(async (req, res) => {
    const verification = await getRecognitionVerification(req.params);
    if (!verification) {
      return res
        .status(404)
        .json({ message: 'Reconocimiento no encontrado o no verificado.' });
    }

    const image = await buildRecognitionImage(verification);
    res.set('Content-Type', 'image/png');
    res.set('Cache-Control', 'public, max-age=3600');
    res.set(
      'Content-Disposition',
      `inline; filename="premio-${verification.business.id}-${verification.recognition.period}-${verification.recognition.categoryKey}.png"`,
    );
    return res.send(image);
  }),
);

router.get(
  '/recognitions/:slug/:period/:categoryKey',
  asyncHandler(async (req, res) => {
    const verification = await getRecognitionVerification(req.params);
    if (!verification) {
      return res.status(404).json({
        verified: false,
        message: 'Reconocimiento no encontrado o no verificado.',
      });
    }
    return res.json(verification);
  }),
);

router.get(
  '/visit-codes/:code',
  codeLookupLimiter,
  asyncHandler(async (req, res) => {
    const code = normalizeVisitCode(req.params.code);
    if (!code) {
      return res.status(400).json({ message: 'Código no válido.' });
    }

    const visitCode = await VisitCode.findOne({ code }).lean();
    if (!visitCode) {
      return res.status(404).json({
        message: 'No encontramos ese código de entrega. Verifícalo e intenta de nuevo.',
      });
    }

    const now = new Date();
    if (visitCode.status !== 'active') {
      return res.status(409).json({
        message:
          'Este código ya fue usado, venció o fue revocado. Pide uno nuevo al negocio.',
      });
    }
    if (visitCode.expiresAt <= now) {
      await VisitCode.updateOne(
        { _id: visitCode._id },
        { $set: { status: 'expired' } },
      );
      return res.status(409).json({
        message: 'Este código de entrega venció. Pide uno nuevo al negocio.',
      });
    }
    if ((visitCode.uses || 0) >= visitCode.maxUses) {
      await VisitCode.updateOne(
        { _id: visitCode._id },
        { $set: { status: 'used' } },
      );
      return res.status(409).json({
        message: 'Este código de entrega ya alcanzó su límite de usos.',
      });
    }

    const business = await Business.findOne({
      _id: visitCode.business,
      status: 'approved',
      $or: [{ validationMode: 'delivery_code' }, { hasDelivery: true }],
    })
      .select('slug name')
      .lean();
    if (!business) {
      return res.status(409).json({
        message: 'El negocio no está disponible para validar por código.',
      });
    }

    return res.json({
      code,
      expiresAt: visitCode.expiresAt,
      business: {
        id: business.slug,
        name: business.name,
      },
    });
  }),
);

export default router;
