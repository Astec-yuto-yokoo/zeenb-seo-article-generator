// 図解（インフォグラフィック）の要否判定・HTML生成・画像化
//
// 流れ:
//   1. selectInfographicSections(): 記事HTMLをH2ごとに読み、文章だけでは把握しにくいH2だけを選ぶ（最大 MAX_INFOGRAPHICS_PER_ARTICLE 件）
//   2. generateInfographicImage(): そのH2の本文から図解HTMLを Gemini に書かせ、サーバー（/api/render-infographic）で 1920×1080 の画像にする
//
// 絶対に守ること（CLAUDE.md「図解（インフォグラフィック）の差し込み」節）:
//   - 図解の文字・数値は本文にあるものだけ。findUnsupportedNumbers() の照合を外さない
//   - 画像生成モデル（gemini-3-pro-image）に図解を描かせない（日本語の誤字・数値の取り違えが起き、校閲でも検出できない）
//   - 生成呼び出しは必ず withTimeout() で包む
//
// 注意: Optional Chaining（?.）は使用しない。

import { createProxiedGenAI } from "./geminiClient";
import { H2Section, InfographicType } from "../types";

const ai = createProxiedGenAI();

// 本体・画像エージェントと同じエイリアスを使う（geminiService.ts の TEXT_MODEL / TEXT_MODEL_FAST）
const JUDGE_MODEL = "gemini-flash-latest";
const HTML_MODEL = "gemini-pro-latest";

export const MAX_INFOGRAPHICS_PER_ARTICLE = 3;
// 複雑さ（1〜5）がこの値以上のH2だけを図解にする
const MIN_COMPLEXITY_SCORE = 4;
const JUDGE_TIMEOUT_MS = 90000;
const HTML_TIMEOUT_MS = 180000;
const RENDER_TIMEOUT_MS = 60000;
const MAX_SECTION_CHARS_FOR_JUDGE = 1800;
const MAX_SECTION_CHARS_FOR_HTML = 6000;
const MAX_HTML_ATTEMPTS = 3;

const API_BASE_URL: string = import.meta.env.VITE_API_URL || "http://localhost:3003/api";

function getAuthHeaders(): Record<string, string> {
  const apiKey = import.meta.env.VITE_INTERNAL_API_KEY;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey && typeof apiKey === "string") {
    headers["x-api-key"] = apiKey;
  }
  return headers;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(label + "が" + Math.round(ms / 1000) + "秒以内に終わりませんでした"));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

// ---------------------------------------------------------------------------
// 記事HTML → H2ごとの本文テキスト
// ---------------------------------------------------------------------------

export interface SectionContent {
  h2Text: string;
  text: string; // 見出し・箇条書き・表を行に直した本文
  hasTable: boolean;
  isBeforeSummary: boolean; // 「まとめ」の直前のH2（自社サービス訴求）
}

function cleanText(value: string | null): string {
  return (value || "").replace(/\s+/g, " ").trim();
}

function elementToLines(el: Element, lines: string[]): void {
  const tag = el.tagName.toLowerCase();
  if (tag === "script" || tag === "style" || tag === "iframe" || tag === "figcaption") {
    return;
  }
  if (tag === "h3" || tag === "h4") {
    const heading = cleanText(el.textContent);
    if (heading !== "") {
      lines.push("### " + heading);
    }
    return;
  }
  if (tag === "table") {
    const rows = el.querySelectorAll("tr");
    for (let r = 0; r < rows.length; r++) {
      const cells = rows[r].querySelectorAll("th,td");
      const values: string[] = [];
      for (let c = 0; c < cells.length; c++) {
        values.push(cleanText(cells[c].textContent));
      }
      if (values.length > 0) {
        lines.push("| " + values.join(" | ") + " |");
      }
    }
    return;
  }
  if (tag === "ul" || tag === "ol") {
    const items = el.querySelectorAll("li");
    for (let i = 0; i < items.length; i++) {
      const item = cleanText(items[i].textContent);
      if (item !== "") {
        lines.push((tag === "ol" ? String(i + 1) + ". " : "- ") + item);
      }
    }
    return;
  }
  if (tag === "p" || tag === "blockquote") {
    const text = cleanText(el.textContent);
    if (text !== "") {
      lines.push(text);
    }
    return;
  }
  // figure・div などの入れ物は子要素をたどる
  if (el.children.length > 0) {
    for (let i = 0; i < el.children.length; i++) {
      elementToLines(el.children[i], lines);
    }
    return;
  }
  const fallback = cleanText(el.textContent);
  if (fallback !== "") {
    lines.push(fallback);
  }
}

export function extractSectionContents(articleHtml: string): SectionContent[] {
  const parser = new DOMParser();
  const doc = parser.parseFromString(articleHtml, "text/html");

  // 出典注釈は図解の材料にしない
  const smalls = doc.querySelectorAll("small, .source-citation");
  for (let i = 0; i < smalls.length; i++) {
    const node = smalls[i];
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
  }

  const h2s = Array.from(doc.querySelectorAll("h2"));
  const results: SectionContent[] = [];

  for (let index = 0; index < h2s.length; index++) {
    const h2 = h2s[index];
    const h2Text = (h2.textContent || "").trim();
    if (h2Text === "") {
      continue;
    }

    const lines: string[] = [];
    let hasTable = false;
    let node = h2.nextElementSibling;
    while (node && node.tagName.toLowerCase() !== "h2") {
      // 次のH2が入れ子になっている場合はそこで打ち切る
      if (node.querySelector("h2")) {
        break;
      }
      if (node.tagName.toLowerCase() === "table" || node.querySelector("table")) {
        hasTable = true;
      }
      elementToLines(node, lines);
      node = node.nextElementSibling;
    }

    let isBeforeSummary = false;
    if (index + 1 < h2s.length) {
      const nextText = (h2s[index + 1].textContent || "").trim();
      if (nextText.indexOf("まとめ") !== -1) {
        isBeforeSummary = true;
      }
    }

    results.push({ h2Text: h2Text, text: lines.join("\n"), hasTable: hasTable, isBeforeSummary: isBeforeSummary });
  }

  return results;
}

// FAQ・まとめ・問い合わせ・自社サービス訴求には図解を入れない
function isExcludedHeading(content: SectionContent): boolean {
  const text = content.h2Text;
  if (/FAQ|よくある質問|Q\s*&\s*A|Ｑ＆Ａ/i.test(text)) return true;
  if (text.indexOf("まとめ") !== -1) return true;
  if (/お問い合わせ|お見積|フォームから/.test(text)) return true;
  if (content.isBeforeSummary) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 1. 図解が必要なH2の選定
// ---------------------------------------------------------------------------

export interface InfographicDecision {
  h2Text: string;
  type: InfographicType;
  score: number;
  reason: string;
}

const VALID_TYPES: InfographicType[] = ["comparison", "steps", "timeline", "decision", "breakdown"];

function parseJsonArray(raw: string): any[] {
  let text = raw.trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end === -1 || end < start) {
    throw new Error("図解の要否判定の応答をJSONとして読み取れませんでした");
  }
  const parsed = JSON.parse(text.slice(start, end + 1));
  if (!Array.isArray(parsed)) {
    throw new Error("図解の要否判定の応答が配列ではありません");
  }
  return parsed;
}

export async function selectInfographicSections(articleHtml: string): Promise<InfographicDecision[]> {
  const contents = extractSectionContents(articleHtml);
  const candidates = contents.filter((c) => !isExcludedHeading(c) && c.text.replace(/\s/g, "").length >= 200);
  if (candidates.length === 0) {
    return [];
  }

  const sectionList = candidates
    .map((c, i) => {
      return (
        "【" + (i + 1) + "】見出し: " + c.h2Text + "\n" +
        "本文に表がある: " + (c.hasTable ? "はい" : "いいえ") + "\n" +
        "本文:\n" + c.text.slice(0, MAX_SECTION_CHARS_FOR_JUDGE)
      );
    })
    .join("\n\n----------\n\n");

  const prompt =
    "あなたはWeb記事の編集者です。下の記事のH2セクションごとに、図解（インフォグラフィック）を1枚入れるべきかを判定してください。\n\n" +
    "# 判定の考え方\n" +
    "図解は「文章だけでは全体像をつかみにくい、込み入った内容」のH2にだけ入れます。大半のH2は図解不要です。迷ったら不要にしてください。\n\n" +
    "# 図解が必要になりうる内容（type）\n" +
    "- comparison: 2つ以上の選択肢を、3つ以上の観点で比べている\n" +
    "- steps: 4段階以上の手順・流れを説明している\n" +
    "- timeline: 3つ以上の時点・期間が出てくる時系列の話\n" +
    "- decision: 条件によって選ぶべきものが分かれる（「〜の場合はA、〜の場合はB」）\n" +
    "- breakdown: 4項目以上の費用内訳・数値の構成を説明している\n\n" +
    "# 複雑さの点数（score）\n" +
    "5: 文章だけでは関係を把握できない。図がないと読者が読み返す\n" +
    "4: 図があると理解が明らかに速くなる\n" +
    "3: 図があってもよいが、文章や箇条書きで十分伝わる\n" +
    "2: 単純な説明・並列の箇条書き\n" +
    "1: 定義・概要・一般論\n\n" +
    "# 点数を下げる条件\n" +
    "- 本文の表が、図にしたい内容をすでに整理している（同じ内容の繰り返しになる）→ 3以下\n" +
    "- 並列のポイントを順に挙げているだけ（「7つのポイント」「メリット3つ」など）→ 3以下\n" +
    "- 本文に具体的な項目・数値・条件が少なく、図にする材料が足りない → 2以下\n\n" +
    "# 出力\n" +
    "JSON配列だけを出力してください。全セクションについて1件ずつ。\n" +
    '[{"index": 1, "score": 1〜5の整数, "type": "comparison|steps|timeline|decision|breakdown|none", "reason": "40字以内の日本語"}]\n\n' +
    "# 記事のH2セクション\n\n" +
    sectionList;

  const response: any = await withTimeout(
    ai.models.generateContent({
      model: JUDGE_MODEL,
      contents: prompt,
      config: { temperature: 0.1, responseMimeType: "application/json" },
    }),
    JUDGE_TIMEOUT_MS,
    "図解の要否判定"
  );

  const raw = response && typeof response.text === "string" ? response.text : "";
  const rows = parseJsonArray(raw);

  const decisions: InfographicDecision[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const idx = Number(row.index) - 1;
    const score = Number(row.score);
    const type = String(row.type || "") as InfographicType;
    if (!(idx >= 0 && idx < candidates.length)) continue;
    if (!(score >= MIN_COMPLEXITY_SCORE)) continue;
    if (VALID_TYPES.indexOf(type) === -1) continue;
    decisions.push({
      h2Text: candidates[idx].h2Text,
      type: type,
      score: score,
      reason: String(row.reason || "").slice(0, 80),
    });
  }

  // 点数の高い順に上限件数まで（同点は記事の前にあるものを優先）
  const ranked = decisions
    .map((d, order) => ({ d: d, order: order }))
    .sort((a, b) => (b.d.score !== a.d.score ? b.d.score - a.d.score : a.order - b.order))
    .slice(0, MAX_INFOGRAPHICS_PER_ARTICLE)
    .map((x) => x.d);

  return ranked;
}

// 選定結果をH2セクションに反映する。判定に失敗しても画像生成は止めない（全H2を写真のまま返す）。
export async function applyInfographicSelection(
  sections: H2Section[],
  articleHtml: string,
  onProgress?: (message: string) => void
): Promise<H2Section[]> {
  const contents = extractSectionContents(articleHtml);
  const contentByH2 = new Map<string, SectionContent>();
  for (let i = 0; i < contents.length; i++) {
    if (!contentByH2.has(contents[i].h2Text)) {
      contentByH2.set(contents[i].h2Text, contents[i]);
    }
  }

  const withText: H2Section[] = sections.map((s) => {
    const content = contentByH2.get(s.h2Text);
    return {
      ...s,
      sectionText: content ? content.text : "",
      visualMode: "photo" as const,
      infographicType: null,
      infographicReason: null,
      infographicHtml: null,
    };
  });

  let decisions: InfographicDecision[] = [];
  try {
    if (onProgress) onProgress("🧭 図解が必要なH2を判定中...");
    decisions = await selectInfographicSections(articleHtml);
  } catch (error) {
    console.warn("⚠️ 図解の要否判定に失敗しました。全H2を写真で生成します:", error);
    return withText;
  }

  const decisionByH2 = new Map<string, InfographicDecision>();
  for (let i = 0; i < decisions.length; i++) {
    decisionByH2.set(decisions[i].h2Text, decisions[i]);
  }

  const used = new Set<string>();
  return withText.map((s) => {
    const decision = decisionByH2.get(s.h2Text);
    if (!decision || used.has(s.h2Text)) {
      return s;
    }
    used.add(s.h2Text);
    console.log("📊 図解にするH2: " + s.h2Text + "（" + decision.type + " / 複雑さ" + decision.score + " / " + decision.reason + "）");
    return {
      ...s,
      visualMode: "infographic" as const,
      infographicType: decision.type,
      infographicReason: decision.reason,
    };
  });
}

// ---------------------------------------------------------------------------
// 2. 図解HTMLの生成
// ---------------------------------------------------------------------------

// 図解の配色。サイトごとに変える場合はここだけ直す。
// zeenb は zeenb.astecpaints.jp/journal のCSSで使われている緑系に合わせている（記事内の表も緑ヘッダー）。
// サイトのロゴ色のオレンジ（#eb6120）は、図解の中では番号・矢印だけが浮いて見えるため使わない。
const PALETTE = {
  main: "#009c74", // サイトの緑
  dark: "#0a5c47", // 濃い緑（見出し文字）
  sub: "#66a236", // 補助色（黄緑）
  accent: "#3aa364", // 強調（緑と黄緑の中間。オレンジは目立ちすぎるため使わない）
  highlight: "#e4f3d6", // 数値などの下線マーカー（淡い黄緑）
  soft: "#f4faf3", // 薄い背景
  softSub: "#f3f8dc",
  line: "#cfe3d6",
  text: "#333333",
  muted: "#666666",
};

// 図解で使えるアイコン（24×24 の線画）。AIには名前だけを選ばせ、絵は描かせない。
// 追加する場合はここに足し、ICON_GUIDE にも用途を書く。
const ICONS: Record<string, string> = {
  search: '<circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/>',
  document:
    '<path d="M6 3h8l4 4v14H6z"/><polyline points="14 3 14 7 18 7"/><line x1="9" y1="12" x2="15" y2="12"/><line x1="9" y1="16" x2="15" y2="16"/>',
  pen: '<path d="M4 20l1-4L16 5l3 3L8 19z"/><line x1="14" y1="7" x2="17" y2="10"/>',
  calendar:
    '<rect x="4" y="5" width="16" height="15" rx="2"/><line x1="4" y1="10" x2="20" y2="10"/><line x1="8" y1="3" x2="8" y2="7"/><line x1="16" y1="3" x2="16" y2="7"/>',
  clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>',
  yen: '<circle cx="12" cy="12" r="9"/><path d="M8.5 7.5L12 12l3.5-4.5M12 12v5M9 13h6M9 15.5h6"/>',
  building:
    '<rect x="5" y="3" width="14" height="18"/><rect x="8" y="6" width="2" height="2"/><rect x="14" y="6" width="2" height="2"/><rect x="8" y="11" width="2" height="2"/><rect x="14" y="11" width="2" height="2"/><rect x="10.5" y="16" width="3" height="5"/>',
  home: '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><rect x="10" y="14" width="4" height="6"/>',
  wrench:
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  roller:
    '<rect x="3" y="4" width="14" height="6" rx="1"/><path d="M17 7h3v5h-8v3"/><rect x="10.5" y="15" width="3" height="6" rx="1"/>',
  droplet: '<path d="M12 3l5.5 7.5a6.8 6.8 0 1 1-11 0z"/>',
  shield:
    '<path d="M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6z"/><polyline points="8.5 12 11 14.5 15.5 9.5"/>',
  check: '<circle cx="12" cy="12" r="9"/><polyline points="8 12.5 11 15.5 16 9.5"/>',
  alert: '<path d="M12 4l9.5 16h-19z"/><line x1="12" y1="10" x2="12" y2="14.5"/><line x1="12" y1="17.4" x2="12" y2="17.6"/>',
  users:
    '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6"/><circle cx="17.5" cy="9" r="2.5"/><path d="M17 14.2c2.6.3 4.5 2.3 4.5 5.3"/>',
  chart:
    '<line x1="4" y1="20" x2="20" y2="20"/><rect x="6" y="12" width="3" height="8"/><rect x="11" y="7" width="3" height="13"/><rect x="16" y="10" width="3" height="10"/>',
  sun: '<circle cx="12" cy="12" r="4"/><line x1="12" y1="2.5" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="21.5"/><line x1="2.5" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="21.5" y2="12"/><line x1="5.3" y1="5.3" x2="7" y2="7"/><line x1="17" y1="17" x2="18.7" y2="18.7"/><line x1="5.3" y1="18.7" x2="7" y2="17"/><line x1="17" y1="7" x2="18.7" y2="5.3"/>',
  layers:
    '<path d="M12 3l9 5-9 5-9-5z"/><polyline points="3 12.5 12 17.5 21 12.5"/><polyline points="3 17 12 22 21 17"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  flag: '<line x1="6" y1="3" x2="6" y2="21"/><path d="M6 4h12l-3 4 3 4H6"/>',
  scaffold:
    '<line x1="5" y1="3" x2="5" y2="21"/><line x1="19" y1="3" x2="19" y2="21"/><line x1="5" y1="8" x2="19" y2="8"/><line x1="5" y1="15" x2="19" y2="15"/><line x1="5" y1="8" x2="19" y2="15"/>',
  clipboard:
    '<rect x="6" y="5" width="12" height="16" rx="2"/><rect x="9" y="3" width="6" height="4" rx="1"/><polyline points="9 13 11 15 15 11"/>',
};

const ICON_GUIDE =
  "search=調査・診断 / document=見積書・書類 / pen=契約・記入 / calendar=日程・時期 / clock=期間・工期 / yen=費用 / building=ビル・マンション / home=戸建て住宅 / " +
  "wrench=補修・修理 / roller=塗装 / droplet=洗浄・防水・雨 / shield=保証・保護 / check=確認・完了・利点 / alert=注意・リスク / users=家族・業者・相談 / " +
  "chart=比較・数値 / sun=天候・暑さ / layers=下地・層・種類 / chat=連絡・周知 / flag=完工・目標 / scaffold=足場 / clipboard=検査・点検";

function iconMaskUrl(inner: string): string {
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    inner +
    "</svg>";
  return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
}

const ICON_CSS = Object.keys(ICONS)
  .map((name) => {
    const url = iconMaskUrl(ICONS[name]);
    return '.ig-icon[data-icon="' + name + '"]::before{-webkit-mask-image:' + url + ";mask-image:" + url + "}";
  })
  .join("");

// 図解の共通スタイル。AIにはこのクラスを使って本文だけを書かせる（見た目を記事間でそろえるため）。
// 図の中にタイトルは入れない（H2見出しの直下に置くため）。
export const INFOGRAPHIC_CSS =
  // 背景・帯などの装飾は付けない（透過PNGで出力し、記事の地の色にそのまま載せる）
  ".ig{position:relative;width:1920px;height:1080px;padding:30px 30px 26px;display:flex;flex-direction:column;gap:26px;overflow:hidden;background:transparent;color:" + PALETTE.text + "}" +
  ".ig>*{position:relative;z-index:1}" +
  // 行末に1文字だけ残る折り返しを避ける
  ".ig-step-title,.ig-step-text,.ig-tl-title,.ig-tl-text,.ig-card-head,.ig-case-result,.ig-text,.ig-list li,.ig-table th,.ig-table td{text-wrap:balance}" +
  // 日本語を文節の切れ目で折り返す（単語の途中で改行しない）
  ".ig{word-break:auto-phrase}" +
  ".ig-body{flex:1;min-height:0;display:flex;flex-direction:column;justify-content:center;gap:28px}" +
  ".ig-note{font-size:26px;color:" + PALETTE.muted + ";margin:0;line-height:1.4;padding:14px 24px;background:" + PALETTE.soft + ";border-left:8px solid " + PALETTE.sub + ";border-radius:6px}" +
  ".ig strong,.ig-num{background:linear-gradient(transparent 62%," + PALETTE.highlight + " 62%)}" +
  // アイコン（丸い台＋線画）
  ".ig-icon{display:flex;align-items:center;justify-content:center;flex:none;width:112px;height:112px;border-radius:50%;background:#fff;border:4px solid " + PALETTE.main + "}" +
  ".ig-icon::before{content:'';width:62px;height:62px;background:" + PALETTE.main + ";-webkit-mask-size:contain;mask-size:contain;-webkit-mask-repeat:no-repeat;mask-repeat:no-repeat;-webkit-mask-position:center;mask-position:center}" +
  ICON_CSS +
  // 比較・内訳カード
  ".ig-cols{flex:0 1 auto;min-height:640px;display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:32px;align-items:stretch}" +
  ".ig-card{background:#fff;border-radius:24px;overflow:hidden;display:flex;flex-direction:column;border:3px solid " + PALETTE.line + ";box-shadow:0 10px 0 " + PALETTE.line + "}" +
  ".ig-card-head{background:" + PALETTE.main + ";color:#fff;font-size:40px;font-weight:800;padding:22px 28px;line-height:1.3;display:flex;align-items:center;justify-content:center;gap:20px;text-align:center}" +
  ".ig-card-head .ig-icon{width:76px;height:76px;border:none}" +
  ".ig-card-head .ig-icon::before{width:46px;height:46px}" +
  ".ig-card:nth-child(2) .ig-card-head{background:" + PALETTE.sub + "}" +
  ".ig-card:nth-child(2) .ig-icon::before{background:" + PALETTE.sub + "}" +
  ".ig-card:nth-child(3) .ig-card-head{background:" + PALETTE.dark + "}" +
  ".ig-card:nth-child(3) .ig-icon::before{background:" + PALETTE.dark + "}" +
  ".ig-card.is-accent{border-color:" + PALETTE.accent + ";box-shadow:0 10px 0 " + PALETTE.accent + "}" +
  ".ig-card.is-accent .ig-card-head{background:" + PALETTE.accent + "}" +
  ".ig-card.is-accent .ig-icon::before{background:" + PALETTE.accent + "}" +
  ".ig-card-body{padding:30px 32px;display:flex;flex-direction:column;justify-content:center;gap:20px;flex:1}" +
  ".ig-num{align-self:center;font-size:80px;font-weight:800;color:" + PALETTE.accent + ";line-height:1.2;text-align:center;padding:0 10px}" +
  ".ig-num small{font-size:38px;font-weight:700}" +
  ".ig-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:18px}" +
  ".ig-list li{font-size:36px;line-height:1.4;padding-left:46px;position:relative}" +
  ".ig-list li::before{content:'';position:absolute;left:4px;top:15px;width:22px;height:22px;border-radius:50%;background:" + PALETTE.accent + "}" +
  ".ig-label{font-size:28px;font-weight:800;color:" + PALETTE.main + ";letter-spacing:.04em}" +
  ".ig-text{font-size:34px;line-height:1.45;margin:0}" +
  // 表
  ".ig-table{width:100%;height:100%;border-collapse:separate;border-spacing:0;font-size:34px;border:3px solid " + PALETTE.line + ";border-radius:24px;overflow:hidden;background:#fff}" +
  ".ig-table thead th{background:" + PALETTE.main + ";color:#fff;font-weight:800;padding:22px 24px;text-align:center;font-size:36px;line-height:1.3;height:1px}" +
  ".ig-table thead th:first-child{background:" + PALETTE.dark + "}" +
  ".ig-table td{padding:20px 24px;border-top:3px solid " + PALETTE.line + ";text-align:center;line-height:1.4;background:#fff}" +
  ".ig-table td:first-child,.ig-table tbody th{background:" + PALETTE.soft + ";font-weight:800;color:" + PALETTE.dark + ";border-top:3px solid " + PALETTE.line + ";padding:20px 24px;font-size:34px}" +
  ".ig-table td+td,.ig-table th+th,.ig-table th+td{border-left:3px solid " + PALETTE.line + "}" +
  ".ig-table strong{color:" + PALETTE.accent + ";font-weight:800}" +
  // 手順
  ".ig-steps{flex:0 1 auto;min-height:520px;display:grid;grid-auto-flow:column;grid-auto-columns:1fr;grid-auto-rows:1fr;gap:48px}" +
  ".ig-steps.is-two-rows{flex:1;min-height:0;grid-auto-flow:row;grid-template-columns:repeat(4,1fr);row-gap:36px}" +
  ".ig-step{position:relative;background:#fff;border:3px solid " + PALETTE.line + ";border-radius:24px;padding:30px 22px 26px;display:flex;flex-direction:column;gap:14px;align-items:center;justify-content:center;text-align:center;box-shadow:0 10px 0 " + PALETTE.line + "}" +
  ".ig-step:not(:last-child)::after{content:'';position:absolute;right:-40px;top:50%;margin-top:-22px;border-left:30px solid " + PALETTE.accent + ";border-top:22px solid transparent;border-bottom:22px solid transparent}" +
  ".ig-steps.is-two-rows .ig-step:nth-child(4n)::after{display:none}" +
  ".ig-step-no{position:absolute;left:-16px;top:-16px;width:76px;height:76px;border-radius:50%;background:" + PALETTE.accent + ";color:#fff;font-size:40px;font-weight:800;display:flex;align-items:center;justify-content:center;border:5px solid #fff}" +
  ".ig-step-title{font-size:34px;font-weight:800;color:" + PALETTE.dark + ";line-height:1.3}" +
  ".ig-step-text{font-size:28px;line-height:1.4;color:" + PALETTE.text + "}" +
  // 時系列
  ".ig-timeline{display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:0;position:relative}" +
  ".ig-tl-item{position:relative;padding:0 22px;display:flex;flex-direction:column;gap:20px;align-items:center;text-align:center}" +
  ".ig-tl-date{font-size:54px;font-weight:800;color:" + PALETTE.accent + ";line-height:1.2}" +
  ".ig-tl-dot{width:100%;height:44px;position:relative;margin-bottom:18px}" +
  ".ig-tl-item .ig-tl-dot{width:calc(100% + 44px)}" +
  ".ig-tl-dot::before{content:'';position:absolute;left:0;right:0;top:18px;height:8px;background:" + PALETTE.main + ";opacity:.35}" +
  ".ig-tl-dot::after{content:'';position:absolute;left:50%;top:0;margin-left:-22px;width:44px;height:44px;border-radius:50%;background:" + PALETTE.main + ";border:7px solid #fff;box-shadow:0 0 0 4px " + PALETTE.main + "}" +
  ".ig-tl-title{font-size:42px;font-weight:800;color:" + PALETTE.dark + ";line-height:1.3}" +
  ".ig-tl-text{font-size:32px;line-height:1.45}" +
  ".ig-tl-item .ig-icon{width:140px;height:140px}" +
  ".ig-tl-item .ig-icon::before{width:78px;height:78px}" +
  // 条件分岐
  ".ig-branch{flex:0 1 auto;min-height:700px;display:grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:36px}" +
  ".ig-case{display:flex;flex-direction:column;align-items:stretch;gap:0}" +
  ".ig-case-cond{background:#fff;border:4px solid " + PALETTE.main + ";border-radius:24px;padding:28px 30px;display:flex;flex-direction:column;justify-content:center;gap:16px;flex:1}" +
  ".ig-case-cond>.ig-icon{align-self:center;width:132px;height:132px}" +
  ".ig-case-cond>.ig-icon::before{width:74px;height:74px}" +
  ".ig-case-arrow{align-self:center;width:0;height:0;border-top:34px solid " + PALETTE.accent + ";border-left:30px solid transparent;border-right:30px solid transparent;margin:16px 0}" +
  ".ig-case-result{background:" + PALETTE.main + ";color:#fff;border-radius:24px;padding:26px 24px;font-size:40px;font-weight:800;text-align:center;line-height:1.3}" +
  ".ig-case:nth-child(2) .ig-case-cond{border-color:" + PALETTE.sub + "}" +
  ".ig-case:nth-child(2) .ig-case-result{background:" + PALETTE.sub + "}" +
  ".ig-case:nth-child(2) .ig-icon{border-color:" + PALETTE.sub + "}" +
  ".ig-case:nth-child(2) .ig-icon::before{background:" + PALETTE.sub + "}" +
  ".ig-case:nth-child(2) .ig-label{color:" + PALETTE.sub + "}" +
  ".ig-case.is-accent .ig-case-cond{border-color:" + PALETTE.accent + "}" +
  ".ig-case.is-accent .ig-case-result{background:" + PALETTE.accent + "}" +
  ".ig-case.is-accent .ig-icon{border-color:" + PALETTE.accent + "}" +
  ".ig-case.is-accent .ig-icon::before{background:" + PALETTE.accent + "}" +
  ".ig-case.is-accent .ig-label{color:" + PALETTE.accent + "}";

const ICON_TAG = '<span class="ig-icon" data-icon="名前"></span>';

const TYPE_GUIDE: Record<InfographicType, string> = {
  comparison:
    "比較図。観点が3つ以上あるなら <table class=\"ig-table\">（1列目=観点、2列目以降=比べる対象。対象は最大4つ、行は最大5行。表にアイコンは入れない）。" +
    "対象ごとの特徴を並べるなら .ig-cols の中に .ig-card を2〜4枚（.ig-card-head の先頭にアイコンを1つ）。",
  steps:
    "手順図。.ig-steps の中に .ig-step を並べる（1行に最大5個。6〜8個のときは class=\"ig-steps is-two-rows\" にして4個ずつ2行）。" +
    "各 .ig-step は .ig-step-no（番号）→ アイコン1つ → .ig-step-title（12字以内）→ .ig-step-text（28字以内）の順。",
  timeline:
    "時系列図。.ig-timeline の中に .ig-tl-item を3〜5個。各項目は .ig-tl-date（時期）→ <div class=\"ig-tl-dot\"></div> → アイコン1つ → .ig-tl-title（14字以内）→ .ig-tl-text（30字以内）の順。",
  decision:
    "条件分岐図。.ig-branch の中に .ig-case を2〜3個。各 .ig-case は .ig-case-cond（中にアイコン1つ・.ig-label「こんな場合」・.ig-list で条件を2〜3個）→ <div class=\"ig-case-arrow\"></div> → .ig-case-result（選ぶべきもの・16字以内）の順。",
  breakdown:
    "内訳図。項目と金額・割合の対応は <table class=\"ig-table\">（最大6行。表にアイコンは入れない）か、.ig-cols の中の .ig-card（.ig-card-head=アイコン1つ＋項目名、.ig-num=数値、.ig-text=補足。最大4枚）。",
};

// AIが定義にないアイコン名を書いた場合は check に置き換える（名前のない台だけが描画されるのを防ぐ）
function normalizeIcons(html: string): string {
  return html.replace(/data-icon\s*=\s*["']([^"']*)["']/g, (_match, name) => {
    const key = String(name).trim();
    return 'data-icon="' + (Object.prototype.hasOwnProperty.call(ICONS, key) ? key : "check") + '"';
  });
}

function stripCodeFence(raw: string): string {
  let text = raw.trim();
  text = text.replace(/^```(?:html)?\s*/i, "").replace(/```\s*$/i, "").trim();
  const start = text.indexOf("<");
  if (start > 0) {
    text = text.slice(start);
  }
  return text;
}

function htmlToPlainText(html: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString("<div>" + html + "</div>", "text/html");
  const removals = doc.querySelectorAll("style, script, .ig-step-no");
  for (let i = 0; i < removals.length; i++) {
    const node = removals[i];
    if (node.parentNode) {
      node.parentNode.removeChild(node);
    }
  }
  return doc.body.textContent || "";
}

function normalizeDigits(text: string): string {
  return text
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[，,]/g, "")
    .replace(/[．]/g, ".");
}

function extractNumbers(text: string): string[] {
  const matches = normalizeDigits(text).match(/\d+(?:\.\d+)?/g);
  return matches ? matches : [];
}

// 図解に出てくる数値のうち、本文（と見出し）に存在しないものを返す。
// 1桁の整数は番号・個数として使われるため対象外。
export function findUnsupportedNumbers(infographicHtml: string, sourceText: string): string[] {
  const sourceNumbers = new Set<string>(extractNumbers(sourceText));
  const used = extractNumbers(htmlToPlainText(infographicHtml));
  const missing: string[] = [];
  for (let i = 0; i < used.length; i++) {
    const n = used[i];
    if (/^\d$/.test(n)) continue;
    if (sourceNumbers.has(n)) continue;
    if (missing.indexOf(n) === -1) {
      missing.push(n);
    }
  }
  return missing;
}

function buildHtmlPrompt(h2Text: string, sectionText: string, type: InfographicType, feedback: string): string {
  return (
    "あなたは日本語Web記事の図解デザイナーです。下のH2セクションの本文をもとに、内容を1枚で理解できる図解のHTMLを書いてください。\n\n" +
    "# キャンバス\n" +
    "1920×1080px 固定。記事内では横800px前後に縮小して表示されるため、文字は大きく・少なくします。\n\n" +
    "# 図の種類\n" + TYPE_GUIDE[type] + "\n\n" +
    "# 骨組み（この構造を必ず守る）\n" +
    '<div class="ig">\n' +
    '  <div class="ig-body">ここに図の本体</div>\n' +
    '  <p class="ig-note">※ 条件・注記（60字以内。本文に条件や注記がある場合だけ）</p>\n' +
    "</div>\n\n" +
    "図の中にタイトル・見出し・リード文は入れない（記事のH2見出しの直下に置くため）。\n\n" +
    "# アイコン\n" +
    "書き方: " + ICON_TAG + "（中身は空のまま）。名前は次の中から内容に合うものを選ぶ。合うものがなければ check。同じ図の中で同じアイコンを繰り返し使いすぎない。\n" +
    ICON_GUIDE + "\n\n" +
    "# 使えるクラス（スタイルは定義済み。<style> は書かない）\n" +
    ".ig-cols > .ig-card（.ig-card-head / .ig-card-body の中に .ig-num・.ig-label・.ig-text・ul.ig-list）、.ig-card.is-accent（強調したい1枚だけ）\n" +
    "table.ig-table（thead/tbody・th/td。セル結合は使わない。強調は <strong>）\n" +
    ".ig-steps > .ig-step（.ig-step-no / .ig-step-title / .ig-step-text）\n" +
    ".ig-timeline > .ig-tl-item（.ig-tl-date / .ig-tl-dot / .ig-tl-title / .ig-tl-text）\n" +
    ".ig-branch > .ig-case（.ig-case-cond / .ig-case-arrow / .ig-case-result）、.ig-case.is-accent\n" +
    "微調整が必要な場合だけ style 属性を使ってよい（font-size は 24px 未満にしない）。\n\n" +
    "# 内容のルール（最重要）\n" +
    "1. 図に書く事実・数値・固有名詞・条件は、下の本文に書かれているものだけ。本文にない数値・年・金額・割合・製品名・制度名を足さない。計算して新しい数値を作らない。\n" +
    "2. 数値は本文の表記のまま（単位・「約」「〜」・税込/税抜・条件を落とさない）。\n" +
    "3. 本文の内容を要約して短い語句にする。文章を貼り付けない。1つの箱の説明は最大2行。\n" +
    "4. 本文の全部を入れようとしない。図の種類に合う要点だけを選ぶ。\n" +
    "5. 本文に説明がない項目は、項目名だけを書いて説明欄（.ig-step-text など）を省く。項目名の言い換えで欄を埋めない。本文にない順序・因果・理由を書き足さない。\n" +
    "6. 出典表記・URL・会社名の宣伝文句・絵文字・画像（img）・自作のSVGは入れない（アイコンは上の書き方だけ）。\n" +
    "7. 画面からはみ出さない分量にする。迷ったら項目を減らす。\n\n" +
    (feedback !== "" ? "# 前回の出力の問題（必ず直す）\n" + feedback + "\n\n" : "") +
    "# 出力\n" +
    '<div class="ig"> から始まるHTMLだけを出力する。説明文・コードブロック記号は付けない。\n\n' +
    "# H2見出し\n" + h2Text + "\n\n" +
    "# 本文\n" + sectionText.slice(0, MAX_SECTION_CHARS_FOR_HTML)
  );
}

async function requestInfographicHtml(prompt: string): Promise<string> {
  const response: any = await withTimeout(
    ai.models.generateContent({
      model: HTML_MODEL,
      contents: prompt,
      config: { temperature: 0.3 },
    }),
    HTML_TIMEOUT_MS,
    "図解HTMLの生成"
  );
  const raw = response && typeof response.text === "string" ? response.text : "";
  const html = normalizeIcons(stripCodeFence(raw));
  if (html === "" || html.indexOf("ig") === -1) {
    throw new Error("図解HTMLを生成できませんでした（応答が空）");
  }
  return html;
}

// ---------------------------------------------------------------------------
// 3. 画像化（サーバーの Puppeteer）
// ---------------------------------------------------------------------------

export interface RenderResult {
  image: string; // 透過PNGの data URL（1920×1080）
  overflow: boolean;
}

export async function renderInfographicHtml(html: string): Promise<RenderResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RENDER_TIMEOUT_MS);
  try {
    const response = await fetch(API_BASE_URL + "/render-infographic", {
      method: "POST",
      headers: getAuthHeaders(),
      body: JSON.stringify({ html: "<style>" + INFOGRAPHIC_CSS + "</style>" + html, transparent: true }),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.success || !data.image) {
      const message = data && data.error ? data.error : "HTTP " + response.status;
      throw new Error("図解の画像化に失敗しました: " + message);
    }
    return { image: data.image, overflow: !!data.overflow };
  } catch (error: any) {
    if (error && error.name === "AbortError") {
      throw new Error("図解の画像化が" + RENDER_TIMEOUT_MS / 1000 + "秒以内に終わりませんでした");
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export interface InfographicResult {
  html: string;
  image: string;
}

// H2の本文から図解を生成して画像にする。
// 本文にない数値が入った場合・画面からはみ出した場合は、指摘を付けて作り直す（合計 MAX_HTML_ATTEMPTS 回まで）。
// それでも直らなければ例外を投げる（呼び出し側は写真に切り替える）。
export async function generateInfographicImage(
  h2Text: string,
  sectionText: string,
  type: InfographicType,
  onStep?: (message: string) => void
): Promise<InfographicResult> {
  if (sectionText.replace(/\s/g, "").length < 100) {
    throw new Error("図解にする本文がありません");
  }

  const sourceForCheck = h2Text + "\n" + sectionText;
  let feedback = "";
  let lastProblem = "";

  for (let attempt = 1; attempt <= MAX_HTML_ATTEMPTS; attempt++) {
    if (onStep) onStep("📊 図解を作成中...（" + attempt + "/" + MAX_HTML_ATTEMPTS + "）");
    const html = await requestInfographicHtml(buildHtmlPrompt(h2Text, sectionText, type, feedback));

    const unsupported = findUnsupportedNumbers(html, sourceForCheck);
    if (unsupported.length > 0) {
      lastProblem = "本文にない数値が図解に含まれています（" + unsupported.join("、") + "）";
      feedback = "本文に存在しない数値が含まれていた: " + unsupported.join("、") + "。本文にある数値だけを、本文の表記のまま使うこと。";
      console.warn("⚠️ " + lastProblem + " → 作り直します");
      continue;
    }

    if (onStep) onStep("🖼️ 図解を画像にしています...");
    const rendered = await renderInfographicHtml(html);
    if (rendered.overflow) {
      lastProblem = "図解が画面からはみ出しました";
      feedback = "内容が1920×1080の画面からはみ出した。項目数と文字数を3割減らし、1つの箱の説明は1行にすること。";
      console.warn("⚠️ " + lastProblem + " → 作り直します");
      continue;
    }

    return { html: html, image: rendered.image };
  }

  throw new Error(lastProblem !== "" ? lastProblem : "図解を生成できませんでした");
}

// 手で直した図解HTMLを画像にし直す（数値の照合は行う）
export async function rerenderInfographicHtml(html: string, h2Text: string, sectionText: string): Promise<InfographicResult> {
  const unsupported = findUnsupportedNumbers(html, h2Text + "\n" + sectionText);
  if (unsupported.length > 0) {
    throw new Error("本文にない数値が含まれています（" + unsupported.join("、") + "）。本文にある数値だけを使ってください。");
  }
  const rendered = await renderInfographicHtml(html);
  if (rendered.overflow) {
    throw new Error("図解が画面からはみ出しています。項目か文字数を減らしてください。");
  }
  return { html: html, image: rendered.image };
}
