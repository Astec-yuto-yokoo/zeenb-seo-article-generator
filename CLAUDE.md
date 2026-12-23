# プロジェクト概要

SEO最適化された記事構成・記事本文を自動生成するツール（zeenb クライアント専用カスタマイズ版）。Gemini API を軸に、競合調査・構成生成・執筆・校閲までをワンストップで処理する。

# コマンド

```bash
# 推奨: 全サーバー一括起動
bash ./start.sh

# 個別起動
npm run dev          # フロントエンド（ポート 5180）
npm run server       # スクレイピングサーバー（ポート 3003）
cd ai-article-imager-for-wordpress && npm run dev  # 画像生成エージェント（ポート 5181）

# ビルド
npm run build

# サーバー疎通確認
curl http://localhost:3003/api/health
```

# 技術スタック

| カテゴリ | 技術 |
|----------|------|
| フロントエンド | React 19, Vite 6, TypeScript, Tailwind CSS |
| バックエンド | Node.js, Express 4 |
| AI（競合分析・本文修正） | Gemini 2.5 Pro / 2.5 Flash（`@google/generative-ai`） |
| AI（構成案生成） | Claude Sonnet 4.6（`@anthropic-ai/sdk`、`VITE_CLAUDE_OUTLINE_MODEL`で切替可） |
| AI（執筆） | Claude（既定Opus 4.8 / `.env`でSonnet 4.6に切替中、`VITE_CLAUDE_WRITING_MODEL`） |
| AI（最終校閲） | GPT-5 / gpt-5-mini / gpt-5-nano（OpenAI Responses API） |
| AI（MoA相互検証） | Claude（`@anthropic-ai/sdk`） |
| スクレイピング | Puppeteer（開発）/ puppeteer-core + @sparticuz/chromium（本番） |
| 外部データ | Google Custom Search API, Google Drive API（ADC認証） |
| DB | Supabase |
| OCR | Tesseract.js, Sharp（eng/jpn 訓練データ同梱） |
| その他 | kuromoji（形態素解析）, docx（Word出力）, pdf-parse（PDF解析） |

# ディレクトリ構成

```
zeenb-seo-article-generator/
├── App.tsx                    # メインアプリ（タブ管理・全体統合）
├── types.ts                   # グローバル型定義
├── vite.config.ts             # Vite設定（ポート5180、/api→3003プロキシ）
├── start.sh                   # 全サーバー一括起動スクリプト
├── components/                # React UIコンポーネント（32ファイル）
│   ├── ArticleWriter.tsx      # 執筆フロー全体UI（執筆・チェック・校閲）
│   ├── OutlineDisplayV2.tsx   # 構成V2表示・編集
│   ├── CompetitorResearchWebFetch.tsx  # 競合調査UI
│   ├── ArticleRevisionForm.tsx        # 修正指示UI
│   └── FrequencyWordsTab.tsx  # 頻出単語分析UI
├── services/                  # サービス層（43ファイル）
│   ├── outlineGeneratorV2.ts  # 構成V2生成（ルール定義含む）
│   ├── outlineCheckerV2.ts    # 構成V2バリデーション
│   ├── writingAgentV3.ts      # 記事執筆（Gemini 2.5 Pro + Grounding）
│   ├── writingCheckerV3.ts    # 執筆品質チェック
│   ├── articleRevisionService.ts  # 記事修正（手動ボタン後のみ）
│   ├── competitorResearchWithWebFetch.ts  # 競合調査（現行）
│   ├── driveAutoAuth.cjs      # Google Drive ADC認証（CommonJS形式）
│   └── finalProofreadingAgents/  # マルチエージェント校閲（現行）
│       ├── MultiAgentOrchestrator.ts
│       ├── IntegrationAgent.ts    # 100点満点スコア統合（75点以上で合格）
│       ├── MixtureOfAgentsVerifier.ts  # Gemini+GPT-5+Claude の3モデル相互検証
│       └── （専門エージェント7個＋出典エージェント3個）
├── utils/                     # ヘルパー関数（8ファイル）
├── hooks/
│   └── useImageAgent.ts       # 画像生成エージェント連携
├── server/                    # バックエンド（Express）
│   ├── scraping-server.js     # メインサーバー（SearchAPI + Puppeteer）
│   ├── eng.traineddata        # Tesseract OCR 英語データ
│   ├── jpn.traineddata        # Tesseract OCR 日本語データ
│   └── api/                   # 補助エンドポイント（Drive, Sheets, リンク検証, 図解の画像化）
├── ai-article-imager-for-wordpress/  # 画像生成エージェント（サブプロジェクト・ポート5181）
│   └── image-generation-agent/      # Vue/Vite副プロジェクト
├── docs/                      # デプロイ・セットアップドキュメント
└── dist/                      # ビルド出力
```

# ルール・注意点

## ポート割り当て

| ポート | 用途 |
|--------|------|
| 5180 | メインアプリ（Vite） |
| 3003 | スクレイピングサーバー（Puppeteer + SearchAPI） |
| 5181 | 画像生成エージェント |

## コーディング

**Optional Chaining（`?.`）禁止** — Claude Code クラッシュの原因になる。段階的 null チェックに置き換える。

```typescript
// ❌ 禁止
const name = obj?.user?.name;
// ✅ 正しい
const name = obj && obj.user ? obj.user.name : undefined;
```

- Google Drive 関連の Node.js スクリプトは `.cjs` 拡張子（CommonJS形式）で記述
- 技術仕様（モデル名・ライブラリ・バージョン）を勝手に変更しない。変更が必要な場合は提案して承認を得てから実装
- コミットは明示的に指示された時のみ

## OpenAI Responses API（GPT-5用）

```typescript
const response = await (openai as any).responses.create({
  model: 'gpt-5-mini',        // gpt-5 / gpt-5-mini / gpt-5-nano
  input: userInput,            // messages ではなく input
  tools: [{ type: 'web_search' }],
  reasoning: { effort: 'high' },
  max_completion_tokens: 4000  // max_tokens ではない
});
// temperature は GPT-5 では 1.0 固定（変更不可）
```

## 環境変数

```
GEMINI_API_KEY                         # Gemini API（必須）。サーバー側のみ。VITE_版は廃止（下記セキュリティ参照）
GOOGLE_API_KEY                         # Custom Search / Drive API（必須）。サーバー側のみ。VITE_版は廃止
GOOGLE_SEARCH_ENGINE_ID / VITE_GOOGLE_SEARCH_ENGINE_ID  # カスタム検索エンジンID（必須）
OPENAI_API_KEY                         # GPT-5最終校閲用
ANTHROPIC_API_KEY / VITE_ANTHROPIC_API_KEY  # Claude（執筆=Opus 4.8 / MoA相互検証）用。執筆はブラウザ実行のためVITE_版が必須
INTERNAL_API_KEY / VITE_INTERNAL_API_KEY
COMPANY_DATA_FOLDER_ID                 # Google DriveフォルダID
WP_BASE_URL / WP_USERNAME / WP_APP_PASSWORD  # WordPress連携
SLACK_WEBHOOK_URL
VITE_SERVICE_NAME / VITE_COMPANY_NAME  # 自社ブランド情報
VITE_COMPANY_NOTE_URL / VITE_COMPANY_MEDIA_URL / VITE_COMPANY_SITE_URL  # 自社出典URL
GOOGLE_APPLICATION_CREDENTIALS_JSON   # GCP認証（画像生成エージェント用）
BOX_CLIENT_ID / BOX_CLIENT_SECRET / BOX_ENTERPRISE_ID  # BOX JWT認証
BOX_JWT_KEY_ID / BOX_PRIVATE_KEY / BOX_PASSPHRASE      # BOX JWT鍵
BOX_FOLDER_ID                          # BOX画像フォルダID
DIFY_FACTCHECK_API_KEY                 # 社内ライブラリ・ファクトチェッカー（Dify Workflow）APIキー
DIFY_FACTCHECK_ENDPOINT                # 任意。未設定時は https://api.dify.ai/v1/workflows/run
```

`VITE_` プレフィックスのある変数のみブラウザ側で参照可能。**＝ `VITE_` を付けた秘密鍵はビルド時にJSバンドルへ平文で焼き込まれ、誰でも閲覧できる。** APIキー類に `VITE_` を付けてはならない。

## Gemini APIキーのサーバー側化（絶対厳守）

Gemini APIキーをブラウザに露出させない。実キーは**サーバー(`/api/gemini-proxy`)側のみ**が保持する。

- **経路**: フロントの `@google/generative-ai` SDK は `vite.config.ts` の `resolve.alias`（`/^@google\/generative-ai$/` → `services/geminiSdkShim.ts`）で差し替えられ、全リクエストが `baseUrl: /api/gemini-proxy` 経由になる
- **シム**: `services/geminiSdkShim.ts` が `GoogleGenerativeAI` を継承し、ダミーキーで生成＋`getGenerativeModel` に `baseUrl` と `x-api-key`（内部認証）を注入。実体SDKは `../node_modules/@google/generative-ai/dist/index.mjs` を相対パス参照（alias無限ループ回避・exports制約回避）
- **サーバー**: `server/scraping-server.js` の `app.use("/api/gemini-proxy", authenticate, ...)` が `x-goog-api-key: process.env.GEMINI_API_KEY` を注入して Google へ転送。`authenticate` 適用・グローバル `apiLimiter` より前に登録（1記事で多数のGemini呼び出しが正当に発生するためレート制限対象外）。生成呼び出しタイムアウト180秒を付与
- **vite.config.ts**: `define` には実キーを入れず、ダミー文字列 `GEMINI_CLIENT_PLACEHOLDER`（30字以上・"PLACEHOLDER"非含有）を `process.env.GEMINI_API_KEY` / `process.env.API_KEY` に注入。各サービスの起動時ガードを通し、`process.env.*` 参照のReferenceErrorを防ぐため。**この仕組み（alias/シム/プロキシ/ダミー注入）を削除・無効化してはならない**
- **`.env` に `VITE_GEMINI_API_KEY` / `VITE_GOOGLE_API_KEY` を復活させてはならない**（Viteが自動でバンドルへ焼き込むため）
- 3プロジェクト共通反映対象（apaman / zeenb / factory）
- **画像生成エージェント（`ai-article-imager-for-wordpress`）もプロキシ化済み**（本体とは別SDK `@google/genai` を使用）:
  - **シム**: `services/geminiClient.ts` の `createProxiedGenAI()` が `GoogleGenAI` を `httpOptions.baseUrl = <VITE_API_URL>/gemini-proxy`（例: `http://localhost:3003/api/gemini-proxy`）＋ `headers: { "x-api-key": 内部キー }` で生成。ダミーキー `server-proxied-gemini-no-client-key` を渡し、実キーは持たせない。genai は URL を `{baseUrl}/{apiVersion(=v1beta)}/{path}` で組むため既存 `/api/gemini-proxy`（マウント部を剥がして Google へ転送）をそのまま流用できる
  - **利用側**: `services/geminiService.ts` の `aiClients = [createProxiedGenAI()]`（実質シングルキー運用で従来挙動を維持）、`services/imageAnalyzer.ts` の `ai = createProxiedGenAI()`、`utils/filenameBasedMatcher.ts` も同様。**`new GoogleGenAI({ apiKey })` を直接生成してはならない**
  - **vite.config.ts**: `define` の `process.env.API_KEY` / `process.env.GEMINI_API_KEY` には実キーを入れず、ダミー文字列（`gemini-image-agent-proxied-no-client-key`）のみ注入。**`env.GEMINI_API_KEY` を焼き込む旧記述に戻してはならない**
  - CORS は各サーバーの `allowedOrigins` に画像エージェントのオリジン（5181 / 5177 / 5179）を登録済み。**この仕組みを削除・無効化してはならない**。3プロジェクト共通反映対象
  - CORS の `allowedHeaders` に **`x-goog-api-key` / `x-goog-api-client` を含めること**（genai SDK が付与するため）。無いとブラウザのプリフライトで弾かれ画像生成が `Failed to fetch` になる。**これらを削除してはならない**
- **未対応（別途要ローテーション）**: Anthropic・OpenAI・Serper の `VITE_` 版は依然ブラウザ露出。同様のサーバー側化が望ましい

## 画像生成エージェントのモデル使い分け

`ai-article-imager-for-wordpress/services/geminiService.ts` は画像生成とテキスト処理でモデルを分ける。

- **画像生成**（`generateImage`）: `gemini-3-pro-image`（Nano Banana Pro 正式版）。ベース画像を下絵にした編集生成で運用する。プレビュー版 `gemini-3-pro-image-preview` は停止予定日（2026-06-25）を過ぎているため戻さないこと
- **出力サイズ**: `generateImage` の `config.imageConfig` で `aspectRatio: "16:9"`・`imageSize: "2K"`（2752×1536）を指定し、後段の `ensure16x9` で1920×1080に縮小する（Proは1Kと2Kが同価格）。`imageConfig` の指定には `@google/genai` 1.52.0 以上が必要（1.19 系では Gemini 画像モデルの解像度を指定できない）。SDK を下げないこと
- **テキスト処理**: 撮影指示文（`generatePhotographyPrompt`）・背景提案（`generateBackgroundInstruction`）は `TEXT_MODEL`＝`gemini-pro-latest`、画像内文字検出（`checkForTextInImage`）・alt要約（`summarizeText`）は `TEXT_MODEL_FAST`＝`gemini-flash-latest`（本体と同じエイリアス）
- **テキスト処理に画像モデルを使わないこと**（撮影指示文の質が画像の出来を左右するため）
- 3プロジェクト共通反映対象（apaman / zeenb / factory）

## 図解（インフォグラフィック）の差し込み（画像生成エージェント）

話が込み入ったH2だけ、写真の代わりに図解を1枚入れる。全H2には入れない。3プロジェクト共通反映対象（apaman / zeenb / factory。配色の `PALETTE`・`ICON_GUIDE` の用途の言葉・既定のバックエンドポートだけがプロジェクト固有）。

- **要否の判定**（`ai-article-imager-for-wordpress/services/infographicService.ts` の `selectInfographicSections()`）: 記事HTMLをH2ごとの本文に直し、`gemini-flash-latest` に複雑さ（1〜5）と種類（比較 / 手順 / 時系列 / 条件分岐 / 内訳）を判定させる。複雑さ4以上（`MIN_COMPLEXITY_SCORE`）のH2だけを対象にし、1記事最大3枚（`MAX_INFOGRAPHICS_PER_ARTICLE`）。FAQ・まとめ・お問い合わせ・まとめ直前のH2（自社サービス訴求）はコードで除外する。**閾値を下げない・上限を増やさない**（「必要な場合のみ」が要件。本文の表と同じ内容の図や、並列の箇条書きの図が増える）
- 判定は `App.tsx` の `handleProcessArticle()` が H2 分割の直後に `applyInfographicSelection()` で行う。判定に失敗しても全H2を写真として続行する（非致命）
- **図解の作り方**: `gemini-pro-latest` に図解のHTML（`<div class="ig">…`、見た目は `INFOGRAPHIC_CSS` の定義済みクラス）を書かせ、サーバーの `POST /api/render-infographic`（`server/api/render-infographic.js`）が Puppeteer で 1920×1080 の透過PNGにする（`transparent: true`。背景・帯などの装飾は付けず、記事の地の色にそのまま載せる）。**画像生成モデル（`gemini-3-pro-image`）に図解を描かせない**（日本語の誤字・数値の取り違えが起き、画像内の文字は校閲でも検出できない）
- **本文にない数値を入れさせない**: `findUnsupportedNumbers()` が図解の数値を H2 の本文と照合し、本文にない数値があれば作り直す（1桁の整数は番号・個数として対象外）。画面からはみ出した場合（サーバーが `overflow: true` を返す）も作り直す。合計3回で直らなければ例外を投げ、`H2ProcessingCard.tsx` がそのH2を写真に切り替えて生成する（画像なしのH2を残さない）。**この照合・はみ出し検出・写真への切り替えを外さない**
- 説明のない項目は項目名だけにさせる（プロンプトの内容ルール5）。外すと、項目名の言い換えや本文にない順序・理由で欄を埋める
- **描画エンドポイントの安全対策**: JavaScript 無効・`data:` 以外のリクエストを遮断・`<script>` や `on*` 属性を除去してから描画する。**外部の画像・フォント・CSSを読めるようにしない**（SSRF防止）。`scraping-server.js` と `scraping-server-full.js` の両方に登録する
- **図解には写真用の処理を通さない**: ベース画像・撮影指示文・`wrapPhotographyPrompt()`（文字禁止）・`applyPhotoPostProcessing()`（グレイン等）は写真だけ。図解に通すと文字が劣化する
- **UI**: 各H2カードに「写真／図解」の切り替えと図解の種類の選択、図解HTMLの編集欄と「このHTMLで再描画」ボタンがある（再描画でも数値の照合は行う）
- **デザイン**: 配色は `infographicService.ts` の `PALETTE`（zeenb は zeenb.astecpaints.jp/journal のCSSに合わせた緑 `#009c74`・黄緑 `#66a236` と、その中間の `#3aa364` を強調色にする。ロゴ色のオレンジ `#eb6120` は使わない）。**オレンジなど彩度の高い暖色を強調色に戻さない**（番号・矢印・数値だけが浮いて見えるとの指摘で外した）。**図の中にタイトル・リード文・上端の帯・背景色は入れない**（H2見出しの直下に置くため。骨組みは `.ig > .ig-body` と任意の `.ig-note` だけ）
- **透過PNGの入稿**: `wordpressService.ts` は data URL の種類でファイル名の拡張子（`.png` / `.jpg`）を決め、サーバーの `upload-image`（`scraping-server.js` / `scraping-server-full.js`）も同じく `contentType` を切り替える。**図解を canvas 経由の JPEG 変換（`ensure16x9` 等）に通さない**（透過部分が黒くなる）
- **アイコン**: `ICONS` に定義した線画（22種）から、AIに名前だけを選ばせる（`<span class="ig-icon" data-icon="名前"></span>`）。CSSのマスク画像（`data:` URI）で描くので外部読み込みは発生しない。定義にない名前は `normalizeIcons()` が `check` に置き換える。**AIに SVG や絵文字を直接書かせない**。アイコンを足すときは `ICONS` と `ICON_GUIDE` の両方に追加する
- **改行**: `.ig{word-break:auto-phrase}` と `text-wrap:balance` で文節単位に折り返す（外すと「同/時施工」「注/意」のように単語の途中や1文字だけで改行される）。描画に使う Chrome が古いと効かない
- 入稿は写真と同じ経路（H2直下に1枚・`wp:image` ブロック）
- フォントは描画するPCのシステムフォント（Mac はヒラギノ）。バックエンドのコードを変えた場合はサーバーの再起動が必要

## 作業状態の永続化（セッション復元）

ページ再読み込み・ブラウザのタブ破棄・Vite開発サーバー再接続時の自動リロード（PCスリープ等でWebSocketが切れると発生）で React state が消え「最初の画面に戻る」問題への対策。

- **実装**: `utils/sessionPersistence.ts`（`loadSession` / `saveSession` / `clearSession`）。localStorage キー `zeenbSeoSession_v1`、保持期間 48 時間（`SESSION_MAX_AGE_HOURS`）
- **App.tsx**: 各 `useState` の初期値を `restoredSession` から与え、メインフロー state（keyword / outline / outlineV2 / competitorResearch / sources / activeTab / mainMode / isV2Mode / writingMode / generatedArticle / strategicKeywords / trendKeywords / selectedRefMaterialIds / refMaterialContext）を変更 500ms 後に自動保存する
- **保存しないもの**: 実行中フラグ（isLoading / isFullAutoMode / キュー状態）・`showArticleWriter` 等のモーダル開閉。復元時に API 呼び出しが再発するのを防ぐため。**ArticleWriter を復元時に自動で開かないこと**（`skipAutoGenerate` が false だと執筆が再実行される）
- 進捗が何もなくキーワードも空の場合は保存済みセッションを削除する（リセット後の空データ再保存防止）。容量超過時は競合調査結果を除いて再保存する
- **UI**: ヘッダーの「作業をリセット」ボタン（`handleResetSession`、confirm あり）で state と保存データを初期化。復元時はヘッダー下に「○時点の作業状態を復元しました」バナーを表示
- 記事ドラフトの自動保存（`ArticleWriter.tsx` の `articleWriter_draft_*`）とは別キーで共存する
- 3プロジェクト共通反映対象（apaman / zeenb / factory）

## 見出し番号付与ルール（絶対厳守）

最終記事HTMLの全 `<h2>` / `<h3>` には、文頭に番号を必ず振る。

- **H2**: `N. ` 通し番号（半角数字 + ピリオド + 半角スペース）— FAQ・まとめ・自社サービス訴求も含めて例外なし
- **H3**: `N-M. ` 形式（親H2番号 - H3連番、H2ごとに連番リセット）
- 番号付与は `utils/headingNumberer.ts` の `numberArticleHeadings()` が **冪等**に処理（既存番号は剥がして付け直す）
- 呼び出し箇所: `writingAgentV3.ts` の出力直前 / `sectionBasedArticleWriter.ts` の結合直後 / `ArticleWriter.tsx` の `cleanupArticleContent()` / `articleRevisionService.ts` のH2修正後
- **データ層（`OutlineSectionV2.heading` 等）には番号を入れない**。表示は `buildOutlineLabels()` で計算
- 参考フォーマット: https://zeenb.astecpaints.jp/journal/color/painting-color-48427

## 注釈表記の文字サイズ（zeenb）

- 注釈・出典の段落（「※」始まり / 「（出典：」始まり / `class="source-citation"`）は `<small>` で囲み、本文より小さく表示する
- 処理は `utils/annotationFormatter.ts` の `wrapAnnotationsInSmall()`（冪等）。呼び出し箇所は見出し番号付与と同じ（`writingAgentV3.ts` 出力直前 / `sectionBasedArticleWriter.ts` 結合直後 / `ArticleWriter.tsx` の `cleanupArticleContent()` と H2修正後 / `articleRevisionService.ts` のH2修正後）
- 文中に混ざる「※」は対象外（段落の先頭のみ判定）

## 太字・黄色マーカーの2段階ルール（zeenb）

- 重要な文 = `<strong>文。</strong>`、最重要の文 = `<strong><span class="marker">文。</span></strong>`（`.marker` は WordPress テーマに定義済みの黄色マーカー）。最重要は H2 ごとに1文まで、強調は合わせて各見出し1〜2文
- どちらも**一文の最初から文末の「。」まで**囲む。単語・数値・文の途中だけの強調は禁止。「同一段落の10%以内」のような上限を復活させない（文の途中で切れる原因になる）
- ルール文は `utils/emphasisFormatter.ts` の `EMPHASIS_RULES`（執筆・修正プロンプト共通）。同ファイルの `normalizeEmphasis()`（冪等）が途中で切れた強調を一文全体に広げ、`<p>` の外に出力された強調だけの行を `<p>` で囲む（実生成で発生。囲まないと段落の余白が崩れる）。呼び出し箇所は `wrapAnnotationsInSmall()` の直前
- 黄色マーカーの上限（H2ごとに1文、H3内も合算）は `normalizeEmphasis()` がコードでも強制する。最初の1文だけ残し、2文目以降は太字に下げる。**プロンプトの指示だけに戻さない**（実生成で1つのH2に2文付いた）
- 広げない対象: 「項目名：説明」の項目名だけの太字、出典・「※」の段落、文末の「（出典：〜）」、見出し・表

## 構成 Ver.2 ルール（絶対厳守）

- タイトル: **29〜35文字**（32文字前後が理想）、自社サービス名・【】記号を含めない
- H2見出し: 【】等記号で囲まない。「○選」等の数字があればH3は**その数と同数**で**通し番号**を付ける
- H3配分: H2ごとに「0個」または「2個以上」（**1個は禁止**）
- 最後3つのH2（固定順序）:
  1. FAQ・よくある質問（任意）
  2. **自社サービス訴求**（必須・H3を2〜3個）
  3. **まとめ**（必須・H3は0個）— 形式: `まとめ：[キーワード]を含む総括的なサブタイトル`

## 執筆メモの受け渡し（絶対厳守）

構成案Ver.2の執筆メモ（`OutlineSectionV2.writingNote` / `SubheadingWithNote.writingNote`）は、`components/ArticleWriter.tsx` の `convertOutlineToMarkdown()` が構成案Markdownに `執筆メモ: …` の行として入れる。このMarkdownが執筆プロンプト（`generateArticleV3`）・ファクトシートの論点抽出（`buildFactSheet`）・執筆チェック（`checkArticleV3`）の共通の入力になる。

- 以前は旧形式の項目名（`section.notes` / `sub.note`）だけを読んでいたため、Ver.3執筆では執筆メモが1行も渡っていなかった（画面には表示されるので気づきにくい）
- **`writingNote` を読む処理を外さない**。構成案の項目名を変える場合は `convertOutlineToMarkdown()` も同時に直すこと
- 3プロジェクト共通反映対象（apaman / zeenb / factory）

## 参考資料（自社資料）の読み取りと執筆への反映（絶対厳守）

参考資料タブで登録した自社資料（パンフレット等）を記事へ反映する仕組み。過去に「H2で製品パンフを選んだのに、製品名だけ出て中身が一般論」という記事が生成された。原因は ①PDFの文字がアウトライン化されていてテキストを抽出できていなかった（0文字のまま ready 表示）、②H2別選択が資料名しか執筆プロンプトに渡していなかった、の2点。

- **PDFのテキスト化**（`server/api/reference-materials.js` の `extractText()`）: テキストレイヤーが1ページ600文字（`PDF_TEXT_SUFFICIENT_CHARS_PER_PAGE`）未満なら、PDFをそのまま Gemini（Files API でアップロード → `gemini-flash-latest`）に読ませ、文字数の多い方を採用する。**pdftoppm（poppler）など外部コマンドに依存する方式に戻さない**（未導入のPCで必ず失敗する）。閾値を下げない（仕様表だけ文字が生きていて本文はアウトライン化、というPDFを取りこぼす）。Gemini 呼び出しはすべてタイムアウト付き（`fetchWithTimeout`）。アップロードしたファイルは読み取り後に削除する
- **読み取りプロンプトの制約**: グラフは「タイトル・軸・凡例・試験条件と、数字として印字されている値」だけを書かせ、**線や棒の位置から値・時期・傾向を目測で読み取らせない**（原本と照合したところ、他社品の推移など目測値は誤っていた。本文・表・印字された数値は正確）。`generationConfig.mediaResolution: "MEDIA_RESOLUTION_HIGH"` を指定する（見開きの小さな注記の誤読を防ぐ。外すと「推測値」を「計算値」と読む等の誤りが出た）。この2点を緩めない
- **読み取り不足の検知**: 実質文字数（ページ区切り・空白を除く）が200未満（`LOW_TEXT_THRESHOLD`、サーバーとフロントで同値）の資料は `lowText: true`。`isLowTextMaterial()`（`services/referenceMaterialService.ts`）で判定し、参考資料タブ・全体セレクタ・H2別セレクタの3か所で警告を出す。**抽出できていない資料を無警告で選べる状態に戻さない**
- **再抽出**: `POST /api/reference-materials/:id/reextract`（`handleReextract` / `reextractMaterial`）。保存済みファイルから読み直して上書きする。読み取りに失敗して文字数が減る場合だけ、上書きせず現在の内容を残す。参考資料タブの「再抽出」ボタンから実行
- **本文データの無い資料**: `metadata.json` は git 管理だが、`files/` と `extracted/` は `.gitignore` 対象。別のPCで登録した資料は一覧に出るのに本文が無く、選んでも反映されない。一覧API（`handleList`）が `contentMissing: true` を付け、`getMaterialProblem()` が「このPCに本文データがありません」と警告する。使う場合はそのPCでアップロードし直す
- **H2別選択は資料の中身を渡す**: `ArticleWriter.tsx` が執筆開始時に `buildSectionMaterialDetails()` で各H2の資料本文を取得し（合計5,000文字以下はそのまま、超える場合は Gemini flash でそのH2に使える情報を抜き出す。失敗時は本文を短縮して渡す）、`WritingRequest.sectionReferenceMaterialDetails` で `writingAgentV3.ts` の `buildSectionRefMaterialText()` へ渡す。**資料名だけを渡す旧方式に戻さない**（執筆AIがファイル名から製品名を拾い、性能を推測で書く）
- **選んだ資料は漏れなく使わせる**: H2ごとの資料情報の末尾に「上のN件の資料すべてに本文で触れること」を付ける（付けないと6件中2件が本文に出なかった）。同時に「文字数目標と1段落140字以内は変わらない。資料が多いH2では1資料あたり1〜2文に絞る」と指示する（付けないと段落が200字を超え、H2が目標の2倍に膨らんだ）。1つのH2に資料を多く選ぶほどそのH2は長くなる
- **推測で書かせない**: 読み取れなかった資料・本文を取得できなかった資料は「性能・数値・特徴を推測で書かない」と明示して渡す。`buildFactHandlingRules()` の8番（自社製品の性能・数値は資料に記載がある場合だけ）と `SECTION_REF_MATERIAL_RULES`（数値は条件・注記とセット、最上級表現は根拠注記を併記できる場合だけ。zeenb は自社資料の引用箇所に `※出典元：自社資料「資料タイトル」` を付ける運用のため、5番だけ他プロジェクトと文言が異なる）を削除・緩和しない
- **記事全体の選択**（構成案タブ上部のセレクタ）: キーワード分析時に `analyzeForArticle()` で分析する。構成案の作成後に選んだ場合は分析結果が無いため、`ArticleWriter.tsx` が執筆開始時に分析する（`referenceMaterialIds`）
- バックエンドのコードを変えた場合はサーバー（`node server/scraping-server.js`）の再起動が必要（自動再読み込みなし）
- 3プロジェクト共通反映対象（apaman / zeenb / factory）

## 記事文字数制御

- **目標**: 6,000〜8,000文字（デフォルト7,000文字、上限8,000文字でキャップ）
- `writingAgentV3.ts` の `WritingRequest.targetCharCount` で制御
- `ArticleWriter.tsx` で `characterCountAnalysis.average` を上限8,000でキャップして渡す
- プロンプトで「8,000文字を超えないこと」と明示指示
- **執筆モデルは Claude Opus 4.8**（`messages.stream` でストリーミング受信）。`CLAUDE_WRITING_MAX_TOKENS = 24000` でトークン上限を制限
- **1段落（`<p>`タグ）あたり最大140字**を厳守。超える場合は分割する
- **注意**: `CLAUDE_WRITING_MAX_TOKENS` や `length_control`、段落文字数上限のプロンプト文言を勝手に緩和しないこと

## H2ブロック単位修正機能

### 構成案H2修正（構成生成後・執筆前）
- `services/outlineGeneratorV2.ts` の `reviseOutlineSection()` — 対象H2セクションの構成をClaude Sonnet 4.6で修正
- `components/OutlineDisplayV2.tsx` — 各H2ブロック下にtextarea＋「AI修正」ボタン
- `App.tsx` — `onOutlineUpdate` コールバックで構成案stateを更新

### 本文H2修正（執筆後）
- `services/articleRevisionService.ts` の `reviseArticleH2Section()` — 記事HTMLからH2セクションを正規表現で抽出→修正→再結合
- `components/ArticleWriter.tsx` — 記事プレビュー下に折りたたみ式「H2セクション単位で修正」パネル
- 修正後は `fixWordPressListBlocks()` / `fixWordPressTableBlocks()` で自動整形

## 事実確認の仕組み（絶対厳守）

執筆AI（Claude）は検索ツールを持たない。記憶だけで書かせると、過年度の制度名（例: 2026年に「住宅省エネ2025キャンペーン」）・実在しない制度名・補助対象の誤り・申請時期の誤り・創作した出典名が混入する（実際に発生）。以下の仕組みで防ぐ。**削除・無効化・緩和してはならない**。

- **ファクトシート**（`services/factSheetService.ts` の `buildFactSheet()`）: `generateArticleV3()` が執筆前に実行（`WritingRequest.useFactSheet`、既定 true）。論点抽出（最大5件）→ 論点ごとに Gemini＋`googleSearch` で調査 → `groundingChunks` の実URLで出典を特定（`groundingSupports` で事実と対応づけ）。検索せずに答えた事実は、申告出典が一次情報ドメインで、検索APIで同ドメイン・同題名のページを確認できた場合だけ採用。確認できない論点は「一般論にとどめる」指示で執筆へ渡す。生成呼び出しはすべてタイムアウト付き。失敗しても執筆は止めない（安全側ルールで書く）
- **出典URL解決**: `POST /api/resolve-redirects`（`server/api/resolve-redirects.js`）が grounding-api-redirect URL の `Location` を読んで実URLを返す。**SSRF対策で `https://vertexaisearch.cloud.google.com/grounding-api-redirect/` 以外は受け付けない（この制限を外さないこと）**。`scraping-server.js` と Cloud Run 用の `scraping-server-full.js` の両方に登録する
- **執筆プロンプト**（`writingAgentV3.ts` の `buildFactHandlingRules()`）: 本日の日付を必ず渡す。制度名・年度・法令の内容・公的数値はファクトシート記載分のみ。出典はファクトシートの「出典表記」をそのまま使う。**「出典を最低N箇所」「各H2に定量値」のような出典・数値のノルマを復活させない**（材料なしでノルマを課すと出典名や数値の捏造を誘発する）
- **出典リンク付与**（`searchAndInsertCitationLinks()`）: ファクトシートのURL優先。無い場合は検索上位から「一次情報ドメイン（`utils/sourceDomains.ts` の `isTrustedSourceDomain`）」「出典ラベルの組織名とドメインが一致（`orgMatchesDomain`）」「題名の重なり0.5以上」を満たすものだけリンクし、満たさなければリンクしない。自治体・団体など対応表に無い組織名（例:「（横浜市）」）は検索クエリに含め、検索結果の題名か抜粋にその名前があることを条件にする（別の自治体の同名制度にリンクしないため）。ファクトシートとの照合は題名の対称類似度0.8以上＋組織一致で行い、包含関係だけ（「建設業法」と「建設業法施行令」）では一致としない。**検索1位を無条件にリンクする旧方式に戻さない**（「民法第611条（法務省）」がウィキブックスにリンクされた）。都道府県・市区町村は `ORG_DOMAIN_MAP` に登録しない（「東京都世田谷区」→ city.setagaya.lg.jp のようにラベルからドメインを決められない）
- **自社の最上級表現**: 「遮熱塗料シェアNo.1」等は `services/companyMasterData.ts` の `BRAND_CLAIMS` で管理し、`basis`（調査機関・対象・調査年の注記）が空の間はプロンプトに渡さない（景品表示法の優良誤認リスク）。プロンプトにNo.1表記を直書きしない
- **最終校閲**:
  - `ClaimVerificationAgent`（gpt-5）: 記事から主張を最大24件抽出（制度・法令・最上級・出典を優先、費用系は4件まで）→4件ずつWeb検索付きで判定（正確／おおむね正確／不正確／誤り／公的根拠なし／未検証、重要度A/B/C）。重要度A＝critical。ただし「公的根拠なし」（業者目安）は critical にしない。通信エラー等で検証できなかった主張は minor（自動修正で削除させない）。全バッチを並列実行し、制限時間は全体25分・1リクエスト10分（SDK再試行1回）。**gpt-5-mini に戻さない**（2025年版の制度名や「着工前申請が原則」を正確と誤判定した）。処理時間は1記事あたり約5〜6分（Phase 1 内で並列実行）
  - `DeterministicLintAgent`（`utils/articleFactLint.ts`）: 出典ラベル×リンク先ドメイン（自社資料の出典は対象外）、本日より古い年度の制度名、本文と表の金額の食い違い、根拠注記のないNo.1表記（シェア・業界・売上・満足度等に付くものだけ）をコードで検出。年度は会計年度（4月始まり）で比較する（1〜3月の前年度の制度を古いと誤判定しない）。金額の食い違いは「同じH2・行の金額セルが1つ・同じ工事の種類」の場合だけ major（自動修正の対象）とし、それ以外は minor、工事の種類が異なる（外壁と屋根など）場合は比較しない。機械チェックは誤検出がありうるため critical を出さない
  - `IntegrationAgent`: 上記2つの critical が1件でもある、または主張単位ファクト検証がエラー・タイムアウトの場合は `passed=false`・`blockingReasons` を設定し、`overallScore` を74点以下に抑える（自動フローの75点判定を通さない）。ファクト系・信頼性系の点数は成功したエージェントの平均で換算する（失敗＝未検証を0点扱いしない。全成功時は従来と同じ）。CitationsAgent 由来の出典挿入（`sourceInsertions`）も一次情報ドメインに限る。自動修正できる問題が無いまま不合格の場合、`ArticleWriter.tsx` は理由をアラート表示して止める（黙って止めない）
  - **エージェントのエラー時に仮スコア（ランダム点・固定点・「デモ」指摘）を返してはならない**。`BaseAgent.callGPT5()` / `parseResponse()` / 各エージェントの catch は例外を投げ、`execute()` が `status: "error"` にする。APIキー未設定時も `status: "error"`（未検証を合格に見せない）
- 3プロジェクト共通反映対象（apaman / zeenb / factory）。`/api/resolve-redirects` のバックエンドポートは各プロジェクト固有

## 処理フロー

```
キーワード入力
  → 競合調査（competitorResearchWithWebFetch → scraping-server）
  → 構成生成V2（outlineGeneratorV2 → outlineCheckerV2）
  → [任意] 構成案H2修正（reviseOutlineSection）
  → [自動] BOX画像取得（boxImageService → /api/box-images）
  → [任意] 参考資料の読み込み（H2で選んだ自社資料の本文を取得し、そのH2で使える情報を抜き出す）
  → ファクトシート（factSheetService: 補助金・法令・公的統計等の論点をGemini＋Google検索で確認し、出典URL付きの事実リストを作成）
  → 執筆（writingAgentV3: Claude Opus 4.8 ストリーミング、目標6000〜8000文字、BOX画像自動挿入。制度名・年度・法令・公的数値はファクトシートの範囲だけで書く）
  → 出典リンク付与（ファクトシートのURL優先／無ければ信頼ドメイン＋組織名一致の検索結果のみ）
  → 執筆チェック（writingCheckerV3）
  → [任意] 本文H2修正（reviseArticleH2Section）
  → 最終校閲マルチエージェント
      Phase 1（並列）: 7専門エージェント＋主張単位ファクト検証＋機械チェック
      Phase 2（順次）: 出典エージェント3個 + 社内ライブラリ照合（Dify Workflow）
      Phase 3（統合）: IntegrationAgent（75点以上で合格。ただし事実確認の重大な誤り・検証未完了は点数に関係なく不合格）
  → 記事修正（人間確認後ボタン押下時のみ）
  → 画像生成エージェント（H2ごとに写真を生成。話が込み入ったH2だけ図解に置き換え、最大3枚）→ WordPress入稿
```

- **競合調査（`competitorResearchWithWebFetch.ts`）のエラー処理**: 冒頭で `isBackendReachable()`（`/api/health`）によりバックエンドの死活を確認し、未起動なら `RENDER_SERVER_DOWN: …` で即停止する。共通トピック抽出（Gemini flash）は `callGeminiWithRetry` で再試行し、失敗しても空配列で続行する（非致命）。ネットワーク系エラーは内部コード `RENDER_RESTART_REQUIRED: <原因>` に変換する（コードはキュー実行の復旧判定で使うため削除禁止。原因の詳細を必ず後ろに付ける）。画面表示は `App.tsx` の `toUserFacingAnalysisError()` が内部コードを利用者向け文言＋詳細に変換する。内部コードだけを画面に出してはならない。3プロジェクト共通反映対象
- **Gemini APIのクレジット残高切れ（HTTP 402 / `prepayment credits are depleted`）は原因と対処を画面に表示する**。判定は `utils/geminiErrors.ts`（本体）と `ai-article-imager-for-wordpress/utils/geminiErrors.ts`（画像エージェント）の `isGeminiCreditDepletedError()`。本体は `toUserFacingAnalysisError()` ほかのエラー表示で専用文言に置換。画像エージェントは `H2Section.errorKind = 'credit_depleted'` を立て、`ProcessingView.tsx` が順次生成を即停止（以降も必ず失敗するため）＋バナー表示し、「全画像を順次生成」再押下で402失敗分を pending に戻して再開する。キーワード選定モード（`mainMode === "keyword"`）にも `ErrorMessage` を描画する（記事作成モード側の表示はこのモードでは出ない）。コードでは復旧不可（AI Studioでチャージ or キー差し替え）。3プロジェクト共通反映対象（apaman / zeenb / factory）
- **執筆チェック（`checkArticleV3`）は参考ログのみで非致命**。`ArticleWriter.tsx` の V3 経路では try/catch で包み、Gemini 側の通信断・タイムアウトで失敗しても Claude が執筆済みの記事を破棄せず採用する。チェック失敗で記事生成全体を throw させてはならない（過去に「Failed to fetch」で執筆済み記事ごと消えた）。3プロジェクト共通反映対象

## Google Drive ADC認証

初回セットアップ（1回のみ）:
```bash
gcloud auth application-default login \
  --scopes=https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/drive.readonly
```

ADC認証が失敗する場合: `gcloud auth application-default login --force`

## BOX画像連携（zeenbのみ）

BOXに保存された画像を記事生成時にAIが自動選択・挿入する機能。JWT認証でBOX APIに接続。

**アーキテクチャ:**
- `server/api/box-images.js` — BOX JWT認証 + フォルダ内画像一覧取得 + 共有リンク作成（サーバー側）
- `services/boxImageService.ts` — `/api/box-images` エンドポイントを呼び出すフロントエンドサービス
- `services/contextBuilder.ts` — `ImageAsset[]` をAIプロンプト用テキストに整形
- `services/writingAgentV3.ts` — `WritingRequest.imageAssets` で画像コンテキストを受け取りプロンプトに注入

**画像使用ルール（AIプロンプト内で指示）:**
- 画像は記事内容に関連がある場合のみ使用（無理に使わない）
- 各H2セクションにつき最大1枚
- `<figure><img src="URL" alt="説明"><figcaption>説明</figcaption></figure>` 形式で出力
- BOX環境変数未設定時は空配列を返し、画像なしで記事生成を続行

**依存パッケージ:** `box-node-sdk`（サーバー側のみ）

## 社内ライブラリ・ファクトチェッカー（Dify Workflow連携）

記事内の表現や情報が社内定義に則しているかをチェックする機能。Phase 2の最後に「社内ライブラリ照合エージェント」として組み込まれる。

**アーキテクチャ:**
- `server/api/internal-fact-check.js` — Dify Workflow API（`https://api.dify.ai/v1/workflows/run`）へのプロキシ（APIキーはサーバー側で保持）
- `services/internalLibraryFactCheck.ts` — `/api/internal-fact-check` を呼ぶフロントエンド薄ラッパー
- `services/finalProofreadingAgents/InternalLibraryFactCheckAgent.ts` — Phase 2エージェント本体（BaseAgentのexecuteを上書き、OpenAI不要）

**Dify ワークフロー側の前提:**
- 入力: `article_text`（記事HTMLをそのまま送信）
- 出力: `outputs.fact_check_result`（人間可読のレポートテキスト）
- レスポンスモード: `blocking`
- Dify側処理時間目安: 35〜75秒（クライアント側タイムアウトは120秒で設定）

**スコア反映:**
- IntegrationAgentの `factChecking` バケットに最大5点ボーナス（上限45点でcap）
- 失敗時はステータス `error` で記録され、他エージェント同様に記事生成は続行
- APIキー未設定（`DIFY_FACTCHECK_API_KEY` なし）時はスキップして続行

**指摘の整形:**
- `fact_check_result` の「■」または「【〜】」始まりブロックを `Issue` として分割登録
- severity: `major` / type: `factual-error`
- ポジティブのみのレポート（「問題なし」「合致」など）はスコア95で `issues` 空

## 姉妹プロジェクト（3プロジェクト共通管理）

同一コードベースのクライアント別カスタマイズ版が3つ存在する。共通修正は必ず3プロジェクトすべてに適用すること。

| プロジェクト | フロント | バックエンド | 画像生成 |
|---|---|---|---|
| zeenb-seo-article-generator | 5180 | 3003 | 5181 |
| factory-seo-article-generator | 5178 | 3002 | 5179 |
| apaman-seo-article-generator | 5176 | 3001 | 5177 |

- バックエンドポートのハードコード箇所が多数あるため、ポート変更時はサービスファイル全体を `localhost:旧ポート` で検索して漏れなく置換すること

## WordPress ブロックエディタ互換

記事HTMLは WordPress Gutenberg 互換フォーマットで出力する。

- **リスト**: `fixWordPressListBlocks()` で `<!-- wp:list -->` + `wp-block-list` クラスに変換（factory・apaman のみ。zeenb はリストタグ自体を除去）
- **テーブル**: `fixWordPressTableBlocks()` で `<!-- wp:table -->` + `<figure class="wp-block-table">` ラッパーに変換（3プロジェクト共通）
- 両関数とも冪等性あり（既にブロック構造の場合も正しく処理）
- クリーンアップ処理（`cleanupArticleContent`）内で順に呼び出される

## description（メタディスクリプション）自動設定（WordPress自動入稿時）

- `POST /api/wordpress/create-post` が記事作成後、`server/api/wp-meta-description.js` の `applyMetaDescription()` で生成済みの `metaDescription` を SEO 設定欄に書き込む（画像エージェントの `ReportView.tsx` → `wordpressService.createPost()` が送信）
- サイトごとに保存先が異なるため `WP_META_DESCRIPTION_MODE` で切替（未設定時の既定はサイト別）:
  - zeenb = `aioseo`（AIOSEO の `aioseo/v1/posts-list/update-details-column` に `{postId, description}`。タイトル設定は送らない）
  - apaman = `yoast`（REST の `meta._yoast_wpseo_metadesc`。Yoast はこのキーを REST 非公開で登録するため、**WordPress側で `register_post_meta` による REST 公開が必要**。未公開だと WP は meta を黙って無視するので応答で反映を確認する）
  - factory = `emanon`（Emanon Pro テーマの独自フィールド `emanon_meta_description` を XML-RPC `wp.editPost` の custom_fields で更新）
- 設定に失敗しても記事作成は成功扱い。結果（applied / message）はレスポンスの `metaDescription` で返し、画像エージェントの投稿結果欄に表示する
- **フォーカスキーフレーズ**も同じモジュールの `applyFocusKeyphrase()` で設定する（値は本体から渡る `metaData.keyword`。画像エージェントが `focusKeyword` として送信）。結果はレスポンスの `focusKeyphrase`（`skipped` 付き）
  - zeenb = AIOSEO の `aioseo/v1/keyphrases` に `{postId, keyphrases:{focus:{keyphrase}, additional:[]}}`（description は保持される）
  - apaman = REST の `meta._yoast_wpseo_focuskw`（description と同様に `register_post_meta` による REST 公開が必要）
  - factory = Emanon Pro のメタキーワード欄（独自フィールド `emanon_meta_keywords`）を description と同じく XML-RPC `wp.editPost` で更新
- 3プロジェクト共通反映対象（apaman / zeenb / factory）。モジュールは3プロジェクトで同一内容を保つこと

## FAQPage 構造化データ（WordPress自動入稿時に付与）

- `POST /api/wordpress/create-post`（`scraping-server.js` / `scraping-server-full.js`）が送信直前に `server/api/faq-schema.js` の `appendFaqSchema()` を通し、FAQ/よくある質問H2配下のH3＋回答から FAQPage JSON-LD を `<!-- wp:html -->` ブロックで本文末尾に追加する
- 質問文の見出し番号（`5-1. `）と回答内の `<small>` 出典注釈は除去。既に `"@type":"FAQPage"` を含む本文には二重付与しない（冪等）
- `<script>` を残すには入稿ユーザーに `unfiltered_html` 権限が必要（zeenb は administrator で確認済み）
- 画面表示・HTMLコピー用はフロントの `utils/faqSchemaGenerator.ts`（別実装）。抽出ルールを変える場合は両方を揃えること
- SEOプラグインは AIOSEO。AIOSEO の FAQ ブロックや投稿別スキーマで FAQPage を追加しない（二重になる）
- 3プロジェクト共通反映対象（apaman / zeenb / factory）

## テーブル生成ルール

- Markdown記法（`|` や `---`）は禁止。必ず `<table>` HTMLで出力
- **セル結合（rowspan/colspan）は禁止**。同じ値が複数行に跨がる場合でも各行すべてに同じ値を繰り返し記載する（WordPress エディタにセル結合機能がないため）
- テーブルスタイルは `index.css` の `.article-content table` で定義
