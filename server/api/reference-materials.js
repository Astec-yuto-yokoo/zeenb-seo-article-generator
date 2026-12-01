/**
 * 参考資料（独自情報ソース）API
 * PDF/TXT/CSVファイルのアップロード・管理・テキスト抽出
 */

const multer = require("multer");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const fetch = require("node-fetch");

// ディレクトリ設定
const BASE_DIR = path.join(__dirname, "..", "..", "data", "reference-materials");
const FILES_DIR = path.join(BASE_DIR, "files");
const EXTRACTED_DIR = path.join(BASE_DIR, "extracted");
const METADATA_PATH = path.join(BASE_DIR, "metadata.json");

// 許可するファイル拡張子
const ALLOWED_EXTENSIONS = [".pdf", ".txt", ".csv"];
const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20MB

// ディレクトリの初期化
function ensureDirectories() {
  [BASE_DIR, FILES_DIR, EXTRACTED_DIR].forEach(function (dir) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  });
}

// メタデータ読み込み
function readMetadata() {
  ensureDirectories();
  if (!fs.existsSync(METADATA_PATH)) {
    return { version: 1, materials: [] };
  }
  try {
    const content = fs.readFileSync(METADATA_PATH, "utf-8");
    return JSON.parse(content);
  } catch (err) {
    console.error("❌ metadata.json の読み込みに失敗:", err.message);
    return { version: 1, materials: [] };
  }
}

// メタデータ書き込み
function writeMetadata(metadata) {
  ensureDirectories();
  fs.writeFileSync(METADATA_PATH, JSON.stringify(metadata, null, 2), "utf-8");
}

// UUID生成
function generateId() {
  return crypto.randomUUID();
}

// ===== PDF のテキスト化 =====
// パンフレット類は文字がアウトライン化（図形化）されていることが多く、テキストレイヤーからは
// ほとんど文字が取れない。その場合は PDF をそのまま Gemini に渡して読み取らせる。
// 以前は pdftoppm（poppler）で画像化してから OCR していたが、poppler 未導入のPCでは必ず失敗し、
// 「0文字のまま ready 表示」になっていた。外部コマンドには依存しないこと。

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com";
const PDF_READ_MODEL = "gemini-flash-latest";
// テキストレイヤーが1ページあたりこの文字数以上あれば、そのまま採用する。
// 仕様表だけ文字が生きていて本文はアウトライン化、というPDFがあるため低くしすぎないこと。
const PDF_TEXT_SUFFICIENT_CHARS_PER_PAGE = 600;
// 実質文字数がこれ未満の資料は「読み取り不足」として警告する
const LOW_TEXT_THRESHOLD = 200;
const GEMINI_UPLOAD_TIMEOUT_MS = 180000;
const GEMINI_READ_TIMEOUT_MS = 300000;
const GEMINI_READ_MAX_OUTPUT_TOKENS = 65536;

/** ページ区切りと空白を除いた実質文字数 */
function countMeaningfulChars(text) {
  if (!text) return 0;
  return text
    .replace(/--\s*\d+\s*of\s*\d+\s*--/g, "")
    .replace(/--\s*p\.\s*\d+\s*--/g, "")
    .replace(/\s+/g, "").length;
}

/** タイムアウト付き fetch（生成系呼び出しは必ずタイムアウトを付ける） */
async function fetchWithTimeout(url, options, timeoutMs, label) {
  var controller = new AbortController();
  var timer = setTimeout(function () {
    controller.abort();
  }, timeoutMs);
  try {
    var merged = Object.assign({}, options, { signal: controller.signal });
    return await fetch(url, merged);
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw new Error(label + " がタイムアウトしました（" + Math.round(timeoutMs / 1000) + "秒）");
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** Gemini Files API へ PDF をアップロードし、参照用の file 情報を返す */
async function uploadPdfToGemini(buffer, apiKey) {
  var startRes = await fetchWithTimeout(
    GEMINI_API_BASE + "/upload/v1beta/files",
    {
      method: "POST",
      headers: {
        "x-goog-api-key": apiKey,
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(buffer.length),
        "X-Goog-Upload-Header-Content-Type": "application/pdf",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ file: { display_name: "reference-material.pdf" } }),
    },
    GEMINI_UPLOAD_TIMEOUT_MS,
    "PDFアップロード開始"
  );
  if (!startRes.ok) {
    var startErr = await startRes.text();
    throw new Error("PDFアップロード開始に失敗（HTTP " + startRes.status + "）: " + startErr.substring(0, 300));
  }
  var uploadUrl = startRes.headers.get("x-goog-upload-url");
  if (!uploadUrl) {
    throw new Error("PDFアップロード先URLを取得できませんでした");
  }

  var uploadRes = await fetchWithTimeout(
    uploadUrl,
    {
      method: "POST",
      headers: {
        "Content-Length": String(buffer.length),
        "X-Goog-Upload-Offset": "0",
        "X-Goog-Upload-Command": "upload, finalize",
      },
      body: buffer,
    },
    GEMINI_UPLOAD_TIMEOUT_MS,
    "PDFアップロード"
  );
  if (!uploadRes.ok) {
    var uploadErr = await uploadRes.text();
    throw new Error("PDFアップロードに失敗（HTTP " + uploadRes.status + "）: " + uploadErr.substring(0, 300));
  }
  var uploaded = await uploadRes.json();
  var file = uploaded && uploaded.file ? uploaded.file : null;
  if (!file || !file.uri) {
    throw new Error("PDFアップロードの応答にファイル情報がありません");
  }

  // 取り込み処理が終わるまで待つ（PDFは通常すぐ ACTIVE になる）
  var waited = 0;
  while (file.state === "PROCESSING" && waited < 60000) {
    await new Promise(function (resolve) {
      setTimeout(resolve, 2000);
    });
    waited += 2000;
    var statusRes = await fetchWithTimeout(
      GEMINI_API_BASE + "/v1beta/" + file.name,
      { method: "GET", headers: { "x-goog-api-key": apiKey } },
      30000,
      "PDF取り込み状況の確認"
    );
    if (statusRes.ok) {
      file = await statusRes.json();
    }
  }
  if (file.state && file.state !== "ACTIVE") {
    throw new Error("PDFの取り込みが完了しませんでした（state: " + file.state + "）");
  }
  return file;
}

/** アップロードしたファイルを Gemini 側から削除（失敗しても続行。放置しても48時間で自動削除される） */
async function deleteGeminiFile(fileName, apiKey) {
  if (!fileName) return;
  try {
    await fetchWithTimeout(
      GEMINI_API_BASE + "/v1beta/" + fileName,
      { method: "DELETE", headers: { "x-goog-api-key": apiKey } },
      30000,
      "アップロード済みPDFの削除"
    );
  } catch (err) {
    console.warn("  ⚠️ アップロード済みPDFの削除に失敗（自動削除を待ちます）:", err.message);
  }
}

/**
 * PDF をそのまま Gemini に渡して全文をテキスト化する（アウトライン化・画像PDF用）
 */
async function readPdfWithGemini(buffer) {
  var apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY が設定されていません（PDFの読み取りに必要）");
  }

  var file = await uploadPdfToGemini(buffer, apiKey);
  try {
    var body = {
      contents: [
        {
          parts: [
            {
              text:
                "このPDFに掲載されている情報を、記事執筆の参考資料として使えるように漏れなくテキスト化してください。\n" +
                "【ルール】\n" +
                "- ページ順に書き、各ページの先頭に「-- p.ページ番号 --」の行を入れる\n" +
                "- 見出し・本文・キャプション・注釈・脚注・表の内容をすべて含める\n" +
                "- 表は1行ずつ、項目名と値の対応が分かる形で書く\n" +
                "- グラフは、タイトル・軸の項目名・凡例・試験条件と、グラフ上に数字として印字されている値だけを書く。線や棒の位置・傾きから値・時期・傾向を目測で読み取って書かない（他社品との比較の推移も書かない）\n" +
                "- 図解・写真は、印字されているラベルとキャプションだけを書く。見た目の描写や解釈を足さない\n" +
                "- 小さな注記（※）も一字ずつ正確に書く。確信が持てない語は推測で埋めず［判読不能］と書く\n" +
                "- 数値・単位・製品名・型番は記載どおりに書く。要約・言い換え・補足をしない\n" +
                "- PDFに書かれていない情報を足さない。読み取れない箇所は［判読不能］と書く\n" +
                "- 前置きや後書きは不要。テキストが全くないページは「（テキストなし）」と書く",
            },
            {
              file_data: {
                mime_type: "application/pdf",
                file_uri: file.uri,
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: GEMINI_READ_MAX_OUTPUT_TOKENS,
        // パンフレットは見開き1ページに小さな文字が詰まっているため、高解像度で読ませる
        mediaResolution: "MEDIA_RESOLUTION_HIGH",
      },
    };

    var response = await fetchWithTimeout(
      GEMINI_API_BASE + "/v1beta/models/" + PDF_READ_MODEL + ":generateContent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
      },
      GEMINI_READ_TIMEOUT_MS,
      "PDFの読み取り"
    );
    if (!response.ok) {
      var errText = await response.text();
      throw new Error("PDFの読み取りに失敗（HTTP " + response.status + "）: " + errText.substring(0, 300));
    }

    var result = await response.json();
    var candidate = result && result.candidates && result.candidates[0] ? result.candidates[0] : null;
    if (!candidate || !candidate.content || !candidate.content.parts) {
      var reason = candidate && candidate.finishReason ? candidate.finishReason : "不明";
      throw new Error("PDFの読み取り結果が空でした（finishReason: " + reason + "）");
    }
    var text = candidate.content.parts
      .map(function (p) {
        return p.thought ? "" : p.text || "";
      })
      .join("");
    var truncated = candidate.finishReason === "MAX_TOKENS";
    if (truncated) {
      console.warn("  ⚠️ 出力上限に達したため、PDFの後半は読み取れていない可能性があります");
    }
    return { text: text, truncated: truncated };
  } finally {
    await deleteGeminiFile(file.name, apiKey);
  }
}

/**
 * テキスト抽出（PDF: テキストレイヤー → 不足時は Gemini でPDFを直接読み取り、TXT/CSV: そのまま）
 * 戻り値: { text, method, meaningfulChars, pages, error }
 *   method = "text-layer" | "gemini-pdf" | "plain"
 *   error  = Gemini 読み取りに失敗した場合の理由（テキストレイヤーの結果で代替したとき）
 */
async function extractText(buffer, ext) {
  if (ext !== ".pdf") {
    var plain = buffer.toString("utf-8");
    return {
      text: plain,
      method: "plain",
      meaningfulChars: countMeaningfulChars(plain),
      pages: 0,
      error: "",
    };
  }

  var textContent = "";
  var totalPages = 1;
  var layerError = "";
  try {
    console.log("📖 PDF テキスト抽出（テキストレイヤー）...");
    const { PDFParse } = require("pdf-parse");
    const parser = new PDFParse({ data: buffer });
    await parser.load();
    const info = await parser.getInfo();
    totalPages = info && info.total ? info.total : 1;
    const result = await parser.getText();
    textContent = result.text || "";
  } catch (err) {
    layerError = err.message;
    console.error("❌ テキストレイヤーの抽出エラー:", err.message);
  }

  var layerChars = countMeaningfulChars(textContent);
  var charsPerPage = totalPages > 0 ? layerChars / totalPages : layerChars;
  console.log("  - 総ページ数:", totalPages);
  console.log("  - テキストレイヤー文字数:", layerChars, "（1ページあたり", Math.round(charsPerPage), "文字）");

  if (charsPerPage >= PDF_TEXT_SUFFICIENT_CHARS_PER_PAGE) {
    console.log("✅ テキストレイヤーから十分なテキストを取得");
    return { text: textContent, method: "text-layer", meaningfulChars: layerChars, pages: totalPages, error: "" };
  }

  console.log("⚠️ テキストレイヤーが少ないPDF → Gemini でPDFを直接読み取ります...");
  try {
    var read = await readPdfWithGemini(buffer);
    var readChars = countMeaningfulChars(read.text);
    if (readChars > layerChars) {
      console.log("✅ Gemini 読み取り完了:", readChars, "文字（テキストレイヤーは", layerChars, "文字）");
      return {
        text: read.text,
        method: "gemini-pdf",
        meaningfulChars: readChars,
        pages: totalPages,
        error: read.truncated ? "出力上限に達したため、PDFの後半は読み取れていない可能性があります" : "",
      };
    }
    console.log("⚠️ Gemini の読み取り結果がテキストレイヤーより少ないため、テキストレイヤーを使用します");
    return { text: textContent, method: "text-layer", meaningfulChars: layerChars, pages: totalPages, error: "" };
  } catch (readErr) {
    console.error("❌ Gemini でのPDF読み取りエラー:", readErr.message);
    if (layerError && layerChars === 0) {
      throw new Error("PDFからのテキスト抽出に失敗しました: " + readErr.message);
    }
    return {
      text: textContent,
      method: "text-layer",
      meaningfulChars: layerChars,
      pages: totalPages,
      error: readErr.message,
    };
  }
}

/** 抽出結果をメタデータの項目へ反映する */
function applyExtractionToMaterial(material, extraction) {
  material.extractedTextLength = extraction.text.length;
  material.meaningfulTextLength = extraction.meaningfulChars;
  material.extractionMethod = extraction.method;
  material.lowText = extraction.meaningfulChars < LOW_TEXT_THRESHOLD;
  material.extractionError = extraction.error || "";
  return material;
}

/** 読み取り不足のときに画面へ返す警告文（十分に読めていれば空文字） */
function buildExtractionWarning(material) {
  if (material.lowText) {
    return (
      "この資料は本文をほとんど読み取れていません（" +
      material.meaningfulTextLength +
      "文字）。このままでは記事に内容が反映されません。" +
      (material.extractionError ? "原因: " + material.extractionError : "")
    );
  }
  if (material.extractionError) {
    return "一部を読み取れていない可能性があります。原因: " + material.extractionError;
  }
  return "";
}

// Multer設定（メモリストレージ）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: function (req, file, cb) {
    var ext = path.extname(file.originalname).toLowerCase();
    if (ALLOWED_EXTENSIONS.indexOf(ext) !== -1) {
      cb(null, true);
    } else {
      cb(
        new Error(
          "サポートされていないファイル形式です。対応形式: PDF, TXT, CSV"
        )
      );
    }
  },
});

// multerインスタンスの取得
function getMulterUpload() {
  return upload;
}

/**
 * POST /api/reference-materials/upload
 * ファイルアップロード + テキスト抽出
 */
async function handleUpload(req, res) {
  try {
    console.log("📤 参考資料アップロード開始");

    if (!req.file) {
      return res.status(400).json({ error: "ファイルが選択されていません" });
    }

    var file = req.file;
    // multerはファイル名をlatin1でデコードするため、日本語が文字化けする
    // Buffer経由でutf-8に復元する
    var originalName = Buffer.from(file.originalname, "latin1").toString("utf-8");
    var ext = path.extname(originalName).toLowerCase();
    var id = generateId();

    console.log("  - ファイル名:", originalName);
    console.log("  - サイズ:", file.size, "bytes");
    console.log("  - 形式:", ext);
    console.log("  - ID:", id);

    // テキスト抽出
    console.log("📖 テキスト抽出中...");
    var extraction = await extractText(file.buffer, ext);
    var extractedText = extraction.text;
    console.log("  - 抽出文字数:", extractedText.length, "（方式:", extraction.method + "）");

    // ファイル保存
    ensureDirectories();
    var filePath = path.join(FILES_DIR, id + ext);
    fs.writeFileSync(filePath, file.buffer);

    // 抽出テキスト保存
    var extractedPath = path.join(EXTRACTED_DIR, id + ".txt");
    fs.writeFileSync(extractedPath, extractedText, "utf-8");

    // メタデータ更新
    var title = req.body && req.body.title ? req.body.title : originalName;
    var description =
      req.body && req.body.description ? req.body.description : "";
    var tags = [];
    if (req.body && req.body.tags) {
      try {
        tags = JSON.parse(req.body.tags);
      } catch (e) {
        tags = [];
      }
    }

    var material = {
      id: id,
      originalFileName: originalName,
      fileType: ext.replace(".", ""),
      fileSize: file.size,
      title: title,
      description: description,
      tags: tags,
      uploadedAt: new Date().toISOString(),
      extractedTextLength: extractedText.length,
      status: "ready",
    };
    applyExtractionToMaterial(material, extraction);
    var warning = buildExtractionWarning(material);
    if (warning) {
      console.warn("⚠️ " + warning);
    }

    var metadata = readMetadata();
    metadata.materials.push(material);
    writeMetadata(metadata);

    console.log("✅ 参考資料アップロード完了:", id);
    res.json({ success: true, material: material, warning: warning });
  } catch (err) {
    console.error("❌ 参考資料アップロードエラー:", err.message);
    res.status(500).json({ error: err.message });
  }
}

/**
 * 保存済みファイルからテキストを抽出し直す（アップロード時に読み取れなかった資料の救済用）
 * 読み取りに失敗して現在より文字数が減る場合だけ、上書きせず現在の内容を残す。
 */
async function reextractMaterial(id) {
  var metadata = readMetadata();
  var material = metadata.materials.find(function (m) {
    return m.id === id;
  });
  if (!material) {
    var notFound = new Error("参考資料が見つかりません");
    notFound.statusCode = 404;
    throw notFound;
  }
  var ext = "." + material.fileType;
  var filePath = path.join(FILES_DIR, id + ext);
  if (!fs.existsSync(filePath)) {
    var noFile = new Error("元ファイルが残っていないため再抽出できません。アップロードし直してください");
    noFile.statusCode = 404;
    throw noFile;
  }

  console.log("🔁 参考資料の再抽出:", material.originalFileName);
  var extraction = await extractText(fs.readFileSync(filePath), ext);

  var extractedPath = path.join(EXTRACTED_DIR, id + ".txt");
  var currentChars = fs.existsSync(extractedPath)
    ? countMeaningfulChars(fs.readFileSync(extractedPath, "utf-8"))
    : 0;
  // 読み取りエラー（Gemini 失敗でテキストレイヤーに戻った・出力が途中で切れた）で文字数が減る場合は、今の内容を壊さない
  var keepCurrent = !!extraction.error && extraction.meaningfulChars < currentChars;
  var updated = !keepCurrent;
  if (updated) {
    fs.writeFileSync(extractedPath, extraction.text, "utf-8");
  }

  // 抽出中に他の資料が追加・削除されている場合があるため、メタデータは読み直してから更新する
  var latest = readMetadata();
  var target = latest.materials.find(function (m) {
    return m.id === id;
  });
  if (!target) {
    var removed = new Error("再抽出中に資料が削除されました");
    removed.statusCode = 404;
    throw removed;
  }
  if (updated) {
    applyExtractionToMaterial(target, extraction);
  } else {
    target.meaningfulTextLength = currentChars;
    target.lowText = currentChars < LOW_TEXT_THRESHOLD;
  }
  writeMetadata(latest);

  console.log(
    "✅ 再抽出完了:", id, "/", currentChars, "→", extraction.meaningfulChars, "文字",
    updated ? "（更新）" : "（読み取り失敗のため据え置き）"
  );
  return {
    material: target,
    updated: updated,
    previousChars: currentChars,
    warning: updated
      ? buildExtractionWarning(target)
      : "読み直しに失敗したため、現在の内容のままにしました。原因: " + extraction.error,
  };
}

/**
 * POST /api/reference-materials/:id/reextract
 * 保存済みファイルからテキストを抽出し直す
 */
async function handleReextract(req, res) {
  try {
    var result = await reextractMaterial(req.params.id);
    res.json({
      success: true,
      material: result.material,
      updated: result.updated,
      previousChars: result.previousChars,
      warning: result.warning,
    });
  } catch (err) {
    console.error("❌ 参考資料の再抽出エラー:", err.message);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
}

/**
 * GET /api/reference-materials
 * 一覧取得
 */
function handleList(req, res) {
  try {
    var metadata = readMetadata();
    var materials = metadata.materials;

    // タグフィルタリング
    if (req.query && req.query.tags) {
      var filterTags = req.query.tags.split(",").map(function (t) {
        return t.trim().toLowerCase();
      });
      materials = materials.filter(function (m) {
        return m.tags.some(function (tag) {
          return filterTags.indexOf(tag.toLowerCase()) !== -1;
        });
      });
    }

    // metadata.json は git 管理だが、files/ と extracted/ は管理外（.gitignore）。
    // 別のPCで登録された資料は一覧に出るのに本文が無いので、選んでも記事に反映されない。画面で警告できるよう印を付ける
    materials = materials.map(function (m) {
      var copy = Object.assign({}, m);
      copy.contentMissing = !fs.existsSync(path.join(EXTRACTED_DIR, m.id + ".txt"));
      return copy;
    });

    console.log("📋 参考資料一覧取得:", materials.length, "件");
    res.json({ success: true, materials: materials });
  } catch (err) {
    console.error("❌ 参考資料一覧取得エラー:", err.message);
    res.status(500).json({ error: err.message });
  }
}

/**
 * GET /api/reference-materials/:id
 * 抽出テキスト取得
 */
function handleGetExtracted(req, res) {
  try {
    var id = req.params.id;
    var extractedPath = path.join(EXTRACTED_DIR, id + ".txt");

    if (!fs.existsSync(extractedPath)) {
      return res.status(404).json({ error: "参考資料が見つかりません" });
    }

    var text = fs.readFileSync(extractedPath, "utf-8");
    var metadata = readMetadata();
    var material = metadata.materials.find(function (m) {
      return m.id === id;
    });

    console.log("📖 参考資料テキスト取得:", id);
    res.json({
      success: true,
      id: id,
      title: material ? material.title : "",
      originalFileName: material ? material.originalFileName : "",
      extractedText: text,
    });
  } catch (err) {
    console.error("❌ 参考資料テキスト取得エラー:", err.message);
    res.status(500).json({ error: err.message });
  }
}

/**
 * DELETE /api/reference-materials/:id
 * 削除
 */
function handleDelete(req, res) {
  try {
    var id = req.params.id;
    var metadata = readMetadata();
    var materialIndex = metadata.materials.findIndex(function (m) {
      return m.id === id;
    });

    if (materialIndex === -1) {
      return res.status(404).json({ error: "参考資料が見つかりません" });
    }

    var material = metadata.materials[materialIndex];
    var ext = "." + material.fileType;

    // ファイル削除
    var filePath = path.join(FILES_DIR, id + ext);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }

    var extractedPath = path.join(EXTRACTED_DIR, id + ".txt");
    if (fs.existsSync(extractedPath)) {
      fs.unlinkSync(extractedPath);
    }

    // メタデータから削除
    metadata.materials.splice(materialIndex, 1);
    writeMetadata(metadata);

    console.log("🗑️ 参考資料削除完了:", id);
    res.json({ success: true, id: id });
  } catch (err) {
    console.error("❌ 参考資料削除エラー:", err.message);
    res.status(500).json({ error: err.message });
  }
}

module.exports = {
  getMulterUpload,
  handleUpload,
  handleReextract,
  reextractMaterial,
  extractText,
  countMeaningfulChars,
  handleList,
  handleGetExtracted,
  handleDelete,
};
