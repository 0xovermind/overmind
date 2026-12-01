import type { NextConfig } from 'next';
import { initOpenNextCloudflareForDev } from '@opennextjs/cloudflare';

/**
 * Privy's optional peers we never use (Overmind is Ethereum-only). pnpm auto-installs mismatched
 * versions of the Solana ones, which break the build, so they resolve to an empty module.
 */
const UNUSED_PRIVY_PEERS = [
  '@solana/kit',
  '@solana-program/system',
  '@solana-program/token',
  '@solana-program/memo',
  '@farcaster/mini-app-solana',
  '@abstract-foundation/agw-client',
  'permissionless',
];

const nextConfig: NextConfig = {
  // NEXT_OUTPUT=standalone: self-contained Node server for the VPS (node apps/web/server.js).
  ...(process.env.NEXT_OUTPUT === 'standalone'
    ? { output: 'standalone' as const, outputFileTracingRoot: new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1') }
    : {}),
  transpilePackages: ['@overmind/agents', '@overmind/core', '@overmind/trade'],
  // Token icons go through the optimizer (resize + AVIF/WebP), fetched from our own /api/img proxy only.
  images: {
    localPatterns: [{ pathname: '/api/img' }, { pathname: '/**' }],
    formats: ['image/avif', 'image/webp'],
    imageSizes: [32, 48, 64, 96, 128, 256, 384],
    minimumCacheTTL: 604800,
  },
  turbopack: {
    resolveAlias: Object.fromEntries(UNUSED_PRIVY_PEERS.map((p) => [p, './lib/empty-module.ts'])),
  },
  webpack(config) {
    config.resolve.alias = { ...config.resolve.alias, ...Object.fromEntries(UNUSED_PRIVY_PEERS.map((p) => [p, false])) };
    return config;
  },
};

export default nextConfig;

// Cloudflare bindings in `next dev` are opt-in (workerd crashes on some Windows machines).
if (process.env.CF_DEV === "1") initOpenNextCloudflareForDev();
