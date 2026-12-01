// 主張単位ファクト検証エージェント
//
// 記事全文を1回で「問題ありますか？」と聞く方式は、個々の主張を取りこぼす
// （補助金の対象工事・申請時期、制度名の年度、法令の効果、出典の対応関係などが素通りした）。
// そこで次の2段階で検証する。
//   1. 抽出: 記事から検証すべき主張（制度・法令・公的数値・年度・最上級表現・出典の対応・傾向の断定・費用）を列挙
//   2. 検証: 主張を数件ずつ Web検索付きで個別に判定（正確／おおむね正確／不正確／誤り／公的根拠なし／未検証）
// 重要度A（読者の金銭・法的判断に直結）の誤りは critical として出し、統合エージェントが点数に関係なく不合格にする。

import { BaseProofreadingAgent } from "./BaseAgent";
import type { Issue, Suggestion } from "./types";
import { htmlToCheckText } from "../../utils/articleFactLint";

const MAX_CLAIMS = 24;
const BATCH_SIZE = 4; // 1回の検索付き判定で扱う主張数（多いと1件あたりの確認が浅くなる）
const CONCURRENCY = 6; // 全バッチを1回で並列実行（24件÷4件=6バッチ）。順次2周すると時間切れになりやすい

interface ExtractedClaim {
  id: string;
  heading: string;
  quote: string;
  category: string;
}

interface ClaimVerdict {
  id: string;
  verdict: string;
  importance: string;
  evidence: string;
  sourceUrl: string;
  correction: string;
}

const OK_VERDICTS = ["正確", "おおむね正確"];

function todayLabel(): string {
  const d = new Date();
  return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日";
}

export class ClaimVerificationAgent extends BaseProofreadingAgent {
  constructor() {
    // gpt-5-mini では「住宅省エネ2025キャンペーン」「工事着手前の申請が原則」等を正確と誤判定したため gpt-5 を使う
    super("主張単位ファクト検証エージェント", "claim-verification", "gpt-5");
  }

  protected async performCheck(
    content: string,
    context?: any
  ): Promise<{
    score: number;
    issues: Issue[];
    suggestions: Suggestion[];
    confidence: number;
  }> {
    const today = todayLabel();
    const articleText = htmlToCheckText(content);

    // 1. 主張の抽出
    const claims = await this.extractClaims(articleText, today);
    console.log(`📋 ${this.name}: 検証対象の主張 ${claims.length}件`);
    if (claims.length === 0) {
      return { score: 100, issues: [], suggestions: [], confidence: 60 };
    }

    // 2. バッチごとに Web検索付きで検証（失敗したバッチは1回だけ再試行）
    const batches: ExtractedClaim[][] = [];
    for (let i = 0; i < claims.length; i += BATCH_SIZE) {
      batches.push(claims.slice(i, i + BATCH_SIZE));
    }

    const verdicts: Record<string, ClaimVerdict> = {};
    const unverifiedClaims: ExtractedClaim[] = [];
    let failedBatches = 0;

    for (let i = 0; i < batches.length; i += CONCURRENCY) {
      const group = batches.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        group.map((batch) =>
          this.verifyBatch(batch, today)
            .catch(() => this.verifyBatch(batch, today))
            .catch((error) => {
              console.error(`❌ ${this.name}: バッチ検証失敗`, error);
              return null;
            })
        )
      );
      for (let j = 0; j < group.length; j++) {
        const r = results[j];
        if (!r) {
          failedBatches++;
          unverifiedClaims.push(...group[j]);
          continue;
        }
        for (const v of r) {
          if (v && v.id) verdicts[v.id] = v;
        }
      }
    }

    // 全バッチ失敗は「検証できなかった」→ エラー（統合側で不合格扱い）
    if (failedBatches === batches.length) {
      throw new Error("主張の検証がすべて失敗しました（Web検索付きの検証を完了できませんでした）");
    }

    const issues: Issue[] = [];
    let penalty = 0;

    for (const claim of claims) {
      const v = verdicts[claim.id];
      console.log(
        `  [${claim.id}] ${v ? v.verdict + "/" + (v.importance || "-") : "未判定"}（${claim.category}）${claim.quote.substring(0, 50)}`
      );
      if (!v) {
        if (unverifiedClaims.indexOf(claim) === -1) {
          // 応答に含まれなかった主張も未検証として扱う
          unverifiedClaims.push(claim);
        }
        continue;
      }
      if (OK_VERDICTS.indexOf(v.verdict) !== -1) continue;

      const importance = (v.importance || "B").toUpperCase();
      let severity: Issue["severity"] =
        importance === "A" ? "critical" : importance === "B" ? "major" : "minor";
      // 「公的根拠なし」は業者目安・通説の類であり、誤りと確定していないため critical（不合格）にしない
      if (v.verdict === "公的根拠なし") {
        severity = importance === "A" ? "major" : "minor";
      }
      penalty += importance === "A" ? 25 : importance === "B" ? 10 : 3;

      const evidence = v.evidence ? v.evidence : "";
      const source = v.sourceUrl ? `（根拠: ${v.sourceUrl}）` : "";
      issues.push({
        type: v.verdict === "公的根拠なし" || v.verdict === "未検証" ? "missing-source" : "factual-error",
        severity,
        location: `【${claim.heading || "不明"}】セクション内の「${claim.quote.substring(0, 40)}」の部分`,
        description: `[重要度${importance}・${v.verdict}] ${evidence}${source}`,
        original: claim.quote,
        suggestion: v.correction || "裏付けが取れない場合は削除するか、断定を避けた一般論に書き換える",
        confidence: 85,
      });
    }

    // 通信エラー等で検証できなかった主張は「誤り」と確定していないため minor（自動修正で削除させない）
    for (const claim of unverifiedClaims) {
      issues.push({
        type: "missing-source",
        severity: "minor",
        location: `【${claim.heading || "不明"}】セクション内の「${claim.quote.substring(0, 40)}」の部分`,
        description: "[未検証] Web検索による検証を完了できませんでした（通信エラー等）。公開前に一次情報で確認してください",
        original: claim.quote,
        suggestion: "公開前に一次情報で確認する（自動修正の対象外）",
        confidence: 50,
      });
      penalty += 5;
    }

    return {
      score: Math.max(0, 100 - penalty),
      issues,
      suggestions: [],
      confidence: failedBatches > 0 ? 60 : 85,
    };
  }

  private async extractClaims(articleText: string, today: string): Promise<ExtractedClaim[]> {
    const prompt = `あなたは記事のファクトチェック担当です。本日は${today}です。
次の記事から、公開前に事実確認すべき「主張」を最大${MAX_CLAIMS}件抽出してください。

【抽出する主張（優先度順）】
1. 補助金・助成金・税制などの制度（制度名・年度・対象工事・補助額・申請時期・期限）
2. 法令の内容（条文番号・権利義務・効果）
3. 最上級表現・自社の優位性（No.1、シェア、日本一、業界初、実績数）
4. 出典注記（「※出典元：…」）と、その直前の主張・リンク先URLの対応
5. 公的統計・調査データ・公的基準（許可要件・規格・ガイドライン）
6. 「〜が増えている」「〜が一般的」などの傾向の断定
7. 費用・単価・工期・耐用年数・積立額などの具体的な数値（本文と表の食い違いも含む）

【ルール】
- 1件の主張には1つの事実だけを入れる。複数の事実を含む文は分割し、quote にはその事実を述べている部分だけを本文からそのまま抜き出す（120字以内・改変しない）
- 1〜4（制度・法令・最上級表現・出典注記）に当たる主張は件数上限より優先し、1件も漏らさない
- 「〜が補助対象になる／対象外」「〜の申請は工事前／完了後」「〜の場合は〜できる／減額される」のような対象・時期・効果を述べた文は、ぼかした表現（〜のケースもある、〜の可能性がある）でも必ず抽出する
- heading はその主張がある見出し（## または ### の行）
- 一般論・意見・手順説明など、事実として検証できない文は含めない
- 費用・単価・工期などの数値（7）は最大4件まで。本文と表で食い違うもの・公的制度や統計を根拠にしているものを優先し、表の行を1行ずつ列挙しない

【記事】
${articleText}

【出力】JSONのみ
{"claims":[{"id":"C1","heading":"見出し","quote":"記事からの抜き出し","category":"制度|法令|最上級|出典|統計|傾向|数値"}]}`;

    // minimal だと文の読み飛ばしが起きたため low で抽出する
    const response = await this.callGPT5(prompt, false, undefined, "low");
    const parsed: any = this.parseResponse(response);
    const raw = parsed && Array.isArray(parsed.claims) ? parsed.claims : [];
    const claims: ExtractedClaim[] = [];
    for (let i = 0; i < raw.length && claims.length < MAX_CLAIMS; i++) {
      const c = raw[i];
      if (!c || !c.quote) continue;
      claims.push({
        id: c.id ? String(c.id) : "C" + (i + 1),
        heading: c.heading ? String(c.heading).replace(/^#+\s*/, "") : "",
        quote: String(c.quote),
        category: c.category ? String(c.category) : "",
      });
    }
    return claims;
  }

  private async verifyBatch(batch: ExtractedClaim[], today: string): Promise<ClaimVerdict[]> {
    const list = batch
      .map((c) => `- ${c.id}（${c.category}／見出し: ${c.heading}）: ${c.quote}`)
      .join("\n");

    const prompt = `あなたは厳格なファクトチェッカーです。本日は${today}です。
次の主張を1件ずつ、Web検索で一次情報（官公庁・自治体・法令データベース・公的機関・メーカー公式）を確認して判定してください。

【主張】
${list}

【判定（verdict）】
- 正確: 一次情報と一致
- おおむね正確: 細部の表現差のみ
- 不正確: 一部が一次情報と食い違う（年度・対象・申請時期・条件など）
- 誤り: 一次情報と明確に矛盾する、または実在しない制度名・出典
- 公的根拠なし: 公的な一次情報が見当たらない数値・通説（業者目安として扱うべきもの）
- 未検証: 検索しても確認できない（最上級表現の根拠が見つからない場合など）

【重要度（importance）】
- A: 誤っていると読者の金銭・法的判断に直結する（補助金の対象・申請時期、法令上の権利義務、根拠のないNo.1表示）
- B: 制度名・年度・出典表記・統計値など、記事の信頼性を損なう
- C: 業者目安・軽微な不整合・傾向の断定

【判定の姿勢】
- 懐疑的に判定する。「正確」は、一次情報にその内容が明記されていることを確認できた場合だけ
- 記事の表現が一次情報より広い・条件を省いている・時期や対象が違う場合は「不正確」
- 自社サイト・業者ブログ・まとめ記事の記載は根拠にしない（No.1等の最上級表現は、調査機関・調査年を確認できなければ「未検証」）

【分類別の確認ポイント】
- 制度: その制度名が本日時点で実在するか（年度・正式名称）、対象工事に当該工事が含まれるか、申請時期（着工前か完了後か）、申請期限
- 法令: 現行条文の文言と効果（改正後の条文で、権利の発生要件・効果が記事どおりか）
- 出典注記: リンク先の発行元がラベルと一致し、直前の主張を裏付けているか

【ルール】
- 本日時点で有効な最新の一次情報で判定する（過年度の制度と混同しない）
- 費用・単価・工期・耐用年数などの業者目安は公的統計が無いのが通常。記事が「目安」として示し、メーカー資料や一般的な相場から大きく外れていなければ「おおむね正確」。公的根拠が無いこと自体を理由に重要度A・Bにしない（「公的根拠なし」は重要度C）
- 出典注記の主張は、リンク先（<URL>）の内容が直前の主張を裏付けるか、ラベルの発行元とリンク先が一致するかを確認する
- correction は記事の文体（です・ます調）でそのまま差し替えられる修正文案。正確な場合は空文字
- evidence は判定理由を120字以内で、根拠にした一次情報の該当箇所を要約して書く。sourceUrl はその一次情報のURL

【出力】JSONのみ
{"results":[{"id":"C1","verdict":"正確|おおむね正確|不正確|誤り|公的根拠なし|未検証","importance":"A|B|C","evidence":"...","sourceUrl":"https://...","correction":"..."}]}`;

    const response = await this.callGPT5(prompt, true);
    const parsed: any = this.parseResponse(response);
    const raw = parsed && Array.isArray(parsed.results) ? parsed.results : null;
    if (!raw) {
      throw new Error("検証結果のJSONに results がありません");
    }
    const verdicts: ClaimVerdict[] = [];
    for (const r of raw) {
      if (!r || !r.id) continue;
      verdicts.push({
        id: String(r.id),
        verdict: r.verdict ? String(r.verdict) : "未検証",
        importance: r.importance ? String(r.importance) : "B",
        evidence: r.evidence ? String(r.evidence) : "",
        sourceUrl: r.sourceUrl ? String(r.sourceUrl) : "",
        correction: r.correction ? String(r.correction) : "",
      });
    }
    return verdicts;
  }
}
