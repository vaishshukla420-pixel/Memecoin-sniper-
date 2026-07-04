/**
 * Memecoin Sniper Bot — CLI entry point.
 *
 *   npm start            → start the bot (PAPER=true by default)
 *   npm run report       → print the trade journal / PnL report
 *   npm run wallet       → generate a fresh hot wallet keypair
 */
import path from 'node:path';
import { config } from './config';
import { createLogger } from './logger';

const log = createLogger('main');

async function cmdStart(): Promise<void> {
  // Import lazily so `report`/`wallet` don't need a websocket or RPC.
  const { SniperBot } = await import('./bot');
  const bot = new SniperBot();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.warn(`${signal} received`);
    try {
      await bot.shutdown();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (e) => {
    log.error(`unhandledRejection: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
  });
  process.on('uncaughtException', (e) => {
    log.error(`uncaughtException: ${e.stack ?? e.message}`);
  });

  await bot.start();
}

async function cmdReport(): Promise<void> {
  const { StatsTracker } = await import('./stats');
  const stats = new StatsTracker(config.paperStartBalanceSol);
  // eslint-disable-next-line no-console
  console.log(stats.report());
}

async function cmdWallet(): Promise<void> {
  const { generateWallet } = await import('./wallet');
  const out = path.resolve(process.cwd(), 'wallet.json');
  const { publicKey } = generateWallet(out);
  // eslint-disable-next-line no-console
  console.log(
    [
      `New hot wallet generated: ${publicKey}`,
      `Keypair saved to: ${out}  (gitignored — keep it safe, back it up)`,
      '',
      'Next steps:',
      `  1. Fund it with ONLY your trading bankroll.`,
      `  2. Set WALLET_KEYPAIR_PATH=${out} in .env`,
      '  3. Run in PAPER=true mode first and check `npm run report` before going live.',
    ].join('\n'),
  );
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'start';
  switch (cmd) {
    case 'start':
      await cmdStart();
      break;
    case 'report':
      await cmdReport();
      break;
    case 'wallet':
      await cmdWallet();
      break;
    default:
      // eslint-disable-next-line no-console
      console.error(`Unknown command "${cmd}". Use: start | report | wallet`);
      process.exit(1);
  }
}

void main().catch((e) => {
  log.error(e instanceof Error ? e.stack ?? e.message : String(e));
  process.exit(1);
});
