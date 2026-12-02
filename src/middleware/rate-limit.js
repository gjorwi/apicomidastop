import rateLimit from 'express-rate-limit';

function userOrIpKey(req) {
  return req.user?._id ? `user:${req.user._id}` : `ip:${req.ip}`;
}

export const productUploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: {
    message:
      'Demasiados cambios en el menú. Espera un momento antes de volver a intentarlo.',
  },
});

export const productUploadDailyLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  message: {
    message:
      'Alcanzaste el límite diario de cambios en el menú. Intenta de nuevo mañana.',
  },
});

export const profileImageLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: userOrIpKey,
  skip: (req) =>
    req.body?.coverImage === undefined && req.body?.logoImage === undefined,
  message: {
    message:
      'Demasiados cambios de imagen en el perfil. Espera un momento antes de volver a intentarlo.',
  },
});
