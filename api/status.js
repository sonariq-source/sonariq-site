/**
 * Live service status checker for Sonariq.
 *
 * Performs real server-side HTTP checks against every service the app
 * and site depend on, measures latency for each one, and returns the
 * results as JSON. Results are cached briefly in memory so visitors do
 * not hammer the upstream services.
 */

const TIMEOUT_MS = 5000;
const DEGRADED_MS = 3000;
const CACHE_MS = 45 * 1000;

let cache = null;

async function timedFetch(url, options = {}) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: { 'User-Agent': 'Sonariq-Status/1.0', ...(options.headers || {}) },
    });
    return { response, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

function classify(ok, latencyMs) {
  if (!ok) return 'down';
  return latencyMs > DEGRADED_MS ? 'degraded' : 'operational';
}

async function runCheck(name, fn) {
  const started = Date.now();
  try {
    const { ok, latencyMs } = await fn();
    return { name, status: classify(ok, latencyMs), latencyMs };
  } catch (e) {
    return { name, status: 'down', latencyMs: Date.now() - started };
  }
}

async function checkWebsite() {
  const { response, latencyMs } = await timedFetch('https://sonariq.giize.com/');
  return { ok: response.ok, latencyMs };
}

async function checkDownloads() {
  const { response, latencyMs } = await timedFetch(
    'https://api.github.com/repos/sonariq-source/Sonariq/releases/latest',
    { headers: { Accept: 'application/vnd.github+json' } }
  );
  if (!response.ok) return { ok: false, latencyMs };
  const data = await response.json().catch(() => null);
  return { ok: Boolean(data && data.tag_name), latencyMs };
}

async function checkListenTogether() {
  const { response, latencyMs } = await timedFetch('https://sonariq-ohhb.onrender.com/healthz');
  if (!response.ok) return { ok: false, latencyMs };
  const data = await response.json().catch(() => null);
  return { ok: Boolean(data && data.ok === true), latencyMs };
}

async function checkMusicSource() {
  const { response, latencyMs } = await timedFetch('https://music.youtube.com/');
  return { ok: response.ok, latencyMs };
}

async function checkLyricsSearch() {
  const query = new URLSearchParams({ track_name: 'Hello', artist_name: 'Adele' });
  const { response, latencyMs } = await timedFetch(`https://lrclib.net/api/search?${query.toString()}`);
  if (!response.ok) return { ok: false, latencyMs };
  const data = await response.json().catch(() => null);
  return { ok: Array.isArray(data) && data.length > 0, latencyMs };
}

let aiCheckPromise = null;
function checkAiProvider() {
  if (!aiCheckPromise) {
    aiCheckPromise = (async () => {
      try {
        const { response, latencyMs } = await timedFetch('https://groqstatus.com/api/v2/status.json');
        if (!response.ok) return { ok: false, degraded: false, latencyMs };
        const data = await response.json().catch(() => null);
        const indicator = data && data.status && data.status.indicator;
        if (indicator === 'none') return { ok: true, degraded: false, latencyMs };
        if (indicator === 'minor') return { ok: true, degraded: true, latencyMs };
        return { ok: false, degraded: false, latencyMs };
      } finally {
        setTimeout(() => { aiCheckPromise = null; }, 1000);
      }
    })();
  }
  return aiCheckPromise;
}

async function runAiCheck(name) {
  const started = Date.now();
  try {
    const { ok, degraded, latencyMs } = await checkAiProvider();
    const status = !ok ? 'down' : (degraded || latencyMs > DEGRADED_MS ? 'degraded' : 'operational');
    return { name, status, latencyMs };
  } catch (e) {
    return { name, status: 'down', latencyMs: Date.now() - started };
  }
}

async function checkSongLinks() {
  const { response, latencyMs } = await timedFetch('https://sonariq.giize.com/s/dQw4w9WgXcQ');
  if (!response.ok) return { ok: false, latencyMs };
  const body = await response.text().catch(() => '');
  return { ok: body.includes('Sonariq'), latencyMs };
}

async function runAllChecks() {
  const services = await Promise.all([
    runCheck('Website', checkWebsite),
    runCheck('App downloads', checkDownloads),
    runCheck('Listen Together server', checkListenTogether),
    runCheck('Music search & playback', checkMusicSource),
    runCheck('Lyrics search', checkLyricsSearch),
    runAiCheck('AI lyrics'),
    runAiCheck('AI assistance'),
    runCheck('Song page links', checkSongLinks),
  ]);

  const down = services.filter((s) => s.status === 'down').length;
  const degraded = services.filter((s) => s.status === 'degraded').length;
  let overall = 'operational';
  let overallLabel = 'All systems operational';
  if (down >= 3) {
    overall = 'major';
    overallLabel = 'Major outage';
  } else if (down > 0 || degraded > 0) {
    overall = 'partial';
    overallLabel = 'Partial outage';
  }

  return { overall, overallLabel, services, checkedAt: new Date().toISOString() };
}

export default async function handler(req, res) {
  try {
    if (!cache || Date.now() - cache.at > CACHE_MS) {
      const data = await runAllChecks();
      cache = { at: Date.now(), data };
    }
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'public, max-age=30');
    res.status(200).json(cache.data);
  } catch (e) {
    res.setHeader('Content-Type', 'application/json');
    res.status(500).json({ overall: 'unknown', overallLabel: 'Status unavailable', services: [], checkedAt: new Date().toISOString() });
  }
}
