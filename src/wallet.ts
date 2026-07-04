/**
 * Wallet management: load a signing keypair from config, generate fresh
 * wallets for the bot, and mask public keys for safe logging.
 */

import fs from 'node:fs';
import path from 'node:path';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { config } from './config';
import { createLogger } from './logger';

const log = createLogger('wallet');

/**
 * Load the trading keypair from configuration.
 * Priority: WALLET_SECRET_KEY (base58) > WALLET_KEYPAIR_PATH (JSON byte array).
 */
export function loadKeypair(): Keypair {
  if (config.walletSecretKey) {
    let decoded: Uint8Array;
    try {
      decoded = bs58.decode(config.walletSecretKey.trim());
    } catch (err) {
      throw new Error(
        `WALLET_SECRET_KEY is not valid base58: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const kp = Keypair.fromSecretKey(decoded);
    log.info(`Loaded keypair from WALLET_SECRET_KEY (${maskKey(kp.publicKey.toBase58())})`);
    return kp;
  }

  if (config.walletKeypairPath) {
    const filePath = path.resolve(config.walletKeypairPath);
    if (!fs.existsSync(filePath)) {
      throw new Error(`WALLET_KEYPAIR_PATH points to a missing file: ${filePath}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (err) {
      throw new Error(
        `Failed to parse keypair file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(parsed) || !parsed.every((n) => typeof n === 'number')) {
      throw new Error(`Keypair file ${filePath} must contain a JSON array of numbers.`);
    }
    const kp = Keypair.fromSecretKey(Uint8Array.from(parsed as number[]));
    log.info(`Loaded keypair from ${filePath} (${maskKey(kp.publicKey.toBase58())})`);
    return kp;
  }

  throw new Error(
    'No wallet configured. Set WALLET_SECRET_KEY (base58 secret key) or ' +
      'WALLET_KEYPAIR_PATH (path to a JSON array keypair file) in your environment/.env.',
  );
}

/**
 * Generate a brand-new wallet and persist its secret key as a JSON byte array.
 * Refuses to overwrite an existing file — losing a funded key is unrecoverable.
 */
export function generateWallet(outPath: string): { publicKey: string; path: string } {
  const filePath = path.resolve(outPath);
  if (fs.existsSync(filePath)) {
    throw new Error(`Refusing to overwrite existing wallet file: ${filePath}`);
  }
  const kp = Keypair.generate();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
  const publicKey = kp.publicKey.toBase58();
  log.good(`Generated new wallet ${maskKey(publicKey)} → ${filePath} (mode 0600)`);
  return { publicKey, path: filePath };
}

/** Mask a public key for logs: first 4 chars … last 4 chars. */
export function maskKey(pk: string): string {
  if (pk.length <= 8) return pk;
  return `${pk.slice(0, 4)}…${pk.slice(-4)}`;
}
