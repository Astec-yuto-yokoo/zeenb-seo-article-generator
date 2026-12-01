/**
 * 出典ドメインの信頼性判定・組織名とドメインの照合ユーティリティ
 *
 * 用途:
 * - 執筆後の出典リンク付与（writingAgentV3 の searchAndInsertCitationLinks）で、
 *   検索1位を機械的に貼らず「信頼ドメイン かつ 組織名と一致」する結果だけをリンクする
 * - 最終校閲の機械チェック（utils/articleFactLint.ts）で、出典ラベルとリンク先の不一致を検出する
 *
 * 例: 「民法第611条（法務省）」がウィキブックスにリンクされる、といった誤りを防ぐ。
 */

// 組織名 → 公式ドメイン（サフィックス一致）
const ORG_DOMAIN_MAP: Array<{ names: string[]; domains: string[] }> = [
  { names: ["国土交通省", "国交省"], domains: ["mlit.go.jp"] },
  { names: ["環境省"], domains: ["env.go.jp"] },
  { names: ["資源エネルギー庁", "エネ庁"], domains: ["enecho.meti.go.jp", "meti.go.jp"] },
  { names: ["経済産業省", "経産省"], domains: ["meti.go.jp"] },
  { names: ["法務省"], domains: ["moj.go.jp", "e-gov.go.jp"] },
  { names: ["e-Gov", "e-gov", "e－Gov", "デジタル庁"], domains: ["e-gov.go.jp", "digital.go.jp"] },
  { names: ["消費者庁"], domains: ["caa.go.jp"] },
  { names: ["国民生活センター"], domains: ["kokusen.go.jp"] },
  { names: ["総務省統計局", "統計局"], domains: ["stat.go.jp", "e-stat.go.jp"] },
  { names: ["総務省", "消防庁"], domains: ["soumu.go.jp", "fdma.go.jp", "stat.go.jp"] },
  { names: ["e-Stat", "政府統計"], domains: ["e-stat.go.jp"] },
  { names: ["厚生労働省", "厚労省"], domains: ["mhlw.go.jp"] },
  { names: ["国税庁"], domains: ["nta.go.jp"] },
  { names: ["財務省"], domains: ["mof.go.jp"] },
  { names: ["内閣府"], domains: ["cao.go.jp"] },
  { names: ["気象庁"], domains: ["jma.go.jp"] },
  { names: ["金融庁"], domains: ["fsa.go.jp"] },
  { names: ["住宅金融支援機構"], domains: ["jhf.go.jp", "flat35.com"] },
  { names: ["国土技術政策総合研究所", "国総研"], domains: ["nilim.go.jp"] },
  { names: ["建築研究所"], domains: ["kenken.go.jp"] },
  // 都道府県・市区町村は登録しない（「東京都世田谷区」→ city.setagaya.lg.jp のように
  // ラベルからドメインを決められないため）。自治体名は unknownOrgNames() で扱う
];

// 一次情報として扱うドメイン（サフィックス一致）
const TRUSTED_SUFFIXES = [".go.jp", ".lg.jp", ".ac.jp", ".ed.jp"];

// 自治体ドメイン（pref.xxx.jp / city.xxx.jp / town.xxx.yyy.jp / vill.xxx.yyy.jp）
// ※ town.example.co.jp のような属性型ドメイン（co/ne/or 等）の企業サイトは除外する
const LOCAL_GOV_PATTERN = /^(?:[a-z0-9-]+\.)*(pref|city|town|vill)\.([a-z0-9-]+)\.(?:([a-z]+)\.)?jp$/;
const GENERIC_SECOND_LEVEL = ["co", "ne", "or", "ac", "go", "ed", "gr", "ad", "lg"];

function isLocalGovHost(host: string): boolean {
  const m = host.match(LOCAL_GOV_PATTERN);
  if (!m) return false;
  if (GENERIC_SECOND_LEVEL.indexOf(m[2]) !== -1) return false;
  if (m[3] && GENERIC_SECOND_LEVEL.indexOf(m[3]) !== -1) return false;
  return true;
}

// 二次まとめ・UGC 等、出典として扱わないドメイン
const BLOCKED_DOMAINS = [
  "wikipedia.org",
  "wikibooks.org",
  "wikiwand.com",
  "weblio.jp",
  "note.com",
  "ameblo.jp",
  "hatenablog.com",
  "chiebukuro.yahoo.co.jp",
  "detail.chiebukuro.yahoo.co.jp",
  "youtube.com",
  "x.com",
  "twitter.com",
  "instagram.com",
  "facebook.com",
];

/** URL からホスト名（小文字）を取り出す。失敗時は空文字 */
export function hostOf(url: string): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch (e) {
    return "";
  }
}

function hostEndsWith(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

export function isBlockedDomain(host: string): boolean {
  if (!host) return true;
  for (const d of BLOCKED_DOMAINS) {
    if (hostEndsWith(host, d)) return true;
  }
  return false;
}

/** 官公庁・自治体・大学など一次情報として扱えるドメインか */
export function isTrustedSourceDomain(host: string): boolean {
  if (!host || isBlockedDomain(host)) return false;
  for (const suffix of TRUSTED_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  return isLocalGovHost(host);
}

/** 出典テキストに含まれる既知の組織名から、期待ドメイン一覧を返す（該当なしは null） */
export function expectedDomainsForOrg(text: string): { org: string; domains: string[] } | null {
  if (!text) return null;
  for (const entry of ORG_DOMAIN_MAP) {
    for (const name of entry.names) {
      if (text.indexOf(name) !== -1) {
        return { org: name, domains: entry.domains };
      }
    }
  }
  return null;
}

/** 出典ラベルの括弧内から組織名を取り出す（「（国土交通省・環境省・2026年）」→ [国土交通省, 環境省]） */
export function extractOrgNames(label: string): string[] {
  const names: string[] = [];
  const re = /[（(]([^（）()]+)[)）]/g;
  let m = re.exec(label || "");
  while (m !== null) {
    const parts = m[1].split(/[・、,，/／]/);
    for (const raw of parts) {
      const name = raw.trim();
      if (!name) continue;
      if (/^(19|20)\d{2}(年|年度)?/.test(name) || /^令和|^平成/.test(name)) continue; // 年の表記は除く
      names.push(name);
    }
    m = re.exec(label || "");
  }
  return names;
}

/** 出典ラベルの組織名のうち、ORG_DOMAIN_MAP に無いもの（自治体・団体など） */
export function unknownOrgNames(label: string): string[] {
  const result: string[] = [];
  for (const name of extractOrgNames(label)) {
    let known = false;
    for (const entry of ORG_DOMAIN_MAP) {
      for (const n of entry.names) {
        if (name.indexOf(n) !== -1) {
          known = true;
          break;
        }
      }
      if (known) break;
    }
    if (!known && name.indexOf("e-Gov") === -1) result.push(name);
  }
  return result;
}

/** 法令の条文・法令名を指す出典か（e-Gov へのリンクを許容するため） */
export function isLawCitation(text: string): boolean {
  if (!text) return false;
  return /(法|令|規則|条例)(第[0-9０-９一二三四五六七八九十百]+条|\s|（|\(|$)/.test(text) ||
    /第[0-9０-９一二三四五六七八九十百]+条/.test(text);
}

/**
 * 出典ラベル（組織名）とリンク先ドメインが整合するか
 * - 既知の組織名を含む場合: いずれかの組織の期待ドメインに一致すること（法令出典は e-gov.go.jp も可）
 *   例: 「（国土交通省・経済産業省・環境省）」なら mlit / meti / env のどれでもよい
 * - 既知の組織名を含まない場合: 判定不能として true（信頼ドメイン判定は別途行う）
 */
export function orgMatchesDomain(citationText: string, host: string): boolean {
  if (!host) return false;
  let anyOrg = false;
  for (const entry of ORG_DOMAIN_MAP) {
    let mentioned = false;
    for (const name of entry.names) {
      if (citationText.indexOf(name) !== -1) {
        mentioned = true;
        break;
      }
    }
    if (!mentioned) continue;
    anyOrg = true;
    for (const d of entry.domains) {
      if (hostEndsWith(host, d)) return true;
    }
  }
  if (!anyOrg) return true;
  if (isLawCitation(citationText) && hostEndsWith(host, "e-gov.go.jp")) return true;
  return false;
}

/** 文字バイグラム（空白・記号除去後） */
function bigrams(text: string): Set<string> {
  const cleaned = (text || "")
    .replace(/[\s　|｜:：・、。,.\-－—–()（）「」『』【】\[\]]/g, "")
    .toLowerCase();
  const set = new Set<string>();
  for (let i = 0; i < cleaned.length - 1; i++) {
    set.add(cleaned.substring(i, i + 2));
  }
  return set;
}

/**
 * 2つのタイトルの重なり度（オーバーラップ係数 0〜1）
 * 「民法第611条（…）」と「民法 | e-Gov法令検索」のように片方が短い場合でも一致と判定できるよう、
 * 分母は小さい方の集合サイズを用いる
 */
export function titleOverlap(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  A.forEach(function(x) {
    if (B.has(x)) inter++;
  });
  return inter / Math.min(A.size, B.size);
}

/**
 * 2つのタイトルの対称な類似度（0〜1、分母は大きい方の集合サイズ）
 * 「建設業法」と「建設業法施行令」のように一方が他方を含むだけの組み合わせを一致と見なさないために使う
 */
export function titleSimilarity(a: string, b: string): number {
  const A = bigrams(a);
  const B = bigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  A.forEach(function(x) {
    if (B.has(x)) inter++;
  });
  return inter / Math.max(A.size, B.size);
}

/** バイグラム数（短すぎるタイトルの判定用） */
export function bigramCount(text: string): number {
  return bigrams(text).size;
}

/** 出典ラベルから括弧部分を除いた題名部分 */
export function citationTitlePart(label: string): string {
  return (label || "")
    .replace(/[（(][^（）()]*[)）]/g, " ")
    .replace(/【.+?】/g, " ")
    .replace(/[｜|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** サイト名などの定型サフィックスを除いた検索結果タイトル */
export function stripSiteSuffix(title: string): string {
  if (!title) return "";
  return title
    .replace(/\s*[|｜]\s*e-Gov.*$/i, "")
    .replace(/\s*[-－–—|｜]\s*(国土交通省|環境省|経済産業省|法務省|消費者庁|厚生労働省|総務省|国税庁|内閣府).*$/, "")
    .trim();
}
