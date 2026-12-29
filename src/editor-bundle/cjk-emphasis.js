const CJK_CHAR_RE =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u{20000}-\u{2FA1F}]/u;
const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;

export function isCjkChar(ch) {
  return Boolean(ch && CJK_CHAR_RE.test(ch));
}

export function isPunctChar(ch) {
  return Boolean(ch && UNICODE_PUNCT_RE.test(ch));
}

function isWhiteChar(ch) {
  return !ch || /\s/.test(ch);
}

function countLeadingChar(str, index, code) {
  let len = 0;
  while (str.charCodeAt(index + len) === code) len += 1;
  return len;
}

export function firstCharAfter(str, index) {
  if (index >= str.length) return '';
  const cp = str.codePointAt(index);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

export function lastCharBefore(str, index) {
  if (index <= 0) return '';
  const unit = str.charCodeAt(index - 1);
  if (unit >= 0xdc00 && unit <= 0xdfff && index >= 2) {
    const lead = str.charCodeAt(index - 2);
    if (lead >= 0xd800 && lead <= 0xdbff) {
      return str.slice(index - 2, index);
    }
  }
  return str.charAt(index - 1);
}

/**
 * markdown-it 插件：补全 CJK 标点紧邻汉字时的 `*` / `~` 强调边界（不改变 `_` 下划线规则）。
 */
export function cjkFriendlyEmphasisPlugin(md) {
  const StateInline = md.inline?.State;
  if (!StateInline || StateInline.prototype.__sunsetCjkPatched) return;

  const origScanDelims = StateInline.prototype.scanDelims;
  StateInline.prototype.__sunsetCjkPatched = true;
  StateInline.prototype.scanDelims = function scanDelimsCjk(start, canSplitWord) {
    const res = origScanDelims.call(this, start, canSplitWord);
    const marker = this.src.charCodeAt(start);
    if (marker !== 0x2a && marker !== 0x7e) {
      return res;
    }

    const end = start + res.length;
    const prevChar = lastCharBefore(this.src, start) || ' ';
    const nextChar = end < this.posMax ? firstCharAfter(this.src, end) || ' ' : ' ';

    if (!res.can_open && !isWhiteChar(nextChar) && isPunctChar(nextChar) && isCjkChar(prevChar)) {
      res.can_open = true;
    }
    if (!res.can_close && !isWhiteChar(prevChar) && isPunctChar(prevChar) && isCjkChar(nextChar)) {
      res.can_close = true;
    }

    return res;
  };
}

function canMatchDelimRuns(closer, opener) {
  if ((opener.canOpen && opener.canClose) || (closer.canOpen && closer.canClose)) {
    if (
      (opener.len + closer.len) % 3 === 0 &&
      (opener.len % 3 !== 0 || closer.len % 3 !== 0)
    ) {
      return false;
    }
  }
  return true;
}

const CJK_BOUNDARY_HINT_RE =
  /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u{20000}-\u{2FA1F}][*~]+[\p{P}\p{S}]|[\p{P}\p{S}][*~]+[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF\u{20000}-\u{2FA1F}]/u;

function matchMarkedCjkRun(src, maskedSrc, prevChar, markerCode, exactSameLen) {
  if (!src || src.charCodeAt(0) !== markerCode) return null;

  const maskedStart = maskedSrc.length - src.length;
  if (maskedStart < 0) return null;

  const openLen = countLeadingChar(src, 0, markerCode);
  if (exactSameLen && openLen > 2) return null;

  const realPrevChar =
    maskedStart > 0 ? lastCharBefore(maskedSrc, maskedStart) : prevChar || '';
  const nextChar = firstCharAfter(src, openLen);
  if (isWhiteChar(nextChar)) return null;

  const prevCjk = isCjkChar(realPrevChar);
  const nextPunct = isPunctChar(nextChar);
  const prevPunct = isPunctChar(realPrevChar);
  const prevWhite = isWhiteChar(realPrevChar);
  const openCanOpen = !nextPunct || prevWhite || prevPunct || prevCjk;
  if (!openCanOpen) return null;

  let tailMasked = maskedSrc.slice(maskedStart);
  const blankLineIdx = tailMasked.search(/\r?\n\s*\r?\n/);
  if (blankLineIdx >= 0) {
    tailMasked = tailMasked.slice(0, blankLineIdx);
  }

  // O(1) 快速剪枝：若当前段落完全不涉及 CJK-标点 强调边界，直接交回 marked 原生实现
  const openCjk = prevCjk && nextPunct;
  if (!openCjk && !CJK_BOUNDARY_HINT_RE.test(src.slice(0, tailMasked.length))) {
    return null;
  }

  const openCanClose =
    !prevWhite && (!prevPunct || isWhiteChar(nextChar) || nextPunct || isCjkChar(nextChar));

  const openers = [
    {
      idx: 0,
      pos: 0,
      len: openLen,
      rem: openLen,
      canOpen: true,
      canClose: openCanClose,
      cjkOpen: openCjk,
    },
  ];

  let pos = openLen;
  let lastClosureOnZero = null;

  while (pos < tailMasked.length) {
    if (tailMasked.charCodeAt(pos) === 0x5c) {
      pos += 2;
      continue;
    }
    if (tailMasked.charCodeAt(pos) !== markerCode) {
      pos += 1;
      continue;
    }

    const runLen = countLeadingChar(tailMasked, pos, markerCode);
    const beforeRun = lastCharBefore(src, pos);
    const afterRun = firstCharAfter(src, pos + runLen);

    const beforePunct = isPunctChar(beforeRun);
    const beforeWhite = isWhiteChar(beforeRun);
    const afterCjk = isCjkChar(afterRun);
    const afterPunct = isPunctChar(afterRun);
    const afterWhite = isWhiteChar(afterRun);

    const runCanClose =
      !beforeWhite && (!beforePunct || afterWhite || afterPunct || afterCjk);
    const runCanOpen =
      !afterWhite && (!afterPunct || beforeWhite || beforePunct || isCjkChar(beforeRun));
    const cjkClose = beforePunct && afterCjk;
    const cjkOpen = isCjkChar(beforeRun) && afterPunct;

    let runRem = runLen;
    while (runCanClose && runRem > 0) {
      let matchIdx = -1;
      for (let i = openers.length - 1; i >= 0; i -= 1) {
        const candidate = openers[i];
        if (candidate.rem <= 0) continue;
        if (exactSameLen) {
          if (candidate.len === runLen && runRem >= runLen) {
            matchIdx = i;
            break;
          }
          continue;
        }
        if (canMatchDelimRuns({ len: runLen, canOpen: runCanOpen, canClose: runCanClose }, candidate)) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx < 0) break;

      const op = openers[matchIdx];
      // CommonMark：闭合外层分隔符时丢弃其内部未闭合的游离分隔符
      openers.length = matchIdx + 1;

      const consume = exactSameLen
        ? op.rem
        : op.rem >= 2 && runRem >= 2
          ? 2
          : 1;
      op.rem -= consume;
      runRem -= consume;
      const usedEnd = pos + (runLen - runRem);

      if (op.idx === 0) {
        lastClosureOnZero = {
          consume,
          endPos: usedEnd,
          cjkUsed: Boolean(op.cjkOpen || cjkClose),
        };
        if (op.rem === 0) {
          return lastClosureOnZero.cjkUsed ? lastClosureOnZero : null;
        }
      }

      if (op.rem === 0) {
        openers.pop();
      }
    }

    if (runRem > 0 && runCanOpen && (!exactSameLen || runLen <= 2)) {
      openers.push({
        idx: openers.length,
        pos: pos + (runLen - runRem),
        len: runLen,
        rem: runRem,
        canOpen: true,
        canClose: runCanClose,
        cjkOpen,
      });
    }

    pos += runLen;
  }

  return null;
}

/**
 * 为 marked 提供 CJK 标点-汉字边界 `*` / `**` / `***` 与 `~~` tokenizer 扩展。
 * 遇到常规边界时返回 false 交给 marked 原生规则处理。
 */
export function createMarkedCjkTokenizer() {
  return {
    emStrong(src, maskedSrc, prevChar = '') {
      const matched = matchMarkedCjkRun(src, maskedSrc, prevChar, 0x2a, false);
      if (!matched) return false;

      const raw = src.slice(0, matched.endPos);
      const inner = raw.slice(matched.consume, -matched.consume);
      return {
        type: matched.consume === 2 ? 'strong' : 'em',
        raw,
        text: inner,
        tokens: this.lexer.inlineTokens(inner),
      };
    },

    del(src, maskedSrc, prevChar = '') {
      const matched = matchMarkedCjkRun(src, maskedSrc, prevChar, 0x7e, true);
      if (!matched) return false;

      const raw = src.slice(0, matched.endPos);
      const inner = raw.slice(matched.consume, -matched.consume);
      return {
        type: 'del',
        raw,
        text: inner,
        tokens: this.lexer.inlineTokens(inner),
      };
    },
  };
}
