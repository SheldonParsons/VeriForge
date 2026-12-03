import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { need, text, sha, canonical } from "./store.mjs";

export const PROTOTYPE_ACTIONS = new Set(["prototype.extract", "file.inspect"]);

const MAX_PAGES = 200;
const MAX_PAGE_BYTES = 10 * 1024 * 1024;
const MAX_INSPECT_BYTES = 100 * 1024 * 1024;

function decodeEntities(str) {
  return str
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : "";
    });
}

function stripTags(html) {
  return decodeEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/section|\/article)\b[^>]*>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\r]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

function extractHiddenSegments(html) {
  const segments = [];
  const clean = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, "");
  const hiddenRe =
    /<([a-z0-9]+)\b[^>]*(?:style\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden)[^"']*["']|\bhidden\b|class\s*=\s*["'][^"']*(?:panel_state|ax_default_hidden|hidden)[^"']*["'])[^>]*>([\s\S]*?)<\/\1>/gi;
  for (const m of clean.matchAll(hiddenRe)) {
    const content = stripTags(m[2]);
    if (content) segments.push(content.slice(0, 1000));
  }
  return segments;
}

function collectHtmlFiles(target, maxPages) {
  const stat = fs.lstatSync(target);
  need(!stat.isSymbolicLink(), "UNSAFE_PATH", "Symlinks are not allowed.");
  if (stat.isFile()) {
    need(
      /\.html?$/i.test(target),
      "INVALID_INPUT",
      "Expected an .html or .htm file.",
    );
    return [target];
  }
  need(stat.isDirectory(), "INVALID_INPUT", "Expected an HTML file or directory.");
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= maxPages) return;
      if (entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.isFile() && /\.html?$/i.test(entry.name)) found.push(p);
    }
  };
  walk(target);
  return found;
}

export function extractPrototype(q) {
  const rootPath = canonical(text(q.source_path, "source_path", 4096));
  need(fs.existsSync(rootPath), "NOT_FOUND", "Prototype source path not found.");
  const maxPages = q.max_pages ?? MAX_PAGES;
  need(
    Number.isSafeInteger(maxPages) && maxPages >= 1 && maxPages <= MAX_PAGES,
    "INVALID_INPUT",
    `max_pages must be 1–${MAX_PAGES}.`,
  );
  const htmlFiles = collectHtmlFiles(rootPath, maxPages);
  need(htmlFiles.length > 0, "NOT_FOUND", "No HTML files found in source_path.");
  const baseDir = fs.statSync(rootPath).isDirectory()
    ? rootPath
    : path.dirname(rootPath);

  const pages = [];
  const allExternalLinks = new Set();
  let totalImages = 0;

  for (const file of htmlFiles) {
    const stat = fs.statSync(file);
    need(
      stat.size <= MAX_PAGE_BYTES,
      "INVALID_INPUT",
      `HTML page exceeds 10 MiB limit: ${path.basename(file)}`,
    );
    const raw = fs.readFileSync(file, "utf8");
    const relPage = path.relative(baseDir, file).split(path.sep).join("/");
    const titleMatch = raw.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const title = titleMatch ? stripTags(titleMatch[1]) : path.basename(file);
    const fullText = stripTags(raw);
    const hiddenSegments = extractHiddenSegments(raw);

    const images = [];
    for (const m of raw.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
      const src = m[1].trim();
      if (!src || src.startsWith("data:image/svg")) continue;
      if (/^https?:\/\//i.test(src)) {
        images.push({ src, kind: "remote", exists: null });
      } else if (src.startsWith("data:")) {
        images.push({ src: "data-uri", kind: "embedded", exists: true });
      } else {
        const cleanSrc = src.split(/[?#]/)[0];
        const resolved = path.resolve(path.dirname(file), decodeURIComponent(cleanSrc));
        images.push({
          src,
          kind: "local",
          resolved_path: resolved,
          exists: fs.existsSync(resolved),
        });
      }
    }
    totalImages += images.length;

    const externalLinks = [];
    for (const m of raw.matchAll(
      /<(?:a|iframe)\b[^>]*\b(?:href|src)\s*=\s*["'](https?:\/\/[^"']+)["'][^>]*>/gi,
    )) {
      const url = m[1].trim();
      externalLinks.push(url);
      allExternalLinks.add(url);
    }

    pages.push({
      page: relPage,
      title,
      sha256: sha(Buffer.from(raw)),
      text_chars: fullText.length,
      text: fullText,
      hidden_blocks: hiddenSegments.length,
      hidden_segments: hiddenSegments,
      images,
      external_links: [...new Set(externalLinks)],
    });
  }

  const coverageTable = pages.map((p) => ({
    page: p.page,
    title: p.title,
    text_chars: p.text_chars,
    hidden_blocks: p.hidden_blocks,
    images_count: p.images.length,
    external_links_count: p.external_links.length,
    review_status:
      p.images.length > 0 ? "needs_multimodal_image_read" : "text_extracted",
  }));

  const markdownTable = [
    "| 页面 | 标题 | 正文字数 | 隐藏面板段 | 内嵌图片 | 外部链接 | 状态 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...coverageTable.map(
      (c) =>
        `| ${c.page} | ${c.title.replaceAll("|", "\\|")} | ${c.text_chars} | ${c.hidden_blocks} | ${c.images_count} | ${c.external_links_count} | ${c.review_status} |`,
    ),
  ].join("\n");

  return {
    source_path: rootPath,
    page_count: pages.length,
    total_images: totalImages,
    external_links: [...allExternalLinks].sort(),
    coverage_table: coverageTable,
    coverage_markdown: markdownTable,
    pages: q.include_text === false
      ? pages.map(({ text: _t, ...rest }) => rest)
      : pages,
    next: "Read all listed embedded rule images multimodally, register unreadable external links, classify gaps into (1) unread material, (2) outdated prototype copy, and (3) true business unknowns before asking a single consolidated clarification list.",
    external_action_executed: false,
  };
}

export async function inspectFile(q) {
  const target = canonical(text(q.path, "path", 4096));
  if (!fs.existsSync(target))
    return { path: target, exists: false, external_action_executed: false };
  const stat = fs.lstatSync(target);
  need(!stat.isSymbolicLink() && stat.isFile(), "INVALID_INPUT", "Path must be a regular non-symlink file.");
  need(stat.size <= MAX_INSPECT_BYTES, "INVALID_INPUT", "File exceeds 100 MiB inspection limit.");
  const bytes = fs.readFileSync(target);
  let imageMeta = null;
  if (/\.(png|jpe?g|webp|gif)$/i.test(target)) {
    try {
      const m = await sharp(bytes, { limitInputPixels: 40000000 }).metadata();
      imageMeta = { format: m.format, width: m.width, height: m.height };
    } catch {}
  }
  return {
    path: target,
    filename: path.basename(target),
    exists: true,
    bytes: bytes.length,
    sha256: sha(bytes),
    is_image: imageMeta !== null,
    image_meta: imageMeta,
    external_action_executed: false,
  };
}
