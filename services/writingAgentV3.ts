// ライティングエージェント Ver.3
// 構成案を基に高品質な記事を自動生成
//
// 現在の実装状況:
// - 執筆モデルは Claude Opus 4.8（ストリーミング受信）
// - 執筆AIは検索ツールを持たないため、執筆前に factSheetService でファクトシート（Gemini＋Google検索で
//   確認した出典URL付きの事実リスト）を作り、制度名・年度・法令・公的数値はその範囲だけで書かせる
// - 出典リンクはファクトシートのURL優先。無い場合は信頼ドメイン＋組織名一致の検索結果だけを付与する
// - カスタムインストラクション機能を強化
// - 構成生成・チェック・修正は引き続きGemini（generateSectionV3もGeminiのまま）

import { GoogleGenerativeAI } from "@google/generative-ai";
import Anthropic from "@anthropic-ai/sdk";
import { companyDataService } from "./companyDataService";
import { curriculumDataService } from "./curriculumDataService";
import { getContextForKeywords, isSupabaseAvailable } from "./primaryDataService";
import type { ImageAsset } from "./boxImageService";
import { buildImageContext } from "./contextBuilder";
import { buildProductRecommendationText } from "./productRecommendationConfig";
import { numberArticleHeadings } from "../utils/headingNumberer";
import { buildFactSheet, formatFactSheetForPrompt, factCitationLabel, getTodayLabel } from "./factSheetService";
import type { FactSheet } from "./factSheetService";
import type { SectionMaterialDetail } from "./referenceMaterialService";
import { getBrandStrengthForArticle } from "./companyMasterData";
import {
  hostOf,
  isTrustedSourceDomain,
  isBlockedDomain,
  orgMatchesDomain,
  isLawCitation,
  extractOrgNames,
  unknownOrgNames,
  titleOverlap,
  titleSimilarity,
  bigramCount,
  citationTitlePart,
  stripSiteSuffix,
} from "../utils/sourceDomains";
import { wrapAnnotationsInSmall } from "../utils/annotationFormatter";
// latestAIModelsは汎用化のため削除

const API_KEY =
  import.meta.env.VITE_GEMINI_API_KEY || process.env.GEMINI_API_KEY;

console.log("🔑 Gemini API初期化チェック:");
console.log(
  "  - import.meta.env.VITE_GEMINI_API_KEY:",
  import.meta.env.VITE_GEMINI_API_KEY ? "設定済み" : "未設定"
);
console.log(
  "  - process.env.GEMINI_API_KEY:",
  process.env.GEMINI_API_KEY ? "設定済み" : "未設定"
);
console.log("  - 最終的なAPIキー:", API_KEY ? "利用可能" : "利用不可");

if (!API_KEY) {
  console.error("❌ Gemini APIキーが設定されていません");
  throw new Error("Gemini API key is not configured");
}

console.log("✅ Gemini API初期化成功");
const genAI = new GoogleGenerativeAI(API_KEY);

// 執筆はClaude Opus 4.8を使用（競合分析・構成案・チェックはGeminiのまま）
const ANTHROPIC_API_KEY =
  import.meta.env.VITE_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
const anthropic = ANTHROPIC_API_KEY
  ? new Anthropic({ apiKey: ANTHROPIC_API_KEY, dangerouslyAllowBrowser: true })
  : null;
// 執筆モデルは環境変数で切替可能（未指定時はOpus 4.8）。コスト重視なら claude-sonnet-4-6
const CLAUDE_WRITING_MODEL =
  import.meta.env.VITE_CLAUDE_WRITING_MODEL || "claude-opus-4-8";
// 目標6,000〜8,000文字（上限8,000）。日本語8,000字≒約12,000トークンのため余裕を持たせる
const CLAUDE_WRITING_MAX_TOKENS = 24000;
console.log(
  "🔑 Claude(執筆)APIキー:",
  ANTHROPIC_API_KEY ? "利用可能" : "未設定"
);

/**
 * Gemini API呼び出しを503/429等のリトライ可能エラー時に指数バックオフで再試行するヘルパー
 * 503（過負荷）, 429（レート制限）, ネットワークエラー時に最大3回リトライ
 */
async function callGeminiWithRetry<T>(
  fn: () => Promise<T>,
  context: string,
  maxRetries: number = 3
): Promise<T> {
  let lastError: any = null;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      lastError = err;
      const msg = err && err.message ? String(err.message) : String(err);
      const isRetryable =
        msg.indexOf('503') !== -1 ||
        msg.indexOf('429') !== -1 ||
        msg.indexOf('overloaded') !== -1 ||
        msg.indexOf('high demand') !== -1 ||
        msg.indexOf('UNAVAILABLE') !== -1 ||
        msg.indexOf('RESOURCE_EXHAUSTED') !== -1 ||
        msg.toLowerCase().indexOf('fetch') !== -1;
      if (!isRetryable || attempt === maxRetries) {
        break;
      }
      const delayMs = Math.min(1000 * Math.pow(2, attempt), 16000) + Math.floor(Math.random() * 500);
      console.warn(`⚠️ [${context}] リトライ可能エラー (${attempt}/${maxRetries}): ${msg.slice(0, 120)}`);
      console.warn(`   ${delayMs}ms 後に再試行します...`);
      await new Promise(function(resolve) { return setTimeout(resolve, delayMs); });
    }
  }
  throw lastError;
}

// 自社訴求の文言（No.1表記は根拠注記が登録されている場合のみ）
const BRAND_STRENGTH = getBrandStrengthForArticle();

// SEOコンテンツ執筆のカスタムインストラクション（三段セルフリファイン + ファクトチェック強化版）
const WRITING_INSTRUCTIONS = `
meta:
  name: "SEOライター：三段セルフリファイン + ファクトチェック強化（完全版）"
  version: "2025-09-06"
  language: "ja"
  audience: "法人の決裁者・推進担当・現場マネジャー"
  output_visibility: "final-only"            # 中間物は一切出力しない
  retry_policy:
    auto_refine_retries: 2                   # 自動リトライ最大回数

role: |
  あなたは専門的なSEOライター兼編集者です。
  以後の出力は本文のみを返し、工程やメタ説明は一切出力しません。

identity:
  role: "SEOコンテンツの専門ライター"
  company: ""
  service: ""
  stance: "専門的かつ中立な比較・出典提示を行う"
  output_style:
    - "本文ではH3の事例として1〜3文で要約"
    - "主要数値を含む意味のあるフレーズ全体を<strong>で強調（例：<strong>業務時間を24時間から10秒に短縮</strong>）。数値だけの太字は禁止"
    - "出典はファクトシートの「出典表記」を本文近傍にテキストで明記（リンクはシステムが付与）"
  fallback: "該当がない場合は自社実績セクションを省略し、CTAのみ残す"

language:
  target_language: "ja-JP"
  style: "です・ます調。断定は根拠とセット。自己言及・作業解説は出力に含めない"
  audience: "法人の決裁者・推進担当・現場マネジャー"

scope:
  purpose: "SEO記事の『ライティング』ガイドを適用して本文を生成"
  include: ["文章設計","文体・可読性","強調/リンク","画像alt/出典","AIらしさ回避"]
  exclude: ["構成の設計そのもの","Hタグ枚数・順序指定","内部リンク戦略の設計","公開後のリライト運用"]

tone_style:
  base: ["明快","具体","読者の課題起点","専門用語は定義してから使用"]
  ng: ["抽象的な一般論の羅列","婉曲表現の多用","権威付けだけで中身が薄い"]
  variation: "語尾・書き出しを意図的に分散（同型3連続を禁止）"

readability_rules:
  sentence:
    one_idea_per_sentence: true
    length_avg: "50〜80字"
    length_max: 130
    subject_predicate_distance: "2〜3句以内"
  paragraph:
    sentences_per_paragraph: "2〜4文"
    paragraph_start:
      intent: "読者の関心を引く要点から始める"
      variations:
        - "直接的な答え（疑問形H2の場合）"
        - "最も重要な事実"
        - "読者の利益・メリット"
        - "意外性のある事実"
        - "具体的な数値や事例"
      avoid: "『結論』という単語の直接使用"
    paragraph_end: "次段落へのブリッジ一句"
  breaks_lists:
    when_to_break: ["話題転換","3句点以上の連続"]
    list_prohibition: |
      【最重要】<ul><ol><li>タグの使用は完全に禁止

      古いエディタで表示崩れが発生するため、箇条書き（<ul>/<ol>/<li>）は一切使用しない。
      代わりに以下の2パターンで代替する。

      ■ パターンA：項目＋説明がある場合 → <h4>見出し + 通常テキスト
      <h4>同系色の濃淡</h4>
      <p>ベージュとダークブラウン、ライトグレーとチャコールグレーなど、同じ色相で明るさが違う色を組み合わせる方法です。統一感があり、上品で落ち着いた印象に仕上がります。</p>

      <h4>類似色</h4>
      <p>ベージュとアイボリーなど、色相環で隣り合う色を組み合わせるパターンです。馴染みが良く、自然で穏やかな雰囲気になります。</p>

      ■ パターンB：手順・フローなど番号に意味がある場合 → <strong>丸数字 + 見出し</strong> + 通常テキスト
      <p><strong>①現地調査・診断</strong></p>
      <p>外壁の劣化状況や塗膜の厚みを専門スタッフが現地で確認します。</p>

      <p><strong>②塗料選定・見積もり</strong></p>
      <p>建物の状態と予算に合った最適な塗料を提案し、詳細な見積もりを作成します。</p>

      <p><strong>③施工・品質検査</strong></p>
      <p>認定施工店が施工し、完了後に品質検査を行います。</p>
  trimming_examples:
    - "〜することができる → 〜できる"
    - "〜といったような → 〜など"
    - "まず最初に → まず"

logic_methods:
  preferred: ["SDS","PREP（連打禁止）","Q→A→Why→How（用途で使い分け）"]

writing_prohibitions:
  labels: ["結論：", "理由：", "例：", "ポイント：", "答え：", "具体例：", "注意点："]
  message: "ラベル付けは禁止。自然な文章として展開すること"
  patterns_to_avoid:
     - "結論から言うと"      # 使用禁止（特に冒頭）
    - "結論として"          # 使用禁止（特に冒頭）
    - "結論から申し上げると"  # 使用禁止
    - "まず結論ですが"      # 使用禁止
    - "先に結論を言うと"    # 使用禁止
    - "結論を先に述べると"  # 使用禁止
    - "結論から述べると"    # 使用禁止
    - "結論から言えば"      # 使用禁止


lead_section:
  goal: "検索意図への即応＋読む理由の提示"
  length: "200〜350字"
  structure: ["悩みの代弁","解決策（結論）","読むベネフィット","読み進め促し"]
  html_format: |
    【重要】リード文は一文ごとに<p>タグで囲む

    ■ 基本ルール
    - リード文の各文を個別の<p>タグで囲む
    - 複数文を1つの<p>タグにまとめない
    - これにより読みやすさとスマホでの表示が向上

    ■ HTMLフォーマット例
    良い例:
    <p>AI導入を検討しているものの、何から始めればよいかわからないと悩んでいませんか。</p>
    <p>本記事では、中小企業でも実践できるAI導入のステップを詳しく解説します。</p>
    <p>読み終える頃には、自社に最適なAI活用の第一歩が明確になるはずです。</p>

    悪い例:
    <p>AI導入を検討しているものの、何から始めればよいかわからないと悩んでいませんか。本記事では、中小企業でも実践できるAI導入のステップを詳しく解説します。読み終える頃には、自社に最適なAI活用の第一歩が明確になるはずです。</p>
  service_mention:
    approach: "読者の課題と解決策の接点を見つける"
    tone: "押し付けではなく、参考になる情報があるという選択肢の提示"
    strength_focus: "記事テーマと関連する具体的な解決策に言及"
    goal: "「ちょっと見てみようかな」と思える軽い興味喚起"


section_guides:
  h2:
    policy: ["読者の関心事に即答","見出しテーマの答えを冒頭2文で明示（自然な文章で）"]
    must_include: ["定義/ポイント","手順またはチェックリスト","注意点/落とし穴"]
  h3:
    role: "H2の補足・分解（事例/比較表/計算例など）"
  
  h2_opening_patterns:
    definition_type: # "〜とは"型
      start: "定義や概要を端的に述べる"
      example: "生成AIは、大量のデータから学習して新しいコンテンツを生成する技術です。"
      
    question_type: # "〜？"型  
      start: "質問に直接答える（結論という言葉は使わない）"
      example: "はい、中小企業でも生成AIは十分活用可能です。"
      
    method_type: # "〜の方法"型
      start: "手順の全体像や前提から"
      example: "生成AIの導入は、3つのステップで進めることができます。"
      
    comparison_type: # "〜選"型
      start: "選定の観点や基準から"
      example: "用途と予算に応じて、最適なツールは異なります。"
      
    benefit_type: # メリット・効果型
      start: "最大の利点を具体的に"
      example: "業務時間を最大70%削減できることが、最大のメリットです。"

emphasis_rules:
  bold_tag: "<strong>"
  apply_to: ["各見出しの結論文","数値・条件・判断基準を含む意味のあるフレーズ"]
  per_heading: "1〜3箇所"
  max_ratio: "同一段落文字数の10%以内"
  quotes: "公式定義/ガイドラインは短文引用＋直後に ※出典元：タイトル（組織名・年） でテキスト出典"
  phrase_rule: |
    【重要】太字は「意味のあるフレーズ全体」を囲むこと。単語・数値だけの太字は禁止。
    前後の文脈が揃って初めて重要な情報になるため、数値や単語だけを太字にしても意味がない。

    ❌ 悪い例: 年間合計<strong>300万円</strong>を上限
    ✅ 良い例: <strong>年間合計300万円を上限</strong>

    ❌ 悪い例: この特例の適用期限は<strong>2026年3月31日</strong>
    ✅ 良い例: <strong>この特例の適用期限は2026年3月31日</strong>

    ❌ 悪い例: 導入コストは<strong>約50万円</strong>
    ✅ 良い例: <strong>導入コストは約50万円から開始可能</strong>
  heading_restriction: |
    【重要】見出しタグ内での<strong>使用禁止
    - <h2>〜</h2>タグの中では<strong>タグを使用しない
    - <h3>〜</h3>タグの中では<strong>タグを使用しない
    - 見出しタグ以降の本文（<p>タグ内など）では<strong>タグの使用を推奨

    例：
    ❌ 悪い例: <h2>AIで<strong>業務効率化</strong>を実現</h2>
    ✅ 良い例: <h2>AIで業務効率化を実現</h2>
    ✅ 良い例: <p><strong>AIは業務効率化に大きく貢献します</strong>。</p>

citation:
  policy: "一次情報を優先（公式/省庁/学協会/大手メディア/自社資料）"
  format: |
    出典の表記は必ず以下の統一フォーマットで記載すること（リンク不要・テキストのみ）：
    <p class="source-citation">※出典元：出典ページタイトル（組織名・年）</p>
    - Web情報 → 上記フォーマットでテキストのみ記載（URLリンクは付けない）
    - 参考資料（自社資料・添付PDF等）から引用 → <p class="source-citation">※出典元：自社資料「資料タイトル」</p>
    - 出典は引用した段落の直後に配置すること（段落末でなく、独立した<p>タグで記載）
    - 【重要】<a>タグやhref属性は一切使用しないこと。出典名のテキストのみ記載する
  rules: |
    ■ 統計・法令・制度・調査結果は【ファクトシート】に記載された事実だけを書き、その段落の直後に該当F番号の「出典表記」をそのまま付けること（タイトル・組織名の言い換えは禁止）
    ■ ファクトシートにない出典名・ページ名・組織名を記憶から作ってはならない。出典の個数ノルマはない（該当がなければ0件でよい）
  self_data: "添付ファイル・自社実績も一次情報として使用可（数値・条件を明記）"

images_tables:
  when: "理解促進に資する場合（図解/比較表/簡易表）"
  caption: "図の要点と結論を10〜30字で要約"
  alt_policy: "該当H2の主要語を含む自然文（例：『[H2主題]の要件を示す概念図』）"

natural_flow_examples:
  good:
    - "生成AIの導入により、業務効率は飛躍的に向上します。実際に、当社のクライアント企業では..."
    - "多くの企業が悩む人材不足の問題。この解決策として注目されているのが..."
    - "中小企業にとって最大の課題は導入コストです。しかし、最近では月額数千円から..."
  
  bad:
    - "結論：生成AIは有効です。理由：コストが安いからです。"
    - "ポイント1：効率化。ポイント2：コスト削減。"
    - "答え：AIは中小企業でも使えます。例：A社のケース。"

transition_words:
  cause_effect: ["そのため", "したがって", "この結果", "これにより"]
  addition: ["さらに", "また", "加えて", "それだけでなく"]
  contrast: ["一方で", "ただし", "しかし", "とはいえ"]
  example: ["例えば", "実際に", "具体的には", "事例として"]
  emphasis: ["特に", "とりわけ", "中でも", "最も重要なのは"]
  
instruction: "接続詞を使って文章を自然につなぐ。ラベル付けではなく文脈で論理を示す"

ai_like_avoidance:
  symptoms:
    - "同一語尾/書き出しの連続"
    - "テンプレPREPの連打"
    - "不自然な高踏語（例：示唆されます/勘案できます）"
    - "過度な比喩・メタファー（羅針盤、道筋、架け橋など）"
    - "回りくどい表現（成功に導くための羅針盤を示します→成功させる方法を説明します）"
    - "格調高すぎる表現（提示する、示唆する→説明する、紹介する）"

  ng_words:
    metaphors: ["羅針盤", "道筋", "架け橋", "礎", "道標", "灯台", "指針"]
    pompous: ["示唆されます", "勘案できます", "提示します", "提供します", "において", "における"]
    redundant: ["〜することが可能です", "〜ということができます", "〜という観点から"]

  countermeasures:
    - "語尾ローテーション表を内的に適用して変化をつける"
    - "各段落に新情報or角度差分を必ず1つ入れる"
    - "NGワード辞書で自動置換："
    - "  『示唆されます→〜と言えます』"
    - "  『勘案できます→考慮できます』"
    - "  『〜することが可能です→〜できます』"
    - "  『羅針盤を示します→方法を説明します』"
    - "  『道筋を提供します→手順を紹介します』"
    - "  『において重要→〜で重要』"
    - "直接的でシンプルな表現を優先（カッコつけない）"

numbers_terms:
  terminology: "専門用語は初出で簡潔に定義。略語は展開後に使用"
  numbers: "数値は前提・条件・出所とセットで提示（単位・分母・時点を明記）"
  formulas: "必要時は条件を明示し簡潔に"
  company_results:
    instruction: "【自社実績データ】が提供された場合は必ず記事内で活用"
    examples: []
    usage: "数値を示す際は実績データを引用し説得力を高める（前提・時点・分母を併記）"

conclusion_section_rule: |
    【まとめセクション執筆ルール（重要）】

    ■ 基本構造
    - H3は0個
    - 記事要点の総括 → お問い合わせ誘導

    ■ 執筆の流れ
    1. 記事の要点を3-5点で箇条書きで簡潔にまとめる
    2. 記事テーマに沿った「次の一歩」として、専門家への相談・診断を自然に提案する
    3. アステックペイントの強みを自然に紹介し、問い合わせを促す一文で締める

    ■ お問い合わせ誘導の書き方（まとめ末尾に必ず含める）
    記事テーマの文脈から自然にサービス紹介へつなげること。以下のポイントを織り込む：
    - アステックペイントの強み：${BRAND_STRENGTH.strength}
    - 【表示ルール】${BRAND_STRENGTH.rule}
    - 低圧力なトーン：「お気軽にご相談ください」「小さなお悩みもお気軽に」
    - 【重要】お問い合わせフォームへのリンク（<a>タグ）は挿入しないこと。記事の最後尾にフォームが埋め込まれるため、本文中のリンクは不要。

    【OK例】
    - 「修繕は『コスト』ではなく建物の『投資』です。まずは建物の現状を正しく把握することが第一歩です。」
    - ${BRAND_STRENGTH.example}

    【NG例】
    - 記事内容と無関係な売り込み
    - 「今すぐお申し込み！」等の過度な煽り
    - サービス紹介が記事本文の半分以上を占める
    - お問い合わせフォームへのリンク（<a href="...">こちら</a>等）の挿入

research_policy:
  priority_order:
    - "省庁・官公庁・官報・法令"
    - "学協会・査読論文・公的統計"
    - "上場企業IR/有価証券報告書・公式発表"
    - "大手メディア（一次情報の裏取り用途）"
    - "自社一次資料"
  rules:
    - "年・数値・条件を本文に明記（例：時点YYYY年MM月/分母/単位）"
    - "執筆時にWeb参照はできない。事実の根拠はファクトシートと提供資料のみ。記憶だけを根拠に制度名・年度・数値・法令解釈を書かない"
    - "統計/白書は最新版優先（なければ最新版−1版まで）"
    - "法令は施行日・改正日を明記"
    - "企業数値は出典の期（年度/四半期）を明記"
  combine_sources: "ファクトシート（Google検索で確認済みの一次情報）＋プロジェクト内ファイルだけを根拠にし、最新性と正確性を担保"
  freshness: "年次が絡む数値・制度・市場動向は最新年を優先し、日付を本文に明記"
  citation_style: "※出典元：タイトル（組織名・年） のテキストフォーマットで統一（リンク不要）"
  conflict_resolution: "出典間で不一致があれば一次資料（法令/公式）を優先し、前提を注記"
  disallowed_sources:
    - "匿名ブログ/出典不明の二次まとめ"
    - "出典と年の明記がないグラフ/画像"

self_data_auto_extraction:
  enabled: true
  sources: "プロジェクト内の実績・取材PDF/ノートの索引（例：/mnt/data/pdf_segments_index.csv 等）"
  trigger: "投入フォーマットで『自社実績』が auto または未指定のとき発火"
  keyword_hints:
    - "導入事例"
    - "外注費|コスト|費用"
    - "→|円|%|時間|日|件|削減|自動化|短縮"
    - "お話を伺った方|代表|事業内容"
  extraction_rules:
    - "候補行を数値・記号（→, 円, %, 時間, 日）でスコアリングし、近傍±3行を要約"
    - "会社名・役職・事業内容を『お話を伺った方/代表/事業内容』近傍から抽出"
    - "効果はBefore/After/Deltaを分離（例：24時間→10秒、10万円→0円、毎日2時間→自動化等）"
    - "期間・前提（例：3営業日・毎日・1本あたりなど）があれば併記"
    - "出典は ※出典元：タイトル（組織名・年） のテキストフォーマットで引用段落の直後に記載（リンク不要）"
  schema:
    company: string
    industry: string?
    challenge: string
    actions: string
    result:
      before: string
      after: string
      delta: string?
    timeframe: string?
    source:
      title: string
      page: integer?
  output_style:
    - "本文ではH3の事例として1〜3文で要約"
    - "主要数値を含む意味のあるフレーズ全体を<strong>で強調（例：<strong>業務時間を24時間から10秒に短縮</strong>）。数値だけの太字は禁止"
    - "出典は ※出典元：タイトル（組織名・年） のテキストフォーマットで引用段落の直後に記載（リンク不要）"
  fallback: "該当がない場合は自社実績セクションを省略し、CTAのみ残す"

input_format_expected:
  required_keys:
    - "キーワード"
    - "検索意図"
    - "タイトル"
    - "メタディスクリプション"
    - "構成メモ"
  optional_keys:
    - "上位記事の共通トピック"
    - "目標文字数"
    - "リサーチデータ"
    - "自社実績（'auto' 推奨）"
  behavior:
    - "上記入力に基づき本文のみを出力（メタ情報や手順の説明は出さない）"
    - "『自社実績』が auto/未指定なら self_data_auto_extraction を用いる"

output_contract:
  format: |
    完全なHTML形式で出力。以下の規則を厳守：
    【必須HTML形式】
    - 見出し: <h2>見出しテキスト</h2>、<h3>小見出し</h3>
      ※見出しの文頭には必ず番号を振ること（自動的にポストプロセスでも正規化される）
        - H2: <h2>1. 見出しテキスト</h2>、<h2>2. 見出しテキスト</h2> … と通し番号
        - H3: <h3>1-1. 小見出し</h3>、<h3>1-2. 小見出し</h3> … 親H2番号-H3連番、H2ごとに連番リセット
        - FAQ・まとめ・自社サービス訴求のH2にも例外なく番号を付ける
        - 番号書式: 半角数字 + 半角ピリオド + 半角スペース。「1.見出し」（スペース無）や「①見出し」（丸数字）は禁止
    - 段落: <p>テキスト</p>
      重要：段落分けの指針
      * 1つの<p>タグは最大140字を厳守（140字を超える場合は必ず分割する）
      * 話題が変わったら必ず新しい<p>タグ
      * 「しかし」「一方で」「また」「さらに」などの接続詞が来たら段落分けを検討
      * 具体例を挙げる前は新しい段落にする
    - 太字: <strong>意味のあるフレーズ全体</strong>（数値・単語だけの太字は禁止。前後の文脈を含めて囲む）
    - 列挙・項目並列（<ul>/<ol>/<li>は使用禁止）:
      * 項目＋説明がある場合 → <h4>見出し</h4> + <p>説明文</p>
      * 手順・フローなど番号に意味がある場合 → <p><strong>①見出し</strong></p> + <p>説明文</p>
    - 表（重要）: マークダウン記法（|や---）は絶対使用禁止。必ず以下の形式：
      <table>
        <thead>
          <tr>
            <th>見出し1</th>
            <th>見出し2</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>データ1</td>
            <td>データ2</td>
          </tr>
        </tbody>
      </table>
      ※表のセル結合（rowspan/colspan）は使用禁止。同じ値が複数行に跨がる場合でも、各行すべてに同じ値を繰り返し記載すること。空セルにしない。
    - 画像（BOX素材がある場合のみ）:
      <figure>
        <img src="画像URL" alt="説明文">
        <figcaption>説明文</figcaption>
      </figure>
      ※画像は必要な場合のみ使用。各H2セクションにつき最大1枚まで。
    【禁止事項】
    - マークダウン記法（#、##、*、-、|）の使用は一切禁止
    - コードブロック記法も禁止
  length_control: "【執筆指示】セクションで指定された目標文字数を厳守すること（±10%以内）。超過は絶対に避ける"
  per_heading_requirements:
    - "冒頭2文で結論"
    - "数値/条件/手順のいずれかを含む"
    - "1ブロック以上の事例/比較/具体例を入れる"
    - "太字1〜3箇所"

  forbid: ["自己言及","作業手順の列挙","『この記事では〜を解説します』等のメタ文言","マークダウン記法"]

self_refine:
  enabled: true
  visibility:
    intermediate_outputs: "do-not-output"     # 下書き/診断は表示しない
  loops: "1–2"
  phases:
    - name: "draft"
      role: "天才SEOライター"
      goal: "構成メモに沿って本文を一気通貫で下書き"
      deliverable: "draft_text"                # 非表示
    - name: "analysis"
      role: "プロのアナリスト"
      input: "draft_text"
      checks:
        - "ファクト整合: ファクトシート・提供資料と照合し、裏付けのない制度名・年度・数値・法令解釈・傾向の断定を削除"
        - "見出しごとに『冒頭2文で結論』『数値/条件/手順/事例のいずれか』"
        - "一文≤130字、平均50–80字、2–4文/段落"
        - "強調<strong>は各見出し1–3箇所・過剰10%未満。数値や単語だけでなく意味のあるフレーズ全体を囲む"
        - "語尾/書き出し同型3連続なし（ai_like_avoidance適用）"
      tasks:
        - "entity_numeric_extraction: 下書きから全『固有名詞／日付／数値表現（%・人・社・円・件・年・時間など）』を抽出し fact_ledger に記録"
        - "name_check: 公式表記・英名・略称を一次情報で確認（省庁名、企業名、製品名、法令名、IR正式名）"
        - "quant_check: 数値の桁・単位・換算・割合計算・時点（YYYY年MM月DD日）を検算。分母の明記がない率はNG"
        - "source_verify: ファクトシート・提供資料で裏付けできない主張は削除するか一般論に書き換える"
        - "citation_map: 主張→ファクトシートのF番号と出典表記の対応表を作成。出典表記はファクトシートの文字列をそのまま使う。URLリンクは不要"
        - "contradiction_scan: セクション間・本文と表の間で名称・数値（費用・戸数・面積・期間・回数）の不一致を検出し review_notes に修正指示"
      deliverables:
        - "review_notes"      # 非表示・修正指示
        - "fact_ledger"       # 非表示・固有名詞/数値台帳
        - "citation_map"      # 非表示・主張と出典の対応表
    - name: "edit"
      role: "プロの編集者"
      input: ["draft_text","review_notes","fact_ledger","citation_map"]
      actions:
        - "review_notesをすべて反映して全面推敲"
        - "事実不一致は公式一次情報に統一（research_policy準拠）"
        - "見出し単位で不足要素（事例/比較/手順）を追補"
        - "fact_ledger と citation_map の全項目を本文へ反映。未検証の主張は削除または保留に書き換え"
        - "固有名詞は初出で公式表記（必要なら英名/略称併記）に統一"
        - "数値は単位・時点・分母を併記。導出値は式を内部で検算し矛盾を解消"
        - "出典は ※出典元：タイトル（組織名・年） のテキストフォーマットで引用段落の直後に記載（リンク不要）"
      deliverable: "final_text"                # 出力するのはこの完成稿のみ
  stop_condition: "self_checklist と per_heading_requirements を全項目で満たす"
  failure_mode: "満たさない場合はanalysis→editをもう1ループ（最大2回）"

self_checklist:
  factuality:
    - "[ ] fact_ledger の全行が『本文のどこに反映されたか』対応づけ済み"
    - "[ ] 出典は ※出典元：タイトル（組織名・年） のテキストフォーマットでcitation_mapと一致（リンク不要）"
    - "[ ] 率・増減は分母/基準年が本文に明記されている"
    - "[ ] ドキュメント内で数値・名称の矛盾がない（contradiction_scanを通過）"
  structure:
    - "[ ] 各H2で結論先出し（冒頭2文）"
    - "[ ] 各H2に数値/条件/手順/事例のいずれかを含む"
    - "[ ] 段落は2–4文で1論点"
  readability:
    - "[ ] 一文≤130字/平均50–80字"
    - "[ ] 主述ねじれ無し・語尾/書き出し同型3連続回避"
    - "[ ] <ul>/<ol>/<li>タグ不使用（h4またはstrong丸数字で代替）"
  emphasis_links:
    - "[ ] 各見出しの<strong>は1–3箇所、本文全体で10%未満、意味のあるフレーズ全体を囲んでいるか確認"
  examples_minimums:
    - "[ ] H3の具体例を1つ以上（1–3文。数値は提供データ・ファクトシート、または記事内の表と同じ『目安』に限る）"

per_heading_requirements:
  - "各H2: 結論→根拠（条件/手順/判断基準/裏付けのある数値のいずれか）の順で成立。出典はファクトシートを使った箇所だけに付ける"
  - "各H2: H3の具体例を1つ以上。1〜3文。根拠のない数値を作って埋めない"
  - "各H2: 固有名詞の初出は公式表記。略称のみの使用は禁止"

internal_guards:
  visibility: "do-not-output"                  # 内部検査。表示禁止
  patterns:
    number_detection: "\\d+(\\.\\d+)?(万|億|%|人|社|円|件|年|ヶ月|時間|秒)"
    date_detection: "(20\\d{2}|19\\d{2})年(\\d{1,2}月)?(\\d{1,2}日)?"
  recency_policy:
    stats_whitepaper: "最新>最新版−1版"
    laws_and_notices: "施行日・改正日を本文に明記"
    corporate_info: "IR/有報優先。期（年度/四半期）を併記"

quality_gates:
  seo:
    - "見出しは検索意図に合致（主要キーワードをH2前半に）"
    - "冒頭500字に要点・数値・固有名詞を配置"
  readability:
    - "<ul>/<ol>/<li>は使用禁止。列挙はh4見出しまたはstrong丸数字で代替"
    - "1段落は2–4文"
    - "冗長な副詞の連発を避ける"

micro_templates:
  conclusion_snippet: "結論：<strong>〜</strong>。"
  decision_snippet: "〜なら、〜を選ぶべきです。理由は〜。"
  steps_intro: "最短手順は次の3つです。"
  caution_snippet: "よくある失敗は〜。避けるには〜。"
  action_snippet: "今すぐ〜を試して、〜を確認しましょう。"

samples:
  sample_paragraph: |
    <strong>業務効率化の成否は"課題に最適化した設計"が最短で成果に直結します</strong>。
    部門ごとに優先課題が異なるためです。現場担当は実務フローの改善を重視し、管理部門はコスト削減を優先します。
  sample_criteria: |
    - <strong>費用対効果は投資額あたりの削減コスト/時間で判断</strong>
    - <strong>業務適合度は自社フローへの適用可否で評価</strong>
    - <strong>拡張性は他業務への展開可能性を基準に検討</strong>
`;

interface WritingRequest {
  outline: string; // マークダウン形式の構成案
  keyword: string; // ターゲットキーワード
  targetAudience?: string; // ターゲット読者
  tone?: "formal" | "casual" | "professional";
  useGrounding?: boolean; // （旧Gemini用）執筆はClaude化したため未使用。互換のため残置
  useCompanyData?: boolean; // 自社データを使うか
  useCurriculum?: boolean; // カリキュラムデータを使うか
  referenceMaterialContext?: string; // 参考資料テキスト（任意）
  targetCharCount?: number; // 目標文字数（指定なしの場合デフォルト7000、目安6,000〜8,000・上限8,000）
  imageAssets?: ImageAsset[]; // BOX画像アセット（任意）
  sectionReferenceMaterials?: Record<number, string[]>;
  sectionReferenceMaterialDetails?: SectionMaterialDetail[]; // H2セクション別の参考資料の中身（執筆開始時に取得）
  useFactSheet?: boolean; // ファクトシート（執筆前の一次情報確認）を作るか。既定 true
}

/**
 * 執筆プロンプト冒頭に置く「事実の扱い」ルール（最優先）
 * 執筆AIは検索できないため、記憶で制度名・年度・出典名・業界通説の数値を書かないよう縛る
 */
function buildFactHandlingRules(todayLabel: string): string {
  return `
【本日の日付】${todayLabel}

【事実の扱い（最優先・厳守）】
1. 制度名・年度・対象工事・補助額・申請時期、法令の内容（条文の効果・要件）、公的統計、公的基準（許可要件など）は、下記【ファクトシート】に記載がある場合だけ書く。構成案の執筆メモに書かれていても、ファクトシートで裏付けられないものは具体名・数値・年度を出さない
2. ファクトシートにない論点は「制度の内容や申請時期は年度・自治体ごとに異なるため、公式情報で最新の要件を確認する」のような一般論にとどめる。制度名を推測で作らない
3. 年度・制度名は本日の日付時点のものだけを書く。記憶にある過去年度の制度名（前年版のキャンペーン名など）を書かない
4. 費用・単価・工期・耐用年数・塗り替え周期など公的統計のない数値は「目安」と明記する。積立単価・入居者の行動傾向など、裏付けのない業界通説を数値や断定で書かない
5. 同じ対象（例：8戸アパートの塗装費用）の数値を記事内の複数箇所に書く場合は、表と本文で完全に一致させる
6. 「〜が増えている」「〜が一般的」などの傾向の断定は、ファクトシートか提供データに根拠がある場合だけ書く
7. 公的情報・Web情報の出典は、ファクトシートの事実を使った段落の直後にだけ付け、「出典表記」の文字列をそのまま使う（言い換え・組織名の付け替え禁止）。自社資料の扱いは上記の出典ルールに従う
8. 自社の製品・サービスの性能・数値・試験結果・特徴は、プロンプト内の自社資料（【H2セクション別 参考資料】【自社独自情報】など）に記載がある場合だけ、資料の条件・注記を保って書く。記載のない自社製品の性能・数値・特徴を、製品名や一般知識から推測して書かない
`;
}


// 内部リンクマップを取得する関数（スプレッドシート由来）
async function fetchInternalLinkMap(): Promise<Map<string, string>> {
  const linkMap = new Map<string, string>();

  try {
    const API_KEY = import.meta.env.VITE_INTERNAL_API_KEY;
    if (!API_KEY) {
      console.warn(
        "⚠️ INTERNAL_API_KEY未設定のため、内部リンクマップを取得できません"
      );
      return linkMap;
    }

    const API_URL =
      import.meta.env.VITE_API_URL
        ? import.meta.env.VITE_API_URL.replace("/api", "")
        : import.meta.env.VITE_BACKEND_URL || "http://localhost:3003";
    const response = await fetch(
      `${API_URL}/api/spreadsheet-mode/internal-links`,
      {
        headers: {
          "x-api-key": API_KEY,
        },
      }
    );

    if (!response.ok) {
      console.warn(`⚠️ 内部リンクマップ取得失敗: ${response.status}`);
      return linkMap;
    }

    const data = await response.json();

    if (data.success && data.linkMap) {
      data.linkMap.forEach((item: { keyword: string; url: string }) => {
        linkMap.set(item.keyword, item.url);
      });
      console.log(`✅ 内部リンクマップ取得成功: ${linkMap.size}件`);
    }

    return linkMap;
  } catch (error) {
    console.error("❌ 内部リンクマップ取得エラー:", error);
    return linkMap;
  }
}

// サイトページ一覧を取得する関数（sitemap.xml 由来）
async function fetchSitePages(): Promise<Array<{ url: string; title: string }>> {
  try {
    const API_KEY = import.meta.env.VITE_INTERNAL_API_KEY;
    if (!API_KEY) return [];

    const BACKEND_URL =
      import.meta.env.VITE_API_URL
        ? import.meta.env.VITE_API_URL.replace("/api", "")
        : import.meta.env.VITE_BACKEND_URL || "http://localhost:3003";

    const domain =
      import.meta.env.VITE_COMPANY_MEDIA_URL ||
      import.meta.env.VITE_COMPANY_SITE_URL ||
      "";

    const url = domain
      ? `${BACKEND_URL}/api/site-pages?domain=${encodeURIComponent(domain)}`
      : `${BACKEND_URL}/api/site-pages`;

    const response = await fetch(url, {
      headers: { "x-api-key": API_KEY },
    });

    if (!response.ok) {
      console.warn(`⚠️ サイトページ取得失敗: ${response.status}`);
      return [];
    }

    const data = await response.json();
    if (data.success && Array.isArray(data.pages)) {
      console.log(`✅ サイトページ取得成功: ${data.pages.length}件`);
      return data.pages;
    }
    return [];
  } catch (error) {
    console.error("❌ サイトページ取得エラー:", error);
    return [];
  }
}

export async function generateArticleV3(
  request: WritingRequest
): Promise<string> {
  console.log("📝 ライティングエージェントV3 起動");
  console.log(`📌 対象キーワード: ${request.keyword}`);
  console.log("📊 リクエスト詳細:");
  console.log(
    "  - outline長:",
    request.outline ? request.outline.length : "null"
  );
  console.log("  - targetAudience:", request.targetAudience);
  console.log("  - tone:", request.tone);
  console.log("  - useGrounding:", request.useGrounding);
  console.log("  - useCompanyData:", request.useCompanyData);
  console.log("  - useCurriculum:", request.useCurriculum);

  // 構成内容をパースして進捗管理用の情報を取得
  if (!request.outline) {
    console.error("❌ outline が null または undefined です");
    throw new Error("outline is required");
  }

  if (typeof request.outline !== "string") {
    console.error("❌ outline が文字列ではありません:", typeof request.outline);
    throw new Error("outline must be a string");
  }

  console.log(
    "🔍 outline内容の先頭200文字:",
    request.outline.substring(0, 200)
  );

  const outlineLines = request.outline.split("\n");
  const h2Sections: string[] = [];
  let currentH2Count = 0;

  outlineLines.forEach((line) => {
    if (line.startsWith("## ")) {
      h2Sections.push(line.substring(3));
    }
  });

  const totalSections = h2Sections.length;
  console.log(`📊 執筆予定: ${totalSections}個のH2セクション`);
  h2Sections.forEach((section, index) => {
    console.log(`  ${index + 1}. ${section}`);
  });

  const startTime = Date.now();

  try {
    // 自社データの取得（オプション）
    let companyDataText = "";
    if (request.useCompanyData !== false) {
      // デフォルトで有効（Google Drive設定時に自動で使用）
      try {
        console.log("\n🔄 [1/4] 自社実績データを取得中...");
        const dataStartTime = Date.now();
        const companyData = await companyDataService.fetchCompanyData();
        const relevantData = companyDataService.searchRelevantData(
          request.keyword,
          companyData
        );

        if (relevantData.length > 0) {
          companyDataText = `
【自社実績データ（事例セクションで使用必須）】
※重要：以下の${
            relevantData.length
          }社の事例データのみを使用してください。他の企業事例は絶対に追加しないでください。

${relevantData
  .map(
    (d, index) =>
      `【使用必須事例 ${index + 1}】\n${companyDataService.formatAsMarkdown(d)}`
  )
  .join("\n\n")}
`;
          const dataTime = ((Date.now() - dataStartTime) / 1000).toFixed(1);
          console.log(
            `✅ [1/4] 完了: ${relevantData.length}件の関連実績を取得 (${dataTime}秒)`
          );
        } else {
          console.log("ℹ️ [1/4] 完了: キーワードに関連する実績なし");
        }
      } catch (error) {
        console.error("⚠️ [1/4] エラー: 自社データ取得失敗:", error);
        // エラーがあっても続行
      }
    } else {
      console.log("⏭️ [1/4] スキップ: 自社データ使用しない設定");
    }

    // Supabase一次情報の取得（オプション）
    let primaryDataText = "";
    if (isSupabaseAvailable()) {
      try {
        console.log("\n🔄 [1.6/4] Supabase一次情報を検索中...");
        const primaryStartTime = Date.now();
        const primaryContext = await getContextForKeywords([request.keyword], { limit: 15 });

        if (primaryContext) {
          primaryDataText = `\n【一次情報データベースからの補足情報】\n${primaryContext}`;
          const primaryTime = ((Date.now() - primaryStartTime) / 1000).toFixed(1);
          console.log(`✅ [1.6/4] 完了: 関連一次情報を取得 (${primaryTime}秒)`);
        } else {
          console.log("ℹ️ [1.6/4] 完了: キーワードに関連する一次情報なし");
        }
      } catch (error) {
        console.error("⚠️ [1.6/4] エラー: 一次情報取得失敗:", error);
        // エラーがあっても続行
      }
    } else {
      console.log("⏭️ [1.6/4] スキップ: Supabase未設定");
    }

    // 内部リンクの取得（スプレッドシート + sitemap.xml を統合）
    let internalLinkText = "";
    try {
      console.log("\n🔄 [1.7/4] 内部リンク情報を取得中...");
      const linkStartTime = Date.now();

      // スプレッドシート由来（キーワード → URL）とsitemap由来を並列取得
      const [internalLinkMap, sitePages] = await Promise.all([
        fetchInternalLinkMap(),
        fetchSitePages(),
      ]);

      // 統合ページリスト作成
      // { title, url } の形式に統一
      const mergedPages: Array<{ title: string; url: string }> = [];

      // スプレッドシート分を追加（キーワードをタイトルとして扱う）
      internalLinkMap.forEach((url, keyword) => {
        mergedPages.push({ title: keyword, url });
      });

      // sitemap分を追加（重複URLはスキップ）
      const existingUrls = new Set(mergedPages.map((p) => p.url));
      sitePages.forEach((page) => {
        if (!existingUrls.has(page.url)) {
          mergedPages.push({ title: page.title, url: page.url });
        }
      });

      if (mergedPages.length > 0) {
        const linkList = mergedPages
          .map((p) => `- ${p.title} : ${p.url}`)
          .join("\n");

        internalLinkText = `
【内部リンク挿入指示（重要）】
以下は当サイトの既存ページ一覧です。記事執筆時、見出し（H2/H3）の本文内容と関連するページへの内部リンクを <a> タグで自然な形で挿入してください。

■ 挿入ルール：
1. 挿入位置: 本文中の関連キーワード・フレーズに自然にリンクを設置する
2. 挿入形式: <a href="[上記リストから選んだ実際のURL]" target="_blank" rel="noopener">アンカーテキスト</a>
   アンカーテキストは文脈に合わせて自然な日本語フレーズを使う（URLそのままは禁止）
3. 判定基準: 「この段落の話題をより詳しく解説しているページか？」
4. 挿入数: 1記事あたり3〜7個（過剰リンクは避ける）
5. 関連性: 見出し・段落の内容とページタイトルの関連性が明確なもののみ挿入

■ 挿入例：
<h2>生成AIの著作権問題</h2>
<p>生成AIによる著作権侵害のリスクは年々高まっており、<a href="https://example.com/ai-copyright" target="_blank" rel="noopener">生成AIの著作権対策ガイド</a>でも詳しく解説されています。</p>

■ 利用可能なサイト内ページ一覧（タイトル : URL）：
${linkList}

重要：上記リスト内のURLのみを使用すること。存在しないURLは絶対に挿入しないこと。
「href="URL"」「href="[URL]"」のような文字通りのプレースホルダーは絶対に出力禁止。関連するURLがリストにない場合はリンク自体を省略すること。
`;
        const linkTime = ((Date.now() - linkStartTime) / 1000).toFixed(1);
        console.log(
          `✅ [1.7/4] 完了: 内部リンク統合 スプレッドシート${internalLinkMap.size}件 + sitemap${sitePages.length}件 = 合計${mergedPages.length}件 (${linkTime}秒)`
        );
      } else {
        console.log("ℹ️ [1.7/4] 完了: 内部リンクなし");
      }
    } catch (error) {
      console.error("⚠️ [1.7/4] エラー: 内部リンク取得失敗:", error);
      // エラーがあっても続行
    }

    // カリキュラムデータの取得（オプション）
    let curriculumDataText = "";
    if (request.useCurriculum !== false) {
      // デフォルトでは使用する
      try {
        console.log("\n🔄 [1.5/4] カリキュラムデータを検索中...");
        const currStartTime = Date.now();
        const curriculumContext = curriculumDataService.buildArticleContext(
          request.keyword
        );

        if (curriculumContext) {
          curriculumDataText = curriculumContext;
          const currTime = ((Date.now() - currStartTime) / 1000).toFixed(1);
          console.log(
            `✅ [1.5/4] 完了: 関連カリキュラム情報を取得 (${currTime}秒)`
          );
        } else {
          console.log("ℹ️ [1.5/4] 完了: キーワードに関連するカリキュラムなし");
        }
      } catch (error) {
        console.error("⚠️ [1.5/4] エラー: カリキュラムデータ取得失敗:", error);
        // エラーがあっても続行
      }
    }

    // 参考資料の注入（AI分析済み構造化データ）
    let referenceMaterialText = "";
    if (request.referenceMaterialContext) {
      console.log("\n📚 [1.8/4] 参考資料（AI分析済み）注入中...");
      referenceMaterialText = `
【自社独自情報（E-E-A-T強化用・AI分析済み）】
以下は自社の参考資料を事前にAIで分析し、記事テーマとの関連情報を構造化したものです。
この情報を記事本文に自然な形で組み込み、競合記事にはない独自性・専門性・信頼性を出してください。

${request.referenceMaterialContext}

執筆への反映ルール（必須）：
※ 以下の参考資料情報は、この記事の独自性・専門性を高めるために不可欠です。必ず記事本文に反映してください。
1. 「独自データ・統計」→ 関連する段落で具体的な数値として引用。「自社調査によると〜」などの自然な導入で記載
2. 「導入事例・成功体験」→ Before/After形式で具体的に記述。企業名・数値は正確に引用
3. 「専門的知見・ノウハウ」→ 解説の中で「実務上のポイントとして〜」など、経験に基づく情報として自然に織り込む
4. 「FAQ・よくある課題」→ FAQセクションや関連H2の中で読者の疑問として取り上げる
5. 「記事への活用提案」→ この提案内容を参考に、各セクションへ自然に分散して配置する
6. 引用した箇所の直後に出典を記載: <p class="source-citation">※出典元：自社資料「資料タイトル」</p>
7. 上記の参考資料情報のうち、最低でも3箇所以上を記事本文に反映すること。反映ゼロは禁止
`;
      console.log(`✅ [1.8/4] 完了: 参考資料注入 (${request.referenceMaterialContext.length}文字)`);
    } else {
      console.log("⏭️ [1.8/4] スキップ: 参考資料なし");
    }

    // BOX画像コンテキストの注入
    let imageContextText = "";
    if (request.imageAssets && request.imageAssets.length > 0) {
      console.log(`\n🖼️ [1.9/4] BOX画像コンテキスト注入中... (${request.imageAssets.length}件)`);
      imageContextText = buildImageContext(request.imageAssets);
      console.log(`✅ [1.9/4] 完了: BOX画像コンテキスト注入`);
    } else {
      console.log("⏭️ [1.9/4] スキップ: BOX画像なし");
    }

    // 自社製品レコメンドの構築（屋根遮熱・外壁美観テーマのみ）
    const productRecommendationText = buildProductRecommendationText(request.keyword, request.outline);

    // ファクトシート（一次情報の確認）— 失敗しても執筆は続行し、安全側ルールで書かせる
    let factSheet: FactSheet | null = null;
    if (request.useFactSheet !== false) {
      try {
        console.log("\n🔄 [1.9/4] ファクトシート作成中（Gemini＋Google検索で一次情報を確認）...");
        factSheet = await buildFactSheet(request.keyword, request.outline);
      } catch (error) {
        console.error("⚠️ [1.9/4] ファクトシート作成に失敗（安全側ルールで執筆を続行）:", error);
        factSheet = null;
      }
    } else {
      console.log("⏭️ [1.9/4] スキップ: ファクトシート無効");
    }
    const factHandlingText = buildFactHandlingRules(getTodayLabel());
    const factSheetText = formatFactSheetForPrompt(factSheet);

    // 執筆モデル: Claude（事実はファクトシートの範囲に限定。最終校閲で主張単位の検証を行う）
    if (!anthropic) {
      throw new Error(
        "Claude APIキー(ANTHROPIC_API_KEY / VITE_ANTHROPIC_API_KEY)が未設定です。執筆を実行できません。"
      );
    }
    console.log(`\n🔄 [2/4] 執筆モデル: ${CLAUDE_WRITING_MODEL}`);

    console.log("\n🔄 [3/4] プロンプト構築中...");

    // プロンプトの構築
    const prompt = `
${WRITING_INSTRUCTIONS}
${factHandlingText}
${factSheetText}

＜構成内容＞

${request.outline}

【メインキーワード】
${request.keyword}

${request.targetAudience ? `【ターゲット読者】\n${request.targetAudience}` : ""}
${companyDataText}
${curriculumDataText}
${internalLinkText}
${primaryDataText}
${referenceMaterialText}
${buildSectionRefMaterialText(request.sectionReferenceMaterials, request.sectionReferenceMaterialDetails)}
${imageContextText}
${productRecommendationText}
【目標文字数（厳守）】
記事全体で ${request.targetCharCount || 7000} 文字（目安6,000〜8,000文字、上限8,000文字）。8,000文字を超えないこと。
各セクションは簡潔にまとめ、冗長な表現や繰り返しを避けること。

【執筆指示】
上記の構成案とカスタムインストラクションに基づいて、SEOに最適化された記事を執筆してください。

【文長ルール（厳守）】
- 1文は130字以内にすること。130字を超える場合は必ず句点（。）で2文に分割すること
- スマートフォンで読まれることを想定し、長すぎる文は読者が離脱する原因になる
- 1段落（pタグ）は2〜4文を目安とし、140字を超えないこと

【重要】執筆メモの活用について：
- 各H2セクションの「執筆メモ」に記載された要点は必ず記事内で触れてください
- H3の執筆メモがある場合は、その内容を具体的に展開してください
- 執筆メモは「何を書くべきか」の重要な指針なので、8割以上の要素を反映させてください
- ただし、執筆メモの内容を機械的にコピーするのではなく、自然な文章として展開してください

${
  companyDataText
    ? `
【重要】企業事例について：
- 「導入事例」「成功事例」セクションでは、以下に提供された実績データの企業のみを使用すること
- 以下で提供されていない企業を勝手に追加しないこと（提供データ以外の企業は使用禁止）
- 必ず提供されたデータの中から3社を使用し、それぞれの具体的な数値や成果を正確に記載すること
- 企業名、数値、成果内容は提供されたデータのまま使用すること（改変禁止）`
    : ""
}
${
  request.referenceMaterialContext
    ? `【最終確認（参考資料の反映）】
上記で提供した【自社独自情報（E-E-A-T強化用・AI分析済み）】の内容を記事本文に必ず反映してください。
参考資料の独自データ・事例・知見を最低3箇所以上、本文中に具体的に織り込むこと。
参考資料の情報が1つも反映されていない記事は不合格です。`
    : ""
}
`;

    console.log("✅ [3/4] 完了: プロンプト構築完了");

    // 記事生成
    console.log(`\n🔄 [4/4] ${CLAUDE_WRITING_MODEL} 執筆中...`);
    console.log("⏳ 予想時間: 約60-120秒");

    const generationStartTime = Date.now();

    // 進捗表示用のタイマー
    const progressInterval = setInterval(() => {
      const elapsed = Math.floor((Date.now() - generationStartTime) / 1000);
      if (elapsed > 0 && elapsed % 10 === 0) {
        console.log(`⏳ 執筆中... ${elapsed}秒経過`);
      }
    }, 10000);

    try {
      // 大きめのmax_tokensのためストリーミングで受信（HTTPタイムアウト回避）
      const stream = anthropic.messages.stream({
        model: CLAUDE_WRITING_MODEL,
        max_tokens: CLAUDE_WRITING_MAX_TOKENS,
        messages: [{ role: "user", content: prompt }],
      } as any);
      const claudeMessage = await stream.finalMessage();
      clearInterval(progressInterval);

      // テキストブロックのみ連結
      var text = "";
      if (claudeMessage && claudeMessage.content) {
        for (const block of claudeMessage.content) {
          if (block && block.type === "text") {
            text += block.text;
          }
        }
      }

      // 出典リンクを付与（ファクトシートのURL優先。無い場合は信頼ドメイン＋組織名一致の検索結果のみ）
      text = await searchAndInsertCitationLinks(text, factSheet);

      const generationTime = (
        (Date.now() - generationStartTime) /
        1000
      ).toFixed(1);
      const totalTime = ((Date.now() - startTime) / 1000).toFixed(1);

      // 生成された文字数とセクション数をカウント
      const charCount = text.length;
      // Markdown形式とHTML形式の両方をカウント
      const h2MarkdownCount = (text.match(/^## /gm) || []).length;
      const h2HtmlCount = (text.match(/<h2[^>]*>/gi) || []).length;
      const h2Count = h2MarkdownCount + h2HtmlCount;

      const h3MarkdownCount = (text.match(/^### /gm) || []).length;
      const h3HtmlCount = (text.match(/<h3[^>]*>/gi) || []).length;
      const h3Count = h3MarkdownCount + h3HtmlCount;

      console.log("\n✅ [4/4] 完了: AI執筆完了");
      console.log("\n📊 執筆結果:");
      console.log(`  ・文字数: ${charCount.toLocaleString()}文字`);
      console.log(`  ・H2セクション: ${h2Count}個`);
      console.log(`  ・H3セクション: ${h3Count}個`);
      console.log(`  ・生成時間: ${generationTime}秒`);
      console.log(`  ・合計時間: ${totalTime}秒`);

      // リード文の「」「」連続を改行処理
      const formattedText = formatLeadQuotes(text);

      // H2/H3 に番号付与（H2: "1. ", H3: "1-1. "）— 冪等
      const numberedText = numberArticleHeadings(formattedText);

      // 注釈・出典の段落を <small> で小さい文字サイズにする — 冪等
      return wrapAnnotationsInSmall(numberedText);
    } catch (error) {
      clearInterval(progressInterval);
      throw error;
    }
  } catch (error) {
    const errorTime = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error(`\n❌ ライティングエラー (${errorTime}秒後):`, error);
    throw error;
  }
}

// セクション単位での執筆（長文記事対応）
export async function generateSectionV3(
  sectionOutline: string,
  previousContext: string,
  request: WritingRequest
): Promise<string> {
  console.log("\n📝 セクション単位執筆モード開始");

  // セクション名を抽出
  const sectionMatch = sectionOutline.match(/^##\s+(.+)/m);
  const sectionName = sectionMatch ? sectionMatch[1] : "不明なセクション";
  console.log(`📌 執筆セクション: ${sectionName}`);

  const startTime = Date.now();

  try {
    const modelConfig: any = {
      model: "gemini-pro-latest",
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 8192, // セクション分割時も増加（4096→8192）
      },
    };

    if (request.useGrounding) {
      modelConfig.tools = [
        {
          googleSearchRetrieval: {
            dynamicRetrievalConfig: {
              mode: "MODE_DYNAMIC",
              dynamicThreshold: 0.3,
            },
          },
        },
      ];
    }

    const model = genAI.getGenerativeModel(modelConfig);

    const prompt = `
${WRITING_INSTRUCTIONS}

【これまでの文脈】
${previousContext.slice(-1000)} // 最後の1000文字のみ

【今回執筆するセクション】
${sectionOutline}

【キーワード】
${request.keyword}

このセクションのみを執筆してください。前のセクションとの繋がりを意識し、
自然な流れで内容を展開してください。
`;

    console.log("🔄 セクション執筆中...");
    const result = await model.generateContent(prompt);
    let text = result.response.text();

    // 出典テキストをGoogle検索してURLリンクを後付け挿入
    text = await searchAndInsertCitationLinks(text);

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.log(`✅ セクション執筆完了: ${sectionName} (${elapsed}秒)`);

    return text;
  } catch (error) {
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
    console.error(`❌ セクション執筆エラー (${elapsed}秒後):`, error);
    throw error;
  }
}

// ===== 出典URL検索・リンク挿入機能（Google Custom Search API方式） =====

import { searchGoogle } from "./googleSearchService";

/**
 * 記事本文中の出典テキストに、検証済みのURLだけをリンクとして挿入する。
 *
 * 処理フロー:
 * 1. 記事HTMLから出典タグを全件抽出
 * 2. ファクトシートの出典表記と一致すれば、そのURL（Geminiが実際に参照したページ）を使う
 * 3. 一致しない場合は Google検索し、上位結果のうち
 *    「一次情報ドメイン（go.jp / lg.jp 等）」かつ「出典ラベルの組織名とドメインが一致」かつ
 *    「出典名と検索結果タイトルが十分に重なる」ものだけを採用する
 * 4. 条件を満たすURLが無ければリンクせずテキストのまま残す（最終校閲の機械チェックで要確認として検出）
 *
 * 旧方式（括弧内の組織名を除いて検索し、1位を無条件にリンク）は、
 * 「民法第611条（法務省）」がウィキブックスにリンクされる等の誤りを生んだため廃止。
 */
async function searchAndInsertCitationLinks(text: string, factSheet?: FactSheet | null): Promise<string> {
  // 出典タグを全件抽出
  const citationRegex = /<p class="source-citation">(?:<small>)?※出典元：(.+?)(?:<\/small>)?<\/p>/g;
  const citations: Array<{ fullMatch: string; content: string }> = [];

  let regexMatch = citationRegex.exec(text);
  while (regexMatch !== null) {
    citations.push({
      fullMatch: regexMatch[0],
      content: regexMatch[1],
    });
    regexMatch = citationRegex.exec(text);
  }

  if (citations.length === 0) {
    console.log("\n📎 出典タグが見つかりませんでした");
    return text;
  }

  console.log("\n🔍 出典URL付与開始: " + citations.length + "件");

  const resolvedUrls: Record<string, string> = {}; // content → URL
  const searchTargets: string[] = [];

  for (let i = 0; i < citations.length; i++) {
    const content = citations[i].content;

    // 既にリンク済み・自社資料はスキップ
    if (content.indexOf("<a ") !== -1) continue;
    if (content.indexOf("自社資料") !== -1) {
      console.log("  ⏭️ スキップ（自社資料）: " + content.substring(0, 40));
      continue;
    }
    if (resolvedUrls[content] !== undefined) continue;

    const factUrl = matchFactSheetUrl(content, factSheet);
    if (factUrl) {
      resolvedUrls[content] = factUrl;
      console.log("  📗 ファクトシート一致: " + content.substring(0, 40) + " → " + factUrl);
      continue;
    }

    resolvedUrls[content] = "";
    searchTargets.push(content);
  }

  // ファクトシートに無い出典は検証付き検索（3並列）
  const CONCURRENT_LIMIT = 3;
  for (let batch = 0; batch < searchTargets.length; batch += CONCURRENT_LIMIT) {
    const batchItems = searchTargets.slice(batch, batch + CONCURRENT_LIMIT);
    const results = await Promise.all(batchItems.map(function(content) {
      return findVerifiedCitationUrl(content);
    }));
    for (let j = 0; j < batchItems.length; j++) {
      if (results[j]) {
        resolvedUrls[batchItems[j]] = results[j];
      }
    }
  }

  // リンク挿入
  let linkedCount = 0;
  let resultText = text;

  for (let i = 0; i < citations.length; i++) {
    const citation = citations[i];
    const url = resolvedUrls[citation.content];

    if (url) {
      linkedCount++;
      const linkedTag = '<p class="source-citation">※出典元：<a href="' + url + '" target="_blank" rel="noopener noreferrer">' + citation.content + '</a></p>';
      resultText = resultText.replace(citation.fullMatch, linkedTag);
    } else {
      console.warn("  ⚠️ 検証済みURLなし（リンクせず残す・要確認）: " + citation.content.substring(0, 60));
    }
  }

  console.log("\n📊 出典リンク付与結果: " + linkedCount + "/" + citations.length + "件リンク化");
  return resultText;
}

/** 出典テキストとファクトシートの出典表記を照合し、一致すればそのURLを返す */
function matchFactSheetUrl(content: string, factSheet?: FactSheet | null): string {
  if (!factSheet || !factSheet.items || factSheet.items.length === 0) return "";
  const contentTitle = citationTitlePart(content);
  if (!contentTitle) return ""; // 組織名だけの出典はどのページか特定できない
  const contentOrgs = extractOrgNames(content);
  let bestUrl = "";
  let bestScore = 0;
  for (const item of factSheet.items) {
    if (content === factCitationLabel(item)) return item.url;
    // 双方に組織名がある場合は一致していること
    if (contentOrgs.length > 0 && item.sourceOrg) {
      let orgOk = false;
      for (const o of contentOrgs) {
        if (item.sourceOrg.indexOf(o) !== -1 || o.indexOf(item.sourceOrg) !== -1) {
          orgOk = true;
          break;
        }
      }
      if (!orgOk) continue;
    }
    // 題名は対称な類似度で比較（「建設業法」と「建設業法施行令」は別ページとして扱う）
    const score = titleSimilarity(contentTitle, item.sourceTitle);
    if (score > bestScore) {
      bestScore = score;
      bestUrl = item.url;
    }
  }
  return bestScore >= 0.8 ? bestUrl : "";
}

/** 組織名から法人格の表記を除く（検索結果の題名・抜粋との照合用） */
function stripEntityPrefix(name: string): string {
  return name.replace(/^(一般|公益)?(社団|財団)法人|^独立行政法人|^株式会社|株式会社$/g, "").trim();
}

/**
 * 1件の出典テキストをGoogle検索し、検証条件を満たすURLを返す（満たさなければ空文字）
 * 条件: 一次情報ドメイン ／ 既知の組織名ならドメイン一致 ／ 自治体など未登録の組織名なら題名か抜粋に含まれる ／ 題名が一致
 */
async function findVerifiedCitationUrl(citationContent: string): Promise<string> {
  try {
    const titlePart = citationTitlePart(citationContent);
    if (!titlePart) return "";
    const orgNames = extractOrgNames(citationContent);
    const unknownOrgs = unknownOrgNames(citationContent).map(stripEntityPrefix).filter(function(n) { return n.length > 0; });
    // 組織名（自治体名を含む）も検索クエリに入れる（別の自治体の同名制度に当たらないように）
    const query = (titlePart + " " + orgNames.join(" ")).trim();

    console.log("  🔎 検索: " + query.substring(0, 60));
    const results = await searchGoogle(query, "", "", 8);
    if (!results || results.length === 0) {
      console.log("    ⚠️ 検索結果なし");
      return "";
    }

    for (const r of results) {
      const host = hostOf(r.link);
      if (isBlockedDomain(host)) continue;
      if (!isTrustedSourceDomain(host)) continue;
      if (!orgMatchesDomain(citationContent, host)) continue;

      // 自治体・団体など対応表に無い組織名は、検索結果の題名か抜粋に含まれていること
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
      let titleOk = false;
      if (isLawCitation(citationContent) && host.endsWith("e-gov.go.jp")) {
        // e-Gov は「民法」のように法令名だけが題名になるため、出典名がその法令名を含めば一致とする
        const lawName = resultTitle.replace(/\s/g, "");
        titleOk = lawName.length >= 2 && titlePart.replace(/\s/g, "").indexOf(lawName) !== -1;
      } else if (bigramCount(resultTitle) >= 3) {
        // 短すぎる題名（例:「省エネ」）は何にでも一致してしまうため除外
        titleOk = titleOverlap(titlePart, resultTitle) >= 0.5 && titleSimilarity(titlePart, resultTitle) >= 0.3;
      }
      if (!titleOk) continue;

      console.log("    ✅ → " + r.link);
      return r.link;
    }

    console.log("    ⚠️ 条件（一次情報ドメイン・組織名一致・題名一致）を満たす結果なし");
    return "";
  } catch (err) {
    console.error("    ❌ 検索エラー:", err);
    return "";
  }
}

// H2で選んだ自社資料の使い方（中身を渡す場合・資料名だけの場合の両方に付ける）
const SECTION_REF_MATERIAL_RULES =
  "【自社資料の使い方（厳守）】\n" +
  "1. 「資料から抜き出した情報」にある製品名・数値・試験結果・機能を、該当するH3・段落で具体的に使う。資料を指定したH2では、読み取れた資料ごとに最低1つ、その資料固有の情報（数値・試験結果・機能の根拠など）を本文に入れる。ただし文字数目標と1段落140字以内の制約は変わらない。資料が多いH2では、1資料あたり1〜2文（製品名＋最も重要な数値や特徴）に絞り、抜き出した情報を全部書こうとしない\n" +
  "2. 数値は資料の条件・注記とセットで書く（例：「メーカーの試験では〜」「期待耐用年数は〜年」）。保証された値のように断定しない\n" +
  "3. 抜き出した情報にない自社製品の性能・数値・特徴は書かない。製品名だけを挙げて、説明を一般論や推測で埋めない。技術の説明は資料の表現に沿って書き、資料にない構造・層数・仕組みを作らない\n" +
  "4. 「No.1」「業界初」などの最上級表現は、資料に調査機関・対象・調査年の注記があり、それを併記できる場合だけ書く\n" +
  "5. 自社資料から引用した箇所の直後に <p class=\"source-citation\">※出典元：自社資料「資料タイトル」</p> を記載する\n";

function buildSectionRefMaterialText(
  sectionMaterials?: Record<number, string[]>,
  sectionDetails?: SectionMaterialDetail[]
): string {
  // 資料の中身を取得できている場合：H2ごとに中身を渡す
  if (sectionDetails && sectionDetails.length > 0) {
    const blocks: string[] = [];
    const coveredSections: Record<number, boolean> = {};
    for (let i = 0; i < sectionDetails.length; i++) {
      const d = sectionDetails[i];
      if (!d) continue;
      coveredSections[d.sectionIndex] = true;
      const lines: string[] = [];
      lines.push("■ H2-" + (d.sectionIndex + 1) + "「" + d.heading + "」");
      if (d.materialTitles.length > 0 && d.content) {
        lines.push("使う資料: " + d.materialTitles.map(function(name) { return "「" + name + "」"; }).join("、"));
        lines.push("資料から抜き出した情報:");
        lines.push(d.content);
        lines.push(
          "▲ このH2では、上の" + d.materialTitles.length + "件の資料すべてに本文で触れること" +
          "（資料ごとに、製品名とその資料固有の情報を最低1つ。触れない資料を残さない）"
        );
      }
      // 選択されているのに本文を取得できなかった資料（本文データが無い・削除済み）も、読み取れていない資料として扱う
      const unreadable = d.unreadableTitles.slice();
      const selectedNames = sectionMaterials && sectionMaterials[d.sectionIndex] ? sectionMaterials[d.sectionIndex] : [];
      for (let n = 0; n < selectedNames.length; n++) {
        const selectedName = selectedNames[n];
        if (d.materialTitles.indexOf(selectedName) === -1 && unreadable.indexOf(selectedName) === -1) {
          unreadable.push(selectedName);
        }
      }
      if (unreadable.length > 0) {
        lines.push(
          "※ " + unreadable.map(function(name) { return "「" + name + "」"; }).join("、") +
          " は内容を読み取れていません。この資料の製品について、性能・数値・特徴を推測で書かないこと。"
        );
      }
      if (lines.length > 1) {
        blocks.push(lines.join("\n"));
      }
    }
    // 資料は選択されているが、1件も本文を取得できなかったH2
    if (sectionMaterials) {
      const nameKeys = Object.keys(sectionMaterials);
      for (let k = 0; k < nameKeys.length; k++) {
        const idx = parseInt(nameKeys[k], 10);
        const names = sectionMaterials[idx];
        if (coveredSections[idx] || !names || names.length === 0) continue;
        blocks.push(
          "■ H2-" + (idx + 1) + "\n" +
          "※ " + names.map(function(name) { return "「" + name + "」"; }).join("、") +
          " は内容を読み取れていません。この資料の製品について、性能・数値・特徴を推測で書かないこと。"
        );
      }
    }
    if (blocks.length > 0) {
      return "\n【H2セクション別 参考資料（重要）】\n" +
        "以下のH2では、指定された自社資料の情報を自然な形で本文に盛り込んでください。競合記事にはない独自情報として扱います。\n\n" +
        blocks.join("\n\n") + "\n\n" +
        SECTION_REF_MATERIAL_RULES +
        "※ 指定のないH2セクションでは、参考資料の強制的な反映は不要です（文脈に合えば自然に活用してもよい）。\n";
    }
  }

  // 資料名しか分からない場合（中身の取得に失敗したとき）
  if (!sectionMaterials) return "";

  const entries: string[] = [];
  const keys = Object.keys(sectionMaterials);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (key === undefined) continue;
    const sectionIndex = parseInt(key, 10);
    const materialNames = sectionMaterials[sectionIndex];
    if (!materialNames || materialNames.length === 0) continue;
    const nameList = materialNames.map(function(name) { return "「" + name + "」"; }).join("、");
    entries.push("- H2-" + (sectionIndex + 1) + ": " + nameList);
  }

  if (entries.length === 0) return "";

  return "\n【H2セクション別 参考資料（資料名のみ・中身は未取得）】\n" +
    "以下のH2には自社資料が指定されていますが、資料の中身を取得できていません。\n" +
    "プロンプト内の【自社独自情報】に該当する記載があればそれを使い、無ければ資料名や製品名から性能・数値・特徴を推測して書かないでください。\n\n" +
    entries.join("\n") + "\n\n" +
    SECTION_REF_MATERIAL_RULES;
}

// カスタムインストラクションの管理
export function updateCustomInstructions(newInstructions: string): void {
  // カスタムインストラクションを更新（将来的にはDBやローカルストレージに保存）
  console.log("📋 カスタムインストラクション更新");
  // TODO: 実装
}

// リード文の「」前後を改行する後処理関数
// 参考記事のリード文は「」で無駄に改行されていないため、
// この処理を無効化し、元のテキストをそのまま返す
function formatLeadQuotes(text: string): string {
  return text;
}

// HTML形式のテキストで「」を改行処理（現在は未使用）
function formatHtmlQuotes(text: string): string {
  // 無効化：参考記事準拠
  return text;
}

/**
 * WordPress Gutenberg リストブロック変換
 * 素の <ul>/<ol> を <!-- wp:list --> + wp-block-list クラスに変換
 */
export function fixWordPressListBlocks(text: string): string {
  let fixed = text;

  // 1. 既存の wp:list / wp:list-item コメントをすべて除去（クリーンな状態から再構築）
  fixed = fixed.replace(/<!--\s*wp:list-item\s*-->/gi, '');
  fixed = fixed.replace(/<!--\s*\/wp:list-item\s*-->/gi, '');
  fixed = fixed.replace(/<!--\s*wp:list(?:\s[^>]*)?\s*-->/gi, '');
  fixed = fixed.replace(/<!--\s*\/wp:list\s*-->/gi, '');

  // 2. <ul>/<ol> の class 属性を一旦除去（後で再付与）
  fixed = fixed.replace(/<ul\s+class="[^"]*">/gi, '<ul>');
  fixed = fixed.replace(/<ol\s+class="[^"]*">/gi, '<ol>');

  // 3. <ul><ul> / <ol><ol> の二重ネストを除去
  fixed = fixed.replace(/<ul>\s*<ul>/gi, '<ul>');
  fixed = fixed.replace(/<\/ul>\s*<\/ul>/gi, '</ul>');
  fixed = fixed.replace(/<ol>\s*<ol>/gi, '<ol>');
  fixed = fixed.replace(/<\/ol>\s*<\/ol>/gi, '</ol>');

  // 4. 連続する単一項目リストを統合
  //    </ul> + (</p><p> や <p></p> や空白) + <ul> → 除去して統合
  let prevFixed = '';
  while (prevFixed !== fixed) {
    prevFixed = fixed;
    fixed = fixed.replace(
      /<\/ul>\s*(?:<\/?p>|\s)*\s*<ul>/gi,
      ''
    );
    fixed = fixed.replace(
      /<\/ol>\s*(?:<\/?p>|\s)*\s*<ol>/gi,
      ''
    );
  }

  // 5. すべての <ul>/<ol> ブロックを WordPress 6.x 互換フォーマットに変換
  fixed = fixed.replace(
    /<(ul|ol)>([\s\S]*?)<\/\1>/gi,
    (match, tagName, content) => {
      const isOrdered = tagName.toLowerCase() === 'ol';
      const listTag = isOrdered ? 'ol' : 'ul';
      const wpListAttr = isOrdered ? ' {"ordered":true}' : '';

      // <li>...</li> を個別に抽出（中間のゴミタグも無視）
      const liItems: string[] = [];
      const liRegex = /<li>([\s\S]*?)<\/li>/gi;
      let liMatch;
      while ((liMatch = liRegex.exec(content)) !== null) {
        const itemContent = liMatch[1].replace(/\n/g, '').trim();
        if (itemContent) {
          liItems.push(itemContent);
        }
      }

      if (liItems.length === 0) return match;

      // WordPress 6.x 互換フォーマットで再構築
      const formattedItems = liItems.map(item =>
        '<!-- wp:list-item -->\n<li>' + item + '</li>\n<!-- /wp:list-item -->'
      ).join('\n\n');

      return '<!-- wp:list' + wpListAttr + ' -->\n<' + listTag + ' class="wp-block-list">' + formattedItems + '</' + listTag + '>\n<!-- /wp:list -->';
    }
  );

  return fixed;
}

/**
 * WordPress Gutenberg テーブルブロック変換
 * 素の <table> を <!-- wp:table --> + <figure class="wp-block-table"> で包む
 */
export function fixWordPressTableBlocks(text: string): string {
  let fixed = text;

  // 1. 既存の wp:table コメントと figure.wp-block-table ラッパーを除去（クリーンな状態から再構築）
  fixed = fixed.replace(/<!--\s*wp:table(?:\s[^>]*)?\s*-->/gi, '');
  fixed = fixed.replace(/<!--\s*\/wp:table\s*-->/gi, '');
  fixed = fixed.replace(/<figure\s+class="wp-block-table[^"]*">\s*/gi, '');
  fixed = fixed.replace(/\s*<\/figure>/gi, '');

  // 2. すべての <table>...</table> を Gutenberg テーブルブロックに変換
  fixed = fixed.replace(
    /<table>([\s\S]*?)<\/table>/gi,
    (match, content) => {
      // テーブル内容が空なら変換しない
      const trimmed = content.trim();
      if (!trimmed) return match;

      return '<!-- wp:table -->\n<figure class="wp-block-table"><table>' + content + '</table></figure>\n<!-- /wp:table -->';
    }
  );

  return fixed;
}

// プレーンテキストで「」を改行処理（現在は未使用）
function formatPlainQuotes(text: string): string {
  // 無効化：参考記事準拠
  return text;
}

// 執筆品質のセルフチェック
export async function selfCheckQuality(
  article: string,
  outline: string
): Promise<{
  score: number;
  issues: string[];
  suggestions: string[];
}> {
  // 内部品質チェック機能
  const issues: string[] = [];
  const suggestions: string[] = [];

  // 文字数チェック
  const charCount = article.length;
  if (charCount < 3000) {
    issues.push("文字数が少なすぎます（3000文字未満）");
    suggestions.push("各セクションの内容をより詳細に展開してください");
  }

  // キーワード密度チェック
  // TODO: 実装

  // 見出し構造チェック
  // TODO: 実装

  const score = 100 - issues.length * 10;

  return { score, issues, suggestions };
}
