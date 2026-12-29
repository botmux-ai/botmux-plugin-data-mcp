import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

const TEST_EXCEPTION_PATTERN = /^host=([^;]+);ip=([^;]+);expires=(\d{4}-\d{2}-\d{2})$/;
const MAX_TEST_EXCEPTION_DAYS = 60;
const DNS_HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const DOH_URL = 'https://dns.alidns.com/resolve';
const DOH_TIMEOUT_MS = 2_000;
const DOH_MAX_BYTES = 16 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

export function isPrivateModelAddress(address) {
  const family = isIP(address);
  if (family === 4) {
    const octets = address.split('.').map(Number);
    return octets[0] === 127
      || octets[0] === 10
      || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
      || (octets[0] === 192 && octets[1] === 168);
  }
  if (family === 6) {
    const normalized = address.toLowerCase();
    return normalized === '::1' || normalized.startsWith('fc') || normalized.startsWith('fd');
  }
  return false;
}

export function isProxyFakeIpAddress(address) {
  if (isIP(address) !== 4) return false;
  const octets = address.split('.').map(Number);
  return octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

export function parseResultModelTestException(value, now = Date.now()) {
  if (typeof value !== 'string' || !value) return null;
  const match = value.match(TEST_EXCEPTION_PATTERN);
  if (!match) return null;
  const [, hostname, address, expires] = match;
  if (
    hostname !== hostname.toLowerCase()
    || hostname.includes('*')
    || hostname.includes('/')
    || isIP(hostname)
    || !DNS_HOSTNAME.test(hostname)
    || !isIP(address)
    || isPrivateModelAddress(address)
    || isProxyFakeIpAddress(address)
  ) {
    return null;
  }
  const [year, month, day] = expires.split('-').map(Number);
  const expiryDay = Date.UTC(year, month - 1, day);
  const expiresAt = expiryDay + DAY_MS;
  const current = new Date(now);
  const currentDay = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate());
  const normalized = new Date(expiryDay).toISOString().slice(0, 10);
  if (
    normalized !== expires
    || !Number.isFinite(expiresAt)
    || now >= expiresAt
    || expiryDay - currentDay > MAX_TEST_EXCEPTION_DAYS * DAY_MS
  ) {
    return null;
  }
  return { hostname, address, expiresAt };
}

function dnsName(value) {
  const name = typeof value === 'string' ? value.toLowerCase().replace(/\.$/, '') : '';
  if (name.trim() !== name || !DNS_HOSTNAME.test(name) || isIP(name)) throw new Error('invalid DNS name');
  return name;
}

async function lookupDoh(hostname, type, family, signal) {
  const url = new URL(DOH_URL);
  url.searchParams.set('name', hostname);
  url.searchParams.set('type', String(type));
  const response = await fetch(url, {
    headers: { accept: 'application/dns-json' },
    credentials: 'omit',
    redirect: 'error',
    signal,
  });
  if (response.status !== 200 || !response.body) throw new Error('invalid DNS HTTP response');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > DOH_MAX_BYTES) throw new Error('oversized DNS response');
    chunks.push(chunk);
  }

  const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const questions = Array.isArray(message.Question) ? message.Question : [message.Question];
  const answers = Object.hasOwn(message, 'Answer') ? message.Answer : [];
  if (message.Status !== 0 || message.TC !== false || questions.length !== 1
    || questions[0]?.type !== type || dnsName(questions[0]?.name) !== hostname || !Array.isArray(answers)) {
    throw new Error('invalid DNS response');
  }

  const aliases = new Map();
  const addresses = [];
  for (const answer of answers) {
    const owner = dnsName(answer?.name);
    if (answer.type === 5 && !aliases.has(owner)) {
      aliases.set(owner, dnsName(answer.data));
      continue;
    }
    const address = answer.data;
    if (answer.type !== type || isIP(address) !== family || !isPrivateModelAddress(address)
      || address.startsWith('127.') || address === '::1' || address.includes('%')) {
      throw new Error('unsafe DNS answer');
    }
    addresses.push({ owner, address, family });
  }

  // Use only a chain rooted at the original name. A CNAME target may share
  // the response, but must never cause a second lookup.
  const visited = new Set();
  let owner = hostname;
  while (aliases.has(owner)) {
    if (visited.has(owner)) throw new Error('cyclic DNS alias');
    visited.add(owner);
    owner = aliases.get(owner);
  }
  if (aliases.size !== visited.size || addresses.some(entry => entry.owner !== owner)) {
    throw new Error('unrelated DNS answer');
  }
  return addresses;
}

async function resolveProxyFakeIp(hostname, { deadlineMs = Infinity, signal }) {
  const name = dnsName(hostname);
  const deadline = Math.min(Date.now() + DOH_TIMEOUT_MS, deadlineMs);
  if (signal?.aborted || Date.now() >= deadline) throw new Error('DNS resolution cancelled');
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, Math.max(0, deadline - Date.now()));
  try {
    // A negative answer for one family is fine, but both queries must finish
    // and every returned address must be private before we can pin either one.
    const answers = await Promise.all([
      lookupDoh(name, 1, 4, controller.signal),
      lookupDoh(name, 28, 6, controller.signal),
    ]);
    const first = answers[0][0] ?? answers[1][0];
    if (!first || controller.signal.aborted || Date.now() >= deadline) throw new Error('no usable DNS answer');
    // A hostname-based HTTP pool must not bypass a newly validated IP.
    return { address: first.address, family: first.family, testExceptionUsed: false, dohUsed: true };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
    abort();
  }
}

export async function resolvePrivateModelAddress(hostname, lookup = dnsLookup, options = {}) {
  const results = await lookup(hostname, { all: true, verbatim: true });
  if (results.length && results.every(result => isPrivateModelAddress(result.address))) {
    return { ...results[0], testExceptionUsed: false };
  }
  const exception = parseResultModelTestException(options.testException, options.now ?? Date.now());
  if (
    exception
    && hostname === exception.hostname
    && results.length === 1
    && results[0].address === exception.address
    && !isPrivateModelAddress(results[0].address)
    && !isProxyFakeIpAddress(results[0].address)
  ) {
    await options.onTestExceptionUsed?.(hostname);
    return { ...results[0], testExceptionUsed: true };
  }
  if (results.length && results.every(result => isProxyFakeIpAddress(result.address))) {
    try {
      return await resolveProxyFakeIp(hostname, options);
    } catch {
      // DNS failures cannot authorize a connection or expose resolver details.
    }
  }
  throw new Error('result_model_network_not_private');
}

export function pinnedModelLookup(address, family) {
  return (_hostname, options, callback) => {
    if (options && typeof options === 'object' && options.all === true) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}
