import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, parse } from "node:path";
import opentype from "opentype.js";
import { PNG } from "pngjs";
import ttf2woff from "ttf2woff";
import ttf2woff2 from "ttf2woff2";

const DATA_DIR = join(import.meta.dir, "data");
const ASSETS_DIR = join(import.meta.dir, "assets");
const DIST_DIR = join(import.meta.dir, "dist");

const UNITS_PER_EM = 1000;
const BASE_PIXEL_SIZE = 100;

// Auxiliary include/fragment JSON files that should only be resolved via "reference"
const INCLUDE_FILES = new Set(["space.json", "unifont.json", "default_2.json"]);

// Map reference ids (e.g. "minecraft:include/space") to candidate filenames in ./data
const REFERENCE_CANDIDATES: Record<string, string[]> = {
  "minecraft:include/space": ["space.json"],
  "minecraft:include/default": ["default_2.json", "default.json"],
  "minecraft:include/unifont": ["unifont.json"],
};

async function loadJsonFile<T>(filePath: string): Promise<T> {
  const raw = await readFile(filePath, "utf8");
  return JSON.parse(raw) as T;
}

async function resolveExistingFile(candidates: string[]): Promise<string | null> {
  for (const name of candidates) {
    const fullPath = join(DATA_DIR, name);
    if (await Bun.file(fullPath).exists()) {
      return fullPath;
    }
  }
  return null;
}

async function resolveAssetPng(minecraftFile: string): Promise<string> {
  const fileName = basename(minecraftFile);
  const directPath = join(ASSETS_DIR, fileName);
  if (await Bun.file(directPath).exists()) {
    return directPath;
  }

  if (await Bun.file(ASSETS_DIR).exists()) {
    const entries = await readdir(ASSETS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const nested = join(ASSETS_DIR, entry.name, fileName);
        if (await Bun.file(nested).exists()) {
          return nested;
        }
      }
    }
  }

  throw new Error(
    `PNG asset not found for "${minecraftFile}" (expected "${fileName}" inside "${ASSETS_DIR}")`,
  );
}

function decodePng(buffer: Buffer): PNG {
  return PNG.sync.read(buffer);
}

function isPixelOpaque(png: PNG, x: number, y: number): boolean {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) {
    return false;
  }
  const idx = (png.width * y + x) * 4;
  const alpha = png.data[idx + 3] ?? 0;
  return alpha > 16;
}

// Merge opaque pixels in a cell into larger horizontal/vertical rectangles
function extractMergedRects(
  png: PNG,
  cellX: number,
  cellY: number,
  cellW: number,
  cellH: number,
): { rects: Rect[]; maxOpaqueCol: number } {
  const grid: boolean[][] = Array.from({ length: cellH }, (_, py) =>
    Array.from({ length: cellW }, (_, px) =>
      isPixelOpaque(png, cellX + px, cellY + py),
    ),
  );

  let maxOpaqueCol = -1;
  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      if (grid[y]?.[x] && x > maxOpaqueCol) {
        maxOpaqueCol = x;
      }
    }
  }

  const visited: boolean[][] = Array.from({ length: cellH }, () =>
    Array.from({ length: cellW }, () => false),
  );
  const rects: Rect[] = [];

  for (let y = 0; y < cellH; y++) {
    for (let x = 0; x < cellW; x++) {
      if (!grid[y]?.[x] || visited[y]?.[x]) {
        continue;
      }

      let w = 1;
      while (x + w < cellW && grid[y]?.[x + w] && !visited[y]?.[x + w]) {
        w++;
      }

      let h = 1;
      while (y + h < cellH) {
        let fullRow = true;
        for (let dx = 0; dx < w; dx++) {
          if (!grid[y + h]?.[x + dx] || visited[y + h]?.[x + dx]) {
            fullRow = false;
            break;
          }
        }
        if (!fullRow) break;
        h++;
      }

      for (let dy = 0; dy < h; dy++) {
        for (let dx = 0; dx < w; dx++) {
          visited[y + dy]![x + dx] = true;
        }
      }

      rects.push({ x, y, w, h });
    }
  }

  return { rects, maxOpaqueCol };
}

function buildCellPath(
  rects: Rect[],
  ascent: number,
  scaleX: number,
  scaleY: number,
): opentype.Path {
  const path = new opentype.Path();

  for (const r of rects) {
    // Convert top-down bitmap coordinates to typographic coordinates (baseline at y = 0)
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

async function processBitmapProvider(
  provider: BitmapProvider,
  glyphMap: Map<number, BuiltGlyph>,
  pngCache: Map<string, PNG>,
): Promise<number> {
  const pngPath = await resolveAssetPng(provider.file);
  let png = pngCache.get(pngPath);
  if (!png) {
    const rawPng = await readFile(pngPath);
    png = decodePng(rawPng);
    pngCache.set(pngPath, png);
  }

  const rows = provider.chars.length;
  const cols = Math.max(...provider.chars.map((row) => [...row].length), 1);

  const cellW = png.width / cols;
  const cellH = provider.height ?? png.height / rows;
  const scaleX = BASE_PIXEL_SIZE;
  const scaleY = BASE_PIXEL_SIZE;
  const ascent = provider.ascent;

  let added = 0;

  for (let rowIdx = 0; rowIdx < rows; rowIdx++) {
    const rowString = provider.chars[rowIdx] ?? "";
    const codePoints = [...rowString];

    for (let colIdx = 0; colIdx < codePoints.length; colIdx++) {
      const ch = codePoints[colIdx];
      if (!ch) continue;

      const codePoint = ch.codePointAt(0);
      if (!codePoint || codePoint === 0) continue;

      const cellX = Math.round(colIdx * cellW);
      const cellY = Math.round(rowIdx * cellH);
      const intCellW = Math.max(1, Math.round(cellW));
      const intCellH = Math.max(1, Math.round(cellH));

      const { rects, maxOpaqueCol } = extractMergedRects(
        png,
        cellX,
        cellY,
        intCellW,
        intCellH,
      );

      const path = buildCellPath(rects, ascent, scaleX, scaleY);
      const advancePixels =
        maxOpaqueCol >= 0 ? maxOpaqueCol + 2 : Math.max(2, Math.round(cellW / 2));
      const advanceWidth = Math.round(advancePixels * scaleX);

      glyphMap.set(codePoint, {
        unicode: codePoint,
        advanceWidth,
        path,
      });
      added++;
    }
  }

  return added;
}

function processSpaceProvider(
  provider: SpaceProvider,
  glyphMap: Map<number, BuiltGlyph>,
): number {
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

async function collectGlyphs(
  fontName: string,
  def: FontDefinition,
  glyphMap: Map<number, BuiltGlyph>,
  pngCache: Map<string, PNG>,
  visitedRefs: Set<string>,
): Promise<void> {
  for (const provider of def.providers) {
    if (provider.type === "space") {
      const count = processSpaceProvider(provider, glyphMap);
      console.log(`  [space] ${fontName}: +${count} glyphs`);
    } else if (provider.type === "bitmap") {
      const count = await processBitmapProvider(provider, glyphMap, pngCache);
      console.log(`  [bitmap] ${provider.file}: +${count} glyphs`);
    } else if (provider.type === "reference") {
      if (visitedRefs.has(provider.id)) continue;
      visitedRefs.add(provider.id);

      const candidates = REFERENCE_CANDIDATES[provider.id];
      if (!candidates) {
        console.warn(`  [warn] unknown reference "${provider.id}" in ${fontName}`);
        continue;
      }

      const refPath = await resolveExistingFile(candidates);
      if (!refPath) {
        console.warn(
          `  [warn] reference "${provider.id}" not found in ./data (${candidates.join(", ")})`,
        );
        continue;
      }

      console.log(`  [ref] ${provider.id} -> ${basename(refPath)}`);
      const refDef = await loadJsonFile<FontDefinition>(refPath);
      await collectGlyphs(fontName, refDef, glyphMap, pngCache, visitedRefs);
    }
  }
}

function buildFont(familyName: string, glyphs: BuiltGlyph[]): opentype.Font {
  const notdefPath = new opentype.Path();
  notdefPath.moveTo(100, 0);
  notdefPath.lineTo(100, 700);
  notdefPath.lineTo(600, 700);
  notdefPath.lineTo(600, 0);
  notdefPath.closePath();

  notdefPath.moveTo(200, 100);
  notdefPath.lineTo(500, 100);
  notdefPath.lineTo(500, 600);
  notdefPath.lineTo(200, 600);
  notdefPath.closePath();

  const notdefGlyph = new opentype.Glyph({
    name: ".notdef",
    unicode: 0,
    advanceWidth: 700,
    path: notdefPath,
  });

  const sorted = [...glyphs].sort((a, b) => a.unicode - b.unicode);
  const otGlyphs: opentype.Glyph[] = [notdefGlyph];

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

async function exportFormats(baseName: string, font: opentype.Font): Promise<void> {
  const sfntArrayBuffer = font.toArrayBuffer();
  const sfntBuffer = Buffer.from(sfntArrayBuffer);

  const woffData = ttf2woff(new Uint8Array(sfntBuffer));
  const woffBuffer = Buffer.from(woffData.buffer);

  const woff2Buffer = Buffer.from(ttf2woff2(sfntBuffer));

  await Promise.all([
    writeFile(join(DIST_DIR, `${baseName}.ttf`), sfntBuffer),
    writeFile(join(DIST_DIR, `${baseName}.otf`), sfntBuffer),
    writeFile(join(DIST_DIR, `${baseName}.woff`), woffBuffer),
    writeFile(join(DIST_DIR, `${baseName}.woff2`), woff2Buffer),
  ]);
}

async function main(): Promise<void> {
  await mkdir(DIST_DIR, { recursive: true });

  const entries = await readdir(DATA_DIR);
  const fontFiles = entries
    .filter((f) => f.endsWith(".json") && !INCLUDE_FILES.has(f))
    .sort();

  const pngCache = new Map<string, PNG>();

  for (const fileName of fontFiles) {
    const fontName = parse(fileName).name;
    const fullPath = join(DATA_DIR, fileName);
    console.log(`\nProcessing ${fileName} -> "${fontName}"`);

    try {
      const def = await loadJsonFile<FontDefinition>(fullPath);
      const glyphMap = new Map<number, BuiltGlyph>();
      const visitedRefs = new Set<string>();

      await collectGlyphs(fontName, def, glyphMap, pngCache, visitedRefs);

      if (glyphMap.size === 0) {
        console.log(`[skip] ${fileName}: no glyphs found`);
        continue;
      }

      const font = buildFont(`Minecraft ${fontName}`, [...glyphMap.values()]);
      await exportFormats(fontName, font);
      console.log(
        `[ok] ${fontName} (${glyphMap.size} glyphs) -> .ttf, .otf, .woff, .woff2`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[error] ${fileName}: ${message}`);
    }
  }
}

await main();
