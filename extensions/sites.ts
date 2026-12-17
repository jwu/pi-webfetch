import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import type { SiteStrategyMapping } from './types.js';

export function normalizeDomains(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const domains = new Set<string>();
  for (const value of input) {
    if (typeof value !== 'string') continue;
    const name = value.trim().replace(/\.$/, '');
    if (!/^[\p{L}\p{N}\p{M}.-]+$/u.test(name)) continue;
    const domain = domainToASCII(name);
    if (!domain || domain.length > 253 || (!domain.includes('.') && domain !== 'localhost'))
      continue;
    if (isIP(domain) && domain !== name) continue;
    if (domain.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
      domains.add(domain);
  }
  return [...domains];
}

export function isPreferredDomain(url: string, domains?: string[]): boolean {
  if (!domains?.length) return false;
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'http:' && protocol !== 'https:') return false;
  const host = hostname.replace(/\.$/, '');
  return domains.some(
    (domain) => host === domain || (!isIP(domain) && host.endsWith('.' + domain)),
  );
}

export const SITE_STRATEGY_MAPPINGS: SiteStrategyMapping[] = [
  {
    domains: ['shadertoy.com'],
    strategies: ['stealthy'],
    reason: 'Shadertoy is commonly protected by Cloudflare; start with StealthyFetcher.',
  },
  {
    domains: ['x.com', 'twitter.com'],
    strategies: ['stealthy'],
    reason: 'Twitter/X is a SPA and often needs StealthyFetcher plus login-state support.',
  },
];
