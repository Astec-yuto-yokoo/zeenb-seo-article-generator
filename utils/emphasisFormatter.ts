/**
 * 本文の強調（太字・黄色マーカー）を2段階にそろえ、必ず「文の最後まで」装飾する。
 *
 * - 重要な文   : <strong>文。</strong>
 * - 最重要の文 : <strong><span class="marker">文。</span></strong>
 *   （.marker は zeenb の WordPress テーマに定義済みの黄色マーカー）
 *
 * 執筆AIが文の途中だけを囲んだ場合も、normalizeEmphasis() が一文全体に広げる。冪等。
 *
 * <p> の外に出力された強調だけの行は、段落（<p>）で囲む。
 *
 * 黄色マーカーは H2 ごとに最初の1文だけ残し、2文目以降は太字に下げる（H3 内も合算）。
 *
 * 対象外:
 * - <p> 以外（見出し・表のセルなど）
 * - 「※」始まり・出典の段落
 * - 「<strong>費用</strong>：〜」のような項目名だけの太字（文ではないため広げない）
 * - 文末の「（出典：〜）」（装飾は出典の手前まで）
 */

export const EMPHASIS_RULES = `【強調（太字・黄色マーカー）のルール】
- 強調は2段階で使い分ける
  - 重要な文: <p><strong>文の全体。</strong>続く文。</p>
  - 最重要の文: <p><strong><span class="marker">文の全体。</span></strong>続く文。</p>（太字＋黄色マーカー）
- 最重要は、そのH2で読者に1つだけ覚えてほしい結論・判断基準に使う。H2ごとに1文まで（H2内のH3もまとめて数える）。該当する文が無ければ付けない
- 重要は、結論・数値・条件・判断基準を含む文に使う。最重要と合わせて各見出しにつき1〜2文
- 必ず一文の最初から文末の「。」まで、主語と述語を含めて囲む。単語・数値・文の途中だけを囲むことは禁止
  ❌ <strong>床面のひび割れやふくれ、はがれ</strong>が見られるときは、防水工事会社が向いています。
  ❌ どこから漏れているのかわからないときは、<strong>修理ではなく、雨漏りの調査を先に頼みます</strong>。
  ✅ <strong>床面のひび割れやふくれ、はがれが見られるときは、防水工事会社が向いています。</strong>
  ✅ <strong><span class="marker">どこから漏れているのかわからないときは、修理ではなく、雨漏りの調査を先に頼みます。</span></strong>
- 強調した文も必ず <p>〜</p> の中に入れる。<strong> だけの行を <p> の外に置かない
- 見出しタグ（h2/h3/h4）と表の中では使わない`;

type Atom = { text: string; isTag: boolean; level: number };

const SENTENCE_END = /[。！？]/;
const OPEN_BRACKETS = "「『（(【";
const CLOSE_BRACKETS = "」』）)】";
const VOID_TAG = /^<(?:br|img|hr|wbr|input|!--)/i;
const MARKER_CLASS = /class\s*=\s*["'](?:[^"']*\s)?marker(?:\s[^"']*)?["']/i;
const BR_TAG = /^<br[\s/>]/i;

function isBlank(atom: Atom): boolean {
  return !atom.isTag && /^\s$/.test(atom.text);
}

/** 強調タグを取り除き、1文字ごとの強調レベル（0:なし 1:太字 2:太字＋マーカー）に置き換える */
function parseAtoms(inner: string): Atom[] {
  const atoms: Atom[] = [];
  const spanIsMarker: boolean[] = [];
  let strongDepth = 0;
  let markerDepth = 0;

  for (const token of inner.split(/(<!--[\s\S]*?-->|<[^>]+>)/)) {
    if (!token) continue;
    if (/^<(?:!--|\/?[a-z])/i.test(token)) {
      if (/^<(?:strong|b)[\s>]/i.test(token)) {
        strongDepth++;
        continue;
      }
      if (/^<\/(?:strong|b)\s*>/i.test(token)) {
        strongDepth = Math.max(0, strongDepth - 1);
        continue;
      }
      if (/^<span[\s>]/i.test(token)) {
        const isMarker = MARKER_CLASS.test(token);
        spanIsMarker.push(isMarker);
        if (isMarker) {
          markerDepth++;
          continue;
        }
      } else if (/^<\/span\s*>/i.test(token)) {
        if (spanIsMarker.pop()) {
          markerDepth--;
          continue;
        }
      }
      atoms.push({ text: token, isTag: true, level: 0 });
      continue;
    }
    const level = markerDepth > 0 ? 2 : strongDepth > 0 ? 1 : 0;
    for (const ch of Array.from(token)) {
      atoms.push({ text: ch, isTag: false, level });
    }
  }
  return atoms;
}

/** カッコ内の「。」では区切らずに文へ分ける。<br> でも区切る */
function splitSentences(atoms: Atom[]): Atom[][] {
  const chars = atoms.filter((a) => !a.isTag);
  const opens = chars.filter((a) => OPEN_BRACKETS.includes(a.text)).length;
  const closes = chars.filter((a) => CLOSE_BRACKETS.includes(a.text)).length;
  const useBrackets = opens === closes;

  const sentences: Atom[][] = [];
  let current: Atom[] = [];
  let depth = 0;
  let ended = false;

  for (const atom of atoms) {
    if (atom.isTag && BR_TAG.test(atom.text)) {
      sentences.push(current, [atom]);
      current = [];
      ended = false;
      continue;
    }
    // 文末記号の直後の閉じタグ・連続する文末記号は、同じ文に含める
    const staysInSentence = atom.isTag
      ? atom.text.startsWith("</")
      : SENTENCE_END.test(atom.text);
    if (ended && !staysInSentence) {
      sentences.push(current);
      current = [];
      ended = false;
    }
    current.push(atom);
    if (atom.isTag) continue;
    if (useBrackets && OPEN_BRACKETS.includes(atom.text)) depth++;
    if (useBrackets && CLOSE_BRACKETS.includes(atom.text)) depth = Math.max(0, depth - 1);
    if (depth === 0 && SENTENCE_END.test(atom.text)) ended = true;
  }
  sentences.push(current);
  return sentences.filter((s) => s.length > 0);
}

function isBalanced(atoms: Atom[]): boolean {
  const stack: string[] = [];
  for (const atom of atoms) {
    if (!atom.isTag || VOID_TAG.test(atom.text)) continue;
    const match = atom.text.match(/^<(\/?)([a-z0-9]+)/i);
    if (!match) continue;
    const name = match[2].toLowerCase();
    if (!match[1]) stack.push(name);
    else if (stack.pop() !== name) return false;
  }
  return stack.length === 0;
}

/** 装飾する範囲の終わり（この位置の手前まで）を返す */
function findEmphasisEnd(sentence: Atom[], start: number): number {
  // 「項目名：説明」の項目名だけが強調されている場合は、項目名までにとどめる
  const chars = sentence
    .map((atom, index) => ({ atom, index }))
    .filter((item) => item.index >= start && !item.atom.isTag);
  if (chars[0].atom.level > 0) {
    const plainPos = chars.findIndex((item) => item.atom.level === 0);
    if (plainPos > 0) {
      const isColon = (pos: number) => /[：:]/.test(chars[pos].atom.text);
      if (isColon(plainPos) || isColon(plainPos - 1)) return chars[plainPos].index;
    }
  }

  // 文末の「（出典：〜）」は装飾に含めない
  const plain = chars.map((item) => item.atom.text).join("");
  const citation = plain.match(/[（(]\s*(?:※\s*)?出典[\s\S]*$/);
  if (citation && citation.index) {
    // サロゲートペアを含む場合に備え、文字単位の位置へ直す
    return chars[Array.from(plain.slice(0, citation.index)).length].index;
  }

  let end = sentence.length;
  while (end > start && isBlank(sentence[end - 1])) end--;
  return end;
}

function toHtml(atoms: Atom[]): string {
  return atoms.map((a) => a.text).join("");
}

function formatSentence(sentence: Atom[]): string | null {
  const level = sentence.reduce((max, a) => (isBlank(a) ? max : Math.max(max, a.level)), 0);
  if (level === 0) return toHtml(sentence);

  let start = 0;
  while (isBlank(sentence[start])) start++;
  const end = findEmphasisEnd(sentence, start);
  const target = sentence.slice(start, end);
  if (!isBalanced(target)) return null;

  const body = toHtml(target);
  const wrapped =
    level === 2
      ? '<strong><span class="marker">' + body + "</span></strong>"
      : "<strong>" + body + "</strong>";
  return toHtml(sentence.slice(0, start)) + wrapped + toHtml(sentence.slice(end));
}

/** 執筆AIが <p> で囲まずに出力した「<strong>〜</strong>」の行を段落にする */
function wrapBareEmphasisLines(html: string): string {
  return html.replace(
    /<!--[\s\S]*?-->|<(p|h[1-6]|table|figure|ul|ol|blockquote|script|style|a)(?=[\s>])[\s\S]*?<\/\1\s*>|^[ \t]*(<(?:strong|b)>.*)$/gim,
    function (whole: string, _block: string | undefined, line: string | undefined) {
      if (!line) return whole;
      if (/<\/?(?:p|h[1-6]|table|t[rdh]|figure|ul|ol|li|div|blockquote)[\s>]/i.test(line)) return whole;
      const atoms = line
        .split(/(<!--[\s\S]*?-->|<[^>]+>)/)
        .filter(Boolean)
        .map((text) => ({ text, isTag: /^<(?:!--|\/?[a-z])/i.test(text), level: 0 }));
      return isBalanced(atoms) ? "<p>" + line.trim() + "</p>" : whole;
    }
  );
}

/** 黄色マーカーを H2 ごとに最初の1文だけ残す。2文目以降は span だけを外し、太字は残す */
function limitMarkersPerH2(html: string): string {
  const spanIsRemoved: boolean[] = [];
  let hasMarker = false;

  return html.replace(/<!--[\s\S]*?-->|<h2(?=[\s>])|<span(?:\s[^>]*)?>|<\/span\s*>/gi, (tag) => {
    if (tag.startsWith("<!--")) return tag;
    if (/^<h2/i.test(tag)) {
      hasMarker = false;
      return tag;
    }
    if (tag.startsWith("</")) return spanIsRemoved.pop() ? "" : tag;

    const isMarker = MARKER_CLASS.test(tag);
    const remove = isMarker && hasMarker;
    if (isMarker) hasMarker = true;
    spanIsRemoved.push(remove);
    return remove ? "" : tag;
  });
}

export function normalizeEmphasis(html: string): string {
  if (!html) return html;

  const normalized = wrapBareEmphasisLines(html).replace(
    /(<p(?:\s[^>]*)?>)([\s\S]*?)(<\/p>)/gi,
    function (whole: string, open: string, inner: string, close: string) {
      if (!/<(?:strong|b)[\s>]|\bmarker\b/i.test(inner)) return whole;
      if (/\bsource-citation\b/i.test(open)) return whole;
      const plain = inner.replace(/<[^>]+>/g, "").trim();
      if (/^(?:※|[（(]\s*出典|出典\s*[：:])/.test(plain)) return whole;

      const parts: string[] = [];
      for (const sentence of splitSentences(parseAtoms(inner))) {
        const formatted = formatSentence(sentence);
        // リンク等のタグが文をまたぐ場合は、HTMLを壊さないよう段落ごと元のまま返す
        if (formatted === null) return whole;
        parts.push(formatted);
      }
      return open + parts.join("") + close;
    }
  );

  return limitMarkersPerH2(normalized);
}
