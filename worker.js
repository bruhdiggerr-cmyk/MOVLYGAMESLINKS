export default {
  async fetch(request, env, ctx) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const jsonResponse = (payload, status = 200) =>
      new Response(JSON.stringify(payload, null, 2), {
        status,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          ...corsHeaders,
        },
      });

    try {
      let targetUrl = "";
      let filter = "all";

      if (request.method === "POST") {
        let body = {};
        try {
          body = await request.json();
        } catch (_) {
          return jsonResponse({ error: "Invalid JSON body" }, 400);
        }
        targetUrl = (body.url || body.target || "").toString().trim();
        filter = normalizeFilter(body.filter || body.schoolFilter || "all");
      } else {
        const reqUrl = new URL(request.url);
        targetUrl = (reqUrl.searchParams.get("url") || reqUrl.searchParams.get("target") || "").trim();
        filter = normalizeFilter(reqUrl.searchParams.get("filter") || reqUrl.searchParams.get("schoolFilter") || "all");
      }

      if (!targetUrl) {
        return jsonResponse({ error: "Missing 'url' parameter" }, 400);
      }

      if (!/^https?:\/\//i.test(targetUrl)) {
        targetUrl = "https://" + targetUrl;
      }

      let parsed;
      try {
        parsed = new URL(targetUrl);
      } catch (_) {
        return jsonResponse({ error: "Malformed target URL" }, 400);
      }

      const hostname = parsed.hostname.toLowerCase();
      if (!hostname || hostname === "localhost" || isPrivateIP(hostname)) {
        return jsonResponse({ error: "Invalid or restricted target hostname" }, 400);
      }

      // 1. DNS-over-HTTPS (DoH) Filtering Checks
      const dohResults = await runDoHChecks(hostname);

      // 2. Categorization & Live HTTP Inspection
      const httpInspection = await runHttpInspection(parsed.toString());

      // 3. Filter-Specific Blocklists & Regex Rules
      const ruleEvaluation = evaluateFilterRules(parsed, hostname, httpInspection, dohResults);

      // Build per-filter breakdown for all supported school filters
      const filtersToEvaluate = ["goguardian", "lightspeed", "securly", "linewize", "cisco_umbrella"];
      const perFilterBreakdown = {};

      for (const fKey of filtersToEvaluate) {
        const dnsFlags = dohResults.flagsByFilter[fKey] || [];
        const ruleHits = ruleEvaluation.hitsByFilter[fKey] || [];
        const httpFlags = httpInspection.blockSignals || [];

        let fStatus = "unblocked";
        let fReason = "No block signals detected";
        let fCategory = httpInspection.detectedCategory || ruleEvaluation.inferredCategory || "Uncategorized";

        if (dnsFlags.length > 0 || ruleHits.length > 0 || httpFlags.length > 0) {
          fStatus = "blocked";
          const reasons = [...dnsFlags, ...ruleHits, ...httpFlags];
          fReason = reasons.join("; ");
        } else if (httpInspection.unreachable && dohResults.allNxdomain) {
          fStatus = "unknown";
          fReason = "Domain did not resolve in DNS and live HTTP probe failed";
          fCategory = "Unknown / Unreachable";
        } else if (fCategory === "Uncategorized") {
          fStatus = "unknown";
          fReason = "No category or block signature matched";
        }

        perFilterBreakdown[fKey] = {
          status: fStatus,
          category: fCategory,
          reason: fReason,
          dnsFlags,
          ruleHits,
        };
      }

      // Determine overall status & category based on requested filter (or across all filters)
      let overallStatus = "unknown";
      let overallCategory = httpInspection.detectedCategory || ruleEvaluation.inferredCategory || "Uncategorized";
      let blockReason = null;

      if (filter === "all") {
        const blockedEntries = Object.entries(perFilterBreakdown).filter(([, v]) => v.status === "blocked");
        const unblockedEntries = Object.entries(perFilterBreakdown).filter(([, v]) => v.status === "unblocked");

        if (blockedEntries.length > 0) {
          overallStatus = "blocked";
          blockReason = blockedEntries
            .map(([k, v]) => `${formatFilterLabel(k)}: ${v.reason}`)
            .join(" | ");
        } else if (unblockedEntries.length > 0) {
          overallStatus = "unblocked";
        } else {
          overallStatus = "unknown";
          blockReason = "Unable to confirm categorization or reachability";
        }
      } else {
        const selected = perFilterBreakdown[filter] || perFilterBreakdown.goguardian;
        overallStatus = selected.status;
        overallCategory = selected.category || overallCategory;
        blockReason = selected.status === "blocked" ? selected.reason : (selected.status === "unknown" ? selected.reason : null);
      }

      return jsonResponse({
        url: parsed.toString(),
        hostname,
        filter,
        status: overallStatus,
        category: overallCategory,
        reason: blockReason,
        doh: dohResults.summary,
        http: {
          reachable: !httpInspection.unreachable,
          statusCode: httpInspection.statusCode,
          finalUrl: httpInspection.finalUrl,
          redirected: httpInspection.redirected,
          serverHeader: httpInspection.serverHeader,
          blockPageDetected: httpInspection.blockSignals.length > 0,
          blockSignals: httpInspection.blockSignals,
          publicLookupSources: httpInspection.publicLookupSources,
        },
        rulesMatched: ruleEvaluation.allHits,
        perFilter: perFilterBreakdown,
        checkedAt: new Date().toISOString(),
      });
    } catch (err) {
      return jsonResponse(
        {
          error: "Worker check failed",
          details: err && err.message ? err.message : String(err),
        },
        500
      );
    }
  },
};

function normalizeFilter(raw) {
  const clean = String(raw || "all")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_");
  if (clean === "cisco" || clean === "umbrella" || clean === "cisco_umbrella" || clean === "opendns") {
    return "cisco_umbrella";
  }
  if (["goguardian", "lightspeed", "securly", "linewize", "all", "check_all"].includes(clean)) {
    return clean === "check_all" ? "all" : clean;
  }
  return "all";
}

function formatFilterLabel(key) {
  const labels = {
    goguardian: "GoGuardian",
    lightspeed: "Lightspeed",
    securly: "Securly",
    linewize: "Linewize",
    cisco_umbrella: "Cisco Umbrella",
  };
  return labels[key] || key;
}

function isPrivateIP(host) {
  return (
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host === "0.0.0.0" ||
    host === "::1"
  );
}

const SINKHOLE_IPS = new Set([
  "0.0.0.0",
  "127.0.0.1",
  "146.112.61.104",
  "146.112.61.105",
  "146.112.61.106",
  "146.112.61.107",
  "146.112.61.108",
  "146.112.61.110",
  "185.228.168.168",
  "185.228.169.168",
  "185.228.168.10",
  "185.228.169.11",
]);

async function querySingleDoH(endpoint, hostname, resolverName, mappedFilters) {
  try {
    const url = `${endpoint}?name=${encodeURIComponent(hostname)}&type=A`;
    const resp = await fetch(url, {
      headers: { Accept: "application/dns-json" },
      cf: { cacheTtl: 60, cacheEverything: true },
    });
    if (!resp.ok) {
      return { resolver: resolverName, ok: false, status: resp.status, answers: [], flags: [] };
    }
    const data = await resp.json();
    const isNxdomain = data.Status === 3;
    const answers = Array.isArray(data.Answer)
      ? data.Answer.filter((a) => a.type === 1).map((a) => String(a.data).trim())
      : [];

    const flags = [];
    if (isNxdomain) {
      flags.push(`${resolverName}: NXDOMAIN`);
    }
    for (const ip of answers) {
      if (SINKHOLE_IPS.has(ip) || ip.startsWith("146.112.61.")) {
        flags.push(`${resolverName}: sinkholed/blocked IP (${ip})`);
      }
    }

    return {
      resolver: resolverName,
      mappedFilters,
      ok: true,
      nxdomain: isNxdomain,
      answers,
      flags,
    };
  } catch (err) {
    return {
      resolver: resolverName,
      mappedFilters,
      ok: false,
      error: err && err.message ? err.message : "DoH query error",
      answers: [],
      flags: [],
    };
  }
}

async function runDoHChecks(hostname) {
  const resolvers = [
    {
      name: "Cloudflare Security DNS (1.1.1.2)",
      endpoint: "https://security.cloudflare-dns.com/dns-query",
      filters: ["goguardian", "lightspeed", "securly", "linewize", "cisco_umbrella"],
    },
    {
      name: "CleanBrowsing Family Filter",
      endpoint: "https://doh.cleanbrowsing.org/doh/family-filter",
      filters: ["goguardian", "lightspeed", "securly", "linewize"],
    },
    {
      name: "OpenDNS / Cisco Umbrella FamilyShield",
      endpoint: "https://doh.familyshield.opendns.com/dns-query",
      filters: ["cisco_umbrella", "linewize"],
    },
  ];

  const results = await Promise.all(
    resolvers.map((r) => querySingleDoH(r.endpoint, hostname, r.name, r.filters))
  );

  const flagsByFilter = {
    goguardian: [],
    lightspeed: [],
    securly: [],
    linewize: [],
    cisco_umbrella: [],
  };

  for (const res of results) {
    if (!res.flags || res.flags.length === 0) continue;
    for (const f of res.mappedFilters || []) {
      flagsByFilter[f].push(...res.flags);
    }
  }

  const okResults = results.filter((r) => r.ok);
  const allNxdomain = okResults.length > 0 && okResults.every((r) => r.nxdomain);

  return {
    summary: results,
    flagsByFilter,
    allNxdomain,
  };
}

const BLOCK_PAGE_PATTERNS = [
  /goguardian/i,
  /lightspeed\s*systems/i,
  /securly\s*(filter|block|blocked)/i,
  /linewize/i,
  /cisco\s*umbrella/i,
  /access\s*denied.*(filter|policy|administrator|school)/i,
  /this\s*(site|page|website)\s*(is|has\s*been)\s*blocked/i,
  /web\s*filter\s*violation/i,
  /content\s*filter/i,
];

async function runHttpInspection(targetUrl) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 7000);

  let statusCode = null;
  let finalUrl = targetUrl;
  let redirected = false;
  let serverHeader = null;
  let unreachable = false;
  const blockSignals = [];
  let detectedCategory = null;
  const publicLookupSources = [];

  try {
    const resp = await fetch(targetUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "X-Requested-With": "MovlyLinks-FilterCheck",
      },
    });

    statusCode = resp.status;
    finalUrl = resp.url || targetUrl;
    redirected = finalUrl !== targetUrl;
    serverHeader = resp.headers.get("server") || null;

    // Check response & redirect headers for known filter block headers
    const filterHeaders = [
      "x-securly-blocked",
      "x-goguardian-blocked",
      "x-lightspeed-blocked",
      "x-linewize-blocked",
      "x-opendns-blocked",
    ];
    for (const h of filterHeaders) {
      if (resp.headers.get(h)) {
        blockSignals.push(`Response header ${h} present`);
      }
    }

    if (redirected) {
      const lowerFinal = finalUrl.toLowerCase();
      if (
        lowerFinal.includes("block") ||
        lowerFinal.includes("securly.com/blocked") ||
        lowerFinal.includes("goguardian.com/block") ||
        lowerFinal.includes("opendns.com") ||
        lowerFinal.includes("lightspeed")
      ) {
        blockSignals.push(`Redirected to block/filter page (${finalUrl})`);
      }
    }

    if (statusCode === 403 || statusCode === 451) {
      blockSignals.push(`HTTP ${statusCode} response`);
    }

    const contentType = (resp.headers.get("content-type") || "").toLowerCase();
    if (contentType.includes("text/html") || contentType.includes("text/plain") || !contentType) {
      const text = await resp.text();
      const snippet = text.slice(0, 20000);

      for (const pat of BLOCK_PAGE_PATTERNS) {
        if (pat.test(snippet)) {
          blockSignals.push(`Body matched filter signature: ${pat.source}`);
        }
      }

      // Inspect meta tags or title for categorization clues
      const titleMatch = snippet.match(/<title[^>]*>([^<]{1,160})<\/title>/i);
      const descMatch = snippet.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,240})["']/i);
      const combinedMeta = `${titleMatch ? titleMatch[1] : ""} ${descMatch ? descMatch[1] : ""}`.toLowerCase();

      if (/(unblocked|proxy|bypass|uv|ultraviolet|rammerhead|interstellar|games?|arcade|emulator|flash|1v1|roblox)/i.test(combinedMeta)) {
        detectedCategory = "Games / Unblocked / Proxy";
      } else if (/(learn|education|math|coding|html|css|javascript|ixl|study|school)/i.test(combinedMeta)) {
        detectedCategory = "Education / Reference";
      }
    }
  } catch (err) {
    unreachable = true;
    blockSignals.push(`HTTP fetch error: ${err && err.name === "AbortError" ? "Timeout" : (err && err.message) || "Failed"}`);
  } finally {
    clearTimeout(timeoutId);
  }

  // Optional lightweight public categorization/reputation check (e.g., URLhaus API lookup for known malicious/abused hosts)
  try {
    const parsedHost = new URL(targetUrl).hostname;
    const urlhausResp = await fetch("https://urlhaus-api.abuse.ch/v1/host/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `host=${encodeURIComponent(parsedHost)}`,
    });
    if (urlhausResp.ok) {
      const uData = await urlhausResp.json();
      publicLookupSources.push({ source: "abuse.ch URLhaus", query_status: uData.query_status || "unknown" });
      if (uData.query_status === "listed") {
        blockSignals.push("Listed on abuse.ch URLhaus threat feed");
        if (!detectedCategory) detectedCategory = "Security Risk / Malware";
      }
    }
  } catch (_) {
    // Non-fatal if external lookup fails or times out
  }

  return {
    unreachable,
    statusCode,
    finalUrl,
    redirected,
    serverHeader,
    blockSignals,
    detectedCategory,
    publicLookupSources,
  };
}

function evaluateFilterRules(parsedUrl, hostname, httpInspection, dohResults) {
  const fullUrl = parsedUrl.toString().toLowerCase();
  const pathAndQuery = (parsedUrl.pathname + parsedUrl.search).toLowerCase();

  const hitsByFilter = {
    goguardian: [],
    lightspeed: [],
    securly: [],
    linewize: [],
    cisco_umbrella: [],
  };

  const allHits = [];
  let inferredCategory = null;

  // Common proxy / unblocked / bypass patterns
  const proxyOrUnblockedRegex = /(proxy|unblock|uv|ultraviolet|rammerhead|interstellar|wisp|bare|corrosion|holy-unblocker|ludicrous)/i;
  const gamesRegex = /(games?|arcade|play|emulator|flash|ubg|movly|1v1|roblox|fnaf|undertale|geometry-dash)/i;
  const suspiciousFreeTldRegex = /\.(tk|ml|ga|cf|gq|top|xyz|click|surf|rest|monster)$/i;

  if (proxyOrUnblockedRegex.test(hostname) || proxyOrUnblockedRegex.test(pathAndQuery)) {
    inferredCategory = "Proxy / Filter Evasion";
    const msg = "Matched proxy/unblocker keyword pattern";
    allHits.push(msg);
    hitsByFilter.goguardian.push(msg);
    hitsByFilter.lightspeed.push(msg);
    hitsByFilter.securly.push(msg);
    hitsByFilter.linewize.push(msg);
  }

  if (gamesRegex.test(hostname) || gamesRegex.test(pathAndQuery)) {
    if (!inferredCategory) inferredCategory = "Games";
    const msg = "Matched gaming/arcade URL pattern";
    allHits.push(msg);
    hitsByFilter.goguardian.push(msg);
    hitsByFilter.lightspeed.push(msg);
    hitsByFilter.securly.push(msg);
  }

  if (suspiciousFreeTldRegex.test(hostname)) {
    const msg = "Matched high-risk/free TLD pattern";
    allHits.push(msg);
    hitsByFilter.cisco_umbrella.push(msg);
    hitsByFilter.linewize.push(msg);
    hitsByFilter.securly.push(msg);
  }

  // Filter-specific heuristic signatures
  if (/\.surge\.sh$/i.test(hostname)) {
    const msg = "Surge.sh static deployment subdomain (often flagged by aggressive school filters)";
    allHits.push(msg);
    hitsByFilter.goguardian.push(msg);
    hitsByFilter.lightspeed.push(msg);
  }

  if (/\.(xo\.je|22web\.org|site\.je|fanclub\.rocks|html-5\.me)$/i.test(hostname)) {
    const msg = "Free/niche web hosting TLD rule match";
    allHits.push(msg);
    hitsByFilter.securly.push(msg);
    hitsByFilter.lightspeed.push(msg);
    hitsByFilter.linewize.push(msg);
  }

  if (/(discord|reddit|tiktok|twitch|4chan|kick)/i.test(hostname)) {
    if (!inferredCategory) inferredCategory = "Social Media / Chat";
    const msg = "Matched social media / real-time chat domain rule";
    allHits.push(msg);
    hitsByFilter.goguardian.push(msg);
    hitsByFilter.lightspeed.push(msg);
    hitsByFilter.securly.push(msg);
    hitsByFilter.linewize.push(msg);
  }

  if (/(ixl|neocities|coding|html|css|js-learning|education)/i.test(fullUrl) && !inferredCategory) {
    inferredCategory = "Educational / Web Dev";
  }

  return {
    hitsByFilter,
    allHits,
    inferredCategory,
  };
}
