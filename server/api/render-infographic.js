/**
 * 図解（インフォグラフィック）HTML を 1920×1080 の画像にする
 *
 * 画像生成エージェントが Gemini に書かせた図解HTML（本文のみ・インラインCSS）を受け取り、
 * Puppeteer で描画して画像の data URL を返す（transparent: true なら背景なしの PNG、既定は白背景の JPEG）。文字は HTML のまま描画するため、
 * 画像生成モデルに文字を描かせる方式と違って誤字・数値の取り違えが起きない。
 *
 * 安全対策（外さないこと）:
 *  - JavaScript を無効化して描画する
 *  - data: 以外のネットワークリクエストをすべて遮断する（外部画像・フォント・CSS を読まない＝SSRF防止）
 *  - <script> / on* 属性 / 外部参照タグは描画前に取り除く
 *
 * 注意: Optional Chaining (?.) は使わない（CLAUDE.md）。
 */

const WIDTH = 1920;
const HEIGHT = 1080;
const MAX_HTML_LENGTH = 200000;
const RENDER_TIMEOUT_MS = 30000;

function sanitizeHtml(html) {
  let out = String(html);
  out = out.replace(/<script[\s\S]*?<\/script\s*>/gi, "");
  out = out.replace(/<script[^>]*>/gi, "");
  out = out.replace(/<(iframe|object|embed|link|meta|base|form)[\s\S]*?>/gi, "");
  out = out.replace(/<\/(iframe|object|embed|form)\s*>/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*"[^"]*"/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*'[^']*'/gi, "");
  out = out.replace(/\son[a-z]+\s*=\s*[^\s>]+/gi, "");
  out = out.replace(/@import[^;]*;/gi, "");
  return out;
}

// AIが <html> や <body> ごと返した場合は中身だけにする
function extractBodyContent(html) {
  const bodyMatch = html.match(/<body[^>]*>([\s\S]*)<\/body\s*>/i);
  let styles = "";
  if (bodyMatch) {
    const styleMatches = html.match(/<style[\s\S]*?<\/style\s*>/gi);
    if (styleMatches) {
      styles = styleMatches.join("\n");
    }
    const body = bodyMatch[1];
    // body 内に style が既にあれば二重に入れない
    if (/<style/i.test(body)) {
      return body;
    }
    return styles + "\n" + body;
  }
  return html.replace(/<!doctype[^>]*>/gi, "").replace(/<\/?(html|head)[^>]*>/gi, "");
}

function buildDocument(fragment, transparent) {
  return (
    '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><style>' +
    "*{box-sizing:border-box}" +
    "html,body{margin:0;padding:0;width:" + WIDTH + "px;height:" + HEIGHT + "px;overflow:hidden;background:" + (transparent ? "transparent" : "#ffffff") + "}" +
    'body{font-family:"Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic","Noto Sans CJK JP","Noto Sans JP",Meiryo,sans-serif;' +
    "color:#1f2933;-webkit-font-smoothing:antialiased;line-height:1.5;word-break:normal;overflow-wrap:anywhere}" +
    "</style></head><body>" +
    fragment +
    "</body></html>"
  );
}

function createRenderInfographicHandler(getBrowser) {
  return async function renderInfographicHandler(req, res) {
    const body = req.body || {};
    const html = typeof body.html === "string" ? body.html : "";
    // transparent: true のときは背景なしの PNG を返す（既定は白背景の JPEG）
    const transparent = body.transparent === true;

    if (html.trim() === "") {
      return res.status(400).json({ success: false, error: "html is required" });
    }
    if (html.length > MAX_HTML_LENGTH) {
      return res.status(400).json({ success: false, error: "html is too large" });
    }

    let page = null;
    try {
      const browser = await getBrowser();
      if (!browser) {
        return res.status(503).json({
          success: false,
          error: "図解の描画に使うブラウザ（Puppeteer）を起動できませんでした",
        });
      }

      page = await browser.newPage();
      await page.setJavaScriptEnabled(false);
      await page.setViewport({ width: WIDTH, height: HEIGHT, deviceScaleFactor: 1 });
      await page.setRequestInterception(true);
      page.on("request", function (request) {
        const url = request.url();
        if (url.indexOf("data:") === 0 || url === "about:blank") {
          request.continue();
        } else {
          request.abort();
        }
      });

      const documentHtml = buildDocument(extractBodyContent(sanitizeHtml(html)), transparent);
      await page.setContent(documentHtml, { waitUntil: "load", timeout: RENDER_TIMEOUT_MS });

      // はみ出しの検出（JavaScript無効でも page.evaluate は動く）
      const metrics = await page.evaluate(function (w, h) {
        const root = document.documentElement;
        const bodyEl = document.body;
        const contentHeight = Math.max(root.scrollHeight, bodyEl.scrollHeight);
        const contentWidth = Math.max(root.scrollWidth, bodyEl.scrollWidth);
        let clipped = 0;
        const all = bodyEl.querySelectorAll("*");
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) {
            continue;
          }
          if (rect.bottom > h + 2 || rect.right > w + 2) {
            clipped++;
          }
        }
        const text = bodyEl.innerText || "";
        return {
          contentHeight: contentHeight,
          contentWidth: contentWidth,
          clippedElements: clipped,
          textLength: text.replace(/\s/g, "").length,
        };
      }, WIDTH, HEIGHT);

      const clip = { x: 0, y: 0, width: WIDTH, height: HEIGHT };
      const buffer = transparent
        ? await page.screenshot({ type: "png", omitBackground: true, clip: clip })
        : await page.screenshot({ type: "jpeg", quality: 92, clip: clip });

      const overflow =
        metrics.contentHeight > HEIGHT + 2 ||
        metrics.contentWidth > WIDTH + 2 ||
        metrics.clippedElements > 0;

      return res.json({
        success: true,
        image: "data:image/" + (transparent ? "png" : "jpeg") + ";base64," + Buffer.from(buffer).toString("base64"),
        width: WIDTH,
        height: HEIGHT,
        overflow: overflow,
        metrics: metrics,
      });
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      console.error("❌ render-infographic: 描画失敗", message);
      return res.status(500).json({ success: false, error: "図解の描画に失敗しました: " + message });
    } finally {
      if (page) {
        try {
          await page.close();
        } catch (closeError) {
          // 既に閉じている場合は無視
        }
      }
    }
  };
}

module.exports = { createRenderInfographicHandler };
