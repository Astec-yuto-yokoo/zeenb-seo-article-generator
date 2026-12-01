/**
 * 参考資料（独自情報ソース）サービス
 * バックエンドAPIとの通信 + AIによる構造化分析 + プロンプト用テキスト整形
 */

import { GoogleGenerativeAI } from "@google/generative-ai";

export interface ReferenceMaterial {
  id: string;
  originalFileName: string;
  fileType: string;
  fileSize: number;
  title: string;
  description: string;
  tags: string[];
  uploadedAt: string;
  extractedTextLength: number;
  status: string;
  meaningfulTextLength?: number; // ページ区切り・空白を除いた実質文字数（サーバーが算出）
  extractionMethod?: string; // "text-layer" | "gemini-pdf" | "plain"
  lowText?: boolean; // 本文をほとんど読み取れていない
  extractionError?: string; // 読み取りに失敗した理由（あれば）
  contentMissing?: boolean; // このPCに本文データが無い（別のPCで登録された資料。一覧取得時にサーバーが付与）
}

// 実質文字数がこれ未満の資料は、記事に反映できる内容がないとみなす（サーバー側の LOW_TEXT_THRESHOLD と揃える）
export const LOW_TEXT_THRESHOLD = 200;

/** ページ区切りと空白を除いた実質文字数 */
export function countMeaningfulChars(text: string): number {
  if (!text) return 0;
  return text
    .replace(/--\s*\d+\s*of\s*\d+\s*--/g, "")
    .replace(/--\s*p\.\s*\d+\s*--/g, "")
    .replace(/\s+/g, "").length;
}

/**
 * 本文をほとんど読み取れていない資料か（アウトライン化PDFの抽出失敗など）
 * 該当する資料は選んでも記事に内容が反映されないため、UIで警告する
 */
export function isLowTextMaterial(m: ReferenceMaterial): boolean {
  if (m.contentMissing === true) return true;
  if (m.lowText === true) return true;
  if (typeof m.meaningfulTextLength === "number") {
    return m.meaningfulTextLength < LOW_TEXT_THRESHOLD;
  }
  return m.extractedTextLength < LOW_TEXT_THRESHOLD;
}

/**
 * 資料を記事に反映できない理由（問題がなければ空文字）。UIの警告表示に使う
 */
export function getMaterialProblem(m: ReferenceMaterial): string {
  if (m.contentMissing === true) {
    return "このPCに本文データがありません（別のPCで登録された資料です）。使う場合はアップロードし直してください";
  }
  if (isLowTextMaterial(m)) {
    return "本文を読み取れていません。参考資料タブで「再抽出」を試してください";
  }
  return "";
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: any = null;
  const timeout = new Promise<never>(function (_, reject) {
    timer = setTimeout(function () {
      reject(new Error(label + " がタイムアウトしました（" + ms + "ms）"));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(function () {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

// 参考資料のAI分析（Gemini）のタイムアウト
const MATERIAL_ANALYSIS_TIMEOUT_MS = 120000;

export interface ReferenceMaterialWithContent extends ReferenceMaterial {
  extractedText: string;
}

// プロンプトに注入するテキストの最大文字数
const MAX_PROMPT_CHARS = 15000;

function getApiBase(): string {
  const viteApiUrl = import.meta.env.VITE_API_URL;
  if (viteApiUrl) {
    return String(viteApiUrl).replace("/api", "");
  }
  const backendUrl = import.meta.env.VITE_BACKEND_URL;
  if (backendUrl) {
    return String(backendUrl);
  }
  return "http://localhost:3003";
}

function getApiKey(): string {
  return String(import.meta.env.VITE_INTERNAL_API_KEY || "");
}

function getHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const apiKey = getApiKey();
  if (apiKey) {
    headers["x-api-key"] = apiKey;
  }
  return headers;
}

/**
 * ファイルをアップロード
 */
export async function uploadMaterial(
  file: File,
  title?: string,
  description?: string,
  tags?: string[]
): Promise<ReferenceMaterial> {
  const formData = new FormData();
  formData.append("file", file);
  if (title) formData.append("title", title);
  if (description) formData.append("description", description);
  if (tags && tags.length > 0) formData.append("tags", JSON.stringify(tags));

  const response = await fetch(
    getApiBase() + "/api/reference-materials/upload",
    {
      method: "POST",
      headers: getHeaders(),
      body: formData,
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(function () {
      return { error: "アップロードに失敗しました" };
    });
    throw new Error(err.error || "アップロードに失敗しました");
  }

  const data = await response.json();
  return data.material;
}

/**
 * 参考資料一覧を取得
 */
export async function listMaterials(
  tags?: string[]
): Promise<ReferenceMaterial[]> {
  let url = getApiBase() + "/api/reference-materials";
  if (tags && tags.length > 0) {
    url += "?tags=" + encodeURIComponent(tags.join(","));
  }

  const response = await fetch(url, {
    headers: getHeaders(),
  });

  if (!response.ok) {
    const err = await response.json().catch(function () {
      return { error: "一覧取得に失敗しました" };
    });
    throw new Error(err.error || "一覧取得に失敗しました");
  }

  const data = await response.json();
  return data.materials || [];
}

/**
 * 抽出テキストを取得
 */
export async function getExtractedText(
  id: string
): Promise<{ title: string; originalFileName: string; extractedText: string }> {
  const response = await fetch(
    getApiBase() + "/api/reference-materials/" + id,
    {
      headers: getHeaders(),
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(function () {
      return { error: "テキスト取得に失敗しました" };
    });
    throw new Error(err.error || "テキスト取得に失敗しました");
  }

  return response.json();
}

/**
 * 保存済みファイルからテキストを抽出し直す（アップロード時に読み取れなかった資料の救済用）
 */
export async function reextractMaterial(
  id: string
): Promise<{ material: ReferenceMaterial; updated: boolean; warning: string }> {
  const response = await fetch(
    getApiBase() + "/api/reference-materials/" + id + "/reextract",
    {
      method: "POST",
      headers: getHeaders(),
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(function () {
      return { error: "再抽出に失敗しました" };
    });
    throw new Error(err.error || "再抽出に失敗しました");
  }

  const data = await response.json();
  return {
    material: data.material,
    updated: data.updated === true,
    warning: data.warning ? String(data.warning) : "",
  };
}

/**
 * 参考資料を削除
 */
export async function deleteMaterial(id: string): Promise<void> {
  const response = await fetch(
    getApiBase() + "/api/reference-materials/" + id,
    {
      method: "DELETE",
      headers: getHeaders(),
    }
  );

  if (!response.ok) {
    const err = await response.json().catch(function () {
      return { error: "削除に失敗しました" };
    });
    throw new Error(err.error || "削除に失敗しました");
  }
}

/**
 * 選択された参考資料のIDリストから、AIプロンプト用コンテキストを構築
 */
export async function buildPromptContext(
  selectedIds: string[]
): Promise<string> {
  if (!selectedIds || selectedIds.length === 0) {
    return "";
  }

  console.log(
    "📚 参考資料コンテキスト構築中...",
    selectedIds.length,
    "件"
  );

  // 各資料のテキストを取得
  const materialsWithContent: Array<{
    title: string;
    originalFileName: string;
    extractedText: string;
  }> = [];

  for (let i = 0; i < selectedIds.length; i++) {
    try {
      const data = await getExtractedText(selectedIds[i]);
      materialsWithContent.push(data);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        "⚠️ 参考資料テキスト取得失敗 (ID: " + selectedIds[i] + "):",
        errMsg
      );
    }
  }

  if (materialsWithContent.length === 0) {
    return "";
  }

  // 合計文字数を計算し、必要に応じてトランケート
  let totalChars = 0;
  for (let i = 0; i < materialsWithContent.length; i++) {
    totalChars += materialsWithContent[i].extractedText.length;
  }

  const needsTruncation = totalChars > MAX_PROMPT_CHARS;
  const charPerMaterial = needsTruncation
    ? Math.floor(MAX_PROMPT_CHARS / materialsWithContent.length)
    : 0;

  // コンテキストテキスト組み立て
  const parts: string[] = [];

  for (let i = 0; i < materialsWithContent.length; i++) {
    const m = materialsWithContent[i];
    let text = m.extractedText;

    if (needsTruncation && text.length > charPerMaterial) {
      text = text.substring(0, charPerMaterial) + "\n（以下省略）";
    }

    parts.push(
      "--- 参考資料" +
        (i + 1) +
        ": " +
        m.title +
        " (出典: " +
        m.originalFileName +
        ") ---\n" +
        text
    );
  }

  const context = parts.join("\n\n");

  console.log(
    "✅ 参考資料コンテキスト構築完了:",
    materialsWithContent.length,
    "件,",
    context.length,
    "文字"
  );

  return context;
}

/**
 * 参考資料をAIで分析し、記事テーマに関連する情報を構造化して抽出する
 *
 * @param selectedIds 選択された参考資料のIDリスト
 * @param keyword 記事のターゲットキーワード
 * @returns 構造化された分析結果テキスト（構成案・執筆プロンプト両方で使用）
 */
export async function analyzeForArticle(
  selectedIds: string[],
  keyword: string
): Promise<string> {
  if (!selectedIds || selectedIds.length === 0) {
    return "";
  }

  var apiKey =
    import.meta.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.warn("⚠️ Gemini APIキー未設定のためフォールバック（生テキスト注入）");
    return buildPromptContext(selectedIds);
  }

  console.log(
    "🔬 参考資料のAI分析開始...",
    selectedIds.length,
    "件 / キーワード:",
    keyword
  );

  // 各資料のテキストを取得
  var materialsWithContent: Array<{
    title: string;
    originalFileName: string;
    extractedText: string;
  }> = [];

  for (var i = 0; i < selectedIds.length; i++) {
    try {
      var data = await getExtractedText(selectedIds[i]);
      materialsWithContent.push(data);
    } catch (err) {
      var errMsg = err instanceof Error ? err.message : String(err);
      console.error(
        "⚠️ 参考資料テキスト取得失敗 (ID: " + selectedIds[i] + "):",
        errMsg
      );
    }
  }

  if (materialsWithContent.length === 0) {
    return "";
  }

  // 各資料のテキストを準備（8000文字ずつに制限）
  var MAX_PER_MATERIAL = 8000;
  var rawParts: string[] = [];
  for (var j = 0; j < materialsWithContent.length; j++) {
    var m = materialsWithContent[j];
    var text = m.extractedText;
    if (text.length > MAX_PER_MATERIAL) {
      text = text.substring(0, MAX_PER_MATERIAL) + "\n（以下省略）";
    }
    rawParts.push(
      "【資料" + (j + 1) + "】" + m.title + "（" + m.originalFileName + "）\n" + text
    );
  }
  var rawText = rawParts.join("\n\n");

  // Geminiで構造化分析
  try {
    var genAI = new GoogleGenerativeAI(apiKey);
    var model = genAI.getGenerativeModel({
      model: "gemini-flash-latest",
      generationConfig: {
        temperature: 0.3,
        maxOutputTokens: 4096,
      },
    });

    var analysisPrompt = "あなたはSEOコンテンツの資料分析の専門家です。\n" +
      "以下の参考資料から、記事テーマ「" + keyword + "」に関連する情報を抽出・構造化してください。\n\n" +
      "【分析対象の参考資料】\n" + rawText + "\n\n" +
      "【抽出ルール】\n" +
      "以下のカテゴリに分けて、記事に活用できる情報を抽出してください。\n" +
      "各項目は具体的な数値・固有名詞を含め、記事本文にそのまま引用できる粒度で記載してください。\n" +
      "該当する情報がないカテゴリは「該当なし」と記載してください。\n\n" +
      "■ 独自データ・統計\n" +
      "（自社調査の数値、アンケート結果、実績データなど。数値・母数・時点を明記）\n\n" +
      "■ 専門的知見・ノウハウ\n" +
      "（業界の専門家としての見解、独自の方法論、実務上のポイントなど）\n\n" +
      "■ 導入事例・成功体験\n" +
      "（クライアント企業名、課題、施策、具体的な成果・数値。Before/Afterで記載）\n\n" +
      "■ 業界トレンド・市場情報\n" +
      "（市場規模、成長率、法改正、技術動向など。年・出典を明記）\n\n" +
      "■ 比較・選定基準\n" +
      "（サービス比較のポイント、料金体系、機能差分など）\n\n" +
      "■ FAQ・よくある課題\n" +
      "（顧客からの質問、よくある誤解、注意すべき落とし穴など）\n\n" +
      "■ 記事への活用提案\n" +
      "（上記の情報を記事のどの部分に、どのように挿入すると効果的かを3-5個提案。\n" +
      "  例: 「リード文で〇〇の統計を引用し、課題の深刻さを示す」\n" +
      "  例: 「H2『導入事例』で□□社の成功体験をBefore/After形式で紹介」）\n\n" +
      "【重要】\n" +
      "- 記事テーマ「" + keyword + "」との関連性が高い情報を優先すること\n" +
      "- 資料に含まれない情報を捏造しないこと\n" +
      "- 各項目に出典元の資料名を明記すること（例: 出典: 資料1「〇〇」）\n" +
      "- E-E-A-T（経験・専門性・権威性・信頼性）を高める情報を重点的に抽出すること";

    console.log("🤖 Gemini Flash で参考資料を分析中...");
    var startTime = Date.now();

    var result = await withTimeout(
      model.generateContent(analysisPrompt),
      MATERIAL_ANALYSIS_TIMEOUT_MS,
      "参考資料のAI分析"
    );
    var analysisResult = result.response.text();

    var elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(
      "✅ 参考資料分析完了: " + elapsed + "秒, " + analysisResult.length + "文字"
    );

    // 分析結果を整形して返す
    var output =
      "【参考資料AI分析結果】\n" +
      "分析対象: " + materialsWithContent.length + "件の資料 / 記事テーマ: 「" + keyword + "」\n" +
      "出典資料: " + materialsWithContent.map(function (mat, idx) {
        return "資料" + (idx + 1) + "「" + mat.title + "」";
      }).join("、") + "\n\n" +
      analysisResult;

    return output;
  } catch (err) {
    var analyzeErr = err instanceof Error ? err.message : String(err);
    console.error("⚠️ AI分析に失敗。生テキストにフォールバック:", analyzeErr);
    // フォールバック: 従来の生テキスト注入
    return buildPromptContext(selectedIds);
  }
}

// ===== H2セクション別の参考資料（執筆時に本文を渡す） =====
// 構成案のH2で選んだ資料は、以前は「資料名」しか執筆プロンプトに渡っておらず、
// 執筆AIがファイル名から製品名だけ拾って一般論で説明を埋めていた。
// 執筆開始時に資料の本文を取得し、そのH2で使える情報を抜き出して渡す。

export interface SectionMaterialRequest {
  sectionIndex: number; // 構成案 outline[] のインデックス（0始まり）
  heading: string;
  subheadings: string[];
  materialIds: string[];
}

export interface SectionMaterialDetail {
  sectionIndex: number;
  heading: string;
  materialTitles: string[]; // 本文を読み取れた資料
  unreadableTitles: string[]; // 本文を読み取れなかった資料（執筆AIに推測で書かせない）
  content: string; // 執筆プロンプトへ渡す資料情報（空なら材料なし）
}

// 資料の合計がこの文字数以下なら、AIで抜き出さずそのまま渡す
const SECTION_RAW_PASS_THROUGH_CHARS = 5000;
// AIでの抜き出しに渡す1資料あたりの上限
const SECTION_MAX_CHARS_PER_MATERIAL = 30000;
// 抜き出しに失敗したときに生テキストで渡す1セクションあたりの上限
const SECTION_FALLBACK_CHARS = 6000;

function buildRawSectionContent(
  materials: Array<{ title: string; text: string }>,
  maxTotalChars: number
): string {
  const perMaterial = Math.floor(maxTotalChars / Math.max(materials.length, 1));
  const parts: string[] = [];
  for (let i = 0; i < materials.length; i++) {
    const m = materials[i];
    let text = m.text;
    if (text.length > perMaterial) {
      text = text.substring(0, perMaterial) + "\n（以下省略）";
    }
    parts.push("■ " + m.title + "\n" + text);
  }
  return parts.join("\n\n");
}

async function extractSectionFacts(
  keyword: string,
  section: SectionMaterialRequest,
  materials: Array<{ title: string; text: string }>
): Promise<string> {
  const apiKey = import.meta.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("Gemini APIキー未設定");
  }

  const rawParts: string[] = [];
  for (let i = 0; i < materials.length; i++) {
    const m = materials[i];
    let text = m.text;
    if (text.length > SECTION_MAX_CHARS_PER_MATERIAL) {
      text = text.substring(0, SECTION_MAX_CHARS_PER_MATERIAL) + "\n（以下省略）";
    }
    rawParts.push("【資料" + (i + 1) + "】" + m.title + "\n" + text);
  }

  const h3List = section.subheadings.length > 0
    ? section.subheadings.map(function (h) { return "- " + h; }).join("\n")
    : "（H3なし）";

  const prompt =
    "あなたは資料の読み取り担当です。以下の自社資料から、記事「" + keyword + "」の次の章で使える情報だけを抜き出してください。\n\n" +
    "【対象の章】\n" +
    "H2: " + section.heading + "\n" +
    "H3:\n" + h3List + "\n\n" +
    "【自社資料】\n" + rawParts.join("\n\n") + "\n\n" +
    "【抜き出しルール】\n" +
    "- 資料ごとに「■ 資料名」の見出しを立て、その下に箇条書きで書く（1資料あたり最大12項目）\n" +
    "- この章の説明に使える資料固有の情報を優先する（製品・サービスの正式名称、種類やグレード、期待耐用年数、試験名・試験条件・結果、機能とその根拠、対応できる対象、事例の数値、独自のノウハウなど）\n" +
    "- 数値・単位・試験条件・注記（※）は資料の記載どおりに書く。数値だけ抜き出して条件や注記を落とさない\n" +
    "- 資料に書かれていないことを補わない。推測・一般論・誇張した言い換えをしない\n" +
    "- 専門業者向けの細かい作業仕様（希釈率・塗布量・施工間隔など）は、この章の読者に必要な場合だけ含める\n" +
    "- この章に使える情報がない資料は「■ 資料名」の下に「該当なし」とだけ書く\n" +
    "- 前置き・後書きは書かない";

  const genAI = new GoogleGenerativeAI(apiKey);
  const model = genAI.getGenerativeModel({
    model: "gemini-flash-latest",
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 8192,
    },
  });
  const result = await withTimeout(
    model.generateContent(prompt),
    MATERIAL_ANALYSIS_TIMEOUT_MS,
    "H2別参考資料の抜き出し（" + section.heading + "）"
  );
  const text = result.response.text();
  if (!text || countMeaningfulChars(text) < 20) {
    throw new Error("抜き出し結果が空でした");
  }
  return text.trim();
}

/**
 * H2ごとに選ばれた参考資料の本文を取得し、執筆プロンプトへ渡す資料情報を作る。
 * 失敗しても執筆は止めない（読み取れた範囲で渡す。取得できない資料は unreadableTitles に入れる）。
 */
export async function buildSectionMaterialDetails(
  keyword: string,
  sections: SectionMaterialRequest[]
): Promise<SectionMaterialDetail[]> {
  if (!sections || sections.length === 0) return [];

  console.log("📚 H2別の参考資料を読み込み中...", sections.length, "セクション");

  // 同じ資料を複数のH2で選んでいる場合に備えて、取得結果を使い回す
  const cache: Record<string, { title: string; text: string } | null> = {};
  async function load(id: string): Promise<{ title: string; text: string } | null> {
    if (Object.prototype.hasOwnProperty.call(cache, id)) {
      return cache[id];
    }
    try {
      const data = await getExtractedText(id);
      cache[id] = {
        title: data.title || data.originalFileName || id,
        text: data.extractedText || "",
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("⚠️ 参考資料テキスト取得失敗 (ID: " + id + "):", msg);
      cache[id] = null;
    }
    return cache[id];
  }

  const details: SectionMaterialDetail[] = [];

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const readable: Array<{ title: string; text: string }> = [];
    const unreadableTitles: string[] = [];

    for (let j = 0; j < section.materialIds.length; j++) {
      const loaded = await load(section.materialIds[j]);
      if (!loaded) continue; // 削除済みなど。資料名も分からないため指示に含めない
      if (countMeaningfulChars(loaded.text) < LOW_TEXT_THRESHOLD) {
        unreadableTitles.push(loaded.title);
      } else {
        readable.push(loaded);
      }
    }

    let content = "";
    if (readable.length > 0) {
      let totalChars = 0;
      for (let k = 0; k < readable.length; k++) {
        totalChars += readable[k].text.length;
      }
      if (totalChars <= SECTION_RAW_PASS_THROUGH_CHARS) {
        content = buildRawSectionContent(readable, SECTION_RAW_PASS_THROUGH_CHARS);
      } else {
        try {
          content = await extractSectionFacts(keyword, section, readable);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("⚠️ H2別参考資料の抜き出しに失敗。資料本文を短縮して渡します:", msg);
          content = buildRawSectionContent(readable, SECTION_FALLBACK_CHARS);
        }
      }
    }

    if (readable.length === 0 && unreadableTitles.length === 0) continue;

    console.log(
      "  - H2-" + (section.sectionIndex + 1) + "「" + section.heading + "」: 資料" +
        readable.length + "件 / " + content.length + "文字" +
        (unreadableTitles.length > 0 ? " / 読み取れない資料" + unreadableTitles.length + "件" : "")
    );

    details.push({
      sectionIndex: section.sectionIndex,
      heading: section.heading,
      materialTitles: readable.map(function (m) { return m.title; }),
      unreadableTitles: unreadableTitles,
      content: content,
    });
  }

  return details;
}

/**
 * ファイルサイズを読みやすい形式に変換
 */
export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}
