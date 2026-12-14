/**
 * Server-side Geo-Blocking (USA & Nepal only) and Unwanted Bot / Scanner Protection.
 *
 * Country resolution order:
 *  1. Trusted edge geolocation headers (Vercel, Cloudflare, CloudFront, LiteSpeed GeoIP)
 *  2. Client IP geolocation lookup (for Hostinger / LiteSpeed / standard Node.js hosting)
 *     with 24h in-memory caching, in-flight request deduplication, and dual-provider failover
 *     (api.country.is -> get.geojs.io) supporting both IPv4 and IPv6.
 */

export const ALLOWED_COUNTRIES = new Set(["US", "NP"]);

const COUNTRY_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours for resolved countries
const COUNTRY_CACHE_FAILURE_TTL_MS = 2 * 60 * 1000; // 2 minutes for lookup failures
const COUNTRY_CACHE_MAX_SIZE = 10_000;
const GEO_LOOKUP_TIMEOUT_MS = 2000;

interface CacheEntry {
  country: string | null;
  expiresAt: number;
}

const ipCountryCache = new Map<string, CacheEntry>();
const inFlightLookups = new Map<string, Promise<string | null>>();

// Legitimate search engines & social link previewers (never blocked by bot heuristics).
// Note: Geo-blocking still applies so spoofing User-Agent cannot bypass country restrictions.
const ALLOWED_BOT_PATTERNS: RegExp[] = [
  /googlebot/i,
  /google-inspectiontool/i,
  /adsbot-google/i,
  /mediapartners-google/i,
  /apis-google/i,
  /storebot-google/i,
  /bingbot/i,
  /msnbot/i,
  /adidxbot/i,
  /duckduckbot/i,
  /yahoo!\s*slurp/i,
  /applebot(?!-extended)/i,
  /facebookexternalhit/i,
  /twitterbot/i,
  /linkedinbot/i,
  /whatsapp/i,
  /slackbot/i,
  /discordbot/i,
  /vercel-screenshot/i,
];

// Explicit blocklist of unwanted AI scrapers, SEO crawlers, vulnerability scanners, and HTTP automation tools.
const BLOCKED_BOT_PATTERNS: RegExp[] = [
  // AI training & scraping crawlers
  /gptbot/i,
  /chatgpt-user/i,
  /oai-searchbot/i,
  /ccbot/i,
  /claudebot/i,
  /claude-web/i,
  /anthropic-ai/i,
  /google-extended/i,
  /applebot-extended/i,
  /bytespider/i,
  /bytedance/i,
  /amazonbot/i,
  /meta-externalagent/i,
  /meta-externalfetcher/i,
  /facebookbot/i,
  /perplexitybot/i,
  /perplexity-user/i,
  /diffbot/i,
  /omgilibot/i,
  /omgili/i,
  /youbot/i,
  /cohere-ai/i,
  /cohere-training-data-crawler/i,
  /ai2bot/i,
  /timpibot/i,
  /webz\.io/i,
  /img2dataset/i,
  /kangaroo bot/i,
  /pangubot/i,
  /friendlycrawler/i,
  /icc-crawler/i,
  /deepseekbot/i,
  /mistralai-user/i,

  // Aggressive SEO, backlink, & foreign scrapers
  /ahrefsbot/i,
  /ahrefssiteaudit/i,
  /semrushbot/i,
  /mj12bot/i,
  /dotbot/i,
  /blexbot/i,
  /petalbot/i,
  /dataforseobot/i,
  /seznambot/i,
  /yandex/i,
  /baiduspider/i,
  /sogou/i,
  /360spider/i,
  /zoominfobot/i,
  /barkrowler/i,
  /serpstatbot/i,
  /linkpadbot/i,
  /megaindex/i,
  /aspiegelbot/i,
  /criteobot/i,
  /mauibot/i,
  /rogerbot/i,
  /exabot/i,
  /turnitinbot/i,
  /siteauditbot/i,
  /serankingbacklinksbot/i,
  /keys-so-bot/i,
  /sentione/i,
  /babbar/i,
  /mail\.ru_bot/i,
  /qwantify/i,
  /seokicks/i,
  /surdotlybot/i,
  /sistrix/i,
  /screaming frog/i,

  // Vulnerability scanners & exploit tools
  /censys/i,
  /shodan/i,
  /zgrab/i,
  /masscan/i,
  /nmap/i,
  /nikto/i,
  /sqlmap/i,
  /wpscan/i,
  /acunetix/i,
  /nessus/i,
  /openvas/i,
  /nuclei/i,
  /gobuster/i,
  /dirbuster/i,
  /ffuf/i,
  /wfuzz/i,
  /hydra/i,
  /metasploit/i,
  /burpsuite/i,
  /havij/i,
  /netsparker/i,
  /appscan/i,
  /w3af/i,
  /arachni/i,
  /skipfish/i,
  /feroxbuster/i,

  // Automated HTTP libraries, headless scrapers, & site rippers
  /scrapy/i,
  /python-requests/i,
  /python-urllib/i,
  /\bpython\//i,
  /aiohttp/i,
  /\bhttpx\b/i,
  /go-http-client/i,
  /\bjava\//i,
  /apache-httpclient/i,
  /okhttp/i,
  /libwww-perl/i,
  /lwp-trivial/i,
  /\bwget\b/i,
  /\bcurl\//i,
  /httpie/i,
  /\baxios\//i,
  /node-fetch/i,
  /\bundici\b/i,
  /\bgot\//i,
  /guzzlehttp/i,
  /mechanize/i,
  /phantomjs/i,
  /headlesschrome/i,
  /puppeteer/i,
  /playwright/i,
  /selenium/i,
  /webdriver/i,
  /httrack/i,
  /webcopier/i,
  /offline explorer/i,
  /teleport/i,
  /emailcollector/i,
  /emailsiphon/i,
  /webstripper/i,
  /ltx71/i,
  /\bcolly\b/i,
];

// Generic catch-all for unidentified automated agents not in ALLOWED_BOT_PATTERNS
const GENERIC_BOT_PATTERN =
  /(?:(?<!cu)bot(?=\/|[\s;),_-]|$)|crawler|spider|scraper|fetcher|archiver|indexer|scanner|\bprobe\b|\bharvest(?:er)?\b|\bgrabber\b)/i;

// Common automated vulnerability / exploit scanner paths
const BLOCKED_PATH_PATTERNS: RegExp[] = [
  /^\/wp-(admin|login|content|includes|json)/i,
  /^\/xmlrpc\.php/i,
  /^\/(\.env|\.git|\.svn|\.hg|\.htaccess|\.htpasswd|\.aws|\.docker)/i,
  /^\/(phpmyadmin|pma|myadmin|adminer|cgi-bin|actuator|solr)\b/i,
  /^\/vendor\/phpunit/i,
  /\.(php|asp|aspx|jsp|cgi|sql|bak|env)$/i,
];

type RequestWithMeta = Request & {
  ip?: string;
  cf?: {
    country?: string;
  };
};

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".local")
  );
}

function isProductionRuntime(): boolean {
  return (
    typeof process !== "undefined" &&
    (process.env?.VERCEL === "1" || process.env?.NODE_ENV === "production")
  );
}

function normalizeCountryCode(value: string | null | undefined): string | null {
  const trimmed = value?.trim().toUpperCase();
  if (!trimmed) return null;
  if (/^[A-Z]{2}$/.test(trimmed) || trimmed === "T1") return trimmed;
  return null;
}

function getEdgeHeaderCountry(request: Request, isLocalDev: boolean): string | null {
  const isVercel = typeof process !== "undefined" && process.env?.VERCEL === "1";

  // 1. Vercel Edge (trusted on Vercel or local dev testing)
  if (isVercel || isLocalDev) {
    const vercelCountry = normalizeCountryCode(request.headers.get("x-vercel-ip-country"));
    if (vercelCountry) return vercelCountry;
  }

  // 2. Cloudflare (trusted when cf-ray or request.cf is present, or in local dev)
  const cfRuntimeCountry = normalizeCountryCode((request as RequestWithMeta).cf?.country);
  if (cfRuntimeCountry) return cfRuntimeCountry;

  if (request.headers.has("cf-ray") || isLocalDev) {
    const cfCountry = normalizeCountryCode(request.headers.get("cf-ipcountry"));
    if (cfCountry) return cfCountry;
  }

  // 3. AWS CloudFront (trusted when x-amz-cf-id is present, or in local dev)
  if (request.headers.has("x-amz-cf-id") || isLocalDev) {
    const cfViewerCountry = normalizeCountryCode(request.headers.get("cloudfront-viewer-country"));
    if (cfViewerCountry) return cfViewerCountry;
  }

  // 4. LiteSpeed / Hostinger GeoIP module headers (if enabled on the server)
  const litespeedCountry = normalizeCountryCode(
    request.headers.get("geoip-country-code") ?? request.headers.get("x-geoip-country"),
  );
  if (litespeedCountry) return litespeedCountry;

  return null;
}

function normalizeIp(raw: string): string | null {
  let ip = raw.trim().replace(/^"|"$/g, "");
  if (!ip) return null;

  // Handle bracketed IPv6 with optional port: [2400:1a00::1]:443
  if (ip.startsWith("[")) {
    const endBracket = ip.indexOf("]");
    if (endBracket !== -1) {
      ip = ip.slice(1, endBracket);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) {
    // Handle IPv4 with port: 202.79.32.10:54321
    ip = ip.slice(0, ip.lastIndexOf(":"));
  }

  // Strip IPv6-mapped IPv4 prefix (::ffff:202.79.32.10)
  if (ip.toLowerCase().startsWith("::ffff:")) {
    ip = ip.slice(7);
  }

  // Validate basic IPv4 or IPv6 syntax
  const isIPv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip);
  const isIPv6 = ip.includes(":") && /^[0-9a-fA-F:]+$/.test(ip);
  if (!isIPv4 && !isIPv6) return null;

  return ip.toLowerCase();
}

function isPrivateOrLoopbackIp(ip: string): boolean {
  if (
    ip === "127.0.0.1" ||
    ip === "::1" ||
    ip === "0.0.0.0" ||
    ip === "::" ||
    ip.startsWith("10.") ||
    ip.startsWith("127.") ||
    ip.startsWith("192.168.") ||
    ip.startsWith("169.254.") ||
    ip.startsWith("fc") ||
    ip.startsWith("fd") ||
    ip.startsWith("fe80:")
  ) {
    return true;
  }

  // 172.16.0.0/12
  if (ip.startsWith("172.")) {
    const secondOctet = Number(ip.split(".")[1]);
    if (secondOctet >= 16 && secondOctet <= 31) return true;
  }

  // Carrier-grade NAT 100.64.0.0/10
  if (ip.startsWith("100.")) {
    const secondOctet = Number(ip.split(".")[1]);
    if (secondOctet >= 64 && secondOctet <= 127) return true;
  }

  return false;
}

function extractClientIp(request: Request): string | null {
  const candidates: string[] = [];

  // Single-IP headers (highest priority)
  const singleHeaders = [
    "cf-connecting-ip",
    "true-client-ip",
    "x-real-ip",
    "x-litespeed-client-ip",
    "x-client-ip",
    "fastly-client-ip",
  ];

  for (const name of singleHeaders) {
    const val = request.headers.get(name);
    if (val) candidates.push(val);
  }

  // x-forwarded-for may contain multiple comma-separated IPs (leftmost = original client)
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    for (const part of xff.split(",")) {
      if (part.trim()) candidates.push(part);
    }
  }

  // RFC 7239 Forwarded header (e.g. Forwarded: for=202.79.32.10;proto=https)
  const forwarded = request.headers.get("forwarded");
  if (forwarded) {
    const matches = forwarded.matchAll(/for=([^;,\s]+)/gi);
    for (const m of matches) {
      if (m[1]) candidates.push(m[1]);
    }
  }

  // Nitro runtime populated request.ip
  const runtimeIp = (request as RequestWithMeta).ip;
  if (runtimeIp) candidates.push(runtimeIp);

  // Prefer the first valid public IP
  let fallbackPrivateIp: string | null = null;
  for (const raw of candidates) {
    const normalized = normalizeIp(raw);
    if (!normalized) continue;
    if (!isPrivateOrLoopbackIp(normalized)) {
      return normalized;
    }
    if (!fallbackPrivateIp) fallbackPrivateIp = normalized;
  }

  return fallbackPrivateIp;
}

function setCachedCountry(ip: string, country: string | null): void {
  if (ipCountryCache.size >= COUNTRY_CACHE_MAX_SIZE) {
    const oldestKey = ipCountryCache.keys().next().value;
    if (oldestKey) ipCountryCache.delete(oldestKey);
  }
  ipCountryCache.set(ip, {
    country,
    expiresAt:
      Date.now() + (country ? COUNTRY_CACHE_TTL_MS : COUNTRY_CACHE_FAILURE_TTL_MS),
  });
}

async function fetchJsonWithTimeout(url: string): Promise<Record<string, unknown> | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GEO_LOOKUP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function lookupCountryByIp(ip: string): Promise<string | null> {
  const now = Date.now();
  const cached = ipCountryCache.get(ip);
  if (cached && cached.expiresAt > now) {
    return cached.country;
  }

  const existingPromise = inFlightLookups.get(ip);
  if (existingPromise) {
    return existingPromise;
  }

  const lookupPromise = (async () => {
    try {
      const encodedIp = encodeURIComponent(ip);

      // Provider 1: api.country.is (fast Cloudflare-hosted GeoIP JSON API, IPv4 & IPv6)
      const primary = await fetchJsonWithTimeout(`https://api.country.is/${encodedIp}`);
      const primaryCountry = normalizeCountryCode(
        typeof primary?.country === "string" ? primary.country : null,
      );
      if (primaryCountry) {
        setCachedCountry(ip, primaryCountry);
        return primaryCountry;
      }

      // Provider 2: get.geojs.io fallback (IPv4 & IPv6)
      const fallback = await fetchJsonWithTimeout(
        `https://get.geojs.io/v1/ip/country/${encodedIp}.json`,
      );
      const fallbackCountry = normalizeCountryCode(
        typeof fallback?.country === "string" ? fallback.country : null,
      );
      if (fallbackCountry) {
        setCachedCountry(ip, fallbackCountry);
        return fallbackCountry;
      }

      setCachedCountry(ip, null);
      return null;
    } finally {
      inFlightLookups.delete(ip);
    }
  })();

  inFlightLookups.set(ip, lookupPromise);
  return lookupPromise;
}

export function isBlockedScannerPath(pathname: string): boolean {
  return BLOCKED_PATH_PATTERNS.some((pattern) => pattern.test(pathname));
}

export function isUnwantedBot(userAgent: string | null): boolean {
  const ua = (userAgent ?? "").trim();

  // Block missing or suspiciously short User-Agent headers
  if (ua.length < 5) {
    return true;
  }

  // Always check explicit blocklist first (so e.g. Applebot-Extended or Google-Extended are blocked)
  if (BLOCKED_BOT_PATTERNS.some((pattern) => pattern.test(ua))) {
    return true;
  }

  // Permit known legitimate search engines and social preview bots
  if (ALLOWED_BOT_PATTERNS.some((pattern) => pattern.test(ua))) {
    return false;
  }

  // Block any other unidentified bot/crawler/scraper/scanner
  if (GENERIC_BOT_PATTERN.test(ua)) {
    return true;
  }

  return false;
}

function renderBlockedHtml(reason: "geo" | "bot", country?: string | null): string {
  const isGeo = reason === "geo";
  const title = isGeo ? "Access Restricted" : "Automated Access Blocked";
  const heading = isGeo
    ? "Service Unavailable in Your Region"
    : "Access Denied";
  const message = isGeo
    ? "R&amp;E Electrical Contractor Corp's website is currently accessible only from the United States and Nepal. If you are located in the US or Nepal and using a VPN or proxy, please disable it and refresh."
    : "Automated scraping, scanning, or unauthorized bot traffic is not permitted on this website.";
  const safeCountry =
    country && /^[A-Z]{2}$/.test(country) && country !== "XX" && country !== "T1"
      ? country
      : null;
  const badge = isGeo
    ? `Region Restricted${safeCountry ? ` (${safeCountry})` : ""}`
    : "Security Policy";

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${title} | R&amp;E Electrical Contractor Corp</title>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex, nofollow" />
    <style>
      body {
        font: 15px/1.6 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #0f172a;
        color: #f8fafc;
        display: grid;
        place-items: center;
        min-height: 100vh;
        margin: 0;
        padding: 1.5rem;
      }
      .card {
        max-width: 32rem;
        width: 100%;
        text-align: center;
        padding: 2.25rem 2rem;
        background: rgba(255, 255, 255, 0.04);
        border: 1px solid rgba(255, 255, 255, 0.1);
        border-radius: 1.25rem;
        box-shadow: 0 20px 50px rgba(0, 0, 0, 0.4);
      }
      .badge {
        display: inline-block;
        padding: 0.3rem 0.75rem;
        border-radius: 9999px;
        background: rgba(255, 107, 0, 0.14);
        border: 1px solid rgba(255, 107, 0, 0.35);
        color: #ff8533;
        font-size: 0.72rem;
        font-weight: 700;
        letter-spacing: 0.12em;
        text-transform: uppercase;
        margin-bottom: 1rem;
      }
      h1 {
        font-size: 1.5rem;
        font-weight: 800;
        margin: 0 0 0.75rem;
        letter-spacing: -0.02em;
      }
      p {
        color: #94a3b8;
        margin: 0 0 1.5rem;
        font-size: 0.95rem;
      }
      .contact {
        padding-top: 1.25rem;
        border-top: 1px solid rgba(255, 255, 255, 0.08);
        font-size: 0.85rem;
        color: #cbd5e1;
      }
      .contact a {
        color: #ff8533;
        font-weight: 700;
        text-decoration: none;
      }
      .contact a:hover {
        text-decoration: underline;
      }
    </style>
  </head>
  <body>
    <main class="card">
      <div class="badge">${badge}</div>
      <h1>${heading}</h1>
      <p>${message}</p>
      <div class="contact">
        Need assistance? Call <a href="tel:+17863075933">(786) 307-5933</a>
      </div>
    </main>
  </body>
</html>`;
}

function buildBlockedResponse(
  request: Request,
  reason: "geo" | "bot",
  country?: string | null,
): Response {
  const url = new URL(request.url);
  const accept = request.headers.get("accept") ?? "";
  const wantsJson =
    url.pathname.startsWith("/api/") ||
    (accept.includes("application/json") && !accept.includes("text/html"));

  const baseHeaders: Record<string, string> = {
    "cache-control": "private, no-store, no-cache, must-revalidate",
    "x-robots-tag": "noindex, nofollow",
    vary: "User-Agent, x-vercel-ip-country, cf-ipcountry, x-forwarded-for",
  };

  if (wantsJson) {
    return new Response(
      JSON.stringify({
        error: "Forbidden",
        reason:
          reason === "geo"
            ? "Access is restricted to the United States and Nepal."
            : "Unwanted automated traffic is not permitted.",
      }),
      {
        status: 403,
        headers: {
          ...baseHeaders,
          "content-type": "application/json; charset=utf-8",
        },
      },
    );
  }

  return new Response(renderBlockedHtml(reason, country), {
    status: 403,
    headers: {
      ...baseHeaders,
      "content-type": "text/html; charset=utf-8",
    },
  });
}

/**
 * Evaluates an incoming Request against scanner-path, unwanted-bot, and geo rules.
 * Returns a 403 Response if blocked, or `null` if the request is allowed.
 */
export async function enforceAccessControl(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const pathname = url.pathname;

  // Allow robots.txt so polite bots can read our disallow rules
  if (pathname === "/robots.txt") {
    return null;
  }

  // 1. Block known exploit / vulnerability scanner paths immediately
  if (isBlockedScannerPath(pathname)) {
    return buildBlockedResponse(request, "bot");
  }

  // 2. Block unwanted bots, scrapers, scanners, and empty User-Agents
  const userAgent = request.headers.get("user-agent");
  if (isUnwantedBot(userAgent)) {
    return buildBlockedResponse(request, "bot");
  }

  // 3. Enforce Country Allowlist: ONLY USA (US) and Nepal (NP)
  const isLocalDev = isLocalHostname(url.hostname) || !isProductionRuntime();

  // 3a. Check trusted edge geolocation headers first (0ms)
  let country = getEdgeHeaderCountry(request, isLocalDev);

  // 3b. If no edge country header (e.g. Hostinger LiteSpeed), resolve from client IP
  if (!country) {
    const clientIp = extractClientIp(request);

    if (!clientIp || isPrivateOrLoopbackIp(clientIp)) {
      // Allow localhost / internal health checks when no public IP is present
      if (isLocalDev || !clientIp || isPrivateOrLoopbackIp(clientIp)) {
        return null;
      }
    } else {
      country = await lookupCountryByIp(clientIp);
    }
  }

  if (country) {
    if (!ALLOWED_COUNTRIES.has(country)) {
      return buildBlockedResponse(request, "geo", country);
    }
    return null;
  }

  // If external GeoIP providers were transiently unreachable on a non-edge host,
  // avoid false-blocking legitimate US/Nepal users.
  return null;
}
