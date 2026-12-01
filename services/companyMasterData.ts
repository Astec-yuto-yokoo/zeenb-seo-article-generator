/**
 * 企業マスターデータ
 */

export interface CompanyInfo {
  fullName: string;
  displayName: string;
  industry: string;
  ceo?: string;
  results: {
    before: string;
    after: string;
    timeReduction?: string;
    improvement?: string;
    achievement?: string;
  };
  details: string;
  noteUrl: string;
}

// 実データをここに登録
export const COMPANY_MASTER: Record<string, CompanyInfo> = {
  'アステックペイント': {
    fullName: '株式会社アステックペイント',
    displayName: 'アステックペイント',
    industry: '外壁塗装・屋根塗装・防水工事・外装リフォーム',
    ceo: '',
    results: {
      before: '',
      after: '',
      achievement: '累計施工棟数128,000棟以上',
      improvement: '厳しい5つの基準をクリアしたメーカー認定施工店の中からご紹介'
    },
    // No.1表記は BRAND_CLAIMS の根拠（basis）が設定されるまで使わない
    details:
      '塗料メーカーとしての技術力と豊富な施工ノウハウを持つアステックペイントが運営',
    noteUrl: ''
  }
};

/**
 * 記事で使う自社の最上級表現（No.1等）と、その根拠注記
 *
 * 景品表示法上、「No.1」等の表示には客観的な調査に基づく根拠と、
 * 調査機関・調査対象・調査時期の明記が必要（消費者庁「No.1表示に関する実態調査報告書」）。
 * basis が空の間は、記事生成プロンプトに No.1 表記を一切渡さない。
 *
 * 設定例: basis: '※2025年 ○○調べ（遮熱塗料の国内出荷量）'
 */
export const BRAND_CLAIMS: Record<string, { claim: string; basis: string }> = {
  shareNo1: {
    claim: '遮熱塗料シェアNo.1',
    basis: '',
  },
};

/**
 * 執筆プロンプト用の自社訴求文言を返す
 * - 根拠注記あり: No.1表記＋直後に<small>で注記
 * - 根拠注記なし: No.1表記を使わない文言
 */
export function getBrandStrengthForArticle(): {
  strength: string;
  example: string;
  rule: string;
} {
  const shareNo1 = BRAND_CLAIMS.shareNo1;
  if (shareNo1 && shareNo1.basis) {
    return {
      strength: '「' + shareNo1.claim + '<small>' + shareNo1.basis + '</small>の塗料メーカーが運営」「診断〜施工〜アフターまで一貫サポート」',
      example: '「アステックペイントでは、' + shareNo1.claim + '<small>' + shareNo1.basis + '</small>の塗料メーカーとして、診断から施工・アフターフォローまで一貫してサポートしています。小さなお悩みでもお気軽にご相談ください。」',
      rule: '「' + shareNo1.claim + '」と書く場合は、直後に根拠注記「' + shareNo1.basis + '」を<small>タグで必ず付ける。それ以外の最上級表現（日本一・業界初・唯一など）は使わない',
    };
  }
  return {
    strength: '「塗料メーカーが運営」「診断〜施工〜アフターまで一貫サポート」',
    example: '「アステックペイントでは、塗料メーカーならではの知見を活かし、診断から施工・アフターフォローまで一貫してサポートしています。小さなお悩みでもお気軽にご相談ください。」',
    rule: '「シェアNo.1」「No.1」「日本一」「業界初」「唯一」などの最上級表現は、根拠注記が未登録のため使わない',
  };
}

/**
 * 企業名から業界情報を取得
 */
export function getCompanyIndustry(
  companyName: string
): string | undefined {
  return COMPANY_MASTER[companyName]?.industry;
}

/**
 * 企業名から完全な情報を取得
 */
export function getCompanyInfo(
  companyName: string
): CompanyInfo | undefined {
  return COMPANY_MASTER[companyName];
}

/**
 * すべての企業情報を取得
 */
export function getAllCompanies(): CompanyInfo[] {
  return Object.values(COMPANY_MASTER);
}

/**
 * 実績データをマークダウン形式で取得
 */
export function formatCompanyResultAsMarkdown(
  companyName: string
): string | null {
  const company = COMPANY_MASTER[companyName];
  if (!company) return null;

  return `
## ${company.displayName}の実績

- 業界：${company.industry}
- 実績：${company.results.improvement ?? ''}

${company.details}
`.trim();
}