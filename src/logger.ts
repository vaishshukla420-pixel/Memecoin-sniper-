import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';

type Level = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };

const COLORS: Record<Level, string> = {
  debug: '\x1b[90m',
  info: '\x1b[36m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
};
const RESET = '\x1b[0m';
const GREEN = '\x1b[32m';
const RED = '\x1b[31m';
const BOLD = '\x1b[1m';

let logStream: fs.WriteStream | null = null;

function getLogStream(): fs.WriteStream {
  if (!logStream) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    logStream = fs.createWriteStream(path.join(config.dataDir, 'bot.log'), { flags: 'a' });
  }
  return logStream;
}

function write(level: Level, tag: string, msg: string): void {
  if (LEVELS[level] < LEVELS[config.logLevel]) return;
  const ts = new Date().toISOString();
  const line = `${ts} ${level.toUpperCase().padEnd(5)} [${tag}] ${msg}`;
  // eslint-disable-next-line no-console
  console.log(`${COLORS[level]}${ts.slice(11, 19)} ${level.toUpperCase().padEnd(5)}${RESET} ${BOLD}[${tag}]${RESET} ${msg}`);
  try {
    getLogStream().write(line + '\n');
  } catch {
    /* logging must never crash the bot */
  }
}

export function createLogger(tag: string) {
  return {
    debug: (msg: string) => write('debug', tag, msg),
    info: (msg: string) => write('info', tag, msg),
    warn: (msg: string) => write('warn', tag, msg),
    error: (msg: string) => write('error', tag, msg),
    /** Green highlighted line for wins / fills. */
    good: (msg: string) => write('info', tag, `${GREEN}${msg}${RESET}`),
    /** Red highlighted line for losses / emergencies. */
    bad: (msg: string) => write('info', tag, `${RED}${msg}${RESET}`),
  };
}

export type Logger = ReturnType<typeof createLogger>;
