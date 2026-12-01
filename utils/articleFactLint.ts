/**
 * 記事HTMLの機械チェック（LLMを使わない決定的チェック）
 *
 * 最終校閲（DeterministicLintAgent）から呼ばれ、LLMが見落としやすい次の誤りを検出する。
 * 1. 出典ラベルとリンク先の不一致（例: 「（法務省）」なのにリンク先がウィキブックス）
 * 2. 本日より古い年度の制度名（例: 2026年に「住宅省エネ2025キャンペーン」）
 * 3. 本文と表の金額の食い違い（例: 本文「8戸で80万〜150万円」／表「8〜10戸＝100万〜180万円」）
 * 4. 根拠注記のない最上級表現（No.1・日本一・業界初）
 */
import type { Issue } from "../services/finalProofreadingAgents/types";
import {
  hostOf,
  isBlockedDomain,
  isTrustedSourceDomain,
  orgMatchesDomain,
  expectedDomainsForOrg,
} from "./sourceDomains";

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

/** script・iframe・コメントを除去 */
function cleanHtml(html: string): string {
  return (html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, "");
}

/**
 * 校閲用のプレーンテキスト（見出し・表・リンクURLを保持）
 * 主張単位ファクト検証（ClaimVerificationAgent）でも使う
 */
export function htmlToCheckText(html: string): string {
  let t = cleanHtml(html);
  t = t.replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, function(_m, inner) {
    return "\n\n## " + stripTags(inner) + "\n";
  });
  t = t.replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, function(_m, inner) {
    return "\n\n### " + stripTags(inner) + "\n";
  });
  t = t.replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, function(_m, href, inner) {
    return stripTags(inner) + " <" + href + ">";
  });
  t = t.replace(/<\/(th|td)>/gi, " | ");
  t = t.replace(/<\/tr>/gi, "\n");
  t = t.replace(/<\/(p|li|ul|ol|table|figure|div)>/gi, "\n");
  t = t.replace(/<br\s*\/?>/gi, "\n");
  t = decodeEntities(t.replace(/<[^>]+>/g, ""));
  t = t.replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*\n+/g, "\n\n");
  return t.trim();
}

/** HTML内の位置 index の直前にある H2 / H3 見出しテキスト */
function headingAt(html: string, index: number): string {
  const before = html.substring(0, index);
  const re = /<h([23])[^>]*>([\s\S]*?)<\/h\1>/gi;
  let last = "";
  let m = re.exec(before);
  while (m !== null) {
    last = stripTags(m[2]);
    m = re.exec(before);
  }
  return last || "冒頭";
}

/** HTML内の位置 index の直前にある H2 見出しテキスト（セクション単位の比較用） */
function h2At(html: string, index: number): string {
  const before = html.substring(0, index);
  const re = /<h2[^>]*>([\s\S]*?)<\/h2>/gi;
  let last = "";
  let m = re.exec(before);
  while (m !== null) {
    last = stripTags(m[1]);
    m = re.exec(before);
  }
  return last;
}

function location(heading: string, quote: string): string {
  return "【" + heading + "】セクション内の「" + quote.substring(0, 40) + "」の部分";
}

// ───────────────────────── 1. 出典ラベルとリンク先 ─────────────────────────

export function lintCitations(html: string): Issue[] {
  const issues: Issue[] = [];
  const re = /<p class="source-citation">([\s\S]*?)<\/p>/gi;
  let m = re.exec(html);
  while (m !== null) {
    const inner = m[1];
    const label = stripTags(inner).replace(/^※出典元：/, "");
    const heading = headingAt(html, m.index);
    const linkMatch = inner.match(/<a [^>]*href="([^"]+)"/i);

    // 自社資料の出典（プロジェクトにより記載可）はリンク検証の対象外
    if (/自社資料|自社調査/.test(label)) {
      m = re.exec(html);
      continue;
    }

    if (!linkMatch) {
      issues.push({
        type: "missing-source",
        severity: "minor",
        location: location(heading, label),
        description: "出典にリンクがありません（検証済みURLが見つからなかった出典）。出典名が実在し、直前の主張を裏付けるか確認してください",
        original: stripTags(inner),
        suggestion: "一次情報のページを確認してリンクを付けるか、裏付けが取れない場合は主張と出典を削除する",
        confidence: 90,
      });
    } else {
      const url = linkMatch[1];
      const host = hostOf(url);
      const expected = expectedDomainsForOrg(label);
      if (isBlockedDomain(host)) {
        issues.push({
          type: "missing-source",
          severity: "major",
          location: location(heading, label),
          description: "出典のリンク先（" + host + "）は二次まとめ・UGCで、一次情報ではありません",
          original: stripTags(inner),
          suggestion: "発行元の公式ページ（法令は e-Gov法令検索）にリンクを差し替える",
          confidence: 95,
        });
      } else if (!orgMatchesDomain(label, host)) {
        issues.push({
          type: "factual-error",
          severity: "major",
          location: location(heading, label),
          description: "出典ラベルの発行元（" + (expected ? expected.org : "") + "）とリンク先ドメイン（" + host + "）が一致しません",
          original: stripTags(inner),
          suggestion: "ラベルをリンク先の発行元に合わせるか、発行元の公式ページにリンクを差し替える",
          confidence: 95,
        });
      } else if (!isTrustedSourceDomain(host)) {
        issues.push({
          type: "missing-source",
          severity: "minor",
          location: location(heading, label),
          description: "出典のリンク先（" + host + "）は官公庁・自治体等の一次情報ドメインではありません。内容が主張を裏付けるか確認してください",
          original: stripTags(inner),
          suggestion: "可能であれば一次情報（官公庁・自治体・法令データベース）に差し替える",
          confidence: 70,
        });
      }
    }
    m = re.exec(html);
  }
  return issues;
}

// ───────────────────────── 2. 古い年度の制度名 ─────────────────────────

export function lintOutdatedProgramYears(html: string, now?: Date): Issue[] {
  const issues: Issue[] = [];
  const today = now || new Date();
  // 国の制度は年度（4月始まり）単位。1〜3月は前年の年度がまだ有効なため、比較は「現在の年度」で行う
  // 例: 2027年2月時点の「2026年度の補助金」「住宅省エネ2026キャンペーン」は古くない
  const currentFiscalYear = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1;
  const cleaned = cleanHtml(html);
  const text = stripTags(cleaned);
  const seen: Record<string, boolean> = {};

  const patterns = [
    // 住宅省エネ2025キャンペーン / 先進的窓リノベ2025事業 など
    /([ァ-ヶーA-Za-z一-龠ぁ-ん・]{2,20})(20\d{2})(キャンペーン|事業)/g,
    // 2025年度補助金 / 2025年度の助成金 など
    /()(20\d{2})年度(?:の)?[ァ-ヶー一-龠]{0,12}(補助金|助成金|補助事業|キャンペーン)/g,
  ];

  for (const re of patterns) {
    let m = re.exec(text);
    while (m !== null) {
      const year = parseInt(m[2], 10);
      const phrase = m[0];
      if (year < currentFiscalYear && !seen[phrase]) {
        seen[phrase] = true;
        let idx = cleaned.indexOf(phrase);
        if (idx === -1) idx = cleaned.indexOf(m[2]);
        issues.push({
          type: "outdated-info",
          severity: "major",
          location: location(idx >= 0 ? headingAt(cleaned, idx) : "不明", phrase),
          description: "制度名の年度（" + year + "年）が現在の年度（" + currentFiscalYear + "年度）より古い可能性があります。現行年度の制度名・内容か確認してください",
          original: phrase,
          suggestion: "現行年度の正式名称に直すか、年度を出さず「国の省エネ改修の補助制度」のような一般的な表現にする",
          confidence: 80,
        });
      }
      m = re.exec(text);
    }
  }
  return issues;
}

// ───────────────────────── 3. 本文と表の金額 ─────────────────────────

interface MoneyRange {
  min: number; // 万円
  max: number; // 万円
  raw: string;
}

const MONEY_RANGE_RE = /(\d+(?:[.,]\d+)?)\s*(万|億)?\s*円?\s*(?:〜|～|~|-|－|から)\s*(\d+(?:[.,]\d+)?)\s*(万|億)\s*円/;
const COUNT_RANGE_RE = /(\d+)\s*(?:〜|～|~|-|－)\s*(\d+)\s*(戸|㎡|m²|坪)/;
const COUNT_SINGLE_RE = /(\d+)\s*(戸|㎡|m²|坪)/;

function toMan(value: string, unit: string): number {
  const n = parseFloat(value.replace(/,/g, ""));
  return unit === "億" ? n * 10000 : n;
}

function parseMoneyRange(text: string): MoneyRange | null {
  const m = text.match(MONEY_RANGE_RE);
  if (!m) return null;
  const unit2 = m[4];
  const unit1 = m[2] || unit2;
  return { min: toMan(m[1], unit1), max: toMan(m[3], unit2), raw: m[0] };
}

interface TableRow {
  unit: string;
  lo: number;
  hi: number;
  moneys: MoneyRange[]; // 行内のすべての金額セル（外壁・屋根など複数列の表に対応）
  text: string;
  section: string; // 表がある H2
  workKeywords: string[]; // 行（無ければ表の見出し行・直前の見出し）に含まれる工事の種類
}

// 工事の種類（金額比較の前に、同じ工事の話かを判定する）。「塗装」は外壁・屋根の両方に付くため含めない
const WORK_KEYWORDS = ["外壁", "屋根", "防水", "シーリング", "足場", "ベランダ", "バルコニー", "鉄部", "階段", "張り替え", "カバー工法", "雨樋", "共用部", "床"];

function workKeywordsOf(text: string): string[] {
  const found: string[] = [];
  for (const k of WORK_KEYWORDS) {
    if (text.indexOf(k) !== -1) found.push(k);
  }
  return found;
}

function extractTableRows(html: string): TableRow[] {
  const rows: TableRow[] = [];
  const tableRe = /<table[\s\S]*?<\/table>/gi;
  let t = tableRe.exec(html);
  while (t !== null) {
    const section = h2At(html, t.index);
    const tableHeading = headingAt(html, t.index);
    let headerText = "";
    const trRe = /<tr[\s\S]*?<\/tr>/gi;
    let tr = trRe.exec(t[0]);
    let rowIndex = 0;
    while (tr !== null) {
      const cells: string[] = [];
      const cellRe = /<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi;
      let c = cellRe.exec(tr[0]);
      while (c !== null) {
        cells.push(stripTags(c[1]));
        c = cellRe.exec(tr[0]);
      }
      if (rowIndex === 0) headerText = cells.join(" ");
      rowIndex++;
      let count: { unit: string; lo: number; hi: number } | null = null;
      const moneys: MoneyRange[] = [];
      for (const cell of cells) {
        if (!count) {
          const r = cell.match(COUNT_RANGE_RE);
          if (r) {
            count = { unit: r[3], lo: parseInt(r[1], 10), hi: parseInt(r[2], 10) };
          } else {
            const s = cell.match(COUNT_SINGLE_RE);
            if (s && !parseMoneyRange(cell)) {
              count = { unit: s[2], lo: parseInt(s[1], 10), hi: parseInt(s[1], 10) };
            }
          }
        }
        const money = parseMoneyRange(cell);
        if (money) moneys.push(money);
      }
      if (count && moneys.length > 0) {
        const rowText = cells.join(" | ");
        let workKeywords = workKeywordsOf(rowText);
        if (workKeywords.length === 0) workKeywords = workKeywordsOf(headerText + " " + tableHeading + " " + section);
        rows.push({ unit: count.unit, lo: count.lo, hi: count.hi, moneys: moneys, text: rowText, section: section, workKeywords: workKeywords });
      }
      tr = trRe.exec(t[0]);
    }
    t = tableRe.exec(html);
  }
  return rows;
}

export function lintRangeConsistency(html: string): Issue[] {
  const issues: Issue[] = [];
  const cleaned = cleanHtml(html);
  const rows = extractTableRows(cleaned);

  // 表以外の本文
  const bodyHtml = cleaned.replace(/<table[\s\S]*?<\/table>/gi, " ");
  const paraRe = /<(p|li)[^>]*>([\s\S]*?)<\/\1>/gi;
  const sentenceClaims: Array<{ unit: string; n: number; money: MoneyRange; sentence: string; heading: string; section: string }> = [];

  let p = paraRe.exec(bodyHtml);
  while (p !== null) {
    const heading = headingAt(bodyHtml, p.index);
    const section = h2At(bodyHtml, p.index);
    const sentences = stripTags(p[2]).split(/(?<=。)/);
    for (const sentence of sentences) {
      const money = parseMoneyRange(sentence);
      if (!money) continue;
      const countText = sentence.replace(money.raw, " ");
      if (COUNT_RANGE_RE.test(countText)) continue; // 本文側が範囲指定の場合は比較しない
      const c = countText.match(COUNT_SINGLE_RE);
      if (!c) continue;
      sentenceClaims.push({ unit: c[2], n: parseInt(c[1], 10), money: money, sentence: sentence.trim(), heading: heading, section: section });
    }
    p = paraRe.exec(bodyHtml);
  }

  const reported: Record<string, boolean> = {};

  // 本文 vs 表
  // major（自動修正の対象）にするのは、同じ工事の話だと確実に言える場合だけ:
  //   同じH2セクション ＋ 行の金額セルが1つ ＋ 工事の種類が一致（または双方とも記載なし）
  // それ以外は minor（人の確認のみ・自動修正しない）。工事の種類が食い違う場合（外壁と屋根など）は比較しない
  for (const claim of sentenceClaims) {
    const claimWork = workKeywordsOf(claim.sentence);
    for (const row of rows) {
      if (row.unit !== claim.unit) continue;
      if (claim.n < row.lo || claim.n > row.hi) continue;
      let sameAmount = false;
      for (const m of row.moneys) {
        if (m.min === claim.money.min && m.max === claim.money.max) sameAmount = true;
      }
      if (sameAmount) continue;

      let workOverlap = false;
      for (const k of claimWork) {
        if (row.workKeywords.indexOf(k) !== -1) workOverlap = true;
      }
      if (claimWork.length > 0 && row.workKeywords.length > 0 && !workOverlap) continue; // 別の工事

      const key = claim.sentence + "|" + row.text;
      if (reported[key]) continue;
      reported[key] = true;
      const sameSection = claim.section !== "" && claim.section === row.section;
      const sameWork = workOverlap || (claimWork.length === 0 && row.workKeywords.length === 0);
      const confident = sameSection && row.moneys.length === 1 && sameWork;
      issues.push({
        type: "inconsistency",
        severity: confident ? "major" : "minor",
        location: location(claim.heading, claim.sentence),
        description: "本文の「" + claim.n + claim.unit + "：" + claim.money.raw + "」と表の「" + row.text + "」の金額が一致しません" +
          (confident ? "" : "（同じ工事の費用か確認してください）"),
        original: claim.sentence,
        suggestion: row.moneys.length === 1
          ? "本文の金額を表と同じ " + row.moneys[0].raw + " にそろえる（または表を修正する）"
          : "表のどの列の費用かを確認し、本文と表の金額をそろえる",
        confidence: confident ? 90 : 60,
      });
    }
  }

  // 本文同士（同じ戸数・面積で金額が異なる）
  for (let i = 0; i < sentenceClaims.length; i++) {
    for (let j = i + 1; j < sentenceClaims.length; j++) {
      const a = sentenceClaims[i];
      const b = sentenceClaims[j];
      if (a.unit !== b.unit || a.n !== b.n) continue;
      if (a.money.min === b.money.min && a.money.max === b.money.max) continue;
      const key = a.sentence + "|" + b.sentence;
      if (reported[key]) continue;
      reported[key] = true;
      issues.push({
        type: "inconsistency",
        severity: "minor", // 文脈（工事の種類）が異なる可能性があるため自動修正の対象にしない
        location: location(b.heading, b.sentence),
        description: "同じ「" + a.n + a.unit + "」の金額が記事内で異なります（" + a.money.raw + " と " + b.money.raw + "）。同じ工事の費用か確認してください",
        original: b.sentence,
        suggestion: "記事内の金額を1つにそろえる",
        confidence: 85,
      });
    }
  }

  return issues;
}

// ───────────────────────── 4. 根拠注記のない最上級表現 ─────────────────────────

export function lintSuperlatives(html: string): Issue[] {
  const issues: Issue[] = [];
  const cleaned = cleanHtml(html);
  const text = stripTags(cleaned);
  // 優位性の主張になるNo.1だけを対象にする（「手順No.1」のような番号は対象外）
  const re = /((?:シェア|業界|売上|販売|出荷|人気|満足度|実績)[^。、\s]{0,8}?No\.?\s*1(?![0-9])|ナンバーワン|日本一|業界初)/g;
  const seen: Record<string, boolean> = {};
  let m = re.exec(text);
  while (m !== null) {
    // 根拠注記は同じ文の中（句点まで・最大40字）にあるものだけを認める
    let after = text.substring(m.index + m[0].length, m.index + m[0].length + 40);
    const periodIdx = after.indexOf("。");
    if (periodIdx !== -1) after = after.substring(0, periodIdx);
    const hasBasis = /調べ|調査|※/.test(after);
    const context = text.substring(Math.max(0, m.index - 20), m.index + m[0].length + 20);
    if (!hasBasis && !seen[context]) {
      seen[context] = true;
      issues.push({
        type: "legal-risk",
        severity: "major",
        location: location("記事内", context),
        description: "「" + m[0] + "」に根拠注記（調査機関・調査対象・調査年）がありません。景品表示法上、No.1等の表示には客観的な根拠の明記が必要です",
        original: context,
        suggestion: "根拠注記を直後に付ける（例：※20XX年 ○○調べ）か、最上級表現を削除する",
        confidence: 85,
      });
    }
    m = re.exec(text);
  }
  return issues;
}

/** すべての機械チェックを実行 */
export function runArticleFactLint(html: string, now?: Date): Issue[] {
  return []
    .concat(lintCitations(html) as any)
    .concat(lintOutdatedProgramYears(html, now) as any)
    .concat(lintRangeConsistency(html) as any)
    .concat(lintSuperlatives(html) as any) as Issue[];
}
