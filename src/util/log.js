import pino from 'pino';

const level = process.env.LOG_LEVEL || 'info';

export const log = pino({
  level,
  transport: {
    target: 'pino-pretty',
    options: { colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname' },
  },
});

export function child(bindings) {
  return log.child(bindings);
}
