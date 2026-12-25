const MATH_FENCE_LANGUAGES = new Set(["math", "latex", "tex"]);

function escapeHtml(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function isMathFence(info) {
  const language = String(info ?? "")
    .trim()
    .split(/\s+/)[0];
  return MATH_FENCE_LANGUAGES.has(language.toLowerCase());
}

export function renderMath(katex, tex, displayMode) {
  if (!katex) return null;
  const source = String(tex ?? "").trim();
  if (!source) return null;
  try {
    return katex.renderToString(source, {
      displayMode: Boolean(displayMode),
      throwOnError: false,
      trust: false,
      strict: "ignore",
    });
  } catch {
    return null;
  }
}

function pendingMath(tex, displayMode) {
  const source = escapeHtml(String(tex ?? "").trim());
  return displayMode
    ? `<div class="math-block math-pending"><code>${source}</code></div>`
    : `<span class="math-pending">${source}</span>`;
}

export function renderMathBlock(katex, tex, pending = false) {
  if (pending) return pendingMath(tex, true);
  const html = renderMath(katex, tex, true);
  return html === null
    ? pendingMath(tex, true)
    : `<div class="math-block">${html}</div>`;
}

export function renderMathInline(
  katex,
  tex,
  displayMode = false,
  pending = false,
) {
  if (pending) return pendingMath(tex, displayMode);
  const html = renderMath(katex, tex, displayMode);
  if (html === null) return pendingMath(tex, displayMode);
  return displayMode ? `<span class="math-block">${html}</span>` : html;
}

function findClosingDollar(src, start, max) {
  for (let index = start; index < max; index += 1) {
    const char = src[index];
    if (char === "\\") {
      index += 1;
    } else if (char === "\n") {
      return -1;
    } else if (char === "$") {
      return index;
    }
  }
  return -1;
}

function mathInline(state, silent) {
  const src = state.src;
  const pos = state.pos;
  const max = state.posMax;

  if (src[pos] === "$") {
    if (src[pos + 1] === "$") {
      let close = -1;
      for (let index = pos + 2; index < max - 1; index += 1) {
        if (src[index] === "\\") {
          index += 1;
        } else if (src[index] === "\n") {
          break;
        } else if (src[index] === "$" && src[index + 1] === "$") {
          close = index;
          break;
        }
      }
      if (close < 0) return false;
      const content = src.slice(pos + 2, close).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push("math_inline", "", 0);
        token.content = content;
        token.markup = "$$";
        token.meta = { displayMode: true };
      }
      state.pos = close + 2;
      return true;
    }
    const next = src[pos + 1];
    if (next === undefined || /\s/.test(next)) return false;
    const close = findClosingDollar(src, pos + 1, max);
    if (close < 0 || /\s/.test(src[close - 1] ?? "")) return false;
    const content = src.slice(pos + 1, close);
    if (!content.trim()) return false;
    if (!silent) {
      const token = state.push("math_inline", "", 0);
      token.content = content;
      token.markup = "$";
      token.meta = { displayMode: false };
    }
    state.pos = close + 1;
    return true;
  }

  if (src.startsWith("\\(", pos) || src.startsWith("\\[", pos)) {
    const displayMode = src[pos + 1] === "[";
    const closeDelim = displayMode ? "\\]" : "\\)";
    let close = -1;
    for (let index = pos + 2; index < max - 1; index += 1) {
      if (src[index] === "\n") break;
      if (src.startsWith(closeDelim, index)) {
        close = index;
        break;
      }
    }
    if (close < 0) return false;
    const content = src.slice(pos + 2, close).trim();
    if (!content) return false;
    if (!silent) {
      const token = state.push("math_inline", "", 0);
      token.content = content;
      token.markup = displayMode ? "\\[" : "\\(";
      token.meta = { displayMode };
    }
    state.pos = close + 2;
    return true;
  }

  return false;
}

function mathBlock(state, startLine, endLine, silent) {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const max = state.eMarks[startLine];
  const firstLine = state.src.slice(start, max);
  const open = firstLine.startsWith("$$")
    ? "$$"
    : firstLine.startsWith("\\[")
      ? "\\["
      : null;
  if (!open) return false;
  const close = open === "$$" ? "$$" : "\\]";
  const afterOpen = firstLine.slice(open.length);
  const sameLineClose = afterOpen.indexOf(close);
  let content = "";
  let nextLine = startLine;

  if (sameLineClose >= 0) {
    if (afterOpen.slice(sameLineClose + close.length).trim()) return false;
    content = afterOpen.slice(0, sameLineClose).trim();
    nextLine = startLine + 1;
  } else {
    const lines = [];
    let found = false;
    for (let line = startLine + 1; line < endLine; line += 1) {
      const from = state.bMarks[line] + state.tShift[line];
      const to = state.eMarks[line];
      const text = state.src.slice(from, to);
      const closeIndex = text.indexOf(close);
      if (closeIndex >= 0) {
        if (text.slice(closeIndex + close.length).trim()) return false;
        const before = text.slice(0, closeIndex);
        if (before) lines.push(before);
        found = true;
        nextLine = line + 1;
        break;
      }
      lines.push(text);
    }
    if (!found) return false;
    content = lines.join("\n").trim();
  }

  if (!content) return false;
  if (silent) return true;
  const token = state.push("math_block", "math", 0);
  token.block = true;
  token.content = content;
  token.markup = open;
  token.map = [startLine, nextLine];
  state.line = nextLine;
  return true;
}

export function installMath(md, katex) {
  if (!md) return;
  md.block.ruler.before("fence", "math_block", mathBlock, {
    alt: ["paragraph", "reference", "blockquote", "list"],
  });
  md.inline.ruler.before("escape", "math_inline", mathInline);
  md.renderer.rules.math_block = (tokens, idx, options, env) =>
    renderMathBlock(katex, tokens[idx].content, Boolean(env?.streamTail));
  md.renderer.rules.math_inline = (tokens, idx, options, env) => {
    const token = tokens[idx];
    return renderMathInline(
      katex,
      token.content,
      Boolean(token.meta?.displayMode),
      Boolean(env?.streamTail),
    );
  };
}
