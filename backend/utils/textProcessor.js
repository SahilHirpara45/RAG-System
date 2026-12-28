const crypto = require("crypto");
const pdfParse = require("pdf-parse");
const mammoth = require("mammoth");

/**
 * Text Processor Utility
 *
 * Handles text extraction from multiple file formats (PDF, DOCX, TXT, MD, CSV, JSON),
 * structure-preserving normalization, SHA-256 deduplication hashing, and
 * heading/paragraph-aware recursive chunking with word-boundary overlap.
 */

const SUPPORTED_MIME_TYPES = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/x-markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
};

function getFileType(mimeType, fileName = "") {
  if (SUPPORTED_MIME_TYPES[mimeType]) return SUPPORTED_MIME_TYPES[mimeType];
  const ext = (fileName.split(".").pop() || "").toLowerCase();
  if (["pdf", "docx", "txt", "md", "csv", "json"].includes(ext)) return ext;
  return null;
}

/**
 * Compute deterministic SHA-256 hash for content deduplication.
 */
function computeContentHash(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input || ""), "utf-8");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Extract structured text pages/sections from an uploaded file buffer.
 * Returns { fullText, pages: [{ pageNumber, text }] }
 */
async function extractStructuredTextFromFile(file) {
  const type = getFileType(file.mimetype, file.name);

  if (type === "txt" || type === "md" || type === "csv") {
    const text = file.data.toString("utf-8");
    return { fullText: text, pages: [{ pageNumber: 1, text }] };
  }

  if (type === "json") {
    const raw = file.data.toString("utf-8");
    let text = raw;
    try {
      const parsed = JSON.parse(raw);
      text = JSON.stringify(parsed, null, 2);
    } catch {
      // Keep raw string if invalid JSON
    }
    return { fullText: text, pages: [{ pageNumber: 1, text }] };
  }

  if (type === "pdf") {
    const pages = [];
    let currentPage = 0;

    const pdfData = await pdfParse(file.data, {
      pagerender: async (pageData) => {
        currentPage += 1;
        const textContent = await pageData.getTextContent();
        let lastY;
        let pageText = "";
        for (const item of textContent.items) {
          if (lastY === undefined || Math.abs(lastY - item.transform[5]) < 2) {
            pageText += item.str;
          } else {
            pageText += (Math.abs(lastY - item.transform[5]) > 14 ? "\n\n" : "\n") + item.str;
          }
          lastY = item.transform[5];
        }
        pages.push({ pageNumber: currentPage, text: pageText });
        return pageText;
      },
    });

    if (pages.length === 0 && pdfData.text) {
      return {
        fullText: pdfData.text,
        pages: [{ pageNumber: 1, text: pdfData.text }],
      };
    }

    return {
      fullText: pages.map((p) => p.text).join("\n\n"),
      pages,
    };
  }

  if (type === "docx") {
    const result = await mammoth.extractRawText({ buffer: file.data });
    return {
      fullText: result.value,
      pages: [{ pageNumber: 1, text: result.value }],
    };
  }

  throw new Error(
    `Unsupported file type: ${file.mimetype}. Supported: PDF, DOCX, TXT, MD, CSV, JSON`
  );
}

/**
 * Backwards-compatible text extractor.
 */
async function extractTextFromFile(file) {
  const { fullText } = await extractStructuredTextFromFile(file);
  return fullText;
}

/**
 * Normalize text while PRESERVING paragraph breaks (\n\n) and line structure.
 * (Previously, collapsing all whitespace with \s+ destroyed paragraph splitting.)
 */
function cleanText(text) {
  if (!text) return "";

  return String(text)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    // Strip HTML script/style/tags if present
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    // Remove control characters (keep \n and \t)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
    // Collapse horizontal whitespace only (spaces/tabs)
    .replace(/[ \t]+/g, " ")
    // Trim spaces around newlines
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    // Collapse 3+ newlines into paragraph separator \n\n
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extract clean, paragraph-preserving visible text + page title from HTML.
 */
function cleanHTMLContent(html, cheerio) {
  const $ = cheerio.load(html);
  const title = $("title").first().text().trim() || $("h1").first().text().trim() || "";

  $(
    "script, style, nav, footer, header, aside, iframe, noscript, svg, " +
      "form, button, [role='navigation'], [role='banner'], " +
      "[role='complementary'], .sidebar, .nav, .footer, .header, " +
      ".cookie-banner, .advertisement, .ad"
  ).remove();

  // Add newlines around block elements so paragraph structure survives .text()
  $("p, h1, h2, h3, h4, h5, h6, li, tr, br, div, section, article").each((_, el) => {
    $(el).append("\n\n");
  });

  const mainContent = $("article, main, [role='main']");
  const rawText = mainContent.length > 0 ? mainContent.text() : $("body").text();

  return {
    title: cleanText(title).replace(/\n+/g, " "),
    text: cleanText(rawText),
  };
}

/**
 * Detect if a paragraph looks like a Markdown or plain-text section heading.
 */
function detectHeading(paragraph) {
  const trimmed = paragraph.trim();
  if (!trimmed || trimmed.length > 100) return null;

  // Markdown heading (#, ##, ###)
  const mdMatch = trimmed.match(/^#{1,6}\s+(.+)$/);
  if (mdMatch) return mdMatch[1].trim();

  // Numbered short heading (e.g., "1.2 Refund Policy")
  if (/^\d+(\.\d+)*\.?\s+[A-Z][\w\s&\-/]{2,60}$/.test(trimmed)) {
    return trimmed;
  }

  // Short uppercase or colon-ended heading without sentence punctuation
  if (trimmed.length <= 65 && !/[.!?]$/.test(trimmed) && /^[A-Z0-9\s:&\-/()]+$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

/**
 * Build word-boundary overlap from the tail of a chunk (never cuts words in half).
 */
function buildWordBoundaryOverlap(text, overlapChars) {
  if (!text || overlapChars <= 0) return "";
  if (text.length <= overlapChars) return text.trim();

  const words = text.split(/\s+/);
  const selected = [];
  let len = 0;

  for (let i = words.length - 1; i >= 0; i--) {
    const w = words[i];
    if (len + w.length + 1 > overlapChars && selected.length > 0) break;
    selected.unshift(w);
    len += w.length + 1;
  }

  return selected.join(" ").trim();
}

/**
 * Split a single oversized unit by words so no chunk blows past maxChars.
 */
function splitByWords(text, maxChars, overlapChars) {
  const words = text.split(/\s+/).filter(Boolean);
  const parts = [];
  let current = "";

  for (const word of words) {
    if (current && current.length + word.length + 1 > maxChars) {
      parts.push(current.trim());
      const overlap = buildWordBoundaryOverlap(current, overlapChars);
      current = overlap ? `${overlap} ${word}` : word;
    } else {
      current = current ? `${current} ${word}` : word;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/**
 * Recursive structure-aware chunker.
 * Splits by paragraphs -> sentences -> words, tracks active section headings,
 * and uses word-boundary overlap to preserve context without corrupting tokens.
 *
 * Returns array of string chunks (backwards compatible) OR structured objects
 * when `withMetadata: true`.
 */
function chunkText(text, maxTokens = 500, overlapTokens = 60, options = {}) {
  const { withMetadata = false, docTitle = null } = options;
  const cleaned = cleanText(text);
  if (!cleaned) return [];

  const charsPerToken = 4;
  const maxChars = Math.max(200, maxTokens * charsPerToken);
  const overlapChars = Math.min(Math.floor(maxChars * 0.35), Math.max(0, overlapTokens * charsPerToken));

  const paragraphs = cleaned.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length === 0) return [];

  // Flatten paragraphs into units tagged with active section heading
  const units = [];
  let activeSection = null;

  for (const para of paragraphs) {
    const heading = detectHeading(para);
    if (heading) {
      activeSection = heading;
    }

    if (para.length <= maxChars) {
      units.push({ text: para, section: activeSection, isParagraphBreak: true });
      continue;
    }

    // Split oversized paragraph into sentences
    const sentences = para.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
    for (const sentence of sentences) {
      if (sentence.length <= maxChars) {
        units.push({ text: sentence, section: activeSection, isParagraphBreak: false });
      } else {
        const wordParts = splitByWords(sentence, maxChars, overlapChars);
        for (const wp of wordParts) {
          units.push({ text: wp, section: activeSection, isParagraphBreak: false });
        }
      }
    }
  }

  const rawChunks = [];
  let current = "";
  let currentSection = null;

  for (const unit of units) {
    const separator = unit.isParagraphBreak ? "\n\n" : " ";
    if (current && current.length + unit.text.length + separator.length > maxChars) {
      rawChunks.push({ text: current.trim(), section: currentSection });
      const overlap = buildWordBoundaryOverlap(current, overlapChars);
      current = overlap ? `${overlap} ${unit.text}` : unit.text;
      currentSection = unit.section || currentSection;
    } else {
      current = current ? `${current}${separator}${unit.text}` : unit.text;
      if (!currentSection && unit.section) currentSection = unit.section;
    }
  }

  if (current.trim()) {
    rawChunks.push({ text: current.trim(), section: currentSection });
  }

  const validChunks = rawChunks.filter((c) => c.text.length >= 20);

  if (withMetadata) {
    return validChunks.map((c) => {
      // Optionally prepend contextual header for better retrieval embedding
      const headerParts = [];
      if (docTitle) headerParts.push(`Document: ${docTitle}`);
      if (c.section && c.section !== docTitle) headerParts.push(`Section: ${c.section}`);
      const contextualText = headerParts.length > 0 ? `[${headerParts.join(" | ")}]\n${c.text}` : c.text;
      return {
        text: contextualText,
        rawText: c.text,
        section: c.section || null,
      };
    });
  }

  return validChunks.map((c) => c.text);
}

/**
 * Format a Q&A pair for embedding
 */
function formatQAPair(question, answer) {
  return `Question: ${question.trim()}\nAnswer: ${answer.trim()}`;
}

module.exports = {
  SUPPORTED_MIME_TYPES,
  getFileType,
  computeContentHash,
  extractTextFromFile,
  extractStructuredTextFromFile,
  cleanText,
  cleanHTMLContent,
  chunkText,
  formatQAPair,
};
