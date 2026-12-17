
export interface WPConfig {
  base: string;
  user: string;
  app_password: string;
}

export interface PostConfig {
  title: string;
  status: 'draft' | 'publish';
  slug?: string;
  metaDescription?: string;
  focusKeyword?: string;
}

// WordPress入稿時の description / フォーカスキーフレーズ設定結果（サーバーの wp-meta-description.js が返す）
export interface MetaDescriptionResult {
  applied: boolean;
  skipped?: boolean; // サイトに保存先がない等で設定しなかった
  mode: string;
  message: string;
}

export interface H2Section {
  id: number;
  h2Text: string;
  altText: string;
  paragraphText: string;
  baseImageName: string | null;
  baseImage: string | null; // base64 data URL
  prompt: string;
  backgroundInstruction: string; // New field for background customization
  status: 'pending' | 'generating' | 'success' | 'error';
  generatedImage: string | null; // base64 data URL
  errorMessage: string | null;
  errorKind?: 'credit_depleted' | null; // Gemini APIのクレジット残高切れ（402）
  mediaId: number | null;
  sourceUrl: string | null;
  generationStep: string | null;
  // 図解（インフォグラフィック）関連。services/infographicService.ts の applyInfographicSelection() が設定する
  visualMode?: 'photo' | 'infographic'; // 未設定は写真
  sectionText?: string; // このH2の本文（図解の材料・数値照合に使う）
  infographicType?: InfographicType | null;
  infographicReason?: string | null; // 図解にした理由（または写真に切り替えた理由）
  infographicHtml?: string | null; // 画像にした図解HTML（手直し・再描画用）
}

// 図解の種類: 比較 / 手順 / 時系列 / 条件分岐 / 内訳
export type InfographicType = 'comparison' | 'steps' | 'timeline' | 'decision' | 'breakdown';

export enum AppState {
  CONFIG,
  PROCESSING,
  REPORT,
}

export interface ReportLog {
    h2Text: string;
    status: 'success' | 'error' | 'skipped';
    message: string;
    imageUrl?: string;
    mediaId?: number;
}