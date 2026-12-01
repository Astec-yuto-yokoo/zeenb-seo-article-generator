/**
 * Gemini グラウンディングの出典URL（grounding-api-redirect）を実URLへ解決する
 *
 * Gemini の groundingChunks[].web.uri は
 *   https://vertexaisearch.cloud.google.com/grounding-api-redirect/...
 * というリダイレクトURLで返り、記事の出典リンクには使えない。
 * ブラウザからは CORS でリダイレクト先を読めないため、サーバー側で Location ヘッダーを読む。
 *
 * SSRF 対策: 上記プレフィックスのURLだけを受け付ける。
 */
const fetch = require("node-fetch");

const ALLOWED_PREFIX = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/";
const MAX_URLS = 50;
const TIMEOUT_MS = 10000;

const cache = new Map();

async function resolveOne(url) {
  if (typeof url !== "string" || url.indexOf(ALLOWED_PREFIX) !== 0) {
    return "";
  }
  if (cache.has(url)) {
    return cache.get(url);
  }

  const controller = new AbortController();
  const timer = setTimeout(function () {
    controller.abort();
  }, TIMEOUT_MS);

  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: controller.signal,
    });
    const location = response.headers.get("location") || "";
    const resolved = /^https?:\/\//i.test(location) ? location : "";
    cache.set(url, resolved);
    return resolved;
  } catch (error) {
    console.warn("⚠️ resolve-redirects: 解決失敗", error && error.message ? error.message : error);
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function resolveRedirectsHandler(req, res) {
  const body = req.body || {};
  const urls = Array.isArray(body.urls) ? body.urls.slice(0, MAX_URLS) : [];

  if (urls.length === 0) {
    return res.json({ success: true, results: [] });
  }

  const resolved = await Promise.all(urls.map(resolveOne));
  return res.json({
    success: true,
    results: urls.map(function (url, index) {
      return { url: url, resolved: resolved[index] };
    }),
  });
}

module.exports = { resolveRedirectsHandler };
