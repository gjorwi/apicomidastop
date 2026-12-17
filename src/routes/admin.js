import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { Types } from 'mongoose';
import {
  BUSINESS_EVENT_TYPES,
  Achievement,
  Business,
  BusinessEvent,
  BusinessRequest,
  Category,
  Coupon,
  CouponPurchase,
  PasswordResetRequest,
  PointTransaction,
  Product,
  Promotion,
  RankingSnapshot,
  Rating,
  SupportMessage,
  User,
  UserAchievement,
  Visit,
  VisitCode,
} from '../models/index.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { asyncHandler } from '../utils/async-handler.js';
import {
  buildCategoryRanking,
  computeBusinessMetrics,
  computeProductMetrics,
  getPeriod,
} from '../utils/scoring.js';
import {
  getPlatformSettings,
  updatePlatformSettings,
} from '../utils/settings.js';
import {
  BUSINESS_COVER_VARIANTS,
  checkStorageConnection,
  destroyStorageImages,
  getStorageStatus,
  isStorageConfigured,
  uploadImageVariants,
} from '../utils/storage.js';
import { ACHIEVEMENT_CODES } from '../utils/achievement-catalog.js';
import { decryptPassword, encryptPassword } from '../utils/credentials.js';
import { isMailConfigured, sendMail } from '../utils/mailer.js';
import { normalizePaymentMethods } from '../utils/payment-methods.js';
import { getResetCounts, resetPlatformData } from '../utils/reset.js';
import {
  MAX_DAILY_RATING_POINTS,
  POINTS_WELCOME,
} from '../utils/loyalty.js';
import { couponFinalCost } from '../utils/coupons.js';
import {
  serializeBusiness,
  serializeCategory,
  serializeProduct,
  serializeRequest,
  serializeUser,
} from '../utils/serializers.js';

const router = Router();

router.use(requireAuth, requireRole('admin'));

router.use((req, res, next) => {
  const isSupervisor =
    req.user?.role === 'admin' &&
    (req.user.adminRole || 'admin') === 'supervisor';
  if (!isSupervisor) return next();

  const isReadOnly =
    req.method === 'GET' ||
    req.method === 'HEAD' ||
    (req.method === 'POST' && req.path === '/storage/check');
  if (isReadOnly) return next();

  return res.status(403).json({
    message:
      'Tu rol de supervisor es de solo lectura. No puedes modificar ni eliminar datos.',
  });
});

function slugify(value) {
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function matchKey(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

async function uniqueSlug(name) {
  const base = slugify(name) || `negocio-${Date.now()}`;
  let slug = base;
  let counter = 2;
  while (await Business.exists({ slug })) {
    slug = `${base}-${counter}`;
    counter += 1;
  }
  return slug;
}

router.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    const [
      businesses,
      approvedBusinesses,
      pendingBusinesses,
      pendingRequests,
      users,
      clients,
      products,
      ratings,
      snapshots,
    ] = await Promise.all([
      Business.countDocuments(),
      Business.countDocuments({ status: 'approved' }),
      Business.countDocuments({ status: 'pending' }),
      BusinessRequest.countDocuments({ status: 'pending' }),
      User.countDocuments(),
      User.countDocuments({ role: 'client' }),
      Product.countDocuments({ isActive: true }),
      Rating.countDocuments(),
      RankingSnapshot.countDocuments(),
    ]);

    res.json({
      stats: {
        businesses,
        approvedBusinesses,
        pendingBusinesses,
        pendingRequests,
        users,
        clients,
        products,
        ratings,
        snapshots,
      },
    });
  }),
);

router.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    const settings = await getPlatformSettings();
    res.json({ settings });
  }),
);

router.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const { scanRadiusMeters, comingSoonEnabled } = req.body || {};
    const updates = {};

    if (scanRadiusMeters !== undefined) {
      const radius = Number(scanRadiusMeters);
      if (!Number.isInteger(radius) || radius < 1 || radius > 500) {
        return res.status(400).json({
          message: 'El radio debe ser un número entero entre 1 y 500 metros.',
        });
      }
      updates.scanRadiusMeters = radius;
    }

    if (comingSoonEnabled !== undefined) {
      if (typeof comingSoonEnabled !== 'boolean') {
        return res.status(400).json({
          message: 'El estado del modo "próximamente" debe ser verdadero o falso.',
        });
      }
      updates.comingSoonEnabled = comingSoonEnabled;
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        message: 'No se recibió ningún cambio para guardar.',
      });
    }

    const settings = await updatePlatformSettings({
      ...updates,
      updatedBy: req.user._id,
    });
    res.json({ settings });
  }),
);

router.get(
  '/storage/status',
  asyncHandler(async (_req, res) => {
    res.json({ storage: getStorageStatus() });
  }),
);

router.get(
  '/storage/check',
  asyncHandler(async (_req, res) => {
    res.json(await checkStorageConnection());
  }),
);

router.get(
  '/maintenance/reset-preview',
  asyncHandler(async (_req, res) => {
    res.json({ counts: await getResetCounts() });
  }),
);

router.post(
  '/maintenance/reset',
  asyncHandler(async (req, res) => {
    if (String(req.body?.confirm || '').trim().toUpperCase() !== 'REINICIAR') {
      return res.status(400).json({
        message: 'Escribe REINICIAR para confirmar el reset.',
      });
    }

    const result = await resetPlatformData({
      includeClients: true,
      deleteEvents: true,
      keepRankings: false,
    });
    return res.json({ message: 'Reset completado.', result });
  }),
);

router.get(
  '/requests',
  asyncHandler(async (req, res) => {
    const filter = req.query.status ? { status: req.query.status } : {};
    const requests = await BusinessRequest.find(filter)
      .sort({ createdAt: -1 })
      .lean();
    res.json({ requests: requests.map((request) => serializeRequest(request)) });
  }),
);

router.get(
  '/requests/:id',
  asyncHandler(async (req, res) => {
    const request = await BusinessRequest.findById(req.params.id).lean();
    if (!request) {
      return res.status(404).json({ message: 'Solicitud no encontrada.' });
    }
    res.json({ request: serializeRequest(request, { withCover: true }) });
  }),
);

router.patch(
  '/requests/:id',
  asyncHandler(async (req, res) => {
    const request = await BusinessRequest.findById(req.params.id);
    if (!request) {
      return res.status(404).json({ message: 'Solicitud no encontrada.' });
    }

    if (request.status !== 'pending') {
      return res.status(409).json({
        message: 'Esta solicitud ya fue procesada.',
      });
    }

    const status = req.body.status;
    if (!['approved', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'Estado de solicitud no válido.' });
    }

    request.status = status;
    request.notes = req.body.notes || request.notes;
    request.reviewedBy = req.user._id;
    request.reviewedAt = new Date();

    let credentials = null;
    if (status === 'approved') {
      const requestEmail = String(request.email).toLowerCase().trim();
      const existingUser = await User.findOne({ email: requestEmail });
      if (existingUser) {
        return res.status(409).json({
          message: 'Ya existe una cuenta con el correo de esta solicitud.',
        });
      }

      const temporaryPassword =
        req.body.password || randomBytes(6).toString('base64url');
      const businessId = new Types.ObjectId();

      let coverFields = { coverImage: request.coverImage || '' };
      if (request.coverImage && isStorageConfigured()) {
        try {
          const variants = await uploadImageVariants(request.coverImage, {
            folder: 'negocios',
            baseName: String(businessId),
            variants: BUSINESS_COVER_VARIANTS,
          });
          coverFields = {
            coverImage: '',
            coverImageUrl: variants['portada-detalle']?.url || '',
            coverCardUrl: variants['portada-card']?.url || '',
            coverImageKey: variants['portada-detalle']?.key || '',
            coverCardKey: variants['portada-card']?.key || '',
          };
        } catch (error) {
          console.error('Error subiendo portada de solicitud a R2:', error);
          return res.status(502).json({
            message:
              'No se pudo guardar la portada de la solicitud en el almacenamiento. Intenta de nuevo.',
          });
        }
      }

      const hasPhysicalLocation = request.hasPhysicalLocation !== false;
      const business = await Business.create({
        _id: businessId,
        slug: await uniqueSlug(request.businessName),
        name: request.businessName,
        categoryKey: request.categoryKey,
        categoryKeys:
          Array.isArray(request.categoryKeys) && request.categoryKeys.length
            ? request.categoryKeys
            : [request.categoryKey].filter(Boolean),
        categoryOther: request.categoryOther || '',
        ownerCedula: request.cedula || '',
        municipality: request.municipality || '',
        parish: request.parish || '',
        sector: request.sector || '',
        hasPhysicalLocation,
        hasDelivery: hasPhysicalLocation
          ? Boolean(request.hasDelivery)
          : true,
        paymentMethods: normalizePaymentMethods(request.paymentMethods),
        validationMode: hasPhysicalLocation ? 'gps' : 'delivery_code',
        ...coverFields,
        location: {
          lat: request.location?.lat ?? null,
          lng: request.location?.lng ?? null,
        },
        zone: request.parish || request.municipality || request.sector || request.zone || '',
        address: request.address,
        phone: request.phone,
        whatsapp: request.whatsapp,
        description: request.description,
        hours: request.hours,
        status: 'approved',
        isVerified: true,
        isOpen: false,
      });

      const user = await User.create({
        name: request.ownerName,
        email: requestEmail,
        cedula: request.cedula || '',
        credentialPasswordEnc: encryptPassword(temporaryPassword),
        passwordHash: await bcrypt.hash(temporaryPassword, 10),
        role: 'business',
        status: 'active',
        business: business._id,
      });
      business.owner = user._id;
      await business.save();

      credentials = {
        email: requestEmail,
        password: temporaryPassword,
      };
    }

    await request.save();
    res.json({
      request: serializeRequest(request),
      credentials,
      message:
        status === 'approved'
          ? 'Solicitud aprobada y cuenta de negocio creada.'
          : 'Solicitud rechazada.',
    });
  }),
);

router.get(
  '/businesses',
  asyncHandler(async (req, res) => {
    const filter = req.query.status ? { status: req.query.status } : {};
    const [businesses, categories, products, ratings, approvedRequests] =
      await Promise.all([
        Business.find(filter).sort({ createdAt: -1 }).lean(),
        Category.find({}).lean(),
        Product.find({}).lean(),
        Rating.find({}).lean(),
        BusinessRequest.find({ status: 'approved' })
          .select(
            'businessName ownerName cedula email phone whatsapp categoryKey categoryKeys categoryOther zone municipality parish sector address location hasDelivery paymentMethods description hours terms notes createdAt reviewedAt reviewedBy',
          )
          .sort({ createdAt: -1 })
          .lean(),
      ]);
    const categoryMap = new Map(categories.map((item) => [item.key, item]));

    const ownerIds = [
      ...new Set(
        businesses
          .map((business) => business.owner)
          .filter(Boolean)
          .map((owner) => String(owner)),
      ),
    ];
    const owners = ownerIds.length
      ? await User.find({ _id: { $in: ownerIds } })
          .select('name email cedula status lastLoginAt createdAt')
          .lean()
      : [];
    const ownerMap = new Map(
      owners.map((owner) => [String(owner._id), owner]),
    );
    const reviewerIds = [
      ...new Set(
        approvedRequests
          .map((request) => request.reviewedBy)
          .filter(Boolean)
          .map((reviewer) => String(reviewer)),
      ),
    ];
    const reviewers = reviewerIds.length
      ? await User.find({ _id: { $in: reviewerIds } })
          .select('name email')
          .lean()
      : [];
    const reviewerMap = new Map(
      reviewers.map((reviewer) => [String(reviewer._id), reviewer]),
    );
    const requestMap = new Map();
    for (const request of approvedRequests) {
      const key = `${matchKey(request.email)}|${matchKey(
        request.businessName,
      )}`;
      if (!requestMap.has(key)) requestMap.set(key, request);
    }

    const items = businesses.map((business) => {
      const metrics = computeBusinessMetrics({
        business,
        products: products.filter(
          (product) => String(product.business) === String(business._id),
        ),
        ratings: ratings.filter(
          (rating) => String(rating.business) === String(business._id),
        ),
        categories,
      });
      const owner = business.owner
        ? ownerMap.get(String(business.owner)) || null
        : null;
      const request = owner
        ? requestMap.get(
            `${matchKey(owner.email)}|${matchKey(business.name)}`,
          ) || null
        : null;
      const requestData = request
        ? {
            id: String(request._id),
            ownerName: request.ownerName || '',
            cedula: request.cedula || '',
            email: request.email || '',
            phone: request.phone || '',
            whatsapp: request.whatsapp || '',
            categoryKey: request.categoryKey || '',
            categoryKeys:
              Array.isArray(request.categoryKeys) && request.categoryKeys.length
                ? request.categoryKeys
                : request.categoryKey
                  ? [request.categoryKey]
                  : [],
            categoryOther: request.categoryOther || '',
            zone: request.zone || '',
            municipality: request.municipality || '',
            parish: request.parish || '',
            sector: request.sector || '',
            address: request.address || '',
            location: request.location || null,
            hasDelivery: Boolean(request.hasDelivery),
            paymentMethods: Array.isArray(request.paymentMethods)
              ? request.paymentMethods
              : [],
            description: request.description || '',
            hours: request.hours || '',
            termsAcceptedAt: request.terms?.acceptedAt || null,
            termsVersion: request.terms?.version || '',
            notes: request.notes || '',
            createdAt: request.createdAt || null,
            reviewedAt: request.reviewedAt || null,
            reviewedByName: request.reviewedBy
              ? reviewerMap.get(String(request.reviewedBy))?.name || ''
              : '',
          }
        : null;

      return {
        ...serializeBusiness(
          business,
          metrics,
          categoryMap.get(business.categoryKey),
          { withLogo: true },
        ),
        owner: owner
          ? {
              id: String(owner._id),
              name: owner.name || '',
              email: owner.email || '',
              cedula: owner.cedula || business.ownerCedula || '',
              status: owner.status || '',
              lastLoginAt: owner.lastLoginAt || null,
              createdAt: owner.createdAt || null,
            }
          : null,
        registration: {
          createdAt: business.createdAt || null,
          updatedAt: business.updatedAt || null,
          requestCreatedAt: requestData?.createdAt || null,
          termsAcceptedAt: requestData?.termsAcceptedAt || null,
          reviewedAt: requestData?.reviewedAt || null,
        },
        request: requestData,
      };
    });

    res.json({ businesses: items });
  }),
);

router.get(
  '/businesses/:id',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const business = await Business.findById(req.params.id).lean();
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const [categories, products, ratings, owner] = await Promise.all([
      Category.find({}).sort({ order: 1, name: 1 }).lean(),
      Product.find({ business: business._id }).sort({ name: 1 }).lean(),
      Rating.find({ business: business._id }).lean(),
      business.owner
        ? User.findById(business.owner)
            .select('name email cedula status lastLoginAt createdAt')
            .lean()
        : null,
    ]);
    const categoryMap = new Map(
      categories.map((category) => [category.key, category]),
    );
    const metrics = computeBusinessMetrics({
      business,
      products,
      ratings,
      categories,
    });
    const ratingsByProduct = new Map();
    for (const rating of ratings) {
      const key = String(rating.product);
      if (!ratingsByProduct.has(key)) ratingsByProduct.set(key, []);
      ratingsByProduct.get(key).push(rating);
    }
    const serializedProducts = products.map((product) =>
      serializeProduct(
        product,
        business,
        computeProductMetrics(
          product,
          ratingsByProduct.get(String(product._id)) || [],
          categoryMap.get(product.categoryKey)?.average ?? 4.2,
        ),
      ),
    );

    let request = null;
    if (owner?.email) {
      request = await BusinessRequest.findOne({
        email: owner.email,
        businessName: business.name,
        status: 'approved',
      })
        .sort({ reviewedAt: -1 })
        .lean();
      if (!request) {
        request = await BusinessRequest.findOne({
          email: owner.email,
          status: 'approved',
        })
          .sort({ reviewedAt: -1 })
          .lean();
      }
    }

    const images = [
      business.coverImageUrl || business.coverImage
        ? {
            kind: 'cover',
            label: 'Portada',
            url: business.coverImageUrl || business.coverImage,
          }
        : null,
      business.logoImageUrl || business.logoImage
        ? {
            kind: 'logo',
            label: 'Logo',
            url: business.logoImageUrl || business.logoImage,
          }
        : null,
      ...serializedProducts
        .filter((product) => product.imageUrl || product.cardImageUrl || product.image)
        .map((product) => ({
          kind: 'product',
          label: product.name,
          productId: product.id,
          url: product.imageUrl || product.cardImageUrl || product.image,
        })),
    ].filter(Boolean);

    return res.json({
      business: {
        ...serializeBusiness(
          business,
          metrics,
          categoryMap.get(business.categoryKey),
          { withCover: true, withLogo: true },
        ),
        owner: owner
          ? {
              id: String(owner._id),
              name: owner.name || '',
              email: owner.email || '',
              cedula: owner.cedula || business.ownerCedula || '',
              status: owner.status || '',
              lastLoginAt: owner.lastLoginAt || null,
              createdAt: owner.createdAt || null,
            }
          : null,
        request: request ? serializeRequest(request) : null,
      },
      products: serializedProducts,
      images,
      categories: categories.map(serializeCategory),
      activity: {
        hasOwnerLogin: Boolean(owner?.lastLoginAt),
        ownerLastLoginAt: owner?.lastLoginAt || null,
        hasOwnerChanges: Boolean(business.lastOwnerChangeAt),
        lastOwnerChangeAt: business.lastOwnerChangeAt || null,
        createdAt: business.createdAt || null,
        updatedAt: business.updatedAt || null,
      },
      metrics: {
        score: metrics.score,
        ratingsCount: metrics.ratingsCount,
        ratedProducts: metrics.ratedProducts,
        activeProducts: metrics.activeProducts,
        availableProducts: metrics.availableProducts,
        categories: metrics.categories,
      },
    });
  }),
);

router.patch(
  '/businesses/:id',
  asyncHandler(async (req, res) => {
    const business = await Business.findById(req.params.id);
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    if (
      req.body.status !== undefined &&
      !['pending', 'approved', 'rejected', 'suspended'].includes(req.body.status)
    ) {
      return res.status(400).json({ message: 'Estado de negocio no válido.' });
    }
    if (
      req.body.premiumPlan !== undefined &&
      !['none', 'premium'].includes(req.body.premiumPlan)
    ) {
      return res.status(400).json({ message: 'Plan premium no válido.' });
    }
    if (
      req.body.premiumUntil !== undefined &&
      req.body.premiumUntil !== null &&
      Number.isNaN(Date.parse(req.body.premiumUntil))
    ) {
      return res.status(400).json({ message: 'Fecha de premium no válida.' });
    }
    if (
      req.body.hasPhysicalLocation !== undefined &&
      typeof req.body.hasPhysicalLocation !== 'boolean'
    ) {
      return res.status(400).json({
        message: 'Tipo de establecimiento no válido.',
      });
    }
    if (
      req.body.hasDelivery !== undefined &&
      typeof req.body.hasDelivery !== 'boolean'
    ) {
      return res.status(400).json({
        message: 'Opción de delivery no válida.',
      });
    }
    if (req.body.featuredAd !== undefined) {
      const featuredAd = req.body.featuredAd || {};
      if (
        featuredAd.isActive !== undefined &&
        typeof featuredAd.isActive !== 'boolean'
      ) {
        return res.status(400).json({ message: 'Publicidad no válida.' });
      }
      if (featuredAd.position !== undefined) {
        const position = Number(featuredAd.position);
        if (!Number.isInteger(position) || position < 1 || position > 99) {
          return res.status(400).json({
            message: 'La posición de la publicidad debe estar entre 1 y 99.',
          });
        }
      }
    }

    const allowed = [
      'status',
      'isVerified',
      'isOpen',
      'premiumPlan',
      'premiumUntil',
      'recognition',
      'hasPhysicalLocation',
      'hasDelivery',
    ];
    for (const key of allowed) {
      if (req.body[key] !== undefined) business[key] = req.body[key];
    }
    if (business.hasPhysicalLocation === false) {
      business.hasDelivery = true;
      business.validationMode = 'delivery_code';
    } else if (req.body.hasPhysicalLocation !== undefined) {
      business.validationMode = 'gps';
    }
    if (req.body.featuredAd !== undefined) {
      const featuredAd = req.body.featuredAd || {};
      business.featuredAd = {
        isActive:
          featuredAd.isActive ?? business.featuredAd?.isActive ?? false,
        position:
          featuredAd.position ?? business.featuredAd?.position ?? 1,
      };
    }
    await business.save();
    if (business.owner) {
      await User.findByIdAndUpdate(business.owner, {
        status: business.status === 'approved' ? 'active' : 'suspended',
      });
    }
    res.json({ business: serializeBusiness(business) });
  }),
);

router.get(
  '/businesses/:id/deletion-preview',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const business = await Business.findById(req.params.id).lean();
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const products = await Product.find({ business: business._id })
      .select('_id imageKey cardImageKey')
      .lean();
    const productIds = products.map((product) => product._id);
    const owner = business.owner
      ? await User.findById(business.owner)
          .select('name email role')
          .lean()
      : null;

    const [
      ratings,
      visits,
      visitCodes,
      events,
      coupons,
      couponPurchases,
      promotions,
      snapshots,
      requests,
    ] = await Promise.all([
      Rating.countDocuments({ business: business._id }),
      Visit.countDocuments({ business: business._id }),
      VisitCode.countDocuments({ business: business._id }),
      BusinessEvent.countDocuments({ business: business._id }),
      Coupon.countDocuments({ business: business._id }),
      CouponPurchase.countDocuments({ business: business._id }),
      Promotion.countDocuments({
        $or: [{ business: business._id }, { product: { $in: productIds } }],
      }),
      RankingSnapshot.countDocuments({ 'rankings.business': business._id }),
      BusinessRequest.countDocuments({
        businessName: business.name,
        status: 'approved',
      }),
    ]);

    return res.json({
      business: {
        id: String(business._id),
        name: business.name,
        slug: business.slug,
        owner: owner
          ? { id: String(owner._id), name: owner.name, email: owner.email }
          : null,
      },
      counts: {
        products: products.length,
        ratings,
        visits,
        visitCodes,
        events,
        coupons,
        couponPurchases,
        promotions,
        rankingSnapshots: snapshots,
        requests,
        images: [
          business.coverImageKey,
          business.coverCardKey,
          business.logoImageKey,
          ...products.flatMap((product) => [
            product.imageKey,
            product.cardImageKey,
          ]),
        ].filter(Boolean).length,
        ownerAccounts: owner ? 1 : 0,
      },
    });
  }),
);

router.delete(
  '/businesses/:id',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const business = await Business.findById(req.params.id).lean();
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }
    if (
      String(req.body?.confirm || '').trim().toLowerCase() !==
      String(business.name || '').trim().toLowerCase()
    ) {
      return res.status(400).json({
        message: 'Escribe el nombre exacto del negocio para confirmar el borrado.',
      });
    }

    const products = await Product.find({ business: business._id })
      .select('_id imageKey cardImageKey')
      .lean();
    const productIds = products.map((product) => product._id);
    const owner = business.owner
      ? await User.findById(business.owner).select('_id email role').lean()
      : null;

    await destroyStorageImages(
      [
        business.coverImageKey,
        business.coverCardKey,
        business.logoImageKey,
        ...products.flatMap((product) => [
          product.imageKey,
          product.cardImageKey,
        ]),
      ].filter(Boolean),
    );

    const snapshots = await RankingSnapshot.find({
      'rankings.business': business._id,
    })
      .select('_id rankings')
      .lean();
    let snapshotsUpdated = 0;
    let snapshotsDeleted = 0;
    for (const snapshot of snapshots) {
      const remaining = (snapshot.rankings || []).filter(
        (entry) =>
          String(entry.business) !== String(business._id) &&
          !productIds.some(
            (productId) => String(entry.product) === String(productId),
          ),
      );
      if (!remaining.length) {
        await RankingSnapshot.deleteOne({ _id: snapshot._id });
        snapshotsDeleted += 1;
        continue;
      }
      if (remaining.length !== (snapshot.rankings || []).length) {
        await RankingSnapshot.updateOne(
          { _id: snapshot._id },
          {
            $set: {
              rankings: remaining.map((entry, index) => ({
                ...entry,
                position: index + 1,
              })),
            },
          },
        );
        snapshotsUpdated += 1;
      }
    }

    const favorites = [
      `local:${business.slug}`,
      ...productIds.map((productId) => `dish:${productId}`),
    ];
    const favoritesResult = await User.updateMany(
      { favorites: { $in: favorites } },
      { $pull: { favorites: { $in: favorites } } },
    );

    await PointTransaction.updateMany(
      { business: business._id },
      { $set: { business: null, rating: null } },
    );

    if (owner) {
      await PasswordResetRequest.deleteMany({
        $or: [{ user: owner._id }, { business: business._id }],
      });
    }
    if (owner) {
      await Promise.all([
        UserAchievement.deleteMany({ user: owner._id }),
        PointTransaction.deleteMany({ user: owner._id }),
      ]);
    }

    const [
      promotionResult,
      purchaseResult,
      couponResult,
      ratingResult,
      visitCodeResult,
      visitResult,
      eventResult,
      productResult,
    ] = await Promise.all([
      Promotion.deleteMany({
        $or: [{ business: business._id }, { product: { $in: productIds } }],
      }),
      CouponPurchase.deleteMany({ business: business._id }),
      Coupon.deleteMany({ business: business._id }),
      Rating.deleteMany({ business: business._id }),
      VisitCode.deleteMany({ business: business._id }),
      Visit.deleteMany({ business: business._id }),
      BusinessEvent.deleteMany({ business: business._id }),
      Product.deleteMany({ business: business._id }),
    ]);

    const requestResult = await BusinessRequest.deleteMany({
      businessName: business.name,
      status: 'approved',
    });

    let ownerDeleted = 0;
    if (owner?.role === 'business') {
      const otherBusinesses = await Business.countDocuments({
        owner: owner._id,
        _id: { $ne: business._id },
      });
      if (!otherBusinesses) {
        const ownerResult = await User.deleteOne({ _id: owner._id });
        ownerDeleted = ownerResult.deletedCount || 0;
      }
    }

    await Business.deleteOne({ _id: business._id });

    return res.json({
      message: `Negocio "${business.name}" eliminado completamente.`,
      summary: {
        products: productResult.deletedCount || 0,
        ratings: ratingResult.deletedCount || 0,
        visits: visitResult.deletedCount || 0,
        visitCodes: visitCodeResult.deletedCount || 0,
        events: eventResult.deletedCount || 0,
        coupons: couponResult.deletedCount || 0,
        couponPurchases: purchaseResult.deletedCount || 0,
        promotions: promotionResult.deletedCount || 0,
        requests: requestResult.deletedCount || 0,
        ownerAccounts: ownerDeleted,
        rankingSnapshotsUpdated: snapshotsUpdated,
        rankingSnapshotsDeleted: snapshotsDeleted,
        usersWithFavoriteRemoved: favoritesResult.modifiedCount || 0,
      },
    });
  }),
);

router.get(
  '/businesses/:id/metrics',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const business = await Business.findById(req.params.id).lean();
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }

    const requestedRange = Number(req.query.range);
    const range = [7, 30, 90].includes(requestedRange) ? requestedRange : 30;
    const now = new Date();
    const from = new Date(now.getTime() - (range - 1) * 24 * 60 * 60 * 1000);
    from.setHours(0, 0, 0, 0);

    const events = await BusinessEvent.find({
      business: business._id,
      createdAt: { $gte: from },
    }).lean();

    const totals = Object.fromEntries(
      BUSINESS_EVENT_TYPES.map((type) => [type, 0]),
    );
    for (const event of events) {
      if (totals[event.type] !== undefined) totals[event.type] += 1;
    }

    const dayKey = (date) =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Caracas',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(date);

    const daily = [];
    for (let index = range - 1; index >= 0; index -= 1) {
      const date = new Date(now.getTime() - index * 24 * 60 * 60 * 1000);
      daily.push({
        date: dayKey(date),
        ...Object.fromEntries(BUSINESS_EVENT_TYPES.map((type) => [type, 0])),
      });
    }
    const dailyMap = new Map(daily.map((day) => [day.date, day]));
    for (const event of events) {
      const day = dailyMap.get(dayKey(new Date(event.createdAt)));
      if (day && day[event.type] !== undefined) day[event.type] += 1;
    }

    const dishShareCounts = new Map();
    for (const event of events) {
      if (event.type === 'dish_share' && event.product) {
        const key = String(event.product);
        dishShareCounts.set(key, (dishShareCounts.get(key) || 0) + 1);
      }
    }
    const topDishEntries = [...dishShareCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5);
    const products = topDishEntries.length
      ? await Product.find({
          _id: { $in: topDishEntries.map(([productId]) => productId) },
        })
          .select('name emoji')
          .lean()
      : [];
    const productMap = new Map(
      products.map((product) => [String(product._id), product]),
    );
    const topSharedDishes = topDishEntries.map(([productId, shares]) => ({
      productId,
      name: productMap.get(productId)?.name || 'Plato',
      emoji: productMap.get(productId)?.emoji || '🍽️',
      shares,
    }));

    const category = await Category.findOne({
      key: business.categoryKey,
    }).lean();

    const [
      premiumVisits,
      premiumVotes,
      premiumFavorites,
      premiumCouponsAcquired,
      premiumCouponsRedeemed,
      commentRatings,
    ] = await Promise.all([
      Visit.countDocuments({ business: business._id }),
      Rating.countDocuments({ business: business._id }),
      User.countDocuments({ favorites: `local:${business.slug}` }),
      CouponPurchase.countDocuments({ business: business._id }),
      CouponPurchase.countDocuments({ business: business._id, status: 'used' }),
      Rating.find({
        business: business._id,
        comment: { $exists: true, $nin: [null, ''] },
      })
        .sort({ createdAt: -1 })
        .limit(50)
        .select('product user score comment createdAt')
        .lean(),
    ]);

    const commentProductIds = [
      ...new Set(commentRatings.map((rating) => String(rating.product))),
    ];
    const commentUserIds = [
      ...new Set(commentRatings.map((rating) => String(rating.user))),
    ];
    const [commentProducts, commentUsers] = await Promise.all([
      commentProductIds.length
        ? Product.find({ _id: { $in: commentProductIds } })
            .select('name emoji')
            .lean()
        : [],
      commentUserIds.length
        ? User.find({ _id: { $in: commentUserIds } })
            .select('name')
            .lean()
        : [],
    ]);
    const commentProductMap = new Map(
      commentProducts.map((product) => [String(product._id), product]),
    );
    const commentUserMap = new Map(
      commentUsers.map((user) => [String(user._id), user]),
    );
    const comments = commentRatings.map((rating) => ({
      id: String(rating._id),
      productName: commentProductMap.get(String(rating.product))?.name || 'Plato',
      productEmoji: commentProductMap.get(String(rating.product))?.emoji || '🍽️',
      score: rating.score,
      comment: rating.comment,
      createdAt: rating.createdAt,
      userName: commentUserMap.get(String(rating.user))?.name || 'Cliente',
    }));

    res.json({
      business: serializeBusiness(business, {}, category),
      range: { days: range, from, to: now },
      totals,
      daily,
      uniqueUsers: new Set(
        events.filter((event) => event.user).map((event) => String(event.user)),
      ).size,
      uniqueDevices: new Set(
        events
          .filter((event) => event.deviceId)
          .map((event) => event.deviceId),
      ).size,
      totalEvents: events.length,
      topSharedDishes,
      premium: {
        visits: premiumVisits,
        votes: premiumVotes,
        favorites: premiumFavorites,
        couponsAcquired: premiumCouponsAcquired,
        couponsRedeemed: premiumCouponsRedeemed,
      },
      comments,
    });
  }),
);

function serializeAdminCoupon(coupon, business, stats = {}) {
  return {
    id: String(coupon._id),
    business: business
      ? { id: String(business._id), slug: business.slug, name: business.name }
      : null,
    title: coupon.title,
    description: coupon.description,
    emoji: coupon.emoji || '🎁',
    pointsCost: coupon.pointsCost,
    discountPercent: coupon.discountPercent || 0,
    finalPointsCost: couponFinalCost(coupon),
    stock: coupon.stock,
    perUserLimit: coupon.perUserLimit,
    availableFrom: coupon.availableFrom,
    availableUntil: coupon.availableUntil,
    validityDays: coupon.validityDays,
    terms: coupon.terms,
    status: coupon.status,
    createdAt: coupon.createdAt,
    stats,
  };
}

async function adminCouponStats(couponId) {
  const [acquired, activated, used, rejected, expired] = await Promise.all([
    CouponPurchase.countDocuments({ coupon: couponId, status: 'acquired' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'activated' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'used' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'rejected' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'expired' }),
  ]);
  return { acquired, activated, used, rejected, expired };
}

router.get(
  '/achievements',
  asyncHandler(async (_req, res) => {
    const achievements = await Achievement.find({
      code: { $in: ACHIEVEMENT_CODES },
    })
      .sort({ order: 1, createdAt: 1 })
      .lean();
    res.json({
      achievements: achievements.map((achievement) => ({
        id: String(achievement._id),
        code: achievement.code,
        title: achievement.title,
        description: achievement.description,
        icon: achievement.icon,
        tier: achievement.tier,
        hidden: achievement.hidden,
        requirementType: achievement.requirementType,
        requirementValue: achievement.requirementValue,
        rewardPoints: achievement.rewardPoints,
        order: achievement.order,
        isActive: achievement.isActive,
      })),
    });
  }),
);

router.patch(
  '/achievements/:id',
  asyncHandler(async (req, res) => {
    const hasActive = typeof req.body?.isActive === 'boolean';
    const hasPoints = req.body?.rewardPoints !== undefined;
    if (!hasActive && !hasPoints) {
      return res.status(400).json({
        message: 'Indica si el logro está activo o los puntos de recompensa.',
      });
    }

    const updates = {};
    if (hasActive) updates.isActive = req.body.isActive;
    if (hasPoints) {
      const rewardPoints = Number(req.body.rewardPoints);
      if (
        !Number.isInteger(rewardPoints) ||
        rewardPoints < 0 ||
        rewardPoints > 100000
      ) {
        return res.status(400).json({
          message: 'Los puntos del logro deben ser un entero entre 0 y 100000.',
        });
      }
      updates.rewardPoints = rewardPoints;
    }

    const achievement = await Achievement.findOne({
      _id: req.params.id,
      code: { $in: ACHIEVEMENT_CODES },
    });
    if (!achievement) {
      return res.status(404).json({ message: 'Logro no encontrado.' });
    }

    Object.assign(achievement, updates);
    await achievement.save();
    return res.json({
      achievement: {
        id: String(achievement._id),
        code: achievement.code,
        isActive: achievement.isActive,
        rewardPoints: achievement.rewardPoints,
      },
    });
  }),
);

router.get(
  '/coupons',
  asyncHandler(async (_req, res) => {
    const [coupons, businesses] = await Promise.all([
      Coupon.find({}).sort({ createdAt: -1 }).lean(),
      Business.find({}).select('slug name').lean(),
    ]);
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );
    const items = await Promise.all(
      coupons.map(async (coupon) =>
        serializeAdminCoupon(
          coupon,
          businessMap.get(String(coupon.business)),
          await adminCouponStats(coupon._id),
        ),
      ),
    );
    return res.json({ coupons: items });
  }),
);

router.post(
  '/coupons',
  asyncHandler(async (req, res) => {
    const business = await Business.findOne({
      _id: req.body?.businessId,
      status: 'approved',
    }).lean();
    if (!business) {
      return res.status(400).json({ message: 'Selecciona un negocio aprobado.' });
    }

    const title = String(req.body?.title || '').trim();
    const pointsCost = Number(req.body?.pointsCost);
    const discountPercent = Number(req.body?.discountPercent ?? 0);
    const stock = Number(req.body?.stock);
    const perUserLimit = Number(req.body?.perUserLimit ?? 1);
    const validityDays = Number(req.body?.validityDays ?? 30);

    if (!title || !Number.isFinite(pointsCost) || pointsCost <= 0) {
      return res.status(400).json({
        message: 'Título y costo en puntos válidos son obligatorios.',
      });
    }
    if (!Number.isFinite(stock) || stock < 0) {
      return res.status(400).json({ message: 'El stock no es válido.' });
    }
    if (
      !Number.isFinite(discountPercent) ||
      discountPercent < 0 ||
      discountPercent > 90
    ) {
      return res.status(400).json({
        message: 'El descuento debe estar entre 0% y 90%.',
      });
    }
    if (!Number.isFinite(perUserLimit) || perUserLimit < 1) {
      return res.status(400).json({ message: 'El límite por cliente no es válido.' });
    }
    if (!Number.isFinite(validityDays) || validityDays < 1) {
      return res.status(400).json({ message: 'La validez no es válida.' });
    }

    const availableFrom = req.body?.availableFrom
      ? new Date(req.body.availableFrom)
      : null;
    const availableUntil = req.body?.availableUntil
      ? new Date(req.body.availableUntil)
      : null;

    const coupon = await Coupon.create({
      business: business._id,
      title,
      description: String(req.body?.description || '').trim(),
      emoji: String(req.body?.emoji || '🎁').trim() || '🎁',
      pointsCost,
      discountPercent: Math.round(discountPercent),
      stock,
      perUserLimit,
      validityDays,
      availableFrom,
      availableUntil,
      terms: String(req.body?.terms || '').trim(),
      status: ['active', 'paused', 'ended'].includes(req.body?.status)
        ? req.body.status
        : 'active',
      createdBy: req.user._id,
    });

    return res.status(201).json({
      coupon: serializeAdminCoupon(
        coupon,
        business,
        await adminCouponStats(coupon._id),
      ),
    });
  }),
);

router.put(
  '/coupons/:id',
  asyncHandler(async (req, res) => {
    const coupon = await Coupon.findById(req.params.id);
    if (!coupon) {
      return res.status(404).json({ message: 'Cupón no encontrado.' });
    }

    const allowed = [
      'title',
      'description',
      'emoji',
      'pointsCost',
      'discountPercent',
      'stock',
      'perUserLimit',
      'validityDays',
      'terms',
      'status',
    ];
    for (const key of allowed) {
      if (req.body[key] === undefined) continue;
      if (key === 'discountPercent') {
        const value = Number(req.body[key]);
        if (!Number.isFinite(value) || value < 0 || value > 90) {
          return res.status(400).json({
            message: 'El descuento debe estar entre 0% y 90%.',
          });
        }
        coupon.discountPercent = Math.round(value);
      } else if (['pointsCost', 'stock', 'perUserLimit', 'validityDays'].includes(key)) {
        const value = Number(req.body[key]);
        if (!Number.isFinite(value) || value < (key === 'stock' ? 0 : 1)) {
          return res.status(400).json({ message: `Valor no válido para ${key}.` });
        }
        coupon[key] = value;
      } else if (key === 'status') {
        if (['active', 'paused', 'ended'].includes(req.body[key])) {
          coupon.status = req.body[key];
        }
      } else {
        coupon[key] = String(req.body[key] || '').trim();
      }
    }
    if (req.body?.availableFrom !== undefined) {
      coupon.availableFrom = req.body.availableFrom
        ? new Date(req.body.availableFrom)
        : null;
    }
    if (req.body?.availableUntil !== undefined) {
      coupon.availableUntil = req.body.availableUntil
        ? new Date(req.body.availableUntil)
        : null;
    }

    await coupon.save();
    const business = await Business.findById(coupon.business)
      .select('slug name')
      .lean();
    return res.json({
      coupon: serializeAdminCoupon(
        coupon,
        business,
        await adminCouponStats(coupon._id),
      ),
    });
  }),
);

router.get(
  '/products',
  asyncHandler(async (_req, res) => {
    const [products, businesses, categories, ratings] = await Promise.all([
      Product.find({}).sort({ createdAt: -1 }).lean(),
      Business.find({}).lean(),
      Category.find({}).lean(),
      Rating.find({}).lean(),
    ]);
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );
    const categoryMap = new Map(categories.map((item) => [item.key, item]));
    const ratingsByProduct = new Map();
    for (const rating of ratings) {
      const key = String(rating.product);
      if (!ratingsByProduct.has(key)) ratingsByProduct.set(key, []);
      ratingsByProduct.get(key).push(rating);
    }

    const items = products.map((product) => {
      const business = businessMap.get(String(product.business));
      const productRatings = ratingsByProduct.get(String(product._id)) || [];
      const metrics = computeProductMetrics(
        product,
        productRatings,
        categoryMap.get(product.categoryKey)?.average ?? 4.2,
      );
      return {
        ...serializeProduct(product, business, metrics),
        businessName: business?.name || 'Sin negocio',
        categoryName:
          categoryMap.get(product.categoryKey)?.name || product.categoryKey,
      };
    });

    res.json({ products: items });
  }),
);

router.get(
  '/comments',
  asyncHandler(async (_req, res) => {
    const ratings = await Rating.find({
      comment: { $exists: true, $nin: [null, ''] },
    })
      .sort({ createdAt: -1 })
      .limit(300)
      .select('product business user score comment createdAt')
      .lean();

    const productIds = [...new Set(ratings.map((rating) => String(rating.product)))];
    const businessIds = [...new Set(ratings.map((rating) => String(rating.business)))];
    const userIds = [
      ...new Set(
        ratings.map((rating) => rating.user).filter(Boolean).map(String),
      ),
    ];
    const [products, businesses, users] = await Promise.all([
      productIds.length
        ? Product.find({ _id: { $in: productIds } }).select('name emoji').lean()
        : [],
      businessIds.length
        ? Business.find({ _id: { $in: businessIds } })
            .select('name slug')
            .lean()
        : [],
      userIds.length
        ? User.find({ _id: { $in: userIds } })
            .select('name email')
            .lean()
        : [],
    ]);
    const productMap = new Map(
      products.map((product) => [String(product._id), product]),
    );
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );
    const userMap = new Map(users.map((user) => [String(user._id), user]));

    res.json({
      comments: ratings.map((rating) => {
        const product = productMap.get(String(rating.product));
        const business = businessMap.get(String(rating.business));
        const user = rating.user ? userMap.get(String(rating.user)) : null;
        return {
          id: String(rating._id),
          productName: product?.name || 'Plato',
          productEmoji: product?.emoji || '🍽️',
          businessName: business?.name || 'Establecimiento',
          businessSlug: business?.slug || '',
          score: rating.score,
          comment: rating.comment,
          userName: user?.name || 'Cliente',
          userEmail: user?.email || '',
          createdAt: rating.createdAt,
        };
      }),
    });
  }),
);

router.get(
  '/users',
  asyncHandler(async (_req, res) => {
    const users = await User.find({}).sort({ createdAt: -1 }).lean();
    const businessIds = users
      .map((user) => user.business)
      .filter(Boolean);
    const businesses = businessIds.length
      ? await Business.find({ _id: { $in: businessIds } })
          .select('name slug')
          .lean()
      : [];
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );

    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;

    res.json({
      users: users.map((user) => {
        const business = user.business
          ? businessMap.get(String(user.business))
          : null;
        const points = Number(user.points) || 0;
        const createdAt = user.createdAt
          ? new Date(user.createdAt).getTime()
          : now;
        const daysSinceRegistration = Math.max(
          1,
          Math.ceil((now - createdAt) / dayMs),
        );
        const maxExpectedPoints =
          POINTS_WELCOME + daysSinceRegistration * MAX_DAILY_RATING_POINTS;
        return {
          ...serializeUser(user),
          points,
          businessName: business?.name || null,
          businessSlug: business?.slug || null,
          daysSinceRegistration,
          pointsPerDay: Number(
            (points / daysSinceRegistration).toFixed(2),
          ),
          maxExpectedPoints,
          aboveExpected: points > maxExpectedPoints,
        };
      }),
    });
  }),
);

router.post(
  '/users',
  asyncHandler(async (req, res) => {
    const name = String(req.body.name || '').trim();
    const email = String(req.body.email || '').toLowerCase().trim();
    const providedPassword = req.body.password ? String(req.body.password) : '';
    const adminRole = req.body.adminRole === 'supervisor' ? 'supervisor' : 'admin';

    if (!name || !email) {
      return res.status(400).json({ message: 'Nombre y correo son obligatorios.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ message: 'El correo no es válido.' });
    }
    if (providedPassword && providedPassword.length < 8) {
      return res.status(400).json({
        message: 'La contraseña debe tener al menos 8 caracteres.',
      });
    }
    if (await User.exists({ email })) {
      return res.status(409).json({ message: 'Ya existe una cuenta con ese correo.' });
    }

    const temporaryPassword =
      providedPassword || randomBytes(6).toString('base64url');
    const user = await User.create({
      name,
      email,
      passwordHash: await bcrypt.hash(temporaryPassword, 10),
      credentialPasswordEnc: encryptPassword(temporaryPassword),
      role: 'admin',
      adminRole,
      status: 'active',
    });

    res.status(201).json({
      user: serializeUser(user),
      credentials: { email, password: temporaryPassword },
    });
  }),
);

router.get(
  '/password-reset-requests',
  asyncHandler(async (req, res) => {
    const requestedStatus = String(req.query.status || '');
    const filter = ['pending', 'resolved', 'rejected'].includes(
      requestedStatus,
    )
      ? { status: requestedStatus }
      : {};

    const requests = await PasswordResetRequest.find(filter)
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();
    const userIds = [...new Set(requests.map((request) => String(request.user)))];
    const users = userIds.length
      ? await User.find({ _id: { $in: userIds } })
          .select('name email cedula role status business')
          .lean()
      : [];
    const userMap = new Map(
      users.map((user) => [String(user._id), user]),
    );
    const businessIds = [
      ...new Set(
        users
          .map((user) => user.business)
          .filter(Boolean)
          .map(String),
      ),
    ];
    const businesses = businessIds.length
      ? await Business.find({ _id: { $in: businessIds } })
          .select('name slug')
          .lean()
      : [];
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );

    return res.json({
      requests: requests.map((request) => {
        const user = userMap.get(String(request.user)) || null;
        const business = user?.business
          ? businessMap.get(String(user.business)) || null
          : null;
        return {
          id: String(request._id),
          status: request.status,
          email: request.email || user?.email || '',
          cedula: request.cedula || user?.cedula || '',
          createdAt: request.createdAt,
          resolvedAt: request.resolvedAt || null,
          user: user
            ? {
                id: String(user._id),
                name: user.name || '',
                email: user.email || request.email || '',
                cedula: request.cedula || user.cedula || '',
                role: user.role || '',
                status: user.status || '',
                businessName: business?.name || '',
                businessSlug: business?.slug || '',
              }
            : null,
          business: business
            ? {
                id: String(business._id),
                name: business.name || '',
                slug: business.slug || '',
              }
            : null,
        };
      }),
    });
  }),
);

router.patch(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const hasStatus = req.body.status !== undefined;
    const hasAdminRole = req.body.adminRole !== undefined;
    if (!hasStatus && !hasAdminRole) {
      return res.status(400).json({
        message: 'Indica el estado o el rol de administrador a actualizar.',
      });
    }
    if (hasStatus && !['active', 'pending', 'suspended'].includes(req.body.status)) {
      return res.status(400).json({ message: 'Estado de usuario no válido.' });
    }
    if (hasAdminRole && !['admin', 'supervisor'].includes(req.body.adminRole)) {
      return res.status(400).json({ message: 'Rol de administrador no válido.' });
    }

    if (
      hasStatus &&
      String(req.user._id) === String(req.params.id) &&
      req.body.status !== 'active'
    ) {
      return res.status(400).json({
        message: 'No puedes suspender tu propia cuenta de administrador.',
      });
    }

    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }
    if (hasStatus) user.status = req.body.status;
    if (hasAdminRole) {
      if (user.role !== 'admin') {
        return res.status(400).json({
          message: 'El rol de administrador solo aplica a cuentas de administración.',
        });
      }
      user.adminRole = req.body.adminRole;
    }
    await user.save();
    res.json({ user: serializeUser(user) });
  }),
);

router.post(
  '/users/:id/reset-password',
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id);
    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }

    const providedPassword = req.body?.password
      ? String(req.body.password)
      : '';
    if (providedPassword && providedPassword.length < 8) {
      return res.status(400).json({
        message: 'La contraseña debe tener al menos 8 caracteres.',
      });
    }

    const password =
      providedPassword || randomBytes(6).toString('base64url');
    user.passwordHash = await bcrypt.hash(password, 10);
    user.credentialPasswordEnc = encryptPassword(password);
    await user.save();
    await PasswordResetRequest.updateMany(
      { user: user._id, status: 'pending' },
      {
        $set: {
          status: 'resolved',
          resolvedAt: new Date(),
          resolvedBy: req.user._id,
        },
      },
    );

    res.json({
      message: 'Contraseña actualizada.',
      user: serializeUser(user),
      credentials: {
        email: user.email,
        password,
      },
    });
  }),
);

router.post(
  '/users/:id/send-password',
  asyncHandler(async (req, res) => {
    const user = await User.findById(req.params.id).select(
      '+credentialPasswordEnc',
    );
    if (!user) {
      return res.status(404).json({ message: 'Usuario no encontrado.' });
    }
    if (!user.email) {
      return res.status(400).json({
        message: 'El usuario no tiene un correo registrado.',
      });
    }

    const password = decryptPassword(user.credentialPasswordEnc);
    if (!password) {
      return res.status(400).json({
        message:
          'No hay una contraseña temporal guardada para este usuario. Resetea la contraseña primero.',
      });
    }
    if (!isMailConfigured()) {
      return res.status(503).json({
        message:
          'El envío de correos no está configurado. Agrega SMTP_HOST, SMTP_USER y SMTP_PASS en la API.',
      });
    }

    const business = user.business
      ? await Business.findById(user.business).select('name').lean()
      : null;
    const businessLabel = business?.name ? ` de ${business.name}` : '';
    try {
      await sendMail({
        to: user.email,
        subject: `Acceso a tu panel${businessLabel} · comidasTop`,
        text: [
          `Hola${user.name ? ` ${user.name}` : ''},`,
          '',
          `Estas son tus credenciales de acceso al panel${businessLabel} en comidasTop:`,
          '',
          `Correo: ${user.email}`,
          `Contraseña: ${password}`,
          '',
          'Si no solicitaste este acceso, ignora este mensaje y contacta a soporte.',
          '',
          'comidasTop',
        ].join('\n'),
      });
    } catch (mailError) {
      console.error('No se pudo enviar la contraseña por correo:', mailError);
      return res.status(502).json({
        message:
          'No se pudo enviar el correo. Revisa la configuración de correo de la API e intenta de nuevo.',
      });
    }

    return res.json({
      message: `Contraseña enviada a ${user.email}.`,
      sentTo: user.email,
    });
  }),
);

router.post(
  '/businesses/:id/send-email',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }
    const business = await Business.findById(req.params.id).lean();
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }
    const owner = business.owner
      ? await User.findById(business.owner).select('name email').lean()
      : null;
    if (!owner?.email) {
      return res.status(400).json({
        message: 'El negocio no tiene un correo de propietario registrado.',
      });
    }

    const subject =
      String(req.body?.subject || '').trim().slice(0, 200) ||
      `Datos pendientes para verificar ${business.name} en comidasTop`;
    const message = String(req.body?.message || '').trim().slice(0, 8000);
    if (!message) {
      return res.status(400).json({
        message: 'Escribe el mensaje que deseas enviar al negocio.',
      });
    }
    if (!isMailConfigured()) {
      return res.status(503).json({
        message:
          'El envío de correos no está configurado. Agrega SMTP_HOST, SMTP_USER y SMTP_PASS en la API.',
      });
    }

    try {
      await sendMail({
        to: owner.email,
        subject,
        text: message,
      });
    } catch (mailError) {
      console.error('No se pudo enviar el correo al negocio:', mailError);
      return res.status(502).json({
        message:
          'No se pudo enviar el correo. Revisa la configuración de correo de la API e intenta de nuevo.',
      });
    }

    return res.json({
      message: `Correo enviado a ${owner.email}.`,
      sentTo: owner.email,
    });
  }),
);

router.post(
  '/businesses/:id/send-welcome',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }
    const business = await Business.findById(req.params.id).lean();
    if (!business) {
      return res.status(404).json({ message: 'Negocio no encontrado.' });
    }
    const owner = business.owner
      ? await User.findById(business.owner).select(
          '+credentialPasswordEnc name email',
        )
      : null;
    if (!owner?.email) {
      return res.status(400).json({
        message: 'El negocio no tiene un correo de propietario registrado.',
      });
    }
    if (!isMailConfigured()) {
      return res.status(503).json({
        message:
          'El envío de correos no está configurado. Agrega SMTP_HOST, SMTP_USER y SMTP_PASS en la API.',
      });
    }

    const password = decryptPassword(owner.credentialPasswordEnc);
    const lines = [
      `Hola ${owner.name || 'equipo'}:`,
      '',
      `¡Bienvenido a comidasTop! Tu negocio ${business.name} ya está registrado en la plataforma.`,
      '',
      'Tus credenciales de acceso son:',
      `Correo: ${owner.email}`,
      ...(password ? [`Contraseña: ${password}`] : []),
      ...(!password
        ? ['Usa las credenciales temporales que te enviamos anteriormente.']
        : []),
      '',
      'Ingresa a tu panel de administración aquí:',
      'https://negocio.comidastop.app',
      '',
      'Desde tu panel podrás:',
      '• Cambiar los datos de tu negocio: descripción, dirección, teléfono, horario, logo, portada, categorías y opciones de delivery.',
      '• Agregar y modificar los platos de tu menú, con precios, fotos, disponibilidad y categorías.',
      '• Activar el estado "Abierto" cuando el negocio esté atendiendo. Esto es muy importante para que los clientes en la plataforma sepan que estás disponible.',
      '• Gestionar cupones: crea promociones con puntos, define descuentos, stock, vigencia y límites por cliente. Los clientes adquieren los cupones con los puntos que ganan al puntuar y luego los canjean en tu negocio. La finalidad es atraer más clientes, premiar su visita y fomentar que vuelvan; tú recibes clientes con intención de compra y los clientes obtienen beneficios reales.',
      '',
      'También puedes usar la sección de Soporte si tienes dudas.',
      '',
      'Gracias por formar parte de comidasTop.',
      'Equipo comidasTop',
    ];

    try {
      await sendMail({
        to: owner.email,
        subject: `Bienvenido a comidasTop · Panel de ${business.name}`,
        text: lines.join('\n'),
      });
    } catch (mailError) {
      console.error('No se pudo enviar el correo de bienvenida:', mailError);
      return res.status(502).json({
        message:
          'No se pudo enviar el correo. Revisa la configuración de correo de la API e intenta de nuevo.',
      });
    }

    return res.json({
      message: `Correo de bienvenida enviado a ${owner.email}.`,
      sentTo: owner.email,
    });
  }),
);

router.get(
  '/support-messages',
  asyncHandler(async (req, res) => {
    const requestedStatus = String(req.query.status || '');
    const filter = ['pending', 'attended'].includes(requestedStatus)
      ? { status: requestedStatus }
      : {};
    const messages = await SupportMessage.find(filter)
      .sort({ createdAt: -1 })
      .limit(300)
      .lean();
    const businessIds = [
      ...new Set(
        messages.map((item) => item.business).filter(Boolean).map(String),
      ),
    ];
    const businesses = businessIds.length
      ? await Business.find({ _id: { $in: businessIds } })
          .select('name slug')
          .lean()
      : [];
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );

    return res.json({
      messages: messages.map((item) => {
        const business = item.business
          ? businessMap.get(String(item.business)) || null
          : null;
        return {
          id: String(item._id),
          source: item.source || 'visitor',
          name: item.name || '',
          email: item.email || '',
          subject: item.subject || '',
          message: item.message || '',
          status: item.status || 'pending',
          adminNote: item.adminNote || '',
          adminReply: item.adminReply || '',
          repliedAt: item.repliedAt || null,
          attendedAt: item.attendedAt || null,
          createdAt: item.createdAt || null,
          business: business
            ? {
                id: String(business._id),
                name: business.name || '',
                slug: business.slug || '',
              }
            : null,
        };
      }),
    });
  }),
);

router.patch(
  '/support-messages/:id',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Mensaje no encontrado.' });
    }
    const supportMessage = await SupportMessage.findById(req.params.id);
    if (!supportMessage) {
      return res.status(404).json({ message: 'Mensaje no encontrado.' });
    }

    if (req.body.adminNote !== undefined) {
      supportMessage.adminNote = String(req.body.adminNote || '')
        .trim()
        .slice(0, 2000);
    }
    if (req.body.status !== undefined) {
      if (!['pending', 'attended'].includes(req.body.status)) {
        return res.status(400).json({
          message: 'Estado de mensaje no válido.',
        });
      }
      supportMessage.status = req.body.status;
      if (req.body.status === 'attended') {
        supportMessage.attendedAt = new Date();
        supportMessage.attendedBy = req.user._id;
      } else {
        supportMessage.attendedAt = null;
        supportMessage.attendedBy = null;
      }
    }
    await supportMessage.save();

    return res.json({
      message: 'Mensaje actualizado.',
      supportMessage: {
        id: String(supportMessage._id),
        status: supportMessage.status,
        adminNote: supportMessage.adminNote || '',
        attendedAt: supportMessage.attendedAt || null,
      },
    });
  }),
);

router.post(
  '/support-messages/:id/reply',
  asyncHandler(async (req, res) => {
    if (!/^[a-f0-9]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Mensaje no encontrado.' });
    }
    const supportMessage = await SupportMessage.findById(req.params.id);
    if (!supportMessage) {
      return res.status(404).json({ message: 'Mensaje no encontrado.' });
    }
    const reply = String(req.body?.message || '').trim().slice(0, 4000);
    if (!reply) {
      return res.status(400).json({
        message: 'Escribe la respuesta que deseas enviar.',
      });
    }
    if (!isMailConfigured()) {
      return res.status(503).json({
        message:
          'El envío de correos no está configurado. Agrega SMTP_HOST, SMTP_USER y SMTP_PASS en la API.',
      });
    }

    try {
      await sendMail({
        to: supportMessage.email,
        subject: `Re: ${supportMessage.subject} · Soporte comidasTop`,
        text: [
          `Hola ${supportMessage.name || 'equipo'}:`,
          '',
          reply,
          '',
          'Equipo comidasTop',
        ].join('\n'),
      });
    } catch (mailError) {
      console.error('No se pudo enviar la respuesta de soporte:', mailError);
      return res.status(502).json({
        message:
          'No se pudo enviar el correo. Revisa la configuración de correo de la API e intenta de nuevo.',
      });
    }

    supportMessage.adminReply = reply;
    supportMessage.repliedAt = new Date();
    supportMessage.status = 'attended';
    supportMessage.attendedAt = new Date();
    supportMessage.attendedBy = req.user._id;
    await supportMessage.save();

    return res.json({
      message: `Respuesta enviada a ${supportMessage.email}.`,
      supportMessage: {
        id: String(supportMessage._id),
        status: supportMessage.status,
        adminReply: supportMessage.adminReply,
        repliedAt: supportMessage.repliedAt,
        attendedAt: supportMessage.attendedAt,
      },
    });
  }),
);

router.get(
  '/categories',
  asyncHandler(async (_req, res) => {
    const categories = await Category.find({}).sort({ order: 1 }).lean();
    res.json({ categories: categories.map(serializeCategory) });
  }),
);

router.patch(
  '/categories/:key',
  asyncHandler(async (req, res) => {
    const average =
      req.body.average !== undefined ? Number(req.body.average) : undefined;
    const order = req.body.order !== undefined ? Number(req.body.order) : undefined;

    if (average !== undefined && (!Number.isFinite(average) || average < 1 || average > 5)) {
      return res.status(400).json({ message: 'El promedio debe estar entre 1 y 5.' });
    }
    if (order !== undefined && !Number.isInteger(order)) {
      return res.status(400).json({ message: 'El orden debe ser un número entero.' });
    }
    if (req.body.name !== undefined && !String(req.body.name).trim()) {
      return res.status(400).json({ message: 'El nombre de la categoría es obligatorio.' });
    }
    if (req.body.image !== undefined && !String(req.body.image).trim()) {
      return res.status(400).json({ message: 'La imagen de la categoría es obligatoria.' });
    }

    const category = await Category.findOneAndUpdate(
      { key: req.params.key },
      {
        $set: {
          ...(req.body.name !== undefined && { name: req.body.name }),
          ...(req.body.image !== undefined && { image: req.body.image }),
          ...(average !== undefined && { average }),
          ...(req.body.isActive !== undefined && { isActive: req.body.isActive }),
          ...(order !== undefined && { order }),
        },
      },
      { new: true },
    );
    if (!category) {
      return res.status(404).json({ message: 'Categoría no encontrada.' });
    }
    res.json({ category: serializeCategory(category) });
  }),
);

router.get(
  '/rankings',
  asyncHandler(async (req, res) => {
    const filter = req.query.period ? { period: req.query.period } : {};
    const snapshots = await RankingSnapshot.find(filter)
      .sort({ period: -1, categoryKey: 1 })
      .lean();
    res.json({ snapshots });
  }),
);

router.post(
  '/rankings/publish',
  asyncHandler(async (req, res) => {
    const period = req.body.period || getPeriod();
    const [categories, products, ratings, businesses] = await Promise.all([
      Category.find({ isActive: true }).lean(),
      Product.find({ isActive: true }).lean(),
      Rating.find({}).lean(),
      Business.find({ status: 'approved' }).lean(),
    ]);
    const businessMap = new Map(
      businesses.map((business) => [String(business._id), business]),
    );

    const snapshots = [];
    let skippedCategories = 0;

    for (const category of categories) {
      const ranking = buildCategoryRanking({
        products,
        ratings,
        categories,
        categoryKey: category.key,
      }).slice(0, 3);

      if (ranking.length === 0) {
        skippedCategories += 1;
        continue;
      }

      const snapshot = await RankingSnapshot.findOneAndUpdate(
        { period, categoryKey: category.key },
        {
          $set: {
            rankings: ranking.map((item) => ({
              position: item.position,
              product: item.product._id,
              business: item.product.business,
              productName: item.product.name,
              businessName:
                businessMap.get(String(item.product.business))?.name || '',
              score: item.metrics.score,
              ratingsCount: item.metrics.ratingsCount,
            })),
            publishedBy: req.user._id,
          },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true },
      );
      snapshots.push(snapshot);

      const top = ranking[0];
      if (top) {
        await Business.updateOne(
          { _id: top.product.business },
          {
            $set: {
              recognition: {
                position: 1,
                categoryKey: category.key,
                productName: top.product.name,
                period,
                status: 'validado',
              },
            },
          },
        );
      }
    }

    const message = snapshots.length
      ? `Rankings de ${period} publicados${
          skippedCategories
            ? `; ${skippedCategories} categorías sin calificaciones suficientes.`
            : '.'
        }`
      : `No hay suficientes calificaciones para publicar rankings de ${period}.`;

    res.json({
      period,
      snapshots,
      message,
    });
  }),
);

router.delete(
  '/ratings/:id',
  asyncHandler(async (req, res) => {
    const rating = await Rating.findByIdAndDelete(req.params.id);
    if (!rating) {
      return res.status(404).json({ message: 'Calificación no encontrada.' });
    }
    res.json({ ok: true });
  }),
);

export default router;
