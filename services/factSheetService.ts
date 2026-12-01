// ファクトシート生成サービス
//
// 構成案確定後〜執筆前に、記事で扱う「一次情報の裏付けが必要な論点」（補助金・法令・公的統計・
// 公的基準など）を Gemini + Google検索グラウンディングで確認し、出典URL付きの事実リストを作る。
// 執筆AI（Claude）はこのリストに載った事実だけを制度名・年度・法令解釈・公的数値として書く。
//
// 背景: 執筆AIは検索ツールを持たないため、記憶だけで制度名・年度・出典名を書き、
// 「住宅省エネ2025キャンペーン」（実際は2026年版が実施中）や実在しない制度名・出典名が混入した。
//
// - 出典URLはグラウンディングの groundingChunks（Gemini が実際に参照したページ）から取り、
//   リダイレクトURLはサーバーの /api/resolve-redirects で実URLへ解決する
// - Gemini が検索せずに答えた（groundingChunks が無い）事実は、申告された出典が官公庁等の一次情報ドメインの
//   場合に限り、検索API（/api/google-search）で同じ題名・同じドメインのページが実在するか確かめてから採用する
//   （内容の最終確認は最終校閲の主張単位ファクト検証が担う）
// - 生成呼び出しは必ずタイムアウト付き（CLAUDE.md「生成系API呼び出しのタイムアウト」）
// - 失敗しても執筆は止めない（null を返し、執筆側は「具体名・年度を書かない」安全側ルールで書く）

import { GoogleGenerativeAI } from "@google/generative-ai";
import {
  hostOf,
  isBlockedDomain,
  isTrustedSourceDomain,
  orgMatchesDomain,
  unknownOrgNames,
  titleOverlap,
  titleSimilarity,
  bigramCount,
  stripSiteSuffix,
} from "../utils/sourceDomains";
import { searchGoogle } from "./googleSearchService";

const API_KEY =
  import.meta.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
const genAI = new GoogleGenerativeAI(API_KEY || "");

const TOPIC_MODEL = "gemini-flash-latest";
const RESEARCH_MODEL = "gemini-pro-latest";
const TOPIC_TIMEOUT_MS = 90000;
const RESEARCH_TIMEOUT_MS = 180000;
const MAX_TOPICS = 5; // 論点ごとにグラウンディング呼び出し1回（費用を抑えるため上限5）
const RESEARCH_CONCURRENCY = 3;

export interface FactSheetItem {
  id: string; // F1, F2...
  topic: string;
  fact: string;
  sourceTitle: string;
  sourceOrg: string;
  url: string; // 解決済みの実URL
  host: string;
  primary: boolean; // 官公庁・自治体等の一次情報ドメインか
  grounded: boolean; // Geminiが実際に参照したページか（false は検索APIで出典ページの実在のみ確認）
}

export interface FactSheet {
  generatedAt: string; // ISO
  dateLabel: string; // 例: 2026年12月1日
  items: FactSheetItem[];
  unresolvedTopics: string[]; // 確認できなかった論点（執筆では具体記載しない）
}

interface FactTopic {
  topic: string;
  question: string;
}

/** 本日の日付（日本語表記） */
export function getTodayLabel(now?: Date): string {
  const d = now || new Date();
  return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日";
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: any = null;
  const timeout = new Promise<never>(function(_, reject) {
    timer = setTimeout(function() {
      reject(new Error(label + " がタイムアウトしました（" + ms + "ms）"));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(function() {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

function extractJson(text: string): any {
  if (!text) return null;
  const cleaned = text.replace(/```(?:json)?/gi, "");
  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");
  if (first === -1 || last <= first) return null;
  try {
    return JSON.parse(cleaned.slice(first, last + 1));
  } catch (e) {
    return null;
  }
}

function getBackendBaseUrl(): string {
  return import.meta.env.VITE_BACKEND_URL || "http://localhost:3003";
}

/** grounding-api-redirect URL をサーバー経由で実URLへ解決する */
async function resolveRedirectUrls(urls: string[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  if (urls.length === 0) return map;
  try {
    const internalKey = import.meta.env.VITE_INTERNAL_API_KEY;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (internalKey) headers["x-api-key"] = internalKey;
    const response = await withTimeout(
      fetch(getBackendBaseUrl() + "/api/resolve-redirects", {
        method: "POST",
        headers: headers,
        body: JSON.stringify({ urls: urls }),
      }),
      30000,
      "出典URL解決"
    );
    if (!response.ok) {
      console.warn("⚠️ [FactSheet] 出典URL解決APIエラー: " + response.status);
      return map;
    }
    const data = await response.json();
    const results = data && Array.isArray(data.results) ? data.results : [];
    for (const r of results) {
      if (r && r.url && r.resolved) {
        map[r.url] = r.resolved;
      }
    }
  } catch (error) {
    console.warn("⚠️ [FactSheet] 出典URL解決に失敗:", error);
  }
  return map;
}

/** 構成案から一次情報の裏付けが必要な論点を抽出 */
async function extractFactTopics(keyword: string, outline: string, todayLabel: string): Promise<FactTopic[]> {
  const prompt = `あなたはSEO記事の事実確認担当です。本日は${todayLabel}です。
以下の構成案（執筆メモを含む）を読み、執筆時に「一次情報での裏付け」が必要な論点を最大${MAX_TOPICS}件抽出してください。

【対象にする論点】
- 補助金・助成金・税制などの公的制度（正式名称・年度・対象工事・補助額・申請時期・期限）
- 法令・条文の内容（例: 民法の修繕義務・賃料減額、建設業法の許可要件）
- 公的統計・公的調査のデータ
- 公的な基準・規格・ガイドライン（JIS、JASS、国交省ガイドライン等）

【対象外】
- 一般的な費用相場・施工手順・業者のノウハウなど、公的な一次情報が存在しない論点

【メインキーワード】
${keyword}

【構成案】
${outline.slice(0, 12000)}

【出力】JSONのみ。questionは検索で確かめられる具体的な問いにすること。
{"topics":[{"topic":"論点の短い名前","question":"一次情報で確かめる具体的な問い"}]}`;

  const model = genAI.getGenerativeModel({
    model: TOPIC_MODEL,
    generationConfig: { temperature: 0.2, maxOutputTokens: 4096, responseMimeType: "application/json" } as any,
  });
  const result = await withTimeout(model.generateContent(prompt), TOPIC_TIMEOUT_MS, "ファクトシート論点抽出");
  const parsed = extractJson(result.response.text());
  const topics: FactTopic[] = [];
  if (parsed && Array.isArray(parsed.topics)) {
    for (const t of parsed.topics) {
      if (t && t.topic && t.question) {
        topics.push({ topic: String(t.topic), question: String(t.question) });
      }
    }
  }
  return topics.slice(0, MAX_TOPICS);
}

interface ResearchedFact {
  topic: string;
  fact: string;
  sourceTitle: string;
  sourceOrg: string;
  url: string;
  grounded: boolean; // true: Geminiが実際に参照したページ / false: 検索APIで出典ページの実在を確認
}

/**
 * グラウンディング情報が無い事実について、申告された出典ページが実在するかを検索APIで確かめる
 * 条件: 申告ドメインが一次情報ドメイン・検索結果が同じドメイン・発行元とドメインが一致・題名が十分に重なる
 */
async function findDeclaredPrimarySource(sourceTitle: string, sourceOrg: string, sourceDomain: string): Promise<string> {
  if (!sourceTitle || !sourceDomain || !isTrustedSourceDomain(sourceDomain)) return "";
  try {
    const query = (sourceTitle + " " + (sourceOrg || "")).trim();
    const results = await withTimeout(searchGoogle(query, "", "", 8), 30000, "出典ページ検索");
    for (const r of results || []) {
      const host = hostOf(r.link);
      if (!host || !isTrustedSourceDomain(host)) continue;
      if (!(host === sourceDomain || host.endsWith("." + sourceDomain) || sourceDomain.endsWith("." + host))) continue;
      const label = sourceTitle + "（" + sourceOrg + "）";
      if (!orgMatchesDomain(label, host)) continue;
      // 自治体など対応表に無い発行組織は、検索結果の題名か抜粋に含まれていること（別の自治体のページを避ける）
      const unknownOrgs = unknownOrgNames(label);
      if (unknownOrgs.length > 0) {
        const hay = (r.title || "") + " " + (r.snippet || "");
        let found = false;
        for (const o of unknownOrgs) {
          if (hay.indexOf(o) !== -1) {
            found = true;
            break;
          }
        }
        if (!found) continue;
      }
      const resultTitle = stripSiteSuffix(r.title);
      if (bigramCount(resultTitle) < 3) continue;
      if (titleOverlap(sourceTitle, resultTitle) < 0.5 || titleSimilarity(sourceTitle, resultTitle) < 0.3) continue;
      return r.link;
    }
  } catch (error) {
    console.warn("⚠️ [FactSheet] 出典ページ検索に失敗:", error);
  }
  return "";
}

function normalizeForMatch(text: string): string {
  return (text || "").replace(/[\s　"'「」]/g, "");
}

/** 1論点を Google検索グラウンディングで調査し、出典URL付きの事実を返す */
async function researchTopic(keyword: string, topic: FactTopic, todayLabel: string): Promise<{ facts: ResearchedFact[]; unknowns: string[] }> {
  const prompt = `本日は${todayLabel}です。Google検索で一次情報（官公庁・自治体・法令データベース・公的機関・規格団体）を確認し、次の問いに答えてください。

【問い】
${topic.question}

【記事のテーマ】
${keyword}

【ルール】
- 回答する前に必ずGoogle検索を実行し、検索で開いたページの記載だけを根拠にする
- 本日時点で有効な最新の情報を使う。制度名・年度は公式ページの表記どおりに書く
- 検索で確認できた事実だけを書く。確認できない事項は facts に入れず unknowns に書く
- 1件の fact は1〜2文。対象・条件・数値・年度・申請時期を省略しない
- sourceTitle は根拠にしたページの題名、sourceOrg は発行組織名、sourceDomain はそのページのドメイン（例: mlit.go.jp）
- 個人ブログ・まとめサイト・Wikipedia/Wikibooks を根拠にしない

【出力】JSONのみ（前後に説明文を書かない）
{"facts":[{"fact":"...","sourceTitle":"...","sourceOrg":"...","sourceDomain":"..."}],"unknowns":["..."]}`;

  const model = genAI.getGenerativeModel({
    model: RESEARCH_MODEL,
    tools: [{ googleSearch: {} }] as any,
    generationConfig: { temperature: 1.0, maxOutputTokens: 8192 },
  } as any);

  const result = await withTimeout(model.generateContent(prompt), RESEARCH_TIMEOUT_MS, "ファクトシート調査「" + topic.topic + "」");
  const response: any = result.response;
  const text = response.text();
  const parsed = extractJson(text);

  // グラウンディング情報（段階的nullチェック）
  let chunks: any[] = [];
  let supports: any[] = [];
  const candidates = response && response.candidates ? response.candidates : null;
  if (candidates && candidates.length > 0) {
    const meta = candidates[0] && candidates[0].groundingMetadata ? candidates[0].groundingMetadata : null;
    if (meta && Array.isArray(meta.groundingChunks)) chunks = meta.groundingChunks;
    if (meta && Array.isArray(meta.groundingSupports)) supports = meta.groundingSupports;
  }

  const redirectUrls: string[] = [];
  for (const c of chunks) {
    const uri = c && c.web && c.web.uri ? String(c.web.uri) : "";
    if (uri) redirectUrls.push(uri);
  }
  const resolvedMap = await resolveRedirectUrls(redirectUrls);

  // チャンクごとの実URL・ホスト
  const chunkInfo = chunks.map(function(c: any) {
    const uri = c && c.web && c.web.uri ? String(c.web.uri) : "";
    const title = c && c.web && c.web.title ? String(c.web.title).toLowerCase() : "";
    const resolved = uri ? resolvedMap[uri] || "" : "";
    return { url: resolved, host: hostOf(resolved), titleDomain: title };
  });

  const facts: ResearchedFact[] = [];
  const unknowns: string[] = [];
  if (parsed && Array.isArray(parsed.unknowns)) {
    for (const u of parsed.unknowns) {
      if (u) unknowns.push(String(u));
    }
  }

  const rawFacts = parsed && Array.isArray(parsed.facts) ? parsed.facts : [];
  console.log(
    "  🔍 [FactSheet] 「" + topic.topic + "」: 事実候補 " + rawFacts.length + "件 / 参照ページ " + chunks.length +
    "件（URL解決 " + Object.keys(resolvedMap).length + "件）" + (parsed ? "" : " ※応答JSONの解析失敗: " + text.substring(0, 120))
  );
  for (const f of rawFacts) {
    if (!f || !f.fact) continue;
    const factText = String(f.fact);
    const sourceDomain = f.sourceDomain ? String(f.sourceDomain).toLowerCase().replace(/^www\./, "") : "";

    // 1) groundingSupports で、この fact の文面を裏付けたチャンクを特定
    const candidateIdx: number[] = [];
    const normFact = normalizeForMatch(factText);
    for (const s of supports) {
      const segText = s && s.segment && s.segment.text ? normalizeForMatch(String(s.segment.text)) : "";
      if (segText.length < 8) continue;
      if (normFact.indexOf(segText) !== -1 || segText.indexOf(normFact) !== -1) {
        const idxs = s && Array.isArray(s.groundingChunkIndices) ? s.groundingChunkIndices : [];
        for (const i of idxs) {
          if (candidateIdx.indexOf(i) === -1) candidateIdx.push(i);
        }
      }
    }
    // 2) 見つからない場合は全チャンクを候補にする
    const pool = candidateIdx.length > 0 ? candidateIdx : chunkInfo.map(function(_: any, i: number) { return i; });

    // 出典表記（題名＋発行組織）とリンク先が食い違わないよう、発行組織とドメインの一致を必ず確認する
    const declaredLabel = (f.sourceTitle ? String(f.sourceTitle) : "") + "（" + (f.sourceOrg ? String(f.sourceOrg) : "") + "）";

    // 申告ドメインに一致 → 一次情報ドメイン の順で選ぶ
    let chosen = -1;
    if (sourceDomain) {
      const domainMatches: number[] = [];
      for (const i of pool) {
        const info = chunkInfo[i];
        if (!info || !info.url) continue;
        if (!(info.host === sourceDomain || info.host.endsWith("." + sourceDomain) || info.titleDomain === sourceDomain)) continue;
        if (!orgMatchesDomain(declaredLabel, info.host)) continue;
        domainMatches.push(i);
      }
      // 事実の文面と参照ページを対応づけられない（groundingSupports が一致しない）場合、
      // 同じドメインのページが複数あるとどれが根拠か決められないため採用しない
      if (domainMatches.length > 0 && (candidateIdx.length > 0 || domainMatches.length === 1)) {
        chosen = domainMatches[0];
      }
    }
    if (chosen === -1 && candidateIdx.length > 0) {
      for (const i of pool) {
        const info = chunkInfo[i];
        if (info && info.url && isTrustedSourceDomain(info.host) && orgMatchesDomain(declaredLabel, info.host)) {
          chosen = i;
          break;
        }
      }
    }
    if (chosen === -1) {
      // グラウンディングで出典を特定できない → 申告された一次情報ページの実在を検索APIで確認
      const declaredUrl = await findDeclaredPrimarySource(
        f.sourceTitle ? String(f.sourceTitle) : "",
        f.sourceOrg ? String(f.sourceOrg) : "",
        sourceDomain
      );
      if (declaredUrl) {
        console.log("    🔗 出典ページを検索で確認: " + factText.substring(0, 40) + " → " + declaredUrl);
        facts.push({
          topic: topic.topic,
          fact: factText,
          sourceTitle: String(f.sourceTitle),
          sourceOrg: f.sourceOrg ? String(f.sourceOrg) : hostOf(declaredUrl),
          url: declaredUrl,
          grounded: false,
        });
        continue;
      }
      console.log("    ⏭️ 出典を特定できず除外（申告ドメイン: " + (sourceDomain || "なし") + "）: " + factText.substring(0, 50));
      unknowns.push(factText);
      continue;
    }

    const info = chunkInfo[chosen];
    if (!info.url || isBlockedDomain(info.host)) {
      unknowns.push(factText);
      continue;
    }

    facts.push({
      topic: topic.topic,
      fact: factText,
      sourceTitle: f.sourceTitle ? String(f.sourceTitle) : info.host,
      sourceOrg: f.sourceOrg ? String(f.sourceOrg) : info.host,
      url: info.url,
      grounded: true,
    });
  }

  return { facts: facts, unknowns: unknowns };
}

/**
 * 構成案からファクトシートを作る。失敗時は null（執筆は継続する）
 */
export async function buildFactSheet(keyword: string, outline: string): Promise<FactSheet | null> {
  const startTime = Date.now();
  const todayLabel = getTodayLabel();
  console.log("\n🔎 [FactSheet] 一次情報の確認を開始（" + todayLabel + "時点）");

  let topics: FactTopic[] = [];
  try {
    topics = await extractFactTopics(keyword, outline, todayLabel);
  } catch (error) {
    console.warn("⚠️ [FactSheet] 論点抽出に失敗:", error);
    return null;
  }

  if (topics.length === 0) {
    console.log("ℹ️ [FactSheet] 一次情報の裏付けが必要な論点はありません");
    return { generatedAt: new Date().toISOString(), dateLabel: todayLabel, items: [], unresolvedTopics: [] };
  }

  console.log("📋 [FactSheet] 論点 " + topics.length + "件: " + topics.map(function(t) { return t.topic; }).join(" / "));

  const items: FactSheetItem[] = [];
  const unresolvedTopics: string[] = [];

  for (let i = 0; i < topics.length; i += RESEARCH_CONCURRENCY) {
    const batch = topics.slice(i, i + RESEARCH_CONCURRENCY);
    const results = await Promise.all(
      batch.map(function(topic) {
        return researchTopic(keyword, topic, todayLabel).catch(function(error) {
          console.warn("⚠️ [FactSheet] 「" + topic.topic + "」の調査に失敗:", error);
          return { facts: [] as ResearchedFact[], unknowns: [topic.question] };
        });
      })
    );

    for (let j = 0; j < batch.length; j++) {
      const r = results[j];
      if (r.facts.length === 0) {
        unresolvedTopics.push(batch[j].topic);
      }
      for (const f of r.facts) {
        const host = hostOf(f.url);
        items.push({
          id: "F" + (items.length + 1),
          topic: f.topic,
          fact: f.fact,
          sourceTitle: f.sourceTitle,
          sourceOrg: f.sourceOrg,
          url: f.url,
          host: host,
          primary: isTrustedSourceDomain(host),
          grounded: f.grounded,
        });
      }
    }
  }

  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log("✅ [FactSheet] 完了: 確認済みの事実 " + items.length + "件 / 未確認の論点 " + unresolvedTopics.length + "件 (" + elapsed + "秒)");
  items.forEach(function(item) {
    console.log("  [" + item.id + "]" + (item.grounded ? "" : "（出典ページ実在のみ確認）") + " " + item.fact.substring(0, 60) + " → " + item.url);
  });

  return {
    generatedAt: new Date().toISOString(),
    dateLabel: todayLabel,
    items: items,
    unresolvedTopics: unresolvedTopics,
  };
}

/** ファクトシートの出典表記（執筆AIに使わせる固定文字列） */
export function factCitationLabel(item: FactSheetItem): string {
  return item.sourceTitle + "（" + item.sourceOrg + "）";
}

/** 執筆プロンプトに渡すテキスト */
export function formatFactSheetForPrompt(sheet: FactSheet | null): string {
  if (!sheet) {
    return `
【ファクトシート】
（一次情報の確認ができなかったため、ファクトシートはありません）
→ 制度名・年度・補助額・申請時期、法令の条文の内容、公的統計の数値は具体的に書かないこと。
  補助金・法令に触れる場合は「制度の内容や申請時期は年度・自治体ごとに異なるため、公式情報で最新の要件を確認する」旨の一般論にとどめる。出典も付けない。
`;
  }

  const lines: string[] = [];
  lines.push("");
  lines.push("【ファクトシート（" + sheet.dateLabel + "時点・Google検索で一次情報を確認済み）】");
  if (sheet.items.length === 0) {
    lines.push("（確認済みの事実はありません）");
  }
  for (const item of sheet.items) {
    lines.push(
      "- [" + item.id + "] 論点: " + item.topic + "\n" +
      "  事実: " + item.fact + "\n" +
      "  出典表記: ※出典元：" + factCitationLabel(item)
    );
  }
  if (sheet.unresolvedTopics.length > 0) {
    lines.push("");
    lines.push("【確認できなかった論点】（具体名・年度・数値を書かず、一般論にとどめる。出典も付けない）");
    for (const t of sheet.unresolvedTopics) {
      lines.push("- " + t);
    }
  }
  lines.push("");
  return lines.join("\n");
}
