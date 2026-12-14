import winston from 'winston';

// In production the container's console output is the log: Docker sends it to
// CloudWatch Logs. Log files inside the container would be lost on every
// deploy and grow without limit, so they're only used outside production.
const isProduction = process.env.NODE_ENV === 'production';

// A function, so these are only created outside production: a File transport
// creates the logs folder as soon as it's constructed, even if it's never used.
const developmentTransports = () => [
  // error and above go to error.log, info and above to combined.log
  new winston.transports.File({ filename: 'logs/error.log', level: 'error' }),
  new winston.transports.File({ filename: 'logs/combined.log' }),
  // Readable, coloured lines in the terminal
  new winston.transports.Console({
    format: winston.format.combine(
      winston.format.colorize(),
      winston.format.simple()
    ),
  }),
];

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'acquisitions-api' },
  transports: isProduction
    ? [new winston.transports.Console()]
    : developmentTransports(),
});

export default logger;
