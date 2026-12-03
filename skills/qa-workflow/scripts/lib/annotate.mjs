import fs from "node:fs";
import sharp from "sharp";
import {
  need,
  text,
  sha,
  encoded,
  atomicBytes,
  canonical,
  now,
} from "./store.mjs";

const xml = (s) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/;
const FONT_FAMILY =
  "'PingFang SC', 'Noto Sans CJK SC', 'Microsoft YaHei', 'Hiragino Sans GB', 'WenQuanYi Micro Hei', sans-serif";

function charWidthUnits(ch) {
  return CJK_RE.test(ch) ? 1.0 : 0.58;
}

function wrapLabel(str, maxWidthPx, fontSize) {
  const maxUnits = Math.max(6, (maxWidthPx - 20) / fontSize);
  const lines = [];
  let line = "",
    units = 0;
  for (const ch of Array.from(str)) {
    const u = charWidthUnits(ch);
    if (units + u > maxUnits && line) {
      lines.push(line);
      line = ch;
      units = u;
    } else {
      line += ch;
      units += u;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function overlaps(a, b) {
  return !(
    a.x + a.w + 4 <= b.x ||
    b.x + b.w + 4 <= a.x ||
    a.y + a.h + 4 <= b.y ||
    b.y + b.h + 4 <= a.y
  );
}

function placeLabel(box, lw, lh, canvasW, canvasH, placed) {
  const clamp = (x, y) => ({
    x: Math.max(8, Math.min(canvasW - lw - 8, Math.round(x))),
    y: Math.max(8, Math.min(canvasH - lh - 8, Math.round(y))),
    w: lw,
    h: lh,
  });
  const candidates = [
    clamp(box.x, box.y - lh - 8),
    clamp(box.x, box.y + box.height + 8),
    clamp(box.x + box.width + 8, box.y),
    clamp(box.x - lw - 8, box.y),
    clamp(box.x, box.y - lh * 2 - 14),
    clamp(box.x, box.y + box.height + lh + 14),
  ];
  for (const cand of candidates) {
    if (!placed.some((p) => overlaps(cand, p))) return cand;
  }
  // Fallback: step downward/upward until clear or clamped
  let cur = candidates[0];
  for (let step = 1; step <= 8; step++) {
    const down = clamp(cur.x, cur.y + step * (lh + 6));
    if (!placed.some((p) => overlaps(down, p))) return down;
    const up = clamp(cur.x, cur.y - step * (lh + 6));
    if (!placed.some((p) => overlaps(up, p))) return up;
  }
  return cur;
}

export async function annotate(q) {
  const input = canonical(text(q.input, "input")),
    output = canonical(text(q.output, "output"));
  need(
    input !== output && !fs.existsSync(output) && output.endsWith(".png"),
    "INVALID_DESTINATION",
    "Use a new PNG output; preserve the original.",
  );
  const bytes = fs.readFileSync(input),
    meta = await sharp(bytes, { limitInputPixels: 40000000 }).metadata();
  need(
    ["png", "jpeg", "webp"].includes(meta.format) && !meta.pages,
    "INVALID_IMAGE",
    "Use a single-frame PNG/JPEG/WebP screenshot.",
  );
  const { width: w, height: h } = meta;
  const overlays = [];
  const box = (b) => {
    need(
      Array.isArray(b) && b.length === 4 && b.every(Number.isFinite),
      "INVALID_ANNOTATION",
      "Use [x,y,width,height].",
    );
    const [x, y, width, height] = b;
    need(
      x >= 0 &&
        y >= 0 &&
        width > 0 &&
        height > 0 &&
        x + width <= w &&
        y + height <= h,
      "INVALID_ANNOTATION",
      "Region lies outside the screenshot.",
    );
    return { x, y, width, height };
  };
  need(
    Array.isArray(q.annotations) &&
      q.annotations.length > 0 &&
      q.annotations.length <= 30,
    "INVALID_ANNOTATION",
    "Provide 1–30 annotations.",
  );
  const masks = q.redactions ?? [];
  need(
    Array.isArray(masks) && masks.length <= 100,
    "INVALID_ANNOTATION",
    "Too many redactions.",
  );
  for (const region of masks) {
    const b = box(region);
    overlays.push(
      `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" fill="#172033"/>`,
    );
  }
  const placedLabels = [];
  let cjkLabelsPresent = false;
  q.annotations.forEach((a, i) => {
    const b = box(a.box),
      label = text(a.label, "label", 100);
    if (CJK_RE.test(label)) cjkLabelsPresent = true;
    const color = a.color ?? "#087F8C";
    need(
      /^#[0-9a-f]{6}$/i.test(color),
      "INVALID_ANNOTATION",
      "Use a six-digit color.",
    );
    const size = Math.max(14, Math.min(28, Math.round(w / 70))),
      lineHeight = size + 10;
    const textStr = `${i + 1}. ${label}`;
    const available = Math.min(w - 16, Math.max(220, b.width));
    const lines = wrapLabel(textStr, available, size);
    const lh = lines.length * lineHeight + 12;
    need(lh <= h - 16, "INVALID_ANNOTATION", "Label cannot fit screenshot.");
    const rect = placeLabel(b, available, lh, w, h, placedLabels);
    placedLabels.push(rect);

    const isSmall = b.width < 48 || b.height < 48 || a.style === "callout";
    overlays.push(
      `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="6" fill="none" stroke="${color}" stroke-width="3"/>`,
    );
    if (isSmall) {
      const bx = Math.max(12, Math.min(w - 12, b.x));
      const by = Math.max(12, Math.min(h - 12, b.y));
      const tx = rect.x + rect.w / 2;
      const ty = rect.y + (rect.y < b.y ? rect.h : 0);
      overlays.push(
        `<line x1="${bx}" y1="${by}" x2="${Math.round(tx)}" y2="${Math.round(ty)}" stroke="${color}" stroke-width="2" stroke-dasharray="4,3"/>`,
        `<circle cx="${bx}" cy="${by}" r="11" fill="${color}"/>`,
        `<text x="${bx}" y="${by + 5}" text-anchor="middle" fill="white" font-family="${FONT_FAMILY}" font-size="13" font-weight="bold">${i + 1}</text>`,
      );
    }
    overlays.push(
      `<rect x="${rect.x}" y="${rect.y}" width="${rect.w}" height="${rect.h}" rx="8" fill="${color}"/>`,
    );
    lines.forEach((line, j) =>
      overlays.push(
        `<text x="${rect.x + 10}" y="${rect.y + size + 8 + j * lineHeight}" fill="white" font-family="${FONT_FAMILY}" font-size="${size}">${xml(line)}</text>`,
      ),
    );
  });
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${overlays.join("")}</svg>`,
  );
  const png = await sharp(bytes)
    .composite([{ input: svg, top: 0, left: 0 }])
    .png()
    .toBuffer();
  const manifest = {
    schema: 1,
    kind: "annotated_screenshot",
    source_sha256: sha(bytes),
    output_sha256: sha(png),
    width: w,
    height: h,
    annotations: q.annotations,
    placed_labels: placedLabels,
    redactions: masks,
    redaction_method: "opaque overlay",
    cjk_labels_present: cjkLabelsPresent,
    synthetic: q.synthetic === true,
    created_at: now(),
  };
  need(
    !fs.existsSync(output + ".evidence.json"),
    "INVALID_DESTINATION",
    "Evidence output already exists.",
  );
  atomicBytes(output, png, false);
  atomicBytes(output + ".evidence.json", encoded(manifest), false);
  return {
    path: output,
    evidence: output + ".evidence.json",
    sha256: manifest.output_sha256,
    source_preserved: true,
    synthetic: manifest.synthetic,
    cjk_labels_present: cjkLabelsPresent,
    ...(cjkLabelsPresent
      ? {
          font_note:
            "CJK labels rendered via system sans-serif fallback; visually verify output PNG for missing-glyph boxes on minimal Linux hosts.",
        }
      : {}),
    requires_visual_review: true,
  };
}
