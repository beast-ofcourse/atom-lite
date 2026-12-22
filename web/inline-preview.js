// Pure helpers for inline HTML/XML/SVG previews in chat. No DOM access here,
// so Node tests can import this module directly like stream-text.js.

export const PREVIEW_MAX_CHARS = 200_000;
export const PREVIEW_MIN_HEIGHT = 120;
export const PREVIEW_MAX_HEIGHT = 720;
export const PREVIEW_MESSAGE_SOURCE = "atom-inline-preview";

export const THEME_TOKENS = [
  "--bg",
  "--surface",
  "--border",
  "--text",
  "--text-dim",
  "--text-faint",
  "--link",
  "--danger",
  "--warn",
  "--ok",
  "--code-bg",
  "--font-sans",
  "--font-mono",
  "--radius-md",
  "--radius-lg",
];

const INLINE_TAGS = new Set([
  "b",
  "strong",
  "i",
  "em",
  "u",
  "s",
  "small",
  "sub",
  "sup",
  "mark",
  "kbd",
  "details",
  "summary",
  "br",
  "span",
  "code",
]);

const HTML_TAGS = new Set([
  "html",
  "head",
  "body",
  "div",
  "span",
  "p",
  "a",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "td",
  "th",
  "caption",
  "form",
  "input",
  "button",
  "select",
  "option",
  "textarea",
  "label",
  "fieldset",
  "legend",
  "section",
  "article",
  "header",
  "footer",
  "main",
  "nav",
  "aside",
  "figure",
  "figcaption",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "details",
  "summary",
  "pre",
  "blockquote",
  "q",
  "img",
  "video",
  "audio",
  "source",
  "track",
  "canvas",
  "svg",
  "math",
  "script",
  "style",
  "link",
  "meta",
  "title",
  "base",
  "small",
  "strong",
  "em",
  "b",
  "i",
  "u",
  "s",
  "sub",
  "sup",
  "mark",
  "kbd",
  "code",
  "br",
  "hr",
  "abbr",
  "cite",
  "time",
  "data",
  "address",
  "picture",
  "template",
  "slot",
  "output",
  "progress",
  "meter",
  "dl",
  "dt",
  "dd",
  "menu",
  "iframe",
  "object",
  "embed",
]);

const XML_MAX_NODES = 2000;
const XML_MAX_DEPTH = 64;
const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function escapeMarkup(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function classifyFenceLanguage(info) {
  const key = String(info ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)[0];
  if (key === "html" || key === "htm" || key === "xhtml") return "html";
  if (key === "xml") return "xml";
  if (key === "svg") return "svg";
  return null;
}

// Returns the canonical allowlisted tag with every attribute stripped, or
// null when the token is not a single allowlisted tag.
export function canonicalInlineTag(content) {
  if (typeof content !== "string") return null;
  const match = content
    .trim()
    .match(/^<(\/?)([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*?)?(\/?)>$/s);
  if (!match) return null;
  const tag = match[2].toLowerCase();
  if (!INLINE_TAGS.has(tag)) return null;
  return match[1] === "/" ? `</${tag}>` : `<${tag}>`;
}

class XmlError extends Error {}

function decodeEntities(raw) {
  let out = "";
  let index = 0;
  while (index < raw.length) {
    const amp = raw.indexOf("&", index);
    if (amp < 0) {
      out += raw.slice(index);
      break;
    }
    out += raw.slice(index, amp);
    const semi = raw.indexOf(";", amp + 1);
    if (semi < 0) throw new XmlError("unterminated entity reference");
    const body = raw.slice(amp + 1, semi);
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const digits = hex ? body.slice(2) : body.slice(1);
      if (!digits || !(hex ? /^[0-9a-fA-F]+$/ : /^\d+$/).test(digits)) {
        throw new XmlError(`invalid character reference &${body};`);
      }
      const code = Number.parseInt(digits, hex ? 16 : 10);
      if (code > 0x10ffff) {
        throw new XmlError(`character reference out of range &${body};`);
      }
      out += String.fromCodePoint(code);
    } else if (Object.hasOwn(ENTITIES, body)) {
      out += ENTITIES[body];
    } else {
      throw new XmlError(`unknown entity &${body};`);
    }
    index = semi + 1;
  }
  return out;
}

export function parseXml(source) {
  if (typeof source !== "string") return { ok: false, error: "not a string" };
  if (source.length > PREVIEW_MAX_CHARS) {
    return { ok: false, error: "XML is too large to render as a tree" };
  }
  const src = source;
  const length = src.length;
  let pos = 0;
  let nodeCount = 0;

  function fail(message) {
    throw new XmlError(message);
  }

  function countNode() {
    nodeCount += 1;
    if (nodeCount > XML_MAX_NODES) fail("XML has too many nodes to render");
  }

  function skipWhitespace() {
    const start = pos;
    while (pos < length && " \t\n\r".includes(src[pos])) pos += 1;
    return pos > start;
  }

  function parseName() {
    const match = /[A-Za-z_][A-Za-z0-9_.:-]*/y;
    match.lastIndex = pos;
    const result = match.exec(src);
    if (!result) fail(`expected a name at offset ${pos}`);
    pos = match.lastIndex;
    return result[0];
  }

  function parseNodes(depth, closingName) {
    const nodes = [];
    while (pos < length) {
      if (src.startsWith("</", pos)) {
        if (closingName === null) fail("unexpected closing tag");
        pos += 2;
        const name = parseName();
        skipWhitespace();
        if (src[pos] !== ">") fail(`malformed closing tag </${name}>`);
        pos += 1;
        if (name !== closingName) {
          fail(`mismatched tags: <${closingName}> closed by </${name}>`);
        }
        return nodes;
      }
      if (src.startsWith("<!--", pos)) {
        const end = src.indexOf("-->", pos + 4);
        if (end < 0) fail("unterminated comment");
        const text = src.slice(pos + 4, end);
        if (text.includes("--")) fail("comment may not contain --");
        pos = end + 3;
        countNode();
        nodes.push({ kind: "comment", text });
        continue;
      }
      if (src.startsWith("<![CDATA[", pos)) {
        const end = src.indexOf("]]>", pos + 9);
        if (end < 0) fail("unterminated CDATA section");
        countNode();
        nodes.push({ kind: "cdata", text: src.slice(pos + 9, end) });
        pos = end + 3;
        continue;
      }
      if (src.startsWith("<?", pos)) {
        pos += 2;
        const target = parseName();
        const end = src.indexOf("?>", pos);
        if (end < 0) fail(`unterminated processing instruction <?${target}?>`);
        const text = src.slice(pos, end).trim();
        pos = end + 2;
        countNode();
        nodes.push({ kind: "pi", target, text });
        continue;
      }
      if (src.startsWith("<!", pos)) {
        fail("DOCTYPE and other declarations are not rendered");
      }
      if (src[pos] === "<") {
        nodes.push(parseElement(depth));
        continue;
      }
      const next = src.indexOf("<", pos);
      const raw = src.slice(pos, next < 0 ? length : next);
      pos = next < 0 ? length : next;
      if (raw.includes("]]>")) fail("]]> may not appear in text");
      const text = decodeEntities(raw);
      if (text) {
        countNode();
        nodes.push({ kind: "text", text });
      }
    }
    if (closingName !== null) fail(`unclosed element <${closingName}>`);
    return nodes;
  }

  function parseElement(depth) {
    if (depth > XML_MAX_DEPTH) fail("XML is nested too deeply to render");
    pos += 1;
    const name = parseName();
    const attrs = [];
    const seen = new Set();
    let selfClosing = false;
    for (;;) {
      const hadSpace = skipWhitespace();
      if (src.startsWith("/>", pos)) {
        pos += 2;
        selfClosing = true;
        break;
      }
      if (src[pos] === ">") {
        pos += 1;
        break;
      }
      if (!hadSpace)
        fail(`expected whitespace before an attribute of <${name}>`);
      const attrName = parseName();
      if (seen.has(attrName)) fail(`duplicate attribute ${attrName}`);
      seen.add(attrName);
      skipWhitespace();
      if (src[pos] !== "=") fail(`expected = after attribute ${attrName}`);
      pos += 1;
      skipWhitespace();
      const quote = src[pos];
      if (quote !== '"' && quote !== "'") {
        fail(`attribute ${attrName} needs a quoted value`);
      }
      const end = src.indexOf(quote, pos + 1);
      if (end < 0) fail(`unterminated value of attribute ${attrName}`);
      const rawValue = src.slice(pos + 1, end);
      if (rawValue.includes("<"))
        fail(`attribute ${attrName} may not contain <`);
      attrs.push([attrName, decodeEntities(rawValue)]);
      pos = end + 1;
    }
    countNode();
    const children = selfClosing ? [] : parseNodes(depth + 1, name);
    return { kind: "element", name, attrs, children };
  }

  try {
    const nodes = parseNodes(0, null);
    const roots = nodes.filter((node) => node.kind === "element");
    if (roots.length !== 1) fail("expected exactly one root element");
    for (const node of nodes) {
      if (node.kind === "text" && node.text.trim() !== "") {
        fail("text outside the root element");
      }
    }
    return { ok: true, nodes };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// HTML fragments are often well-formed XML too; a known HTML root tag wins.
export function classifyFragment(source) {
  const trimmed = String(source ?? "").trim();
  if (!trimmed) return "html";
  let probe = trimmed;
  const prologue = probe.match(/^<\?xml[\s\S]*?\?>/i);
  if (prologue) probe = probe.slice(prologue[0].length).trimStart();
  if (/^<svg(?=[\s/>])/i.test(probe)) return "svg";
  const parsed = parseXml(trimmed);
  if (parsed.ok) {
    const root = parsed.nodes.find((node) => node.kind === "element");
    const local = root.name.split(":").at(-1).toLowerCase();
    if (local === "svg") return "svg";
    if (!HTML_TAGS.has(local)) return "xml";
  }
  return "html";
}

export function clampPreviewHeight(value) {
  const height = Number(value);
  if (!Number.isFinite(height)) return null;
  return Math.round(
    Math.min(PREVIEW_MAX_HEIGHT, Math.max(PREVIEW_MIN_HEIGHT, height)),
  );
}

export function isPreviewMessage(data) {
  if (!data || typeof data !== "object") return false;
  if (data.source !== PREVIEW_MESSAGE_SOURCE) return false;
  if (data.type === "error") return true;
  return data.type === "height" && Number.isFinite(Number(data.height));
}

export function sanitizeThemeTokens(tokens) {
  const clean = {};
  if (!tokens || typeof tokens !== "object") return clean;
  for (const name of THEME_TOKENS) {
    const value = tokens[name];
    if (typeof value !== "string") continue;
    const safe = value
      .replace(/[<>\n\r]/g, "")
      .trim()
      .slice(0, 300);
    if (safe) clean[name] = safe;
  }
  return clean;
}

const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
  "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; " +
  "base-uri 'none'; form-action 'none'";

const PREVIEW_SHELL = [
  "<script>(function(){",
  `var SOURCE=${JSON.stringify(PREVIEW_MESSAGE_SOURCE)};`,
  "function send(type,extra){var m={source:SOURCE,type:type};",
  "if(extra)for(var k in extra)m[k]=extra[k];",
  "try{parent.postMessage(m,'*')}catch(e){}}",
  "function report(){var h=document.body?document.body.scrollHeight:",
  "document.documentElement.scrollHeight;send('height',{height:h})}",
  "window.addEventListener('error',function(){send('error')});",
  "window.addEventListener('message',function(e){var d=e.data;",
  "if(!d||d.source!==SOURCE||d.type!=='theme'||!d.tokens)return;",
  "var root=document.documentElement;",
  "for(var k in d.tokens){if(/^--[a-z0-9-]+$/.test(k))",
  "try{root.style.setProperty(k,d.tokens[k])}catch(err){}}});",
  "if(window.ResizeObserver)new ResizeObserver(report).observe(document.documentElement);",
  "window.addEventListener('load',report);report();",
  "})();</script>",
].join("");

export function buildPreviewDocument(source, tokens) {
  const clean = sanitizeThemeTokens(tokens);
  const declarations = Object.entries(clean)
    .map(([name, value]) => `${name}:${value}`)
    .join(";");
  const head =
    `<meta http-equiv="Content-Security-Policy" content="${PREVIEW_CSP}">` +
    '<meta name="referrer" content="no-referrer">' +
    `<style>:root{${declarations}}` +
    "html,body{margin:0;padding:0;background:transparent}" +
    "body{font-family:var(--font-sans);color:var(--text)}" +
    "img,svg,video,canvas{max-width:100%;height:auto}" +
    "@media (prefers-reduced-motion: reduce){*,*::before,*::after{" +
    "animation-duration:0s!important;transition-duration:0s!important}}</style>";
  const src = String(source ?? "");
  if (/^\s*(<!doctype|<html[\s>])/i.test(src)) {
    let doc = src;
    if (/<head(\s[^>]*)?>/i.test(doc)) {
      doc = doc.replace(/<head(\s[^>]*)?>/i, (match) => match + head);
    } else if (/<html(\s[^>]*)?>/i.test(doc)) {
      doc = doc.replace(
        /<html(\s[^>]*)?>/i,
        (match) => `${match}<head>${head}</head>`,
      );
    } else {
      doc = head + doc;
    }
    if (/<\/body\s*>/i.test(doc)) {
      doc = doc.replace(/<\/body\s*>/i, (match) => PREVIEW_SHELL + match);
    } else {
      doc += PREVIEW_SHELL;
    }
    return doc;
  }
  return head + src + PREVIEW_SHELL;
}
