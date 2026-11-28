declare global {
  interface BitmapProvider {
    type: "bitmap";
    file: string;
    ascent: number;
    height?: number;
    chars: string[];
  }

  interface SpaceProvider {
    type: "space";
    advances: Record<string, number>;
  }

  interface ReferenceProvider {
    type: "reference";
    id: string;
    filter?: {
      uniform?: boolean;
    };
  }

  type FontProvider = BitmapProvider | SpaceProvider | ReferenceProvider;

  interface FontDefinition {
    providers: FontProvider[];
  }

  interface Rect {
    x: number;
    y: number;
    w: number;
    h: number;
  }

  interface BuiltGlyph {
    unicode: number;
    advanceWidth: number;
    path: opentype.Path;
  }

}

export { }
