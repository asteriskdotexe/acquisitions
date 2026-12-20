import aj from '#config/arcjet.js';
import logger from '#config/logger.js';
import { slidingWindow } from '@arcjet/node';

const securityMiddleware = async (req, res, next) => {
  try {
    const role = req.user?.role || 'guest';

    let limit;

    switch (role) {
      case 'admin':
        limit = 20;
        break;
      case 'user':
        limit = 10;
        break;
      case 'guest':
        limit = 5;
        break;
    }

    const client = aj.withRule(
      slidingWindow({
        mode: 'LIVE',
        interval: '1m',
        max: limit,
        name: `${role}-rate-limit`,
      })
    );

    const decision = await client.protect(req);

    // Arcjet fails open: if its service can't be reached, the decision is
    // ERROR and the request goes through without the bot, shield or rate
    // limit checks. A warning, not an error, since the request is still
    // served, but it shows in the logs when protection is off.
    if (decision.isErrored()) {
      logger.warn('Arcjet failed open, request allowed without checks', {
        reason: decision.reason.message,
        path: req.path,
      });
    }

    if (decision.isDenied() && decision.reason.isBot()) {
      logger.warn('Bot request blocked', {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        path: req.path,
      });

      return res.status(403).json({
        error: 'Forbidden',
        message: 'Automated requests are not allowed',
      });
    }

    if (decision.isDenied() && decision.reason.isShield()) {
      logger.warn('Shield request blocked', {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        path: req.path,
        method: req.method,
      });

      return res.status(403).json({
        error: 'Forbidden',
        message: 'Request blocked by security policy',
      });
    }

    if (decision.isDenied() && decision.reason.isRateLimit()) {
      logger.warn('Rate limit exceeded', {
        ip: req.ip,
        userAgent: req.get('User-Agent'),
        path: req.path,
      });

      res.set('Retry-After', String(decision.reason.reset ?? 60));

      // One message for every role and rule: a 429 can come from the role's
      // per-minute limit or the base rule in src/config/arcjet.js, so naming
      // one limit could be wrong. Retry-After says how long to wait.
      return res.status(429).json({
        error: 'Too Many Requests',
        message: 'Rate limit exceeded. Please wait a moment and try again.',
      });
    }

    next();
  } catch (e) {
    // The logger, not console.error: the CloudWatch error alarm only counts
    // JSON log lines with level "error", and console.error writes plain text
    logger.error('Arcjet middleware error:', e);
    res.status(500).json({
      error: 'Internal server error',
      message: 'Something went wrong with security middleware',
    });
  }
};

export default securityMiddleware;
