import opentype from "https://esm.sh/opentype.js@1.3.4";
import ttf2woff from "https://esm.sh/ttf2woff@3.0.0";
import { compress as compressWoff2 } from "https://esm.sh/wawoff2@2.0.1";
import JSZip from "https://esm.sh/jszip@3.10.1";

const INCLUDE_FILES = new Set(["space.json", "unifont.json", "default_2.json"]);
const REFERENCE_CANDIDATES = {
  "minecraft:include/space": ["space.json"],
  "minecraft:include/default": ["default_2.json", "default.json"],
  "minecraft:include/unifont": ["unifont.json"],
};

const UNITS_PER_EM = 1000;
const BASE_PIXEL_SIZE = 100;

/** @type {Map<string, File>} */
const uploadedFiles = new Map();

/**
 * @typedef {Object} ImgData
 * @property {number} width
 * @property {number} height
 * @property {Uint8Array} data
 */

/**
 * @typedef {Object} Rect
 * @property {number} x
 * @property {number} y
 * @property {number} w
 * @property {number} h
 */

/**
 * @typedef {Object} ExtractdRects
 * @property {Array<Rect>} rects
 * @property {number} maxOpaqueCol
 */

/**
 * @typedef {Map<number, {unicode: number, advanceWidth: number, path: import('./opentype.d.mts').Path}>} GlyphMap
 */

/**
 * @typedef {Object} GlyphData
 * @property {number} unicode - The Unicode code point of the glyph.
 * @property {number} advanceWidth - The advance width of the glyph in font units.
 * @property {import('./opentype.d.mts').Path} path - The vector path representing the glyph shape.
 */

/**
 * @typedef {Object} Providers
 * @property {string} type
 * @property {string} id
 * @property {Array<string>} [chars]
 * @property {Record<string, number>} [advances]
 * @property {string} [file]
 * @property {number} [height]
 *
 * @typedef {Record<'providers', Array<Providers>>} Def
 */

/**
 * @typedef {Object} GeneratedFont
 * @property {string} name - The name of the font.
 * @property {number} glyphCount - The number of glyphs in the font.
 * @property {Record<string, Uint8Array>} files - A record of file names to their corresponding byte arrays.
 */

/**
 * @typedef {Object} Names
 * @property {string} name
 * @property {File['size']} size
 */

/** @type {Array<GeneratedFont>} */
let generatedFonts = [];

const dropZone = document.getElementById("dropZone");
const fileInput = document.getElementById("fileInput");
const filesBar = document.getElementById("filesBar");
const fileCount = document.getElementById("fileCount");
const fileList = document.getElementById("fileList");
const clearBtn = document.getElementById("clearBtn");
const buildBtn = document.getElementById("buildBtn");
const logBox = document.getElementById("logBox");
const resultsSection = document.getElementById("resultsSection");
const resultsGrid = document.getElementById("resultsGrid");
const downloadAllBtn = document.getElementById("downloadAllBtn");

/**
 * @param {string} msg
 * @returns {void}
 */
function log(msg) {
  logBox.hidden = false;
  logBox.textContent += `${msg}\n`;
  logBox.scrollTop = logBox.scrollHeight;
}

/**
 * @param {Array<File>} files
 * @returns {void}
 */
function addFiles(files) {
  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith(".json") || lower.endsWith(".png")) {
      uploadedFiles.set(file.name, file);
    }
  }
  renderFileList();
}

/**
 * Formats a singular or plural name based on the value.
 *
 * @param {string} text The singular name to use.
 * @param {number} value The value to format.
 * @returns {string} The formatted string with the singular or plural name.
 */
const pluralize = (text, value) => `${text}${value > 1 ? 's' : ''}`

/**
 * @returns {void}
 */
function renderFileList() {
  /**
   * @type {Array<Names>}
   */
  const names = [...uploadedFiles.keys()].toSorted();
  filesBar.hidden = names.length === 0;
  fileCount.textContent = `${names.length} ${pluralize("archivo", names.length)} ${pluralize("cargado", names.length)}`;
  fileList.innerHTML = names
    .map((name) => `<li class="file-pill">${name}</li>`)
    .join("");
}

/**
 * Decodes a PNG File into raw RGBA ImageData using an offscreen canvas.
 * @param {File} file
 * @returns {Promise<ImageData>}
 */
async function decodePngFile(file) {
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
}

/**
 * Checks if a pixel at (x, y) in the given ImageData is opaque (alpha > 16).
 *
 * @param {ImgData} imgData
 * @param {number} x
 * @param {number} y
 * @returns {boolean}
 */
function isPixelOpaque(imgData, x, y) {
  if (x < 0 || y < 0 || x >= imgData.width || y >= imgData.height) return false;
  const idx = (imgData.width * y + x) * 4;
  return (imgData.data[idx + 3] ?? 0) > 16;
}

/**
 * Extract
 *
 * @param {ImgData} imgData
 * @param {number} cellX
 * @param {number} cellY
 * @param {number} cellW
 * @param {number} cellH
 * @returns {ExtractdRects}
 */
function extractMergedRects(imgData, cellX, cellY, cellW, cellH) {
  const grid = Array.from({ length: cellH }, (_, py) =>
    Array.from({ length: cellW }, (_, px) =>
      isPixelOpaque(imgData, cellX + px, cellY + py),
    ),
  );

  let maxOpaqueCol = -1;
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      if (grid[y][x] && x > maxOpaqueCol) maxOpaqueCol = x;
    }
  }

  const visited = Array.from({ length: cellH }, () => Array(cellW).fill(false));
  const rects = [];

  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      if (!grid[y][x] || visited[y][x]) continue;

      let w = 1;
      while (x + w < cellW && grid[y][x + w] && !visited[y][x + w]) w++;

      let h = 1;
      while (y + h < cellH) {
        let fullRow = true;
        for (let dx = 0; dx < w; dx++) {
          if (!grid[y + h][x + dx] || visited[y + h][x + dx]) {
            fullRow = false;
            break;
          }
        }
        if (!fullRow) break;
        h++;
      }

      for (let dy = 0; dy < h; dy++) {
        for (let dx = 0; dx < w; dx++) {
          visited[y + dy][x + dx] = true;
        }
      }
      rects.push({ x, y, w, h });
    }
  }

  return { rects, maxOpaqueCol };
}

/**
 * @param {Array<Rect>} rects
 * @param {number} ascent
 * @param {number} scaleX
 * @param {number} scaleY
 * @returns {opentype.Path}
 */
function buildCellPath(rects, ascent, scaleX, scaleY) {
  const path = new opentype.Path();
  for (const r of rects) {
    const x0 = Math.round(r.x * scaleX);
    const x1 = Math.round((r.x + r.w) * scaleX);
    const yTop = Math.round((ascent - r.y) * scaleY);
    const yBottom = Math.round((ascent - (r.y + r.h)) * scaleY);

    path.moveTo(x0, yTop);
    path.lineTo(x1, yTop);
    path.lineTo(x1, yBottom);
    path.lineTo(x0, yBottom);
    path.closePath();
  }
  return path;
}

/**
 * @typedef {Object} ProcessBitmapProvider
 * @property {string} file - The path to the PNG file containing the bitmap font.
 * @property {string[]} chars - An array of strings, each representing a row of characters in the bitmap.
 * @property {number} ascent - The ascent value for the font.
 * @property {number} [height] - Optional height of each character cell. If not provided, it will be calculated from the image height and number of rows.
 * @property {string} type - The type of provider (e.g., "bitmap").
 *
 * @param {ProcessBitmapProvider} provider
 * @param {GlyphMap} glyphMap
 * @param {Map<string, import('').ImageData>} pngCache
 * @returns {Promise<number>}
 */
async function processBitmapProvider(provider, glyphMap, pngCache) {
  const baseName = provider.file.split("/").pop();
  const pngFile = uploadedFiles.get(baseName);
  if (!pngFile) {
    throw new Error(`Falta el archivo PNG "${baseName}" (referenciado como ${provider.file})`);
  }

  let imgData = pngCache.get(baseName);
  if (!imgData) {
    imgData = await decodePngFile(pngFile);
    pngCache.set(baseName, imgData);
  }

  const rows = provider.chars.length;
  const cols = Math.max(...provider.chars.map((row) => [...row].length), 1);
  const cellW = imgData.width / cols;
  const cellH = provider.height ?? imgData.height / rows;

  let added = 0;
  for (let rowIdx = 0; rowIdx < rows; rowIdx++) {
    const codePoints = [...(provider.chars[rowIdx] ?? "")];
    for (let colIdx = 0; colIdx < codePoints.length; colIdx++) {
      const codePoint = codePoints[colIdx]?.codePointAt(0);
      if (!codePoint || codePoint === 0) continue;

      const { rects, maxOpaqueCol } = extractMergedRects(
        imgData,
        Math.round(colIdx * cellW),
        Math.round(rowIdx * cellH),
        Math.max(1, Math.round(cellW)),
        Math.max(1, Math.round(cellH)),
      );

      const path = buildCellPath(rects, provider.ascent, BASE_PIXEL_SIZE, BASE_PIXEL_SIZE);
      const advancePixels = maxOpaqueCol >= 0 ? maxOpaqueCol + 2 : Math.max(2, Math.round(cellW / 2));

      glyphMap.set(codePoint, {
        unicode: codePoint,
        advanceWidth: Math.round(advancePixels * BASE_PIXEL_SIZE),
        path,
      });
      added++;
    }
  }
  return added;
}

/**
 * @typedef {Object} Provider
 * @property {Record<string, number>} advances
 * @property {string} type
 *
 * @param {Provider} provider
 * @param {GlyphMap} glyphMap
 * @returns {number}
 */
function processSpaceProvider(provider, glyphMap) {
  let added = 0;
  for (const [charStr, advance] of Object.entries(provider.advances)) {
    const codePoint = [...charStr][0]?.codePointAt(0);
    if (codePoint === undefined) continue;
    glyphMap.set(codePoint, {
      unicode: codePoint,
      advanceWidth: Math.round(advance * BASE_PIXEL_SIZE),
      path: new opentype.Path(),
    });
    added++;
  }
  return added;
}

/**
 *
 *
 * @param {string} fontName
 * @param {Def} def
 * @param {GlyphMap} glyphMap
 * @param {Map<string, ImageData>} pngCache
 * @param {Set<string>} visitedRefs
 * @returns {Promise<void>}
 */
async function collectGlyphs(fontName, def, glyphMap, pngCache, visitedRefs) {
  for (const provider of def.providers ?? []) {
    if (provider.type === "space") {
      const count = processSpaceProvider(provider, glyphMap);
      log(`  [space] ${fontName}: +${count} glifos`);
    } else if (provider.type === "bitmap") {
      const count = await processBitmapProvider(provider, glyphMap, pngCache);
      log(`  [bitmap] ${provider.file}: +${count} glifos`);
    } else if (provider.type === "reference") {
      if (visitedRefs.has(provider.id)) continue;
      visitedRefs.add(provider.id);

      const candidates = REFERENCE_CANDIDATES[provider.id] ?? [];
      const foundName = candidates.find((name) => uploadedFiles.has(name));
      if (!foundName) {
        log(`  [warn] referencia "${provider.id}" no subida (${candidates.join(", ")})`);
        continue;
      }

      const refJson = JSON.parse(await uploadedFiles.get(foundName).text());
      await collectGlyphs(fontName, refJson, glyphMap, pngCache, visitedRefs);
    }
  }
}

/**
 * @param {string} familyName
 * @param {Array<{unicode: number, advanceWidth: number, path: import('./opentype.d.mts').Path}>} glyphs
 * @returns {Font}
 */
function buildFont(familyName, glyphs) {
  /** @type {import('./opentype.d.mts').Path} */
  const notdefPath = new opentype.Path();
  notdefPath.moveTo(100, 0);
  notdefPath.lineTo(100, 700);
  notdefPath.lineTo(600, 700);
  notdefPath.lineTo(600, 0);
  notdefPath.closePath();

  /** @type {import('./opentype.d.mts').Glyph} */
  const notdefGlyph = new opentype.Glyph({
    name: ".notdef",
    unicode: 0,
    advanceWidth: 700,
    path: notdefPath,
  });

  const sorted = [...glyphs].toSorted((a, b) => a.unicode - b.unicode);
  const otGlyphs = [notdefGlyph];

  for (const g of sorted) {
    if (g.unicode === 0) continue;
    const hexCode = g.unicode.toString(16).toUpperCase().padStart(4, "0");
    otGlyphs.push(
      new opentype.Glyph({
        name: `uni${hexCode}`,
        unicode: g.unicode,
        advanceWidth: g.advanceWidth,
        path: g.path,
      }),
    );
  }

  return new opentype.Font({
    familyName,
    styleName: "Regular",
    unitsPerEm: UNITS_PER_EM,
    ascender: 800,
    descender: -200,
    glyphs: otGlyphs,
  });
}

/**
 * @param {{ name: string; size: number; type: string }[]} jsonNames
 */
async function generateAll() {
  const jsonNames = [...uploadedFiles.keys()]
    .filter((f) => f.endsWith(".json") && !INCLUDE_FILES.has(f))
    .sort();

  if (jsonNames.length === 0) {
    log("[error] Sube al menos un JSON principal (alt.json, default.json, illageralt.json, etc.)");
    return;
  }

  const pngCache = new Map();

  for (const fileName of jsonNames) {
    const fontName = fileName.replace(/\.json$/i, "");
    log(`Procesando ${fileName}...`);

    try {
      const def = JSON.parse(await uploadedFiles.get(fileName).text());
      const glyphMap = new Map();
      await collectGlyphs(fontName, def, glyphMap, pngCache, new Set());

      if (glyphMap.size === 0) {
        log(`[skip] ${fontName}: sin glifos`);
        continue;
      }

      const font = buildFont(`Minecraft ${fontName}`, [...glyphMap.values()]);
      const sfntBytes = new Uint8Array(font.toArrayBuffer());
      const woffBytes = new Uint8Array(ttf2woff(sfntBytes).buffer);
      const woff2Bytes = new Uint8Array(await compressWoff2(sfntBytes));

      generatedFonts.push({
        name: fontName,
        glyphCount: glyphMap.size,
        files: {
          [`${fontName}.ttf`]: sfntBytes,
          [`${fontName}.otf`]: sfntBytes,
          [`${fontName}.woff`]: woffBytes,
          [`${fontName}.woff2`]: woff2Bytes,
        },
      });

      log(`[ok] ${fontName}: ${glyphMap.size} glifos compilados`);
    } catch (err) {
      log(`[error] ${fileName}: ${err.message}`);
    }
  }

  renderResults();
}

/**
 * @param {{ name: string; glyphCount: number; files: Record<string, Uint8Array> }[]} generatedFonts
 */
function renderResults() {
  if (generatedFonts.length === 0) return;
  resultsSection.hidden = false;

  resultsGrid.innerHTML = "";
  for (const item of generatedFonts) {
    const card = document.createElement("div");
    card.className = "result-card";

    const linksHtml = Object.entries(item.files)
      .map(([filename, bytes]) => {
        const blob = new Blob([bytes], { type: "application/octet-stream" });
        const url = URL.createObjectURL(blob);
        return `<a class="dl-link" href="${url}" download="${filename}">${filename}</a>`;
      })
      .join("");

    card.innerHTML = `
      <div class="result-meta">
        <strong>Minecraft ${item.name}</strong>
        <span>${item.glyphCount} glifos listos</span>
      </div>
      <div class="download-group">${linksHtml}</div>
    `;
    resultsGrid.appendChild(card);
  }
}

// Drag & drop + input handlers
dropZone.addEventListener("click", () => fileInput.click());
dropZone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    fileInput.click();
  }
});

fileInput.addEventListener("change", () => {
  if (fileInput.files) addFiles(fileInput.files);
  fileInput.value = "";
});

dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("drag-over");
});

dropZone.addEventListener("dragleave", () => {
  dropZone.classList.remove("drag-over");
});

dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("drag-over");
  if (e.dataTransfer?.files) addFiles(e.dataTransfer.files);
});

clearBtn.addEventListener("click", () => {
  uploadedFiles.clear();
  generatedFonts = [];
  renderFileList();
  resultsSection.hidden = true;
  logBox.hidden = true;
  logBox.textContent = "";
});

/**
 * @type {import('jszip.d.mts').JSZip}
 */
async function downloadZip() {
  if (generatedFonts.length === 0) return;
  const zip = new JSZip();
  for (const item of generatedFonts) {
    const folder = zip.folder(item.name);
    for (const [filename, bytes] of Object.entries(item.files)) {
      folder.file(filename, bytes);
    }
  }
  const zipBlob = await zip.generateAsync({ type: "blob" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(zipBlob);
  a.download = "minecraft-fonts.zip";
  a.click();
}

buildBtn.addEventListener("click", generateAll);
downloadAllBtn.addEventListener("click", downloadZip);
