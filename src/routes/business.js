import { Router } from 'express';
import { Types } from 'mongoose';
import {
  Business,
  Category,
  Coupon,
  CouponPurchase,
  PointTransaction,
  Product,
  Rating,
  User,
  VisitCode,
} from '../models/index.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { asyncHandler } from '../utils/async-handler.js';
import {
  computeBusinessMetrics,
  computeProductMetrics,
} from '../utils/scoring.js';
import {
  serializeBusiness,
  serializeProduct,
} from '../utils/serializers.js';
import { evaluateAchievements } from '../utils/loyalty.js';
import { couponFinalCost } from '../utils/coupons.js';
import { validatePricesInput } from '../utils/prices.js';
import {
  normalizeCategoryKeys,
} from '../utils/categories.js';
import { isValidCedula, normalizeCedula } from '../utils/identity.js';
import { normalizePaymentMethods } from '../utils/payment-methods.js';
import {
  createVisitCode,
  serializeVisitCode,
} from '../utils/visit-codes.js';
import {
  BUSINESS_COVER_VARIANTS,
  BUSINESS_LOGO_VARIANTS,
  PRODUCT_IMAGE_VARIANTS,
  destroyStorageImages,
  isStorageConfigured,
  uploadImageVariants,
} from '../utils/storage.js';
import {
  productUploadDailyLimiter,
  productUploadLimiter,
  profileImageLimiter,
} from '../middleware/rate-limit.js';

const router = Router();

const MAX_IMAGE_LENGTH = 700_000;

function isValidImage(image) {
  if (image === undefined || image === '') return true;
  return (
    typeof image === 'string' &&
    /^data:image\/(jpeg|png|webp);base64,/.test(image) &&
    image.length <= MAX_IMAGE_LENGTH
  );
}

function normalizeSubcategories(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const result = [];
  for (const item of value) {
    const text = String(item || '')
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 40);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
    if (result.length >= 8) break;
  }
  return result;
}

async function loadBusiness(req, res, next) {
  const business = await Business.findOne({ owner: req.user._id });
  if (!business) {
    return res.status(404).json({ message: 'No hay un negocio asociado a esta cuenta.' });
  }
  if (business.status !== 'approved') {
    return res.status(403).json({ message: 'El negocio no está aprobado.' });
  }
  req.business = business;
  return next();
}

async function touchBusinessChange(businessId) {
  await Business.updateOne(
    { _id: businessId },
    { $set: { lastOwnerChangeAt: new Date() } },
  );
}

router.use(requireAuth, requireRole('business'), asyncHandler(loadBusiness));

async function businessBundle(business) {
  const [categories, products, ratings] = await Promise.all([
    Category.find({ isActive: true }).sort({ order: 1, name: 1 }).lean(),
    Product.find({ business: business._id }).lean(),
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

  const productMap = new Map(
    products.map((product) => [String(product._id), product]),
  );

  const suggestions = ratings
    .filter((rating) => String(rating.comment || '').trim())
    .sort(
      (a, b) =>
        new Date(b.createdAt || 0).getTime() -
        new Date(a.createdAt || 0).getTime(),
    )
    .slice(0, 30)
    .map((rating) => {
      const product = productMap.get(String(rating.product));
      return {
        id: String(rating._id),
        productId: String(rating.product),
        productName: product?.name || 'Plato',
        productEmoji: product?.emoji || '🍽️',
        score: rating.score,
        comment: rating.comment,
        createdAt: rating.createdAt,
      };
    });

  return {
    categories,
    products,
    metrics,
    suggestions,
    business: serializeBusiness(
      business,
      metrics,
      categoryMap.get(business.categoryKey),
      { withCover: true, withLogo: true },
    ),
    serializedProducts: products
      .map((product) =>
        serializeProduct(
          product,
          business,
          metricsMap.get(String(product._id)),
        ),
      )
      .sort((a, b) => a.name.localeCompare(b.name, 'es')),
  };
}

router.get(
  '/me',
  asyncHandler(async (req, res) => {
    const bundle = await businessBundle(req.business);
    res.json({
      business: bundle.business,
      products: bundle.serializedProducts,
      suggestions: bundle.suggestions,
      categories: bundle.categories.map((category) => ({
        id: category.key,
        label: category.name,
        image: category.image,
      })),
      metrics: {
        score: bundle.metrics.score,
        ratingsCount: bundle.metrics.ratingsCount,
        ratedProducts: bundle.metrics.ratedProducts,
        activeProducts: bundle.metrics.activeProducts,
        availableProducts: bundle.metrics.availableProducts,
        categories: bundle.metrics.categories,
      },
    });
  }),
);

router.get(
  '/me/visit-codes',
  asyncHandler(async (req, res) => {
    const now = new Date();
    const codes = await VisitCode.find({ business: req.business._id })
      .sort({ status: 1, createdAt: -1 })
      .limit(60)
      .lean();
    res.json({ codes: codes.map((code) => serializeVisitCode(code, now)) });
  }),
);

router.post(
  '/me/visit-codes',
  asyncHandler(async (req, res) => {
    if (
      req.business.hasDelivery !== true &&
      req.business.validationMode !== 'delivery_code'
    ) {
      return res.status(409).json({
        message:
          'La validación por código de entrega no está activa para este negocio. Activa el delivery en tu perfil para poder generar códigos.',
      });
    }

    const now = new Date();
    const activeCount = await VisitCode.countDocuments({
      business: req.business._id,
      status: 'active',
      expiresAt: { $gt: now },
    });
    if (activeCount >= 50) {
      return res.status(429).json({
        message:
          'Tienes demasiados códigos activos. Revoca algunos o espera a que venzan.',
      });
    }

    const code = await createVisitCode({
      businessId: req.business._id,
      createdBy: req.user._id,
      note: req.body?.note,
      validityHours: req.body?.validityHours,
      maxUses: req.body?.maxUses,
    });
    await touchBusinessChange(req.business._id);

    res.status(201).json({ code: serializeVisitCode(code) });
  }),
);

router.patch(
  '/me/visit-codes/:id',
  asyncHandler(async (req, res) => {
    if (!/^[a-f\d]{24}$/i.test(req.params.id)) {
      return res.status(404).json({ message: 'Código no encontrado.' });
    }
    if (req.body?.status !== 'revoked') {
      return res.status(400).json({
        message: 'Solo se puede revocar un código activo.',
      });
    }

    const code = await VisitCode.findOneAndUpdate(
      {
        _id: req.params.id,
        business: req.business._id,
        status: 'active',
      },
      { $set: { status: 'revoked' } },
      { new: true },
    );
    if (!code) {
      return res.status(404).json({ message: 'Código activo no encontrado.' });
    }
    await touchBusinessChange(req.business._id);

    res.json({ code: serializeVisitCode(code) });
  }),
);

router.put(
  '/me',
  profileImageLimiter,
  asyncHandler(async (req, res) => {
    const allowed = [
      'name',
      'zone',
      'address',
      'phone',
      'whatsapp',
      'description',
      'hours',
      'emoji',
      'isOpen',
      'municipality',
      'parish',
      'sector',
      'categoryOther',
      'hasDelivery',
      'locationReference',
      'location',
    ];
    if (!isValidImage(req.body.coverImage)) {
      return res.status(400).json({
        message: 'La foto de portada debe ser JPG, PNG o WebP y pesar menos de 500 KB.',
      });
    }
    if (!isValidImage(req.body.logoImage)) {
      return res.status(400).json({
        message: 'El logo debe ser JPG, PNG o WebP y pesar menos de 500 KB.',
      });
    }

    try {
      if (req.body.coverImage !== undefined) {
        if (req.body.coverImage === '') {
          await destroyStorageImages([
            req.business.coverImageKey,
            req.business.coverCardKey,
          ]);
          req.business.coverImage = '';
          req.business.coverImageUrl = '';
          req.business.coverCardUrl = '';
          req.business.coverImageKey = '';
          req.business.coverCardKey = '';
        } else if (isStorageConfigured()) {
          const previousKeys = [
            req.business.coverImageKey,
            req.business.coverCardKey,
          ].filter(Boolean);
          const variants = await uploadImageVariants(req.body.coverImage, {
            folder: 'negocios',
            baseName: String(req.business._id),
            variants: BUSINESS_COVER_VARIANTS,
          });
          const detail = variants['portada-detalle'];
          const card = variants['portada-card'];
          const newKeys = [detail?.key, card?.key].filter(Boolean);
          await destroyStorageImages(
            previousKeys.filter((key) => !newKeys.includes(key)),
          );
          req.business.coverImage = '';
          req.business.coverImageUrl = detail?.url || '';
          req.business.coverCardUrl = card?.url || '';
          req.business.coverImageKey = detail?.key || '';
          req.business.coverCardKey = card?.key || '';
        } else {
          req.business.coverImage = req.body.coverImage;
          req.business.coverImageUrl = '';
          req.business.coverCardUrl = '';
          req.business.coverImageKey = '';
          req.business.coverCardKey = '';
        }
      }

      if (req.body.logoImage !== undefined) {
        if (req.body.logoImage === '') {
          await destroyStorageImages([req.business.logoImageKey]);
          req.business.logoImage = '';
          req.business.logoImageUrl = '';
          req.business.logoImageKey = '';
        } else if (isStorageConfigured()) {
          const previousKey = req.business.logoImageKey;
          const variants = await uploadImageVariants(req.body.logoImage, {
            folder: 'negocios',
            baseName: String(req.business._id),
            variants: BUSINESS_LOGO_VARIANTS,
          });
          const logo = variants.logo;
          if (previousKey && previousKey !== logo?.key) {
            await destroyStorageImages([previousKey]);
          }
          req.business.logoImage = '';
          req.business.logoImageUrl = logo?.url || '';
          req.business.logoImageKey = logo?.key || '';
        } else {
          req.business.logoImage = req.body.logoImage;
          req.business.logoImageUrl = '';
          req.business.logoImageKey = '';
        }
      }
    } catch (error) {
      console.error('Error subiendo imagen de negocio a R2:', error);
      return res.status(502).json({
        message:
          'No se pudo guardar la imagen en el almacenamiento. Intenta de nuevo.',
      });
    }
    const deliveryFeeFields = [
      'deliveryShortFee',
      'deliveryLongFee',
      'freeDeliveryFrom',
    ];
    for (const key of deliveryFeeFields) {
      if (req.body[key] === undefined) continue;
      if (req.body[key] === null || req.body[key] === '') {
        req.business[key] = null;
        continue;
      }
      const value = Number(req.body[key]);
      if (!Number.isFinite(value) || value < 0) {
        return res.status(400).json({
          message: 'Las tarifas de delivery deben ser números mayores o iguales a cero.',
        });
      }
      req.business[key] = value;
    }
    if (req.body.hasDelivery === false) {
      for (const key of deliveryFeeFields) req.business[key] = null;
    }
    if (req.body.location !== undefined) {
      const lat = req.body.location?.lat;
      const lng = req.body.location?.lng;
      const hasCoordinates = lat !== null && lng !== null;
      if (
        hasCoordinates &&
        (typeof lat !== 'number' ||
          typeof lng !== 'number' ||
          !Number.isFinite(lat) ||
          !Number.isFinite(lng) ||
          lat < -90 ||
          lat > 90 ||
          lng < -180 ||
          lng > 180)
      ) {
        return res.status(400).json({ message: 'Ubicación no válida.' });
      }
    }
    if (req.body.categoryKey !== undefined || req.body.categoryKeys !== undefined) {
      const nextCategoryKeys = normalizeCategoryKeys(
        req.body.categoryKeys !== undefined
          ? req.body.categoryKeys
          : req.body.categoryKey
            ? [req.body.categoryKey]
            : [],
      );
      if (!nextCategoryKeys.length) {
        return res.status(400).json({
          message: 'Selecciona al menos una categoría que maneje el local.',
        });
      }
      const realCategoryKeys = nextCategoryKeys.filter((key) => key !== 'otro');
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
        nextCategoryKeys.includes('otro') &&
        String(req.body.categoryOther ?? req.business.categoryOther ?? '').trim()
          .length < 2
      ) {
        return res.status(400).json({
          message: 'Escribe el tipo de negocio en la opción "Otro".',
        });
      }
      req.business.categoryKeys = nextCategoryKeys;
      const requestedPrimary = req.body.categoryKey;
      req.business.categoryKey =
        requestedPrimary &&
        requestedPrimary !== 'otro' &&
        nextCategoryKeys.includes(requestedPrimary)
          ? requestedPrimary
          : nextCategoryKeys.find((key) => key !== 'otro') || 'otro';
    }
    if (req.body.ownerCedula !== undefined) {
      if (!isValidCedula(req.body.ownerCedula)) {
        return res.status(400).json({
          message: 'Escribe una cédula válida del responsable.',
        });
      }
      const ownerCedula = normalizeCedula(req.body.ownerCedula);
      req.business.ownerCedula = ownerCedula;
      req.user.cedula = ownerCedula;
      await req.user.save();
    }
    if (req.body.paymentMethods !== undefined) {
      req.business.paymentMethods = normalizePaymentMethods(
        req.body.paymentMethods,
      );
    }
    req.business.lastOwnerChangeAt = new Date();
    for (const key of allowed) {
      if (req.body[key] !== undefined) req.business[key] = req.body[key];
    }
    await req.business.save();
    res.json({
      business: serializeBusiness(req.business, {}, null, {
        withCover: true,
        withLogo: true,
      }),
    });
  }),
);

router.patch(
  '/me/status',
  asyncHandler(async (req, res) => {
    req.business.isOpen = Boolean(req.body.isOpen);
    req.business.lastOwnerChangeAt = new Date();
    await req.business.save();
    res.json({ business: serializeBusiness(req.business) });
  }),
);

router.get(
  '/me/products',
  asyncHandler(async (req, res) => {
    const bundle = await businessBundle(req.business);
    res.json({ products: bundle.serializedProducts });
  }),
);

router.post(
  '/me/products',
  productUploadLimiter,
  productUploadDailyLimiter,
  asyncHandler(async (req, res) => {
    const {
      name,
      description,
      price,
      categoryKey,
      emoji,
      image,
      prices: pricesInput,
    } = req.body || {};

    if (!name || !categoryKey) {
      return res.status(400).json({
        message: 'Nombre, categoría y al menos un precio son obligatorios.',
      });
    }

    let prices;
    let basePrice;
    if (pricesInput !== undefined) {
      const parsed = validatePricesInput(pricesInput);
      if (parsed.error) {
        return res.status(400).json({ message: parsed.error });
      }
      prices = parsed.prices;
      basePrice = parsed.price;
    } else {
      const numericPrice = Number(price);
      if (!Number.isFinite(numericPrice) || numericPrice <= 0) {
        return res.status(400).json({
          message: 'Indica al menos un precio mayor que cero.',
        });
      }
      prices = {
        unique: numericPrice,
        small: null,
        medium: null,
        large: null,
      };
      basePrice = numericPrice;
    }

    if (!isValidImage(image)) {
      return res.status(400).json({
        message: 'La imagen del plato debe ser JPG, PNG o WebP y pesar menos de 500 KB.',
      });
    }
    const category = await Category.findOne({ key: categoryKey, isActive: true });
    if (!category) {
      return res.status(400).json({ message: 'Categoría no válida.' });
    }

    const isActive = req.body.isActive ?? true;
    const productId = new Types.ObjectId();

    let imageFields = { image: image || '' };
    if (image) {
      if (isStorageConfigured()) {
        try {
          const variants = await uploadImageVariants(image, {
            folder: 'platos',
            baseName: String(productId),
            variants: PRODUCT_IMAGE_VARIANTS,
          });
          imageFields = {
            image: '',
            imageUrl: variants.detalle?.url || '',
            cardImageUrl: variants.card?.url || '',
            imageKey: variants.detalle?.key || '',
            cardImageKey: variants.card?.key || '',
          };
        } catch (error) {
          console.error('Error subiendo imagen de plato a R2:', error);
          return res.status(502).json({
            message:
              'No se pudo guardar la imagen en el almacenamiento. Intenta de nuevo.',
          });
        }
      }
    }

    const product = await Product.create({
      _id: productId,
      business: req.business._id,
      categoryKey,
      name,
      description: description || '',
      price: basePrice,
      prices,
      emoji: emoji || '🍽️',
      subcategories: normalizeSubcategories(req.body.subcategories),
      ...imageFields,
      isAvailable: req.body.isAvailable ?? true,
      isActive,
    });
    await touchBusinessChange(req.business._id);
    res.status(201).json({
      product: serializeProduct(product, req.business, {}),
    });
  }),
);

router.put(
  '/me/products/:id',
  productUploadLimiter,
  productUploadDailyLimiter,
  asyncHandler(async (req, res) => {
    const product = await Product.findOne({
      _id: req.params.id,
      business: req.business._id,
    });
    if (!product) {
      return res.status(404).json({ message: 'Plato no encontrado.' });
    }
    const allowed = [
      'name',
      'description',
      'categoryKey',
      'emoji',
      'isActive',
      'isAvailable',
    ];
    if (!isValidImage(req.body.image)) {
      return res.status(400).json({
        message: 'La imagen del plato debe ser JPG, PNG o WebP y pesar menos de 500 KB.',
      });
    }
    if (req.body.prices !== undefined) {
      const parsed = validatePricesInput(req.body.prices);
      if (parsed.error) {
        return res.status(400).json({ message: parsed.error });
      }
      product.prices = parsed.prices;
      product.price = parsed.price;
    } else if (req.body.price !== undefined) {
      const price = Number(req.body.price);
      if (!Number.isFinite(price) || price <= 0) {
        return res.status(400).json({ message: 'Precio no válido.' });
      }
      product.price = price;
      product.prices = {
        unique: price,
        small: null,
        medium: null,
        large: null,
      };
    }

    if (req.body.image !== undefined) {
      if (req.body.image === '') {
        await destroyStorageImages([product.imageKey, product.cardImageKey]);
        product.image = '';
        product.imageUrl = '';
        product.cardImageUrl = '';
        product.imageKey = '';
        product.cardImageKey = '';
      } else if (isStorageConfigured()) {
        try {
          const previousKeys = [product.imageKey, product.cardImageKey].filter(
            Boolean,
          );
          const variants = await uploadImageVariants(req.body.image, {
            folder: 'platos',
            baseName: String(product._id),
            variants: PRODUCT_IMAGE_VARIANTS,
          });
          const detail = variants.detalle;
          const card = variants.card;
          const newKeys = [detail?.key, card?.key].filter(Boolean);
          await destroyStorageImages(
            previousKeys.filter((key) => !newKeys.includes(key)),
          );
          product.image = '';
          product.imageUrl = detail?.url || '';
          product.cardImageUrl = card?.url || '';
          product.imageKey = detail?.key || '';
          product.cardImageKey = card?.key || '';
        } catch (error) {
          console.error('Error actualizando imagen de plato en R2:', error);
          return res.status(502).json({
            message:
              'No se pudo guardar la imagen en el almacenamiento. Intenta de nuevo.',
          });
        }
      } else {
        product.image = req.body.image;
        product.imageUrl = '';
        product.cardImageUrl = '';
        product.imageKey = '';
        product.cardImageKey = '';
      }
    }

    for (const key of allowed) {
      if (req.body[key] !== undefined) product[key] = req.body[key];
    }
    if (req.body.subcategories !== undefined) {
      product.subcategories = normalizeSubcategories(req.body.subcategories);
    }
    await product.save();
    await touchBusinessChange(req.business._id);
    res.json({
      product: serializeProduct(product, req.business, {}),
    });
  }),
);

router.delete(
  '/me/products/:id',
  asyncHandler(async (req, res) => {
    const product = await Product.findOneAndUpdate(
      { _id: req.params.id, business: req.business._id },
      { $set: { isActive: false } },
      { new: true },
    );
    if (!product) {
      return res.status(404).json({ message: 'Plato no encontrado.' });
    }
    await touchBusinessChange(req.business._id);
    res.json({ ok: true });
  }),
);

router.get(
  '/me/metrics',
  asyncHandler(async (req, res) => {
    const bundle = await businessBundle(req.business);
    res.json({ metrics: bundle.metrics });
  }),
);

function serializeBusinessCoupon(coupon, stats = {}) {
  return {
    id: String(coupon._id),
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

async function couponStats(couponId) {
  const [acquired, activated, used, rejected, expired] = await Promise.all([
    CouponPurchase.countDocuments({ coupon: couponId, status: 'acquired' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'activated' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'used' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'rejected' }),
    CouponPurchase.countDocuments({ coupon: couponId, status: 'expired' }),
  ]);
  return { acquired, activated, used, rejected, expired };
}

function parseCouponDate(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

router.get(
  '/me/coupons',
  asyncHandler(async (req, res) => {
    const coupons = await Coupon.find({ business: req.business._id })
      .sort({ createdAt: -1 })
      .lean();
    const items = await Promise.all(
      coupons.map(async (coupon) =>
        serializeBusinessCoupon(coupon, await couponStats(coupon._id)),
      ),
    );
    return res.json({ coupons: items });
  }),
);

router.post(
  '/me/coupons',
  asyncHandler(async (req, res) => {
    const title = String(req.body?.title || '').trim();
    const pointsCost = Number(req.body?.pointsCost);
    const discountPercent = Number(req.body?.discountPercent ?? 0);
    const stock = Number(req.body?.stock);
    const perUserLimit = Number(req.body?.perUserLimit ?? 1);
    const validityDays = Number(req.body?.validityDays ?? 30);
    const availableFrom = parseCouponDate(req.body?.availableFrom);
    const availableUntil = parseCouponDate(req.body?.availableUntil);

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
    if (availableFrom && availableUntil && availableFrom > availableUntil) {
      return res.status(400).json({
        message: 'La fecha de inicio no puede ser posterior a la de fin.',
      });
    }

    const coupon = await Coupon.create({
      business: req.business._id,
      title,
      description: String(req.body?.description || '').trim(),
      emoji: String(req.body?.emoji || '🎁').trim() || '🎁',
      pointsCost,
      discountPercent: Math.round(discountPercent),
      stock,
      perUserLimit,
      validityDays,
      availableFrom: availableFrom ?? null,
      availableUntil: availableUntil ?? null,
      terms: String(req.body?.terms || '').trim(),
      status: ['active', 'paused'].includes(req.body?.status)
        ? req.body.status
        : 'active',
      createdBy: req.user._id,
    });
    await touchBusinessChange(req.business._id);

    return res.status(201).json({
      coupon: serializeBusinessCoupon(coupon, await couponStats(coupon._id)),
    });
  }),
);

router.put(
  '/me/coupons/:id',
  asyncHandler(async (req, res) => {
    const coupon = await Coupon.findOne({
      _id: req.params.id,
      business: req.business._id,
    });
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
      if (req.body[key] !== undefined) {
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
    }

    const availableFrom = parseCouponDate(req.body?.availableFrom);
    const availableUntil = parseCouponDate(req.body?.availableUntil);
    if (availableFrom !== undefined) coupon.availableFrom = availableFrom;
    if (availableUntil !== undefined) coupon.availableUntil = availableUntil;

    await coupon.save();
    await touchBusinessChange(req.business._id);
    return res.json({
      coupon: serializeBusinessCoupon(coupon, await couponStats(coupon._id)),
    });
  }),
);

router.get(
  '/me/coupon-purchases',
  asyncHandler(async (req, res) => {
    const status = String(req.query.status || 'activated');
    const filter = { business: req.business._id };
    if (status !== 'todas') filter.status = status;

    const purchases = await CouponPurchase.find(filter)
      .sort({ activatedAt: -1, acquiredAt: -1 })
      .lean();
    const userIds = [...new Set(purchases.map((purchase) => String(purchase.user)))];
    const users = userIds.length
      ? await User.find({ _id: { $in: userIds } })
          .select('name email avatar')
          .lean()
      : [];
    const userMap = new Map(users.map((user) => [String(user._id), user]));

    return res.json({
      purchases: purchases.map((purchase) => {
        const user = userMap.get(String(purchase.user));
        return {
          id: String(purchase._id),
          status: purchase.status,
          pointsSpent: purchase.pointsSpent,
          acquiredAt: purchase.acquiredAt,
          activatedAt: purchase.activatedAt,
          acceptedAt: purchase.acceptedAt,
          rejectedAt: purchase.rejectedAt,
          expiresAt: purchase.expiresAt,
          activationDistanceMeters:
            purchase.activationLocation?.distanceMeters ?? null,
          coupon: {
            title: purchase.snapshot?.title || '',
            description: purchase.snapshot?.description || '',
            emoji: purchase.snapshot?.emoji || '🎁',
          },
          client: {
            name: user?.name || 'Cliente',
            email: user?.email || '',
            avatar: user?.avatar || '',
          },
        };
      }),
    });
  }),
);

router.post(
  '/me/coupon-purchases/:id/accept',
  asyncHandler(async (req, res) => {
    const purchase = await CouponPurchase.findOne({
      _id: req.params.id,
      business: req.business._id,
      status: 'activated',
    });
    if (!purchase) {
      return res.status(404).json({ message: 'Canje activado no encontrado.' });
    }

    purchase.status = 'used';
    purchase.acceptedAt = new Date();
    purchase.acceptedBy = req.user._id;
    await purchase.save();
    const achievementsUnlocked = await evaluateAchievements(purchase.user);

    return res.json({
      purchase: {
        id: String(purchase._id),
        status: purchase.status,
        acceptedAt: purchase.acceptedAt,
      },
      achievementsUnlocked,
    });
  }),
);

router.post(
  '/me/coupon-purchases/:id/reject',
  asyncHandler(async (req, res) => {
    const purchase = await CouponPurchase.findOne({
      _id: req.params.id,
      business: req.business._id,
      status: 'activated',
    });
    if (!purchase) {
      return res.status(404).json({ message: 'Canje activado no encontrado.' });
    }

    purchase.status = 'rejected';
    purchase.rejectedAt = new Date();
    purchase.rejectedBy = req.user._id;
    await purchase.save();

    try {
      await PointTransaction.create({
        user: purchase.user,
        business: purchase.business,
        purchase: purchase._id,
        type: 'coupon_refund',
        amount: purchase.pointsSpent,
        description: `Cupón rechazado: ${purchase.snapshot?.title || ''}`,
      });
      await User.updateOne(
        { _id: purchase.user },
        { $inc: { points: purchase.pointsSpent } },
      );
    } catch (refundError) {
      if (refundError?.code !== 11000) throw refundError;
    }

    return res.json({
      purchase: {
        id: String(purchase._id),
        status: purchase.status,
        rejectedAt: purchase.rejectedAt,
      },
    });
  }),
);

export default router;
