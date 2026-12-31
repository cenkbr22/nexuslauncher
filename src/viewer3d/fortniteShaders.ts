import * as THREE from "three";
import type { HideElementsFix, MaterialFix } from "./types";

const MAX_TEX_DIM = 2048;
let globalAnisotropy = 8;

export function setGlobalTextureAnisotropy(maxAniso: number): void {
  globalAnisotropy = Math.max(1, Math.min(16, Math.floor(maxAniso || 8)));
}
const TEX_SLOTS = [
  "map",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
  "emissiveMap",
  "aoMap",
  "alphaMap",
  "bumpMap",
] as const;

export const sharedCelLightDirView = {
  value: new THREE.Vector3(0.45, 0.55, 0.7).normalize(),
};
export const sharedHoloTime = { value: 0 };

let dummyFaceTex: THREE.CanvasTexture | null = null;
function getDummyFaceTex(): THREE.CanvasTexture {
  if (dummyFaceTex) return dummyFaceTex;
  const c = document.createElement("canvas");
  c.width = 2;
  c.height = 2;
  const t = new THREE.CanvasTexture(c);
  t.flipY = false;
  t.userData.__sharedTex = true;
  t.needsUpdate = true;
  dummyFaceTex = t;
  return t;
}

const texCache = new Map<string, Promise<THREE.Texture | null>>();
const eyeShellTexCache = new Map<string, THREE.CanvasTexture>();

export function resolveSidecarUrl(
  baseUrl: string,
  relOrAbs?: string | null
): string | null {
  if (!relOrAbs) return null;
  if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = relOrAbs.startsWith("/") ? relOrAbs : `/${relOrAbs}`;
  return `${cleanBase}${cleanPath}`;
}

export function clearSharedTextureCaches(): void {
  for (const [, p] of texCache.entries()) {
    Promise.resolve(p)
      .then((tex) => {
        if (tex && tex !== dummyFaceTex) {
          try {
            tex.dispose();
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {});
  }
  texCache.clear();
  for (const tex of eyeShellTexCache.values()) {
    try {
      tex.dispose();
    } catch {
      // ignore
    }
  }
  eyeShellTexCache.clear();
}

function pruneTexCache(maxEntries = 96): void {
  if (texCache.size <= maxEntries) return;
  for (const [k, p] of texCache.entries()) {
    if (texCache.size <= maxEntries) break;
    texCache.delete(k);
    Promise.resolve(p)
      .then((tex) => {
        if (tex && tex !== dummyFaceTex) {
          try {
            tex.dispose();
          } catch {
            // ignore
          }
        }
      })
      .catch(() => {});
  }
}

function loadImageEl(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function linearToSrgbByte(v: number): number {
  const c = Math.max(0, Math.min(1, v));
  const s =
    c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, s)) * 255);
}

function downscaleImageToCanvas(
  img: HTMLImageElement | HTMLCanvasElement | ImageBitmap | null | undefined,
  maxDim = MAX_TEX_DIM
): HTMLCanvasElement | null {
  if (!img) return null;
  const nw =
    "naturalWidth" in img && img.naturalWidth ? img.naturalWidth : img.width;
  const nh =
    "naturalHeight" in img && img.naturalHeight
      ? img.naturalHeight
      : img.height;
  if (!nw || !nh || (nw <= maxDim && nh <= maxDim)) return null;
  const scale = maxDim / Math.max(nw, nh);
  const w = Math.max(1, Math.round(nw * scale));
  const h = Math.max(1, Math.round(nh * scale));
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img as CanvasImageSource, 0, 0, w, h);
  return c;
}

export function downscaleEmbeddedSceneTextures(
  rootObj: THREE.Object3D,
  maxDim = MAX_TEX_DIM
): void {
  const seen = new Set<THREE.Texture>();
  rootObj.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      const std = mat as unknown as Record<string, THREE.Texture | null | undefined>;
      for (const slot of TEX_SLOTS) {
        const tex = std[slot];
        if (!tex || seen.has(tex) || tex.userData?.__downscaled) continue;
        seen.add(tex);
        const shrunk = downscaleImageToCanvas(
          tex.image as HTMLImageElement | HTMLCanvasElement | ImageBitmap | null | undefined,
          maxDim
        );
        if (shrunk) {
          tex.image = shrunk;
          tex.userData.__downscaled = true;
        }
        tex.anisotropy = globalAnisotropy;
        tex.needsUpdate = true;
      }
    }
  });
}

function loadFlipbookCellTexture(
  url: string,
  subImages = 3,
  cellIndex = 0,
  isSrgb = true,
  subRows?: number
): Promise<THREE.Texture | null> {
  const cols = Math.max(1, subImages | 0);
  const rows = Math.max(1, (subRows ?? subImages) | 0);
  const key = `fb|${url}|${cols}x${rows}|${cellIndex}|${isSrgb ? 1 : 0}`;
  const cached = texCache.get(key);
  if (cached) return cached;
  pruneTexCache();
  const p = (async () => {
    const img = await loadImageEl(url);
    if (!img) return null;
    const cw = Math.max(1, Math.floor(img.naturalWidth / cols));
    const ch = Math.max(1, Math.floor(img.naturalHeight / rows));
    const col = cellIndex % cols;
    const row = Math.floor(cellIndex / cols) % rows;
    const canvas = document.createElement("canvas");
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(img, col * cw, row * ch, cw, ch, 0, 0, cw, ch);
    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = false;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.colorSpace = isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    tex.userData.__sharedTex = true;
    tex.needsUpdate = true;
    return tex;
  })();
  texCache.set(key, p);
  return p;
}

function loadSrgbTexture(
  url: string,
  clamp = false,
  repeat = false,
  preserveZeroAlphaRgb = false
): Promise<THREE.Texture | null> {
  const key = `srgb|${clamp ? 1 : 0}|${repeat ? 1 : 0}|${preserveZeroAlphaRgb ? 1 : 0}|${url}`;
  const cached = texCache.get(key);
  if (cached) return cached;
  pruneTexCache();
  const p = (async () => {
    let tex: THREE.Texture | null = null;
    if (typeof createImageBitmap === "function") {
      try {
        const resp = await fetch(url);
        if (resp.ok) {
          const blob = await resp.blob();
          const bmp = await createImageBitmap(blob, {
            premultiplyAlpha: "none",
            colorSpaceConversion: "none",
          });
          const shrunk = preserveZeroAlphaRgb ? null : downscaleImageToCanvas(bmp);
          if (shrunk) {
            bmp.close?.();
            tex = new THREE.CanvasTexture(shrunk);
          } else {
            tex = new THREE.Texture(bmp);
          }
          tex.premultiplyAlpha = false;
        }
      } catch {
        tex = null;
      }
    }
    if (!tex) {
      const img = await loadImageEl(url);
      if (!img) return null;
      const shrunk = preserveZeroAlphaRgb ? null : downscaleImageToCanvas(img);
      tex = shrunk ? new THREE.CanvasTexture(shrunk) : new THREE.Texture(img);
      tex.premultiplyAlpha = false;
    }
    tex.flipY = false;
    if (repeat) {
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
    } else if (clamp) {
      tex.wrapS = THREE.ClampToEdgeWrapping;
      tex.wrapT = THREE.ClampToEdgeWrapping;
    }
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = globalAnisotropy;
    tex.userData.__sharedTex = true;
    tex.needsUpdate = true;
    return tex;
  })();
  texCache.set(key, p);
  return p;
}

function loadLinearTexture(
  url: string,
  repeat = false
): Promise<THREE.Texture | null> {
  const key = `lin|${repeat ? 1 : 0}|${url}`;
  const cached = texCache.get(key);
  if (cached) return cached;
  pruneTexCache();
  const p = (async () => {
    let tex: THREE.Texture | null = null;
    if (typeof createImageBitmap === "function") {
      try {
        const resp = await fetch(url);
        if (resp.ok) {
          const blob = await resp.blob();
          const bmp = await createImageBitmap(blob, {
            premultiplyAlpha: "none",
            colorSpaceConversion: "none",
          });
          const shrunk = downscaleImageToCanvas(bmp);
          if (shrunk) {
            bmp.close?.();
            tex = new THREE.CanvasTexture(shrunk);
          } else {
            tex = new THREE.Texture(bmp);
          }
        }
      } catch {
        tex = null;
      }
    }
    if (!tex) {
      const img = await loadImageEl(url);
      if (!img) return null;
      const shrunk = downscaleImageToCanvas(img);
      tex = shrunk
        ? new THREE.CanvasTexture(shrunk)
        : new THREE.Texture(img);
    }
    tex.flipY = false;
    tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
    tex.colorSpace = THREE.NoColorSpace;
    tex.anisotropy = globalAnisotropy;
    tex.userData.__sharedTex = true;
    tex.needsUpdate = true;
    return tex;
  })();
  texCache.set(key, p);
  return p;
}

let _srmGl: WebGLRenderingContext | null | undefined;
function getSrmReadbackGl(): WebGLRenderingContext | null {
  if (_srmGl !== undefined) return _srmGl;
  try {
    const c = document.createElement("canvas");
    c.width = 4;
    c.height = 4;
    _srmGl =
      (c.getContext("webgl2", { preserveDrawingBuffer: false, antialias: false }) as WebGLRenderingContext | null) ||
      (c.getContext("webgl", { preserveDrawingBuffer: false, antialias: false }) as WebGLRenderingContext | null);
  } catch {
    _srmGl = null;
  }
  return _srmGl;
}

async function readUnpremultipliedRgba(
  url: string
): Promise<{ data: Uint8Array; width: number; height: number } | null> {
  if (typeof createImageBitmap !== "function") return null;
  const gl = getSrmReadbackGl();
  if (!gl) return null;
  try {
    const resp = await fetch(url);
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob, {
      premultiplyAlpha: "none",
      colorSpaceConversion: "none",
    });
    const w = bmp.width;
    const h = bmp.height;
    if (!w || !h) {
      bmp.close();
      return null;
    }
    const tex = gl.createTexture();
    const fb = gl.createFramebuffer();
    if (!tex || !fb) {
      if (tex) gl.deleteTexture(tex);
      if (fb) gl.deleteFramebuffer(fb);
      bmp.close();
      return null;
    }
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    bmp.close();

    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const out = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.deleteFramebuffer(fb);
    gl.deleteTexture(tex);
    return { data: out, width: w, height: h };
  } catch {
    return null;
  }
}

function loadSrmTexture(
  url: string,
  swapGB: boolean,
  roughMult = 1.0
): Promise<THREE.Texture | null> {
  const rmKey = Math.round(roughMult * 100);
  const key = `srm|${url}|${swapGB ? 1 : 0}|${rmKey}`;
  const cached = texCache.get(key);
  if (cached) return cached;
  pruneTexCache();
  const p = (async () => {
    // Decode unpremultiplied RGBA via WebGL so Chapter 7 SRMO maps with A=0 (unused/AO)
    // NEVER lose their G (Roughness) & B (Metallic) channels to Canvas2D alpha premultiplication!
    const raw = await readUnpremultipliedRgba(url);
    if (raw) {
      const srcW = raw.width;
      const srcH = raw.height;
      const scale = Math.min(1, MAX_TEX_DIM / Math.max(srcW, srcH, 1));
      const w = Math.max(1, Math.round(srcW * scale));
      const h = Math.max(1, Math.round(srcH * scale));
      const out = new Uint8Array(w * h * 4);
      const src = raw.data;
      // Universal guard: classic UE4/FN SRM packs R=Spec, G=Metallic, B=Roughness (not G=Rough, B=Metal).
      // When srmSwapGB wasn't flagged by exporter, G is ~0 across the entire map while B is roughness (~100-230),
      // causing oiled/mirror-chrome artifacts on outfits like all 14 Placeholder skins!
      let autoSwap = swapGB;
      if (!autoSwap) {
        let gSum = 0, bSum = 0, zeroG = 0, cnt = 0;
        const step = Math.max(1, Math.floor((w * h) / 2048));
        for (let idx = 0; idx < w * h; idx += step) {
          const sy2 = Math.min(srcH - 1, Math.floor((Math.floor(idx / w) * srcH) / h));
          const sx2 = Math.min(srcW - 1, Math.floor(((idx % w) * srcW) / w));
          const si2 = (sy2 * srcW + sx2) * 4;
          const gv = src[si2 + 1];
          gSum += gv;
          bSum += src[si2 + 2];
          if (gv < 8) zeroG++;
          cnt++;
        }
        if (cnt > 0 && bSum / cnt > 85 && (gSum / cnt < 18 || zeroG / cnt > 0.60)) {
          autoSwap = true;
        }
      }
      for (let y = 0; y < h; y++) {
        const sy = Math.min(srcH - 1, Math.floor((y * srcH) / h));
        for (let x = 0; x < w; x++) {
          const sx = Math.min(srcW - 1, Math.floor((x * srcW) / w));
          const si = (sy * srcW + sx) * 4;
          const di = (y * w + x) * 4;
          let rough = autoSwap ? src[si + 2] : src[si + 1];
          const met = autoSwap ? src[si + 1] : src[si + 2];
          const specFactor = src[si] / 255;
          if (met < 80) {
            const specLift = Math.max(0, 0.48 - specFactor) * 42;
            rough = Math.min(255, Math.max(76, Math.round((rough + specLift) * roughMult)));
          }
          out[di] = src[si];
          out[di + 1] = rough;
          out[di + 2] = met;
          out[di + 3] = 255;
        }
      }
      const tex = new THREE.DataTexture(out, w, h, THREE.RGBAFormat);
      tex.flipY = false;
      tex.colorSpace = THREE.NoColorSpace;
      tex.generateMipmaps = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.anisotropy = globalAnisotropy;
      tex.userData.__sharedTex = true;
      tex.needsUpdate = true;
      return tex;
    }

    const img = await loadImageEl(url);
    if (!img) return null;
    const scale = Math.min(
      1,
      MAX_TEX_DIM / Math.max(img.naturalWidth, img.naturalHeight, 1)
    );
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const idata = ctx.getImageData(0, 0, w, h);
    const d = idata.data;
    let autoSwapC = swapGB;
    if (!autoSwapC) {
      let gSum = 0, bSum = 0, zeroG = 0, cnt = 0;
      const pxCount = w * h;
      const step = Math.max(1, Math.floor(pxCount / 2048));
      for (let idx = 0; idx < pxCount; idx += step) {
        const pi = idx * 4;
        const gv = d[pi + 1];
        gSum += gv;
        bSum += d[pi + 2];
        if (gv < 8) zeroG++;
        cnt++;
      }
      if (cnt > 0 && bSum / cnt > 85 && (gSum / cnt < 18 || zeroG / cnt > 0.60)) {
        autoSwapC = true;
      }
    }
    for (let i = 0; i < d.length; i += 4) {
      let rough = autoSwapC ? d[i + 2] : d[i + 1];
      const met = autoSwapC ? d[i + 1] : d[i + 2];
      const specFactor = d[i] / 255;
      if (met < 80) {
        const specLift = Math.max(0, 0.48 - specFactor) * 42;
        rough = Math.min(255, Math.max(76, Math.round((rough + specLift) * roughMult)));
      }
      d[i + 1] = rough;
      d[i + 2] = met;
      d[i + 3] = 255;
    }
    ctx.putImageData(idata, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.anisotropy = globalAnisotropy;
    tex.userData.__sharedTex = true;
    tex.needsUpdate = true;
    return tex;
  })();
  texCache.set(key, p);
  return p;
}

function buildHairCardTexture(
  maskUrl: string,
  linearRgb: number[]
): Promise<THREE.Texture | null> {
  const key = `hair|${maskUrl}|${linearRgb.map((n) => n.toFixed(4)).join(",")}`;
  const cached = texCache.get(key);
  if (cached) return cached;
  pruneTexCache();
  const p = (async () => {
    const img = await loadImageEl(maskUrl);
    if (!img) return null;
    const rB = linearToSrgbByte(linearRgb[0]);
    const gB = linearToSrgbByte(linearRgb[1]);
    const bB = linearToSrgbByte(linearRgb[2]);
    const scale = Math.min(
      1,
      MAX_TEX_DIM / Math.max(img.naturalWidth, img.naturalHeight, 1)
    );
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const idata = ctx.getImageData(0, 0, w, h);
    const d = idata.data;
    for (let i = 0; i < d.length; i += 4) {
      const strandAlpha = d[i + 3];
      const shade = 0.72 + 0.28 * (d[i + 1] / 255);
      d[i] = Math.min(255, Math.round(rB * shade));
      d[i + 1] = Math.min(255, Math.round(gB * shade));
      d[i + 2] = Math.min(255, Math.round(bB * shade));
      d[i + 3] = strandAlpha;
    }
    ctx.putImageData(idata, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = false;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = globalAnisotropy;
    tex.userData.__sharedTex = true;
    tex.needsUpdate = true;
    return tex;
  })();
  texCache.set(key, p);
  return p;
}

function buildChar2026EyeShellTexture(
  shadowMultiply = 0.37,
  topShadowRadius = 0.75,
  innerShadowRadius = 0.27
): THREE.CanvasTexture | null {
  const sm = Math.max(0.1, Math.min(0.75, shadowMultiply));
  const tr = Math.max(0.25, Math.min(0.95, topShadowRadius));
  const ir = Math.max(0.1, Math.min(0.55, innerShadowRadius));
  const key = `eyeshell_v1|${sm.toFixed(3)}|${tr.toFixed(3)}|${ir.toFixed(3)}`;
  const existing = eyeShellTexCache.get(key);
  if (existing) return existing;
  const size = 256;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  const idata = ctx.createImageData(size, size);
  const d = idata.data;

  const smoothstep = (e0: number, e1: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - e0) / Math.max(1e-5, e1 - e0)));
    return t * t * (3 - 2 * t);
  };

  // Canonical Char2026 Eyeshell UV:
  // v = 0 -> upper eyelid, v = 1 -> lower eyelid, u = 1 -> inner tear duct, u = 0 -> outer corner.
  // Fade strictly to 0 along the very outer UV rim so the shell never leaves a seam on eyelid skin.
  const topSpan = 0.16 + tr * 0.34;
  const innerSpan = 0.1 + ir * 0.45;
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    const borderV = smoothstep(0.03, 0.14, v) * smoothstep(0.97, 0.85, v);
    const topAo = 1.0 - smoothstep(0.09, 0.09 + topSpan, v);
    const lowerLidAo = smoothstep(0.78, 0.92, v) * 0.24;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      const borderU = smoothstep(0.03, 0.13, u) * smoothstep(0.97, 0.87, u);
      const innerAo = smoothstep(1.0 - innerSpan, 0.94, u) * 0.42;
      const outerAo = (1.0 - smoothstep(0.06, 0.22, u)) * 0.32;
      const rawAo = Math.max(topAo * topAo * 1.28, innerAo, outerAo, lowerLidAo);
      const alpha = Math.max(
        0,
        Math.min(0.68, rawAo * sm * 1.58 * borderU * borderV)
      );
      const idx = (y * size + x) * 4;
      // Subtle warm-neutral skin-occluded eyelid shadow color
      d[idx] = 24;
      d[idx + 1] = 15;
      d[idx + 2] = 18;
      d[idx + 3] = Math.round(alpha * 255);
    }
  }
  ctx.putImageData(idata, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.flipY = false;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.userData.__sharedTex = true;
  tex.needsUpdate = true;
  eyeShellTexCache.set(key, tex);
  return tex;
}

function loadCleanEyelashMaskTexture(
  url: string,
  linearRgb?: number[] | null
): Promise<THREE.Texture | null> {
  const col =
    Array.isArray(linearRgb) && linearRgb.length >= 3
      ? linearRgb
      : [0.025, 0.022, 0.02];
  const key = `lashcard|${url}|${col.map((n) => n.toFixed(3)).join(",")}`;
  const cached = texCache.get(key);
  if (cached) return cached;
  pruneTexCache();
  const p = (async () => {
    const img = await loadImageEl(url);
    if (!img) return null;
    const scale = Math.min(
      1,
      MAX_TEX_DIM / Math.max(img.naturalWidth, img.naturalHeight, 1)
    );
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const idata = ctx.getImageData(0, 0, w, h);
    const d = idata.data;
    let opaqueCount = 0;
    const sampleStep = Math.max(4, Math.floor(d.length / 4000) * 4);
    let totalSamples = 0;
    for (let i = 0; i < d.length; i += sampleStep) {
      totalSamples++;
      if (d[i + 3] >= 120) opaqueCount++;
    }
    const useRAsAlpha = totalSamples > 0 && opaqueCount / totalSamples > 0.92;
    const rB = Math.max(10, Math.min(255, linearToSrgbByte(col[0])));
    const gB = Math.max(9, Math.min(255, linearToSrgbByte(col[1])));
    const bB = Math.max(8, Math.min(255, linearToSrgbByte(col[2])));
    for (let i = 0; i < d.length; i += 4) {
      const a = useRAsAlpha ? Math.max(d[i], d[i + 1]) : d[i + 3];
      d[i] = rB;
      d[i + 1] = gB;
      d[i + 2] = bB;
      d[i + 3] = a;
    }
    ctx.putImageData(idata, 0, 0);
    const tex = new THREE.CanvasTexture(canvas);
    tex.flipY = false;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = globalAnisotropy;
    tex.userData.__sharedTex = true;
    tex.needsUpdate = true;
    return tex;
  })();
  texCache.set(key, p);
  return p;
}

function buildCleanEyelashTexture(
  origTex: THREE.Texture
): THREE.CanvasTexture | null {
  const img = origTex?.image as
    | HTMLImageElement
    | HTMLCanvasElement
    | undefined;
  if (!img || !img.width || !img.height) return null;
  const w = img.width;
  const h = img.height;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, w, h);
  const idata = ctx.getImageData(0, 0, w, h);
  const d = idata.data;
  let opaqueCount = 0;
  const sampleStep = Math.max(4, Math.floor(d.length / 4000) * 4);
  let totalSamples = 0;
  for (let i = 0; i < d.length; i += sampleStep) {
    totalSamples++;
    if (d[i + 3] >= 120) opaqueCount++;
  }
  const useRAsAlpha = totalSamples > 0 && opaqueCount / totalSamples > 0.92;
  for (let i = 0; i < d.length; i += 4) {
    const a = useRAsAlpha ? d[i] : d[i + 3];
    d[i] = 22;
    d[i + 1] = 17;
    d[i + 2] = 14;
    d[i + 3] = a;
  }
  ctx.putImageData(idata, 0, 0);
  const tex = new THREE.CanvasTexture(canvas);
  tex.flipY = origTex.flipY;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function maskEmissiveTextureByUvBox(
  tex: THREE.Texture,
  box: number[]
): THREE.Texture {
  const img = tex?.image as HTMLImageElement | HTMLCanvasElement | undefined;
  if (!img || !img.width || !img.height || box.length < 4) return tex;
  const w = img.width;
  const h = img.height;
  const u0 = Math.max(0, Math.min(1, box[0]));
  const v0 = Math.max(0, Math.min(1, box[1]));
  const u1 = Math.max(u0, Math.min(1, box[2]));
  const v1 = Math.max(v0, Math.min(1, box[3]));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return tex;
  ctx.fillStyle = "#000000";
  ctx.fillRect(0, 0, w, h);
  const rx = Math.floor(u0 * w);
  const ry = Math.floor(v0 * h);
  const rw = Math.max(1, Math.ceil((u1 - u0) * w));
  const rh = Math.max(1, Math.ceil((v1 - v0) * h));
  ctx.drawImage(img, rx, ry, rw, rh, rx, ry, rw, rh);
  const out = new THREE.CanvasTexture(canvas);
  out.flipY = tex.flipY;
  out.wrapS = tex.wrapS;
  out.wrapT = tex.wrapT;
  out.colorSpace = tex.colorSpace || THREE.SRGBColorSpace;
  out.needsUpdate = true;
  return out;
}

function isTextureMonochrome(tex: THREE.Texture | null): boolean {
  const img = tex?.image as HTMLImageElement | HTMLCanvasElement | undefined;
  if (!img || !img.width || !img.height) return false;
  const c = document.createElement("canvas");
  c.width = 32;
  c.height = 32;
  const ctx = c.getContext("2d");
  if (!ctx) return false;
  ctx.drawImage(img, 0, 0, 32, 32);
  const d = ctx.getImageData(0, 0, 32, 32).data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] < 20) continue;
    if (
      Math.abs(d[i] - d[i + 1]) > 22 ||
      Math.abs(d[i + 1] - d[i + 2]) > 22
    ) {
      return false;
    }
  }
  return true;
}

function detectMaskHasGreen(tex: THREE.Texture | null): boolean {
  const img = tex?.image as HTMLImageElement | HTMLCanvasElement | undefined;
  if (!img || !img.width || !img.height) return true;
  const c = document.createElement("canvas");
  c.width = 32;
  c.height = 32;
  const ctx = c.getContext("2d");
  if (!ctx) return true;
  ctx.drawImage(img, 0, 0, 32, 32);
  const d = ctx.getImageData(0, 0, 32, 32).data;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 1] > 16) return true;
  }
  return false;
}

function getHideColorAttr(
  geometry: THREE.BufferGeometry
): THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null {
  if (!geometry?.attributes) return null;
  return (
    geometry.attributes._ue_color_0 ||
    geometry.attributes._UE_COLOR_0 ||
    geometry.attributes.color ||
    null
  );
}

// Universal Fortnite Ch6/S42 multi-expression 3D face selector:
// Some cel-shaded heads/eyebrows pack multiple expression brows in VC.R (discrete 0.05 bins like [2,3,4,7,9,10])
// and/or multiple eyelids/lashes in VC.G (discrete bins like [2..9]) while marking skin/hair white [1,1,1].
// Keep only the single neutral/open-eye bin per discrete channel and discard the stacked unused poses.
function detectAutoMultiExprHide(
  geometry: THREE.BufferGeometry,
  matName: string
): MaterialFix["hideElements"] | null {
  if (!/head|eyebrow|brow/i.test(matName)) return null;
  const attr = getHideColorAttr(geometry);
  if (!attr || attr.count < 16) return null;
  const rBins = new Set<number>();
  const gBins = new Set<number>();
  const bBins = new Set<number>();
  for (let i = 0; i < attr.count; i++) {
    const r = attr.getX(i);
    const g = attr.getY(i);
    const b = attr.getZ(i);
    if (r > 0.9 && g > 0.9 && b > 0.9) continue; // white = face/skin/hair
    const ir = Math.round(Math.min(1, Math.max(0, r)) * 20);
    const ig = Math.round(Math.min(1, Math.max(0, g)) * 20);
    const ib = Math.round(Math.min(1, Math.max(0, b)) * 20);
    if (ir > 0 && ir < 19 && ig === 0 && ib === 0) rBins.add(ir);
    if (ig > 0 && ig < 19 && ir === 0 && ib === 0) gBins.add(ig);
    if (ib > 0 && ib < 19 && ir === 0 && ig === 0) bBins.add(ib);
  }
  const hasMultiR = rBins.size >= 2 && rBins.size <= 10;
  const hasMultiG = gBins.size >= 2 && gBins.size <= 10;
  if (!hasMultiR && !hasMultiG) return null;
  // Skip continuous vertex-color gradients (e.g. AcidWhale R/G across 1..19)
  if (rBins.size > 10 || gBins.size > 10 || bBins.size > 4) return null;
  const mask = new Array<number>(21).fill(0);
  const maskG = new Array<number>(21).fill(0);
  if (hasMultiR) {
    const keepR = rBins.has(2) ? 2 : Math.min(...rBins);
    for (const v of rBins) {
      if (v !== keepR) mask[v] = 1;
    }
  }
  if (hasMultiG) {
    const keepG = gBins.has(2) ? 2 : Math.min(...gBins);
    for (const v of gBins) {
      if (v !== keepG) maskG[v] = 1;
    }
  }
  return {
    mask,
    maskG: hasMultiG ? maskG : undefined,
    channel: [1, 0, 0, 0],
    preserveWhiteBody: true,
  };
}

function hasValidFaceUv1(geometry: THREE.BufferGeometry): boolean {
  const uv1 = geometry?.attributes?.uv1;
  if (!uv1 || uv1.count < 4) return false;
  let validCount = 0;
  for (let i = 0; i < uv1.count; i++) {
    const u = uv1.getX(i);
    const v = uv1.getY(i);
    if (u > 0.05 && u < 0.99 && v > 0.01 && v < 0.95) {
      validCount++;
      if (validCount >= 4) return true;
    }
  }
  return false;
}

function hasAnyUv1Data(geometry: THREE.BufferGeometry): boolean {
  const uv1 = geometry?.attributes?.uv1;
  if (!uv1 || uv1.count < 4) return false;
  for (let i = 0; i < uv1.count; i++) {
    if (Math.abs(uv1.getX(i)) > 0.005 || Math.abs(uv1.getY(i)) > 0.005)
      return true;
  }
  return false;
}

function applyFortniteSkinSubsurfacePatch(mat: THREE.MeshStandardMaterial): void {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey ? mat.customProgramCacheKey() : "";
  mat.customProgramCacheKey = () => `${prevKey}|fn_skin_sss_v1`;
  mat.onBeforeCompile = (shader, rendererRef) => {
    if (prevCompile) prevCompile.call(mat, shader, rendererRef);
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <lights_fragment_end>",
      `#include <lights_fragment_end>
{
  vec3 sssL = normalize(vec3(0.42, 0.52, 0.74));
  float sssNdotL = dot(normalize(normal), sssL);
  float sssWrap = clamp((sssNdotL + 0.45) / 1.45, 0.0, 1.0);
  float sssBand = sssWrap * (1.0 - max(sssNdotL, 0.0));
  reflectedLight.directDiffuse += diffuseColor.rgb * vec3(0.32, 0.14, 0.08) * sssBand * 0.55;
}`
    );
  };
  mat.needsUpdate = true;
}

function buildSmoothOutlineNormalAttr(
  geometry: THREE.BufferGeometry
): THREE.BufferAttribute | null {
  const pos = geometry.attributes.position;
  const norm = geometry.attributes.normal;
  if (!pos || !norm) return null;
  const count = pos.count;
  const buckets = new Map<string, [number, number, number]>();
  for (let i = 0; i < count; i++) {
    const key = `${Math.round(pos.getX(i) * 2000)},${Math.round(pos.getY(i) * 2000)},${Math.round(pos.getZ(i) * 2000)}`;
    let acc = buckets.get(key);
    if (!acc) {
      acc = [0, 0, 0];
      buckets.set(key, acc);
    }
    acc[0] += norm.getX(i);
    acc[1] += norm.getY(i);
    acc[2] += norm.getZ(i);
  }
  const out = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    const key = `${Math.round(pos.getX(i) * 2000)},${Math.round(pos.getY(i) * 2000)},${Math.round(pos.getZ(i) * 2000)}`;
    const acc = buckets.get(key)!;
    const len = Math.hypot(acc[0], acc[1], acc[2]) || 1;
    out[i * 3] = acc[0] / len;
    out[i * 3 + 1] = acc[1] / len;
    out[i * 3 + 2] = acc[2] / len;
  }
  return new THREE.BufferAttribute(out, 3);
}

function createAnimeOutlineClone(
  srcMesh: THREE.Mesh,
  inkColorArr?: number[],
  isHeadLike?: boolean,
  hideFix?: HideElementsFix | null
): THREE.Mesh | null {
  const smoothNorm = buildSmoothOutlineNormalAttr(srcMesh.geometry);
  if (!smoothNorm) return null;
  srcMesh.geometry.setAttribute("aOutlineNormal", smoothNorm);
  const hideAttr = hideFix ? getHideColorAttr(srcMesh.geometry) : null;
  const hasHide = Boolean(hideFix && hideAttr);
  const hideNeedsSrgb = Boolean(hasHide && hideAttr === srcMesh.geometry.attributes.color);
  if (hasHide && hideAttr) {
    srcMesh.geometry.setAttribute("aHideColor", hideAttr);
  }

  const inkCol =
    Array.isArray(inkColorArr) && inkColorArr.length >= 3
      ? new THREE.Color(inkColorArr[0], inkColorArr[1], inkColorArr[2])
      : new THREE.Color(0x111116);
  const thickness = isHeadLike ? 0.0017 : 0.0025;
  const hideMaskArr =
    hasHide && Array.isArray(hideFix?.mask) && hideFix.mask.length === 21
      ? hideFix.mask
      : new Array<number>(21).fill(0);
  const hideMaskGArr =
    hasHide && Array.isArray(hideFix?.maskG) && hideFix.maskG.length === 21
      ? hideFix.maskG
      : new Array<number>(21).fill(0);
  const hideMaskBArr =
    hasHide && Array.isArray(hideFix?.maskB) && hideFix.maskB.length === 21
      ? hideFix.maskB
      : new Array<number>(21).fill(0);
  const hasHideG = Boolean(hasHide && Array.isArray(hideFix?.maskG) && hideFix.maskG.length === 21);
  const hasHideB = Boolean(hasHide && Array.isArray(hideFix?.maskB) && hideFix.maskB.length === 21);
  const hideChArr =
    hasHide && Array.isArray(hideFix?.channel) && hideFix.channel.length >= 4
      ? hideFix.channel
      : [1, 0, 0, 0];

  const outMat = new THREE.MeshBasicMaterial({
    color: inkCol,
    side: THREE.BackSide,
    depthWrite: true,
    toneMapped: true,
  });
  outMat.customProgramCacheKey = () =>
    `fn_anime_outline_he${hasHide ? (hasHideG || hasHideB ? 2 : 1) : 0}_v2`;
  outMat.onBeforeCompile = (shader) => {
    shader.uniforms.uOutlineWidth = { value: thickness };
    if (hasHide) {
      shader.uniforms.uHideMask = { value: hideMaskArr };
      shader.uniforms.uHideMaskG = { value: hideMaskGArr };
      shader.uniforms.uHideMaskB = { value: hideMaskBArr };
      shader.uniforms.uHideChannel = {
        value: new THREE.Vector4(
          hideChArr[0],
          hideChArr[1],
          hideChArr[2],
          hideChArr[3]
        ),
      };
      shader.uniforms.uHideFlags = {
        value: new THREE.Vector4(
          hideNeedsSrgb ? 1.0 : 0.0,
          hasHideG ? 1.0 : 0.0,
          hasHideB ? 1.0 : 0.0,
          hideFix?.preserveBlueNonZero
            ? 2.0
            : hideFix?.preserveWhiteBody
            ? 1.0
            : 0.0
        ),
      };
    }
    shader.vertexShader =
      `attribute vec3 aOutlineNormal;\nuniform float uOutlineWidth;\n${hasHide ? "attribute vec4 aHideColor;\nuniform float uHideMask[21];\nuniform float uHideMaskG[21];\nuniform float uHideMaskB[21];\nuniform vec4 uHideChannel;\nuniform vec4 uHideFlags;\nvarying float vHideFlag;\n" : ""}` +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>\ntransformed += aOutlineNormal * uOutlineWidth;${
          hasHide
            ? `\n{ vec4 _hc = clamp(aHideColor, 0.0, 1.0); if (uHideFlags.x > 0.5) { _hc.r = (_hc.r <= 0.0031308) ? (_hc.r * 12.92) : (1.055 * pow(_hc.r, 1.0 / 2.4) - 0.055); _hc.g = (_hc.g <= 0.0031308) ? (_hc.g * 12.92) : (1.055 * pow(_hc.g, 1.0 / 2.4) - 0.055); _hc.b = (_hc.b <= 0.0031308) ? (_hc.b * 12.92) : (1.055 * pow(_hc.b, 1.0 / 2.4) - 0.055); } float _hf = 0.0; if (uHideFlags.w > 1.5 && _hc.b > 0.02) { _hf = 0.0; } else if (uHideFlags.w > 0.5 && uHideFlags.w < 1.5 && _hc.r > 0.90 && _hc.g > 0.90 && _hc.b > 0.90) { _hf = 0.0; } else if (uHideFlags.y > 0.5 || uHideFlags.z > 0.5) { if (_hc.r > 0.02) { int _iR = int(clamp(floor(_hc.r * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _iR && uHideMask[_hi] > 0.5) _hf = 1.0; } } else if (uHideFlags.y > 0.5 && _hc.g > 0.02) { int _iG = int(clamp(floor(_hc.g * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _iG && uHideMaskG[_hi] > 0.5) _hf = 1.0; } } else if (uHideFlags.z > 0.5 && _hc.b > 0.02) { int _iB = int(clamp(floor(_hc.b * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _iB && uHideMaskB[_hi] > 0.5) _hf = 1.0; } } else { if (uHideMask[0] > 0.5) _hf = 1.0; } } else { float _hv = clamp(dot(_hc, uHideChannel), 0.0, 1.0); int _hIdx = int(clamp(floor(_hv * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _hIdx && uHideMask[_hi] > 0.5) _hf = 1.0; } } vHideFlag = _hf; }`
            : ""
        }`
      );
    if (hasHide) {
      shader.fragmentShader =
        "varying float vHideFlag;\n" +
        shader.fragmentShader.replace(
          "#include <clipping_planes_fragment>",
          `#include <clipping_planes_fragment>
if (vHideFlag > 0.95) discard;`
        );
    }
  };

  const skinned = srcMesh as THREE.SkinnedMesh;
  let clone: THREE.Mesh;
  if (skinned.isSkinnedMesh && skinned.skeleton) {
    const skClone = new THREE.SkinnedMesh(srcMesh.geometry, outMat);
    skClone.bind(skinned.skeleton, skinned.bindMatrix);
    clone = skClone;
  } else {
    clone = new THREE.Mesh(srcMesh.geometry, outMat);
  }
  clone.name = `${srcMesh.name}_AnimeOutline`;
  clone.position.copy(srcMesh.position);
  clone.quaternion.copy(srcMesh.quaternion);
  clone.scale.copy(srcMesh.scale);
  clone.castShadow = false;
  clone.receiveShadow = false;
  clone.frustumCulled = false;
  clone.renderOrder = -1;
  clone.userData.__isOutlineClone = true;
  return clone;
}

export async function applyMaterialFixes(
  rootObj: THREE.Object3D,
  materialFixes: Record<string, MaterialFix> | undefined,
  baseUrl: string
): Promise<void> {
  const fixByLower = new Map<string, MaterialFix>();
  if (materialFixes && typeof materialFixes === "object") {
    for (const [k, v] of Object.entries(materialFixes)) {
      fixByLower.set(k.toLowerCase(), v);
    }
  }

  const jobs: Promise<void>[] = [];
  const pendingOutlines: Array<{
    mesh: THREE.Mesh;
    inkColor?: number[];
    isHeadLike: boolean;
    hideFix: HideElementsFix | null;
  }> = [];

  rootObj.traverse((node) => {
    const obj = node as THREE.Mesh;
    if (!obj.isMesh || !obj.material || obj.userData.__isOutlineClone) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];

    mats.forEach((rawMat, matIdx) => {
      let mat = rawMat as THREE.MeshStandardMaterial;
      const mNameLow = (mat.name || "").toLowerCase();

      const fix = fixByLower.get(mNameLow);

      // Char2026 Eyeshell: render soft translucent upper/corner eyelid AO shadow (UE5 MSM_Unlit)
      if (fix?.eyeShell && obj.geometry?.attributes?.uv) {
        const es = fix.eyeShell;
        const shellTex = buildChar2026EyeShellTexture(
          es.shadowMultiply ?? 0.37,
          es.topShadowRadius ?? 0.75,
          es.innerShadowRadius ?? 0.27
        );
        if (shellTex) {
          const shellMat = new THREE.MeshBasicMaterial({
            name: mat.name,
            map: shellTex,
            transparent: true,
            depthWrite: false,
            depthTest: true,
            side: THREE.FrontSide,
            toneMapped: false,
          });
          if (Array.isArray(obj.material)) obj.material[matIdx] = shellMat;
          else obj.material = shellMat;
          obj.renderOrder = Math.max(obj.renderOrder || 0, 2);
          return;
        }
      }

      // Hide translucent cornea/eyeshell/moisture overlays & UE5 VertexCrunch / Invisible variant-hide materials
      if (
        mNameLow.includes("eyeshell") ||
        mNameLow.includes("eyemoisture") ||
        mNameLow.includes("eyeocclusion") ||
        mNameLow.includes("eyeblur") ||
        mNameLow.includes("tearline") ||
        mNameLow.includes("cornea") ||
        mNameLow.includes("vertexcrunch") ||
        mNameLow.includes("vertex_crunch") ||
        mNameLow.includes("vertexcollapse") ||
        mNameLow.includes("m_invisible") ||
        mNameLow.includes("mi_invisible") ||
        mNameLow.includes("m_empty") ||
        mNameLow.includes("mi_empty") ||
        mNameLow.includes("m_hidden") ||
        mNameLow.includes("mi_hidden") ||
        mNameLow.includes("m_null") ||
        mNameLow.includes("mi_null") ||
        mNameLow.includes("alphazero") ||
        mNameLow.includes("zeroalpha") ||
        mNameLow.includes("hidemesh") ||
        mNameLow === "invisible" ||
        mNameLow === "empty"
      ) {
        mat.visible = false;
        return;
      }

      if (mNameLow.includes("eyelash")) {
        if (fix?.eyelashCard?.maskUrl) {
          const lashUrl = resolveSidecarUrl(baseUrl, fix.eyelashCard.maskUrl);
          if (lashUrl) {
            mat.color?.setHex(0xffffff);
            mat.metalness = 0.0;
            mat.metalnessMap = null;
            mat.roughness = 0.85;
            mat.roughnessMap = null;
            mat.alphaTest = 0.28;
            mat.transparent = true;
            mat.depthWrite = false;
            mat.side = THREE.DoubleSide;
            // Keep hidden until real lash mask finishes loading so zero white strip flashes
            mat.visible = false;
            jobs.push(
              (async () => {
                const tex = await loadCleanEyelashMaskTexture(
                  lashUrl,
                  fix.eyelashCard?.color
                );
                if (tex) {
                  mat.map = tex;
                  mat.visible = true;
                  mat.needsUpdate = true;
                }
              })()
            );
            return;
          }
        }
        if (mat.map) {
          const cleanLash = buildCleanEyelashTexture(mat.map);
          if (cleanLash) mat.map = cleanLash;
          mat.color?.setHex(0xffffff);
          mat.metalness = 0.0;
          mat.metalnessMap = null;
          mat.roughness = 0.85;
          mat.roughnessMap = null;
          mat.alphaTest = 0.32;
          mat.transparent = true;
          mat.depthWrite = false;
          mat.side = THREE.DoubleSide;
          mat.needsUpdate = true;
        } else {
          // Dedicated eyelash mesh with no texture/mask must be hidden (never solid white blocks!)
          mat.visible = false;
          return;
        }
      }

      // Strip buggy UE5 2x2 FacialExpression wrinkle-map AO exported as aoMap
      if (mat.aoMap) {
        if (!mat.aoMap.userData?.__sharedTex) {
          try {
            mat.aoMap.dispose();
          } catch {
            // ignore
          }
        }
        mat.aoMap = null;
        mat.aoMapIntensity = 0;
        mat.needsUpdate = true;
      }

      // Strip flat untextured glTF emissiveFactor that creates milky fog over textured skins
      if (
        mat.map &&
        !mat.emissiveMap &&
        !fix?.hologram &&
        mat.emissive &&
        mat.emissive.r + mat.emissive.g + mat.emissive.b > 0.01
      ) {
        mat.emissive.setHex(0x000000);
        mat.emissiveIntensity = 0;
        mat.needsUpdate = true;
      }

      if (!fix) return;

      if (fix.isInvHullOutline || fix.isHiddenOverlay) {
        mat.visible = false;
        return;
      }

      // Restore opaque rendering when CUE4Parse packed a reactive/dissolve Mask Map into glTF alpha
      if (fix.forceOpaque) {
        mat.alphaTest = 0;
        mat.transparent = false;
        mat.opacity = 1.0;
        mat.depthWrite = true;
        mat.needsUpdate = true;
      }

      // Compute custom shader requirements UPFRONT and clone ONCE BEFORE scheduling any async texture loads
      // (diffuse/normal/srm/emissive). Previously, Section 1c/1d/3 cloned `mat` synchronously AFTER Section 1a/2b
      // queued async texture assignments onto the old `mat`, causing the live cloned material to stay pure white!
      const hasEyeTeeth = Boolean(
        fix.eyeTeeth &&
          (fix.eyeTeeth.scleraUrl || fix.eyeTeeth.irisUrl) &&
          obj.geometry?.attributes?.uv
      );
      const hasEyelashUdim = Boolean(
        fix.eyelashUdim?.maskUrl && obj.geometry?.attributes?.uv
      );
      const hasFlipbook = Boolean(
        fix.flipbookFace && hasValidFaceUv1(obj.geometry)
      );
      const hasAnimeEye = Boolean(
        fix.animeEye &&
          (hasAnyUv1Data(obj.geometry) || obj.geometry?.attributes?.uv)
      );
      const autoMultiExprHide =
        !fix.hideElements && (hasAnimeEye || Boolean(fix.animeCel))
          ? detectAutoMultiExprHide(obj.geometry, mat.name || "")
          : null;
      const effectiveHideFix = /quichelorrainelime_may_body|badcat_(?:faceacc|glassinside)/i.test(mat.name || "")
        ? null
        : (fix.hideElements || autoMultiExprHide);
      const hideColorAttr = effectiveHideFix
        ? getHideColorAttr(obj.geometry)
        : null;
      const hasHideElements = Boolean(effectiveHideFix && hideColorAttr);
      const hasUv2Overlay = Boolean(
        fix.uv2Composite?.diffuseUrl &&
          fix.uv2Composite?.alphaUrl &&
          obj.geometry?.attributes?.uv1 &&
          hasAnyUv1Data(obj.geometry)
      );
      const hasSlurp = Boolean(fix.slurpLiquid);
      const hasMaskedSlurp = Boolean(
        fix.slurpLiquid?.maskUrl && obj.geometry?.attributes?.uv
      );
      const hasRegionTint = Boolean(
        fix.regionTint?.maskUrl &&
          Array.isArray(fix.regionTint?.regions) &&
          fix.regionTint.regions.length > 0 &&
          obj.geometry?.attributes?.uv
      );
      const hasElasticSuit = Boolean(
        fix.elasticSuit?.patternUrl && obj.geometry?.attributes?.uv
      );
      const hasNeonTightSuit = Boolean(
        fix.neonTightSuit &&
          (fix.neonTightSuit.maskUrl || fix.neonTightSuit.rampUrl) &&
          obj.geometry?.attributes?.uv
      );
      const hasCosmicGalaxy = Boolean(
        fix.cosmicGalaxy?.galaxyUrl && obj.geometry?.attributes?.uv
      );
      const hasTranslucentGlass = Boolean(
        fix.translucentGlass &&
          !/m_med_lavish_faceacc_glass/i.test(mat.name || "")
      );
      const hasVfxEnergy = Boolean(fix.vfxEnergy);
      const hasVoidEnergy = Boolean(fix.voidEnergy);
      const hasCrystalChrome = Boolean(
        fix.crystalChrome?.maskUrl &&
          fix.crystalChrome?.gradientUrl &&
          obj.geometry?.attributes?.uv
      );
      const hasSuperLevel = Boolean(fix.superLevel);
      const hasInfernoGlow = Boolean(fix.infernoGlow);
      const hasDfVisor = Boolean(fix.dfVisor?.dfUrl && obj.geometry?.attributes?.uv);
      const hasBlockStack = Boolean(fix.blockStack && obj.geometry?.attributes?.uv);
      const hasPixieParts = Boolean(
        fix.pixieParts &&
          (fix.pixieParts.fxMaskUrl || fix.pixieParts.fx1MaskUrl) &&
          obj.geometry?.attributes?.uv
      );
      const hasSpriteCreature = Boolean(fix.spriteCreature);
      const isRepsSlateHead = /repsslate_head/i.test(mat.name || "");
      const isGrizzlyVeil = /grizzlydemise_veil/i.test(mat.name || "");
      const isNekoVisor = /hoodieblast_meow_faceaccextra/i.test(mat.name || "");
      const isTallChoreGhost = /tallchore_opacity|nanaeternal_opacity/i.test(mat.name || "");
      const isCyberFncsMask = /cyberfncs_faceacc/i.test(mat.name || "");
      const isPartyBuffetHead = /partytrooperbuffet_head/i.test(mat.name || "");
      const isCrazyEightVisor = /crazyeighttech_head/i.test(mat.name || "");
      const isPeelyTechVisor = /peely_tech_eyes/i.test(mat.name || "");
      const isSouthParkHead = /pacificsweater_head|ozonecredit_head|liquidcouch_head|lemurclam_head/i.test(mat.name || "");
      const isBriskFaceAcc = /briskreign_glacier_faceacc/i.test(mat.name || "");
      const isAccumulateFace = /^m_med_accumulate_head$/i.test(mat.name || "");
      const isAccumulateHood = /^m_med_accumulate_head_02$/i.test(mat.name || "");
      const isAccumulateBody = /^mi_med_accumulate_body$/i.test(mat.name || "");
      const isCupidWinterIce = /^(mi_f_med_cupid_winter_(head2|body)|m_med_soldier_cupid_(head|body)_ice|m_med_soldier_cupid_hair)$/i.test(mat.name || "");
      const isStarsBlack = /^mi_(f_med|m)_stars_black(outer)?$/i.test(mat.name || "");
      const isLexaEyes = /^m_(m_)?lexaface__eyes$/i.test(mat.name || "");
      const isLexaMouth = /^m_(m_)?lexamouth$/i.test(mat.name || "");
      const isEternityBody = /^mi_f_med_eternity_body$/i.test(mat.name || "");
      const isCelestialGlowBody = /^f_med_celestial_glow_body$/i.test(mat.name || "");
      const isGumballFaceExpr = /^mi_gumball_faceexpressions$/i.test(mat.name || "");
      const isMikeLowreyBody = /^m_med_lavish_body$/i.test(mat.name || "");
      const isFirecrackerEye = /^mi_med_firecracker_eye$/i.test(mat.name || "");
      const isSpaceCuddlesVisor = /^f_med_space_cuddles_faceacc$/i.test(mat.name || "");
      const isNeonBlackBody = /^mi_m_neon_body_black$/i.test(mat.name || "");
      const isNeonRibbon = /^mi_m_neon_(lines|body_black_ribbons)$/i.test(mat.name || "");
      const isStarsWire = /^mi_(f_med|m)_stars_(wireframe|lines)$/i.test(mat.name || "");
      const isFirecrackerMouth = /^m_med_firecracker_mouth$/i.test(mat.name || "");
      const isFirecrackerBrow = /^m_med_firecracker_eyebrow$/i.test(mat.name || "");
      const isCornyMouth = /^m_cornmouth_inst$/i.test(mat.name || "");
      const isBuffCatComicHead = /^m_buffcat_comic_head$/i.test(mat.name || "");
      const isNeonTsA = /^mi_neontightsuit_suita$/i.test(mat.name || "");
      const isNeonTsB = /^mi_neontightsuit_suitb$/i.test(mat.name || "");
      const isNeonTsC = /^mi_neontightsuit_suitc$/i.test(mat.name || "");
      const isNeonTsBase = /^m_fn_character_neontightsuit_master_inst$/i.test(mat.name || "");
      const isNeonTsHairA = /^mi_neontightsuit_suita_hair$/i.test(mat.name || "");
      const isNeonTsHairB = /^mi_neontightsuit_suitb_hair$/i.test(mat.name || "");
      const isNeonTsHairC = /^mi_neontightsuit_suitc_hair$/i.test(mat.name || "");
      const isNeonTsHairBase = /^f_med_neontightsuit_hair$/i.test(mat.name || "");
      const isMarianaBody = /^f_med_angler_body_inst$/i.test(mat.name || "");
      const isLoofahBody = /^f_med_loofah_body$/i.test(mat.name || "");
      const isNeonCatBody = false;
      const isNeonCatHood = false;
      const isAstroJackBody = false;
      const hasAstroCoat = Boolean(fix.astroCoat?.coatMaskUrl && obj.geometry?.attributes?.uv);
      const hasGmapLayers = Boolean(
        fix.gmapLayers?.maskUrl &&
          obj.geometry?.attributes?.uv &&
          !/strawberry_pilot_hair/i.test(mat.name || "")
      );
      const isCupidDarkFx = /cupid_dark_(body|head)/i.test(mat.name || "") && Boolean(fix.emissiveUrl && /_FX/i.test(fix.emissiveUrl) && obj.geometry?.attributes?.uv);
      const isNeonAnimalMHead = /^m_med_neonanimal_head$/i.test(mat.name || "");
      const isNeonAnimalFHead = /^f_med_neonanimal_head$/i.test(mat.name || "");
      const isCandyHead = /^m_med_candy_head$/i.test(mat.name || "");
      const isCandyEyes = /^m_med_candy_eyes_inst$/i.test(mat.name || "");
      const isBuffCatOrigHead = /^m_lrg_buff_cat_faceacc$/i.test(mat.name || "");
      const isZeroBody = /^m_med_haunt_body$/i.test(mat.name || "");
      const isZeroHead = /^m_med_haunt_zero_head$/i.test(mat.name || "");
      const isInfinityHelmet = /^m_med_starwalker_helmet$/i.test(mat.name || "");
      const isAstroEvilHelmet = /^f_med_astronaut_helmet_evil$/i.test(mat.name || "");
      const isToyPlastic = /^(f_med_bullseyegreenplastic_|m_med_munitionsexpert_?green|m_munexphatgreen)/i.test(mat.name || "");
      const isNeonLinesBody = /^f_med_bluebadass_neonlines_body$/i.test(mat.name || "");
      const isNeonLinesHat = /^f_med_bluebadass_neonlines_faceacc$/i.test(mat.name || "");
      const isNeonLinesHead = /^f_med_neonlines_head$/i.test(mat.name || "");
      const isStrawberryPilotBody = false; // Now uses exact UE5 gmapLayers (_GM + Layer1..5_Gradient)!
      const isDummyFncs = /^m_med_dummeez_fncs_(body|head)$/i.test(mat.name || "");
      const isBadBearBody = /^m_med_badbear_body$/i.test(mat.name || "");
      const anyB18Suit = isNeonTsA || isNeonTsB || isNeonTsC || isNeonTsBase || isNeonTsHairA || isNeonTsHairB || isNeonTsHairC || isNeonTsHairBase;
      const anyB18Fx = isMarianaBody || isLoofahBody || isNeonCatBody || isNeonCatHood || isAstroJackBody || isNeonAnimalMHead || isNeonAnimalFHead || isCandyHead || isCandyEyes || isBuffCatOrigHead || isZeroBody || isZeroHead || isInfinityHelmet || isAstroEvilHelmet || isToyPlastic || isNeonLinesBody || isNeonLinesHat || isNeonLinesHead || isStrawberryPilotBody || isDummyFncs || isBadBearBody;
      if (/toteyurt_faceacc/i.test(mat.name || "") && fix.emissiveUrl && /skiffgrind/i.test(fix.emissiveUrl)) {
        fix.emissiveUrl = null;
        fix.emissiveMult = 0;
        mat.emissiveMap = null;
        if (mat.emissive) { mat.emissive.setHex(0x000000); mat.emissiveIntensity = 0; }
      }
      if (/toteyurt_eyes/i.test(mat.name || "")) {
        fix.emissiveColor = [1.0, 0.08, 0.05];
        fix.emissiveMult = 2.0;
      }
      if (/nanaeternal_eyes/i.test(mat.name || "")) {
        fix.emissiveColor = [0.22, 0.96, 0.86];
        fix.emissiveMult = 1.65;
      }
      if (/straymanta_faceacc/i.test(mat.name || "")) {
        fix.emissiveMult = Math.max(fix.emissiveMult || 1.5, 3.2);
      }
      const isTwinkleLoopFaceAcc = /twinkleloop_faceacc/i.test(mat.name || "");
      const isTwinkleLoopHead = /twinkleloop_head/i.test(mat.name || "");
      if (isTwinkleLoopFaceAcc) {
        mat.visible = false;
        return;
      }
      const isCedarHead = /cedarhaze_head/i.test(mat.name || "");
      const isAcidHead = /acidwhale_head/i.test(mat.name || "");
      const isHeaterHead = /heatervilla_head/i.test(mat.name || "");
      const isWidowHead = /widowfoam_head/i.test(mat.name || "");
      const isSmoothGriffinHead = /smoothgriffin_head/i.test(mat.name || "");
      const hasFpSurfaceFx = Boolean(fix.fpSurfaceFx) && !hasAstroCoat;
      const hasImpulseColors = Boolean(fix.impulseColors);
      const hasImitatorFace = Boolean(fix.imitatorFace);
      const hasSkinBoostTint = Boolean(
        Array.isArray(fix.skinBoostTint) && fix.skinBoostTint.length >= 3
      );
      const hasCelStars = Boolean(
        fix.animeCel?.starsMaskUrl && obj.geometry?.attributes?.uv
      );
      const hasCelStickers = Boolean(
        fix.animeCel?.stickers?.items?.length && obj.geometry?.attributes?.uv
      );
      const hasFirstClassTint = Boolean(
        fix.animeCel?.firstClass?.maskUrl && obj.geometry?.attributes?.uv
      );
      const hasPencilTint = Boolean(
        fix.animeCel?.pencilTint?.maskUrl && obj.geometry?.attributes?.uv
      );
      const hasCelEmissive = Boolean(fix.animeCel?.emissiveUrl);
      const needsUnifiedProgram = Boolean(
        fix.animeCel ||
          isRepsSlateHead ||
          isGrizzlyVeil ||
          isTallChoreGhost ||
          isTwinkleLoopHead ||
          isCyberFncsMask ||
          isPartyBuffetHead ||
          isCrazyEightVisor ||
          isPeelyTechVisor ||
          isSouthParkHead ||
          isBriskFaceAcc ||
          isAccumulateFace ||
          isAccumulateHood ||
          isAccumulateBody ||
          isCupidWinterIce ||
          isStarsBlack ||
          isLexaEyes ||
          isLexaMouth ||
          isEternityBody ||
          isCelestialGlowBody ||
          isGumballFaceExpr ||
          isMikeLowreyBody ||
          isFirecrackerEye ||
          isSpaceCuddlesVisor ||
          isNeonBlackBody ||
          isNeonRibbon ||
          isStarsWire ||
          isFirecrackerMouth ||
          isFirecrackerBrow ||
          isCornyMouth ||
          isBuffCatComicHead ||
          anyB18Suit ||
          anyB18Fx ||
          hasFlipbook ||
          hasAnimeEye ||
          hasHideElements ||
          hasUv2Overlay ||
          hasSlurp ||
          hasRegionTint ||
          hasElasticSuit ||
          hasNeonTightSuit ||
          hasCosmicGalaxy ||
          hasTranslucentGlass ||
          hasVfxEnergy ||
          hasVoidEnergy ||
          hasCrystalChrome ||
          hasSuperLevel ||
          hasInfernoGlow ||
          hasDfVisor ||
          hasBlockStack ||
          hasPixieParts ||
          hasSpriteCreature ||
          hasFpSurfaceFx ||
          hasImpulseColors ||
          hasImitatorFace ||
          hasSkinBoostTint ||
          hasAstroCoat ||
          hasGmapLayers ||
          isCupidDarkFx
      );
      if (hasEyeTeeth || hasEyelashUdim || needsUnifiedProgram) {
        mat = mat.clone();
        if (Array.isArray(obj.material)) obj.material[matIdx] = mat;
        else obj.material = mat;
      }

      // 1a. Universal inherited Diffuse, Normal, Emissive & Solid-Color restore
      // Never let a raw UE5 _ColorMaskN baked into glTF `mat.map` render as neon RGB diffuse!
      if (hasRegionTint && !fix.diffuseUrl && mat.map && /colormask\d*/i.test(mat.map.name || "")) {
        mat.map = null;
        const bcf = Array.isArray(fix.baseColorFactor) && fix.baseColorFactor.length >= 3 ? fix.baseColorFactor : null;
        const isPureBlack = !bcf || (bcf[0] < 0.005 && bcf[1] < 0.005 && bcf[2] < 0.005);
        mat.color.setRGB(
          isPureBlack ? 0.032 : bcf[0],
          isPureBlack ? 0.024 : bcf[1],
          isPureBlack ? 0.028 : bcf[2]
        );
        mat.roughness = 0.72;
        mat.metalness = 0.05;
        mat.needsUpdate = true;
      }
      if (fix.diffuseUrl && (fix.forceBaseTextures || fix.forceOpaque || !mat.map) && (!hasSlurp || hasMaskedSlurp) && !hasElasticSuit && !hasTranslucentGlass && !hasVfxEnergy && !hasVoidEnergy) {
        const u = resolveSidecarUrl(baseUrl, fix.diffuseUrl);
        if (u) {
          jobs.push(
            (async () => {
              const baseTex = await loadSrgbTexture(u);
              if (baseTex) {
                mat.map = baseTex;
                mat.color.setHex(0xffffff);
                if (
                  !mat.emissiveMap &&
                  !fix.emissiveUrl &&
                  !fix.hologram &&
                  mat.emissive &&
                  mat.emissive.r + mat.emissive.g + mat.emissive.b > 0.01
                ) {
                  mat.emissive.setHex(0x000000);
                  mat.emissiveIntensity = 0;
                }
                if (!mat.roughnessMap && !fix.srmUrl) {
                  mat.roughness = 0.72;
                  mat.metalness = 0.0;
                }
                mat.needsUpdate = true;
              }
            })()
          );
        }
      } else if (
        !fix.diffuseUrl &&
        (!mat.map || fix.forceBaseTextures || (fix.animeCel && !fix.animeCel.colorLitUrl)) &&
        (!fix.animeCel || !fix.animeCel.colorLitUrl) &&
        !fix.hairCards &&
        !fix.hologram &&
        !hasEyeTeeth &&
        !hasSlurp &&
        !hasElasticSuit &&
        !hasCosmicGalaxy &&
        !hasTranslucentGlass &&
        !hasVfxEnergy &&
        !hasVoidEnergy &&
        Array.isArray(fix.baseColorFactor) &&
        fix.baseColorFactor.length >= 3
      ) {
        // Procedural solid-color UE5 material with no diffuse texture (also supports solid Color_Lit cel-shaded hair & UseColorLitMap=false heads)
        if ((fix.forceBaseTextures || (fix.animeCel && !fix.animeCel.colorLitUrl)) && mat.map) {
          mat.map = null;
        }
        mat.color.setRGB(
          Math.max(0, Math.min(1, fix.baseColorFactor[0])),
          Math.max(0, Math.min(1, fix.baseColorFactor[1])),
          Math.max(0, Math.min(1, fix.baseColorFactor[2]))
        );
        if (typeof fix.roughnessValue === "number" && Number.isFinite(fix.roughnessValue)) {
          mat.roughness = Math.max(0.05, Math.min(1.0, fix.roughnessValue));
        }
        if (typeof fix.metallicValue === "number" && Number.isFinite(fix.metallicValue)) {
          mat.metalness = Math.max(0.0, Math.min(1.0, fix.metallicValue));
        }
        if (
          !mat.emissiveMap &&
          !fix.emissiveUrl &&
          Array.isArray(fix.emissiveColor) &&
          fix.emissiveColor.length >= 3 &&
          typeof fix.emissiveMult === "number" &&
          fix.emissiveMult > 0.01
        ) {
          mat.emissive.setRGB(
            fix.emissiveColor[0],
            fix.emissiveColor[1],
            fix.emissiveColor[2]
          );
          mat.emissiveIntensity = Math.min(Math.max(fix.emissiveMult, 0), 2.2);
        } else if (!mat.emissiveMap && !fix.emissiveUrl && mat.emissive) {
          mat.emissive.setHex(0x000000);
          mat.emissiveIntensity = 0;
        }
        mat.needsUpdate = true;
      }
      if (fix.normalUrl && (fix.forceBaseTextures || !mat.normalMap)) {
        const u = resolveSidecarUrl(baseUrl, fix.normalUrl);
        if (u) {
          jobs.push(
            (async () => {
              const normTex = await loadLinearTexture(u);
              if (normTex) {
                mat.normalMap = normTex;
                mat.needsUpdate = true;
              }
            })()
          );
        }
      }
      if (fix.emissiveUrl && (fix.forceBaseTextures || !mat.emissiveMap)) {
        const u = resolveSidecarUrl(baseUrl, fix.emissiveUrl);
        if (u) {
          jobs.push(
            (async () => {
              const emTex = await loadSrgbTexture(u);
              if (emTex) {
                mat.emissiveMap = fix.emissiveUVBox
                  ? maskEmissiveTextureByUvBox(emTex, fix.emissiveUVBox)
                  : emTex;
                if (
                  Array.isArray(fix.emissiveColor) &&
                  fix.emissiveColor.length >= 3
                ) {
                  mat.emissive.setRGB(
                    fix.emissiveColor[0],
                    fix.emissiveColor[1],
                    fix.emissiveColor[2]
                  );
                } else if (
                  mat.emissive.r + mat.emissive.g + mat.emissive.b < 0.01
                ) {
                  mat.emissive.setHex(0xffffff);
                }
                mat.emissiveIntensity =
                  fix.emissiveMult != null
                    ? Math.min(Math.max(fix.emissiveMult, 0), 3.0)
                    : 1.0;
                mat.needsUpdate = true;
              }
            })()
          );
        }
      }
      if (fix.skinBasecolorBakedUrl) {
        const u = resolveSidecarUrl(baseUrl, fix.skinBasecolorBakedUrl);
        if (u) {
          jobs.push(
            (async () => {
              const bakedTex = await loadSrgbTexture(u);
              if (bakedTex) {
                mat.map = bakedTex;
                mat.needsUpdate = true;
              }
            })()
          );
        }
      }

      // 1b. Char2026 HairCards
      if (fix.hairCards && Array.isArray(fix.hairCards.color) && !mat.map) {
        const hc = fix.hairCards;
        mat.color.setRGB(hc.color[0], hc.color[1], hc.color[2]);
        mat.roughness = 0.65;
        mat.metalness = 0.0;
        mat.side = THREE.DoubleSide;
        const maskUrl = resolveSidecarUrl(baseUrl, hc.maskUrl);
        if (maskUrl) {
          jobs.push(
            (async () => {
              const hTex = await buildHairCardTexture(maskUrl, hc.color);
              if (hTex) {
                mat.map = hTex;
                mat.color.setHex(0xffffff);
                mat.alphaTest = 0.22;
                mat.transparent = false;
                mat.needsUpdate = true;
              }
            })()
          );
        } else {
          mat.needsUpdate = true;
        }
      }

      // 1c. Char2026 Eye_Teeth UDIM (eyeballs in u < 1, teeth in u >= 1)
      // - Sample baked Sclera_D_Baked & Iris_D_Baked directly in GLSL at full resolution (no 512px canvas blur).
      // - Exact UE5 Cornea Size UV mapping (iris radius = CorneaSize, e.g. 0.165) aligns 1:1 with the
      //   corneal limbus baked into Sclera_D_Baked, preserving natural white sclera & crisp dark limbal ring.
      // - Apply UE5 Caustics Compensation only inside the iris so dark/vibrant irises match in-game brightness
      //   while keeping pupils accurate (black for normal eyes, baked cloudy green for Starfire).
      // - Restore smooth geometric normal on eyeballs (vEyeUdimUv.x < 1.0) so T_Teeth_SharpNormal stays on teeth only.
      if (hasEyeTeeth) {
        const et = fix.eyeTeeth!;
        const scleraUrl = resolveSidecarUrl(baseUrl, et.scleraUrl);
        const irisUrl = resolveSidecarUrl(baseUrl, et.irisUrl);
        obj.geometry.setAttribute("aEyeUdimUv", obj.geometry.attributes.uv);
        const targetMat = mat;
        targetMat.metalness = 0.0;
        targetMat.roughness = 0.22;
        jobs.push(
          (async () => {
            const [scleraTex, irisTex] = await Promise.all([
              scleraUrl ? loadSrgbTexture(scleraUrl, true) : null,
              irisUrl ? loadSrgbTexture(irisUrl, true) : null,
            ]);
            if (!scleraTex && !irisTex) return;

            const corneaSize = Number.isFinite(et.corneaSize)
              ? Math.max(0.11, Math.min(0.24, et.corneaSize!))
              : 0.165;
            const rawCaustics = Number.isFinite(et.causticsMult)
              ? et.causticsMult!
              : 2.5;
            const causticsMult = et.useCausticsComp
              ? Math.max(1.5, Math.min(2.35, rawCaustics * 0.88))
              : 1.35;
            const corneaRough = et.disableEyeSpec
              ? 0.42
              : Math.max(
                  0.045,
                  Math.min(
                    0.16,
                    Number.isFinite(et.corneaRoughness)
                      ? et.corneaRoughness!
                      : 0.075
                  )
                );
            const scleraRough = et.disableEyeSpec ? 0.45 : 0.2;
            const highlightIntensity =
              et.enableHighlight !== false && !et.disableEyeSpec
                ? Math.max(
                    0,
                    Math.min(
                      0.55,
                      Number.isFinite(et.highlightIntensity)
                        ? et.highlightIntensity!
                        : 0.3
                    )
                  )
                : 0.0;
            const eyeEmissiveStrength = et.useEmissiveEye
              ? Math.max(
                  0.15,
                  Math.min(
                    0.85,
                    (Number.isFinite(et.emissiveIrisIntensity)
                      ? et.emissiveIrisIntensity!
                      : 1.0) * 0.35
                  )
                )
              : 0.0;
            const eit =
              Array.isArray(et.emissiveIrisTint) &&
              et.emissiveIrisTint.length >= 3
                ? et.emissiveIrisTint
                : [1, 1, 1];

            const uniforms = {
              uEyeScleraTex: { value: scleraTex ?? getDummyFaceTex() },
              uEyeIrisTex: { value: irisTex ?? getDummyFaceTex() },
              uHasSclera: { value: scleraTex ? 1.0 : 0.0 },
              uHasIris: { value: irisTex ? 1.0 : 0.0 },
              uCorneaSize: { value: corneaSize },
              uCausticsMult: { value: causticsMult },
              uCorneaRoughness: { value: corneaRough },
              uScleraRoughness: { value: scleraRough },
              uHighlightIntensity: { value: highlightIntensity },
              uEyeEmissiveStrength: { value: eyeEmissiveStrength },
              uEyeEmissiveTint: {
                value: new THREE.Vector3(eit[0], eit[1], eit[2]),
              },
              uEyeKeyLightDir: sharedCelLightDirView,
            };

            targetMat.customProgramCacheKey = () => "fn_char2026_eyeteeth_v4";
            targetMat.onBeforeCompile = (shader) => {
              Object.assign(shader.uniforms, uniforms);
              shader.vertexShader =
                "attribute vec2 aEyeUdimUv;\nvarying vec2 vEyeUdimUv;\n" +
                shader.vertexShader.replace(
                  "#include <uv_vertex>",
                  "#include <uv_vertex>\nvEyeUdimUv = aEyeUdimUv;"
                );
              shader.fragmentShader =
                "uniform sampler2D uEyeScleraTex;\n" +
                "uniform sampler2D uEyeIrisTex;\n" +
                "uniform float uHasSclera;\n" +
                "uniform float uHasIris;\n" +
                "uniform float uCorneaSize;\n" +
                "uniform float uCausticsMult;\n" +
                "uniform float uCorneaRoughness;\n" +
                "uniform float uScleraRoughness;\n" +
                "uniform float uHighlightIntensity;\n" +
                "uniform float uEyeEmissiveStrength;\n" +
                "uniform vec3 uEyeEmissiveTint;\n" +
                "uniform vec3 uEyeKeyLightDir;\n" +
                "varying vec2 vEyeUdimUv;\n" +
                shader.fragmentShader
                  .replace(
                    "#include <map_fragment>",
                    `#include <map_fragment>
bool _isEyeball = (vEyeUdimUv.x < 1.0);
float _eyeIrisMask = 0.0;
if (_isEyeball) {
  vec2 eUv = clamp(vEyeUdimUv, 0.0, 1.0);
  vec2 eD = eUv - vec2(0.5, 0.5);
  float eR = length(eD);
  float corneaR = clamp(uCorneaSize, 0.11, 0.24);
  vec2 irisUv = eD / (2.0 * corneaR) + vec2(0.5, 0.5);
  _eyeIrisMask = 1.0 - smoothstep(corneaR * 0.87, corneaR * 1.04, eR);

  vec3 scleraCol = uHasSclera > 0.5
    ? texture2D(uEyeScleraTex, eUv).rgb
    : vec3(0.76, 0.72, 0.70);
  vec3 irisCol = uHasIris > 0.5
    ? texture2D(uEyeIrisTex, clamp(irisUv, 0.002, 0.998)).rgb
    : scleraCol;

  // Luminance-adaptive UE5 Corneal Caustics:
  // Dark irises (e.g. deep brown) receive full caustics boost so they never crush to black,
  // while already-bright saturated irises (e.g. Starfire emerald green) use a richer contrast-preserving
  // gain so AgX tone mapping keeps vivid deep emerald saturation instead of washing to pastel.
  float irisLuma = dot(irisCol, vec3(0.2126, 0.7152, 0.0722));
  float adaptiveGain = mix(uCausticsMult, min(uCausticsMult, 1.36), smoothstep(0.035, 0.20, irisLuma));
  // Subtle fiber contrast & saturation preservation for bright irises under AgX
  vec3 irisRich = mix(irisCol, pow(max(irisCol, vec3(0.0001)), vec3(1.16)), smoothstep(0.04, 0.18, irisLuma));
  float causticCrescent = clamp(0.86 + 0.30 * smoothstep(-0.25, 0.75, eD.y / max(corneaR, 0.001)), 0.80, 1.16);
  vec3 irisLit = irisRich * (adaptiveGain * causticCrescent);
  diffuseColor = vec4(mix(scleraCol, irisLit, _eyeIrisMask), 1.0);
}`
                  )
                  .replace(
                    "#include <roughnessmap_fragment>",
                    `#include <roughnessmap_fragment>
if (_isEyeball) {
  roughnessFactor = mix(uScleraRoughness, uCorneaRoughness, _eyeIrisMask);
} else {
  roughnessFactor = max(roughnessFactor, 0.22);
}`
                  )
                  .replace(
                    "#include <normal_fragment_maps>",
                    `vec3 _eyeGeomNormal = normal;
#include <normal_fragment_maps>
if (_isEyeball) {
  normal = _eyeGeomNormal;
}`
                  )
                  .replace(
                    "#include <emissivemap_fragment>",
                    `#include <emissivemap_fragment>
if (_isEyeball && uEyeEmissiveStrength > 0.001) {
  totalEmissiveRadiance += diffuseColor.rgb * uEyeEmissiveTint * uEyeEmissiveStrength * mix(0.25, 1.0, _eyeIrisMask);
}`
                  )
                  .replace(
                    "#include <lights_fragment_end>",
                    `#include <lights_fragment_end>
if (_isEyeball && uHighlightIntensity > 0.001) {
  vec3 _eN = normalize(normal);
  vec3 _eV = normalize(vViewPosition);
  // UE5 Eye Highlight PBR uses Static Highlight Mix = 1.0 (camera-space studio catchlight)
  vec3 _eLStatic = normalize(vec3(0.26, 0.34, 0.90));
  vec3 _eL = normalize(mix(_eLStatic, normalize(uEyeKeyLightDir), 0.32));
  vec3 _eH = normalize(_eL + _eV);
  float _eSpec = pow(max(dot(_eN, _eH), 0.0), 220.0);
  vec3 _eL2 = normalize(vec3(-0.36, 0.24, 0.90));
  vec3 _eH2 = normalize(_eL2 + _eV);
  float _eSpec2 = pow(max(dot(_eN, _eH2), 0.0), 160.0) * 0.28;
  float _corneaWeight = mix(0.22, 1.0, _eyeIrisMask);
  reflectedLight.directSpecular += vec3(1.0, 0.99, 0.96) * (_eSpec + _eSpec2) * uHighlightIntensity * 1.95 * _corneaWeight;
}`
                  );
            };
            targetMat.needsUpdate = true;
          })()
        );
      }

      // 1d. M_Eyes_Parent_2023 Combined Eyeballs + UDIM Eyelashes
      if (hasEyelashUdim) {
        const lashUrl = resolveSidecarUrl(baseUrl, fix.eyelashUdim!.maskUrl);
        if (lashUrl) {
          const lc =
            Array.isArray(fix.eyelashUdim!.color) &&
            fix.eyelashUdim!.color.length >= 3
              ? fix.eyelashUdim!.color
              : [0.02, 0.014, 0.011];
          obj.geometry.setAttribute(
            "aEyeLashUdimUv",
            obj.geometry.attributes.uv
          );
          const targetMat = mat;
          targetMat.side = THREE.DoubleSide;
          jobs.push(
            (async () => {
              const lashMaskTex = await loadLinearTexture(lashUrl);
              if (!lashMaskTex) return;
              const uniforms = {
                uEyelashMaskTex: { value: lashMaskTex },
                uEyelashTint: {
                  value: new THREE.Vector3(
                    Math.max(0.02, lc[0]),
                    Math.max(0.014, lc[1]),
                    Math.max(0.011, lc[2])
                  ),
                },
              };
              targetMat.customProgramCacheKey = () =>
                "fn_eyes2023_udim_lash_v1";
              targetMat.onBeforeCompile = (shader) => {
                Object.assign(shader.uniforms, uniforms);
                shader.vertexShader =
                  "attribute vec2 aEyeLashUdimUv;\nvarying vec2 vEyeLashUdimUv;\n" +
                  shader.vertexShader.replace(
                    "#include <uv_vertex>",
                    "#include <uv_vertex>\nvEyeLashUdimUv = aEyeLashUdimUv;"
                  );
                shader.fragmentShader =
                  "uniform sampler2D uEyelashMaskTex;\nuniform vec3 uEyelashTint;\nvarying vec2 vEyeLashUdimUv;\n" +
                  shader.fragmentShader.replace(
                    "#include <map_fragment>",
                    `#include <map_fragment>
if (vEyeLashUdimUv.x > 1.005 || vEyeLashUdimUv.y < -0.005) {
  vec2 lashUv = fract(vEyeLashUdimUv);
  vec4 lm = texture2D(uEyelashMaskTex, lashUv);
  float lashAlpha = max(lm.r, lm.g);
  if (lashAlpha < 0.33) discard;
  diffuseColor = vec4(uEyelashTint, 1.0);
}`
                  );
              };
              targetMat.needsUpdate = true;
            })()
          );
        }
      }

      // 2. Emissive Color + UV Box + Multiplier
      if (
        fix.emissiveColor &&
        mat.emissiveMap &&
        Array.isArray(fix.emissiveColor) &&
        fix.emissiveColor.length >= 3
      ) {
        mat.emissive.setRGB(
          fix.emissiveColor[0],
          fix.emissiveColor[1],
          fix.emissiveColor[2]
        );
        mat.needsUpdate = true;
      }
      if (fix.emissiveUVBox && mat.emissiveMap) {
        mat.emissiveMap = maskEmissiveTextureByUvBox(
          mat.emissiveMap,
          fix.emissiveUVBox
        );
        mat.emissiveIntensity =
          fix.emissiveMult != null
            ? Math.min(Math.max(fix.emissiveMult, 0), 3.0)
            : 0.2;
        mat.needsUpdate = true;
      } else if (fix.emissiveMult === 0 && !fix.emissiveUrl) {
        // Explicitly disabled emissive (e.g. Emissive=false or _M mask wrongly packed by CUE4Parse into glTF emissiveTexture)
        mat.emissiveMap = null;
        if (mat.emissive) mat.emissive.setHex(0x000000);
        mat.emissiveIntensity = 0;
        mat.needsUpdate = true;
      } else if (
        fix.emissiveMult != null &&
        (mat.emissiveMap ||
          (!mat.map &&
            mat.emissive &&
            mat.emissive.r + mat.emissive.g + mat.emissive.b > 0.01))
      ) {
        mat.emissiveIntensity = Math.min(Math.max(fix.emissiveMult, 0), 3.0);
        mat.needsUpdate = true;
      }

      // 2b. Real Fortnite SRM/SRMO Roughness/Metallic Map (always replace raw GLB map with calibrated UE5 unpacking)
      if (fix.srmUrl && !fix.animeCel && (!hasSlurp || hasMaskedSlurp) && !hasTranslucentGlass && !hasVfxEnergy && !hasVoidEnergy) {
        const srmUrl = resolveSidecarUrl(baseUrl, fix.srmUrl);
        if (srmUrl) {
          const rMult = typeof fix.roughnessMult === "number" && fix.roughnessMult > 0.1 ? fix.roughnessMult : 1.0;
          jobs.push(
            (async () => {
              const srmTex = await loadSrmTexture(
                srmUrl,
                Boolean(fix.srmSwapGB),
                rMult
              );
              if (srmTex) {
                mat.roughnessMap = srmTex;
                mat.metalnessMap = srmTex;
                mat.roughness = 1.0;
                mat.metalness = 1.0;
                mat.needsUpdate = true;
              }
            })()
          );
        }
      }

      // 2c. Human Skin Subsurface Wrap Lighting
      if (fix.isHumanSkin && !fix.animeCel && !fix.eyeTeeth) {
        applyFortniteSkinSubsurfacePatch(mat);
      }

      // 2d. 3D Hologram shader
      if (fix.hologram) {
        const bc = Array.isArray(fix.hologram.baseColor)
          ? fix.hologram.baseColor
          : [0.12, 0.36, 1.0];
        const sc = Array.isArray(fix.hologram.strokeColor)
          ? fix.hologram.strokeColor
          : [0.6, 1.3, 2.5];
        const sMax = Math.max(1, sc[0], sc[1], sc[2]);
        const sr = Math.min(1, (sc[0] / sMax) * 0.95);
        const sg = Math.min(1, (sc[1] / sMax) * 0.95);
        const sb = Math.min(1, (sc[2] / sMax) * 1.0);
        const hMat = new THREE.MeshStandardMaterial({
          color: new THREE.Color(
            Math.min(0.45, bc[0] * 0.55),
            Math.min(0.65, bc[1] * 0.85),
            Math.min(1.0, bc[2] * 0.95)
          ),
          emissive: new THREE.Color(sr * 0.35, sg * 0.65, sb * 0.98),
          emissiveIntensity: 0.78,
          roughness: 0.22,
          metalness: 0.15,
          transparent: true,
          opacity: 0.9,
          side: THREE.DoubleSide,
          depthWrite: true,
        });
        const holoStroke = new THREE.Vector3(sr * 0.42, sg * 0.78, sb * 1.05);
        hMat.customProgramCacheKey = () => "fn_hologram_3dhb_v2";
        hMat.onBeforeCompile = (shader) => {
          shader.uniforms.uHoloTime = sharedHoloTime;
          shader.uniforms.uHoloStroke = { value: holoStroke };
          shader.vertexShader =
            "varying vec3 vHoloWorldPos;\n" +
            shader.vertexShader.replace(
              "#include <worldpos_vertex>",
              "#include <worldpos_vertex>\nvHoloWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;"
            );
          shader.fragmentShader =
            "uniform float uHoloTime;\nuniform vec3 uHoloStroke;\nvarying vec3 vHoloWorldPos;\n" +
            shader.fragmentShader.replace(
              "#include <opaque_fragment>",
              `{
  vec3 hN = normalize(normal);
  vec3 hV = normalize(vViewPosition);
  float hFres = pow(1.0 - abs(dot(hN, hV)), 1.9);
  float hScan = 0.80 + 0.20 * sin(vHoloWorldPos.y * 130.0 - uHoloTime * 9.0);
  outgoingLight = outgoingLight * hScan + uHoloStroke * (0.18 + hFres * 0.85);
  diffuseColor.a = clamp(0.76 + hFres * 0.22, 0.74, 0.98);
}
#include <opaque_fragment>`
            );
        };
        if (Array.isArray(obj.material)) obj.material[matIdx] = hMat;
        else obj.material = hMat;
        return;
      }

      // 3. Unified Anime/Cartoon Cel + Flipbook Face + Anime Eye + Hide Elements + UV2Composite + Slurp + Elastic Suit + Cosmic Galaxy
      if (needsUnifiedProgram) {
        if (hasFlipbook || hasAnimeEye) {
          const faceUvAttr =
            obj.geometry.attributes.uv1 && hasAnyUv1Data(obj.geometry)
              ? obj.geometry.attributes.uv1
              : obj.geometry.attributes.uv;
          if (faceUvAttr) obj.geometry.setAttribute("aFaceUv", faceUvAttr);
          if (obj.geometry.attributes.uv)
            obj.geometry.setAttribute("aBaseUv", obj.geometry.attributes.uv);
        }
        const aeVcAttr = Boolean(hasAnimeEye && fix.animeEye?.pupilVcMask)
          ? getHideColorAttr(obj.geometry)
          : null;
        const hasAeVc = Boolean(aeVcAttr);
        if (hasAeVc && aeVcAttr) {
          obj.geometry.setAttribute("aAeVc", aeVcAttr);
        }
        const toonVcAttr = Boolean(fix.animeCel?.toonAtlasUrl)
          ? getHideColorAttr(obj.geometry)
          : null;
        const hasToonAtlas = Boolean(fix.animeCel?.toonAtlasUrl && toonVcAttr);
        const toonVcNeedsSrgb = Boolean(hasToonAtlas && toonVcAttr === obj.geometry.attributes.color);
        if (hasToonAtlas && toonVcAttr) {
          obj.geometry.setAttribute("aToonVc", toonVcAttr);
        }
        const hasCelDflUv = Boolean(fix.animeCel?.dflUrl && obj.geometry.attributes.uv);
        if ((hasCelStars || hasCelDflUv) && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aCelUv", obj.geometry.attributes.uv);
        }
        const hideNeedsSrgb = Boolean(hasHideElements && hideColorAttr === obj.geometry.attributes.color);
        if (hasHideElements && hideColorAttr) {
          obj.geometry.setAttribute("aHideColor", hideColorAttr);
        }
        const penColorAttr =
          hasPencilTint && fix.animeCel?.pencilTint?.colorSkin
            ? getHideColorAttr(obj.geometry)
            : null;
        const hasPencilSkinVc = Boolean(penColorAttr);
        if (hasPencilSkinVc && penColorAttr) {
          obj.geometry.setAttribute("aPenColor", penColorAttr);
        }
        if (hasUv2Overlay && obj.geometry.attributes.uv1) {
          obj.geometry.setAttribute("aUv2Overlay", obj.geometry.attributes.uv1);
        }
        const hasSlurpUv1 = Boolean(
          hasSlurp &&
            !hasMaskedSlurp &&
            fix.slurpLiquid?.isHead &&
            obj.geometry.attributes.uv1
        );
        if (hasSlurpUv1 && obj.geometry.attributes.uv1) {
          obj.geometry.setAttribute("aSlurpUv1", obj.geometry.attributes.uv1);
        }
        if (hasMaskedSlurp && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aSlurpUv", obj.geometry.attributes.uv);
        }
        if (hasRegionTint && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aRegionUv", obj.geometry.attributes.uv);
        }
        const impVcAttr = hasImpulseColors
          ? getHideColorAttr(obj.geometry)
          : null;
        const hasImpVc = Boolean(hasImpulseColors && impVcAttr);
        if (hasImpVc && impVcAttr) {
          obj.geometry.setAttribute("aImpColor", impVcAttr);
        }
        if (hasImitatorFace && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute(
            "aImUv",
            obj.geometry.attributes.uv1 || obj.geometry.attributes.uv
          );
        }
        const elasticVcAttr = hasElasticSuit
          ? getHideColorAttr(obj.geometry)
          : null;
        const hasElasticVc = Boolean(hasElasticSuit && elasticVcAttr);
        if (hasElasticSuit && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aElasticUv", obj.geometry.attributes.uv);
          if (elasticVcAttr) {
            obj.geometry.setAttribute("aElasticVc", elasticVcAttr);
          }
        }
        if (hasNeonTightSuit && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aNtsUv", obj.geometry.attributes.uv);
        }
        if (hasCosmicGalaxy && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aCosmicUv", obj.geometry.attributes.uv);
        }
        if (hasVfxEnergy && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aVfxUv", obj.geometry.attributes.uv);
        }
        if (hasVoidEnergy && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aVoidUv", obj.geometry.attributes.uv);
        }
        if (hasCrystalChrome && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aCrystalUv", obj.geometry.attributes.uv);
        }
        if ((hasSuperLevel || hasInfernoGlow || hasDfVisor) && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aFxExtraUv", obj.geometry.attributes.uv);
        }
        const hasDvUv1 = Boolean(
          hasDfVisor &&
            fix.dfVisor?.useUv1 &&
            obj.geometry.attributes.uv1 &&
            hasAnyUv1Data(obj.geometry)
        );
        if (hasDfVisor && (hasDvUv1 || obj.geometry.attributes.uv)) {
          obj.geometry.setAttribute(
            "aDvUv",
            hasDvUv1 ? obj.geometry.attributes.uv1 : obj.geometry.attributes.uv
          );
        }
        if (hasBlockStack && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aBsUv", obj.geometry.attributes.uv);
        }
        if (hasPixieParts && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aPpUv", obj.geometry.attributes.uv);
        }
        if (hasSpriteCreature) {
          const scFaceAttr = obj.geometry.attributes.uv1 || obj.geometry.attributes.uv;
          if (scFaceAttr) {
            obj.geometry.setAttribute("aScFaceUv", scFaceAttr);
          }
        }
        if (hasTranslucentGlass && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aGlassUv", obj.geometry.attributes.uv);
        }
        if (hasFpSurfaceFx && obj.geometry.attributes.uv) {
          obj.geometry.setAttribute("aFpFxUv", obj.geometry.attributes.uv);
        }
        const acVcAttr = isAccumulateHood ? getHideColorAttr(obj.geometry) : null;
        if (acVcAttr) {
          obj.geometry.setAttribute("aAcVc", acVcAttr);
        }
        const bcVcAttr = isBuffCatComicHead ? getHideColorAttr(obj.geometry) : null;
        if (bcVcAttr) {
          obj.geometry.setAttribute("aBcVc", bcVcAttr);
        }

        const targetMat = mat;
        if (isStarsWire || isNeonRibbon) {
          targetMat.polygonOffset = true;
          targetMat.polygonOffsetFactor = -16;
          targetMat.polygonOffsetUnits = -16;
          targetMat.depthWrite = false;
          targetMat.transparent = false;
          targetMat.side = THREE.DoubleSide;
          obj.renderOrder = Math.max(obj.renderOrder || 0, 6);
        }
        if (isFirecrackerEye || isFirecrackerMouth || isFirecrackerBrow || isCornyMouth || isCandyEyes) {
          targetMat.side = THREE.DoubleSide;
          targetMat.alphaTest = 0.0;
          obj.renderOrder = Math.max(obj.renderOrder || 0, 6);
        }
        if (hasTranslucentGlass) {
          const gl = fix.translucentGlass!;
          const isBadCatGlass = /badcat_glass/i.test(mat.name || "");
          if (isBadCatGlass) {
            gl.tintColor = [1.0, 0.02, 0.03];
            gl.rimColor = [1.0, 0.28, 0.30];
            gl.innerOpacity = 0.22;
            gl.outerOpacity = 0.72;
          }
          targetMat.map = null;
          targetMat.emissiveMap = null;
          targetMat.roughnessMap = null;
          targetMat.metalnessMap = null;
          targetMat.color.setHex(0xffffff);
          targetMat.roughness = gl.roughness ?? 0.08;
          targetMat.metalness = 0.14;
          targetMat.envMapIntensity = 1.7;
          targetMat.transparent = true;
          targetMat.depthWrite = false;
          targetMat.side = THREE.FrontSide;
          if (targetMat.emissive) {
            targetMat.emissive.setHex(0x000000);
            targetMat.emissiveIntensity = 0;
          }
          obj.renderOrder = Math.max(obj.renderOrder || 0, 4);
        }
        if (hasSpriteCreature && !fix.spriteCreature?.hasBodyTexture) {
          targetMat.map = null;
          targetMat.color.setHex(0xffffff);
          targetMat.roughness = 0.14;
          targetMat.metalness = 0.0;
        }
        if (isGrizzlyVeil) {
          targetMat.transparent = true;
          targetMat.depthWrite = false;
          targetMat.side = THREE.DoubleSide;
          targetMat.opacity = 0.45;
          obj.renderOrder = Math.max(obj.renderOrder || 0, 5);
        }
        if (isTallChoreGhost) {
          targetMat.transparent = true;
          targetMat.depthWrite = false;
          targetMat.opacity = 0.62;
          targetMat.roughness = 0.22;
          targetMat.metalness = 0.0;
          if (targetMat.emissive) {
            targetMat.emissive.setRGB(0.08, 0.92, 0.42);
            targetMat.emissiveIntensity = 0.55;
          }
          obj.renderOrder = Math.max(obj.renderOrder || 0, 4);
        }
        if (hasVoidEnergy) {
          targetMat.map = null;
          targetMat.emissiveMap = null;
          targetMat.roughnessMap = null;
          targetMat.metalnessMap = null;
          targetMat.color.setHex(0xffffff);
          targetMat.roughness = 0.85;
          targetMat.metalness = 0.0;
          targetMat.envMapIntensity = 0.15;
          targetMat.transparent = false;
          targetMat.depthWrite = true;
          if (targetMat.emissive) {
            targetMat.emissive.setHex(0x000000);
            targetMat.emissiveIntensity = 0;
          }
        }
        if (hasVfxEnergy) {
          const vf = fix.vfxEnergy!;
          targetMat.map = null;
          targetMat.emissiveMap = null;
          targetMat.roughnessMap = null;
          targetMat.metalnessMap = null;
          targetMat.color.setHex(0x000000);
          targetMat.roughness = 0.9;
          targetMat.metalness = 0.0;
          targetMat.envMapIntensity = 0.0;
          targetMat.transparent = true;
          targetMat.depthWrite = false;
          targetMat.side = THREE.DoubleSide;
          targetMat.blending = vf.isAdditive
            ? THREE.AdditiveBlending
            : THREE.NormalBlending;
          if (targetMat.emissive) {
            targetMat.emissive.setHex(0x000000);
            targetMat.emissiveIntensity = 0;
          }
          obj.renderOrder = Math.max(obj.renderOrder || 0, 4);
        }
        if (hasSlurp) {
          targetMat.color.setHex(0xffffff);
          if (!hasMaskedSlurp) {
            targetMat.roughness = 0.11;
            targetMat.metalness = 0.04;
            targetMat.envMapIntensity = 1.35;
            targetMat.roughnessMap = null;
            targetMat.metalnessMap = null;
          }
          if (fix.slurpLiquid?.isOuterShell) {
            targetMat.transparent = true;
            targetMat.depthWrite = false;
            targetMat.side = THREE.FrontSide;
            obj.renderOrder = Math.max(obj.renderOrder || 0, 3);
          } else if (fix.slurpLiquid?.isHead) {
            targetMat.transparent = false;
            targetMat.depthWrite = true;
            obj.renderOrder = Math.max(obj.renderOrder || 0, 1);
          }
          if (!targetMat.emissiveMap && targetMat.emissive) {
            targetMat.emissive.setHex(0x000000);
            targetMat.emissiveIntensity = 0;
          }
        }
        if (hasElasticSuit) {
          targetMat.color.setHex(0xffffff);
          if (!targetMat.emissiveMap && !fix.emissiveUrl && targetMat.emissive) {
            targetMat.emissive.setHex(0x000000);
            targetMat.emissiveIntensity = 0;
          }
        }
        if (fix.animeCel) {
          targetMat.roughness = 1.0;
          targetMat.metalness = 0.0;
          targetMat.envMapIntensity = 0.0;
          targetMat.roughnessMap = null;
          targetMat.metalnessMap = null;
          if (
            fix.animeCel.wantsOutline !== false &&
            !Array.isArray(obj.material)
          ) {
            const isHeadLike =
              (mNameLow.includes("head") || mNameLow.includes("face")) &&
              !mNameLow.includes("faceacc") &&
              !mNameLow.includes("hair");
            pendingOutlines.push({
              mesh: obj,
              inkColor: fix.animeCel.inkColor,
              isHeadLike,
              hideFix: hasHideElements ? effectiveHideFix ?? null : null,
            });
          }
        }

        const fb = hasFlipbook ? fix.flipbookFace! : null;
        const cel = fix.animeCel ?? null;
        const ae = hasAnimeEye ? fix.animeEye! : null;
        const he = hasHideElements ? effectiveHideFix! : null;
        const uv2 = hasUv2Overlay ? fix.uv2Composite! : null;
        const sl = hasSlurp ? fix.slurpLiquid! : null;
        const rt = hasRegionTint ? fix.regionTint! : null;
        const el = hasElasticSuit ? fix.elasticSuit! : null;
        const nts = hasNeonTightSuit ? fix.neonTightSuit! : null;
        const cg = hasCosmicGalaxy ? fix.cosmicGalaxy! : null;
        const tg = hasTranslucentGlass ? fix.translucentGlass! : null;
        const ve = hasVfxEnergy ? fix.vfxEnergy! : null;
        const vd = hasVoidEnergy ? fix.voidEnergy! : null;
        const cc = hasCrystalChrome ? fix.crystalChrome! : null;
        const slv = hasSuperLevel ? fix.superLevel! : null;
        const ig = hasInfernoGlow ? fix.infernoGlow! : null;
        const dv = hasDfVisor ? fix.dfVisor! : null;
        const bs = hasBlockStack ? fix.blockStack! : null;
        const pp = hasPixieParts ? fix.pixieParts! : null;
        const sc = hasSpriteCreature ? fix.spriteCreature! : null;
        const fpFx = hasFpSurfaceFx ? fix.fpSurfaceFx! : null;
        const ac = hasAstroCoat ? fix.astroCoat! : null;
        const gm = hasGmapLayers ? fix.gmapLayers! : null;
        const impC = hasImpVc ? fix.impulseColors! : null;
        const imF = hasImitatorFace ? fix.imitatorFace! : null;

        jobs.push(
          (async () => {
            const dummy = getDummyFaceTex();
            const eyesSub = fb?.eyesSubImages || 3;
            const mouthSub = fb?.mouthSubImages || 4;
            const browsSub = fb?.browsSubImages || 3;
            const mouthIdx = fb
              ? mouthSub === 4 && (!fb.mouthIndex || fb.mouthIndex === 0)
                ? 11
                : fb.mouthIndex || 0
              : 0;
            const eyeIdx = fb?.eyeIndex || 0;
            const browIdx = fb?.browIndex || 0;
            const aeMouthIdx = ae
              ? isSmoothGriffinHead && (!ae.mouthIndex || ae.mouthIndex === 0)
                ? 2
                : isWidowHead && (!ae.mouthIndex || ae.mouthIndex <= 1)
                ? 15
                : typeof ae.mouthIndex === "number"
                ? ae.mouthIndex
                : ae.fbEyeUrl
                ? 0
                : 11
              : 11;
            const aeEyeIdx = ae && typeof ae.eyeIndex === "number" ? ae.eyeIndex : 0;

            const uFbEyes = resolveSidecarUrl(baseUrl, fb?.eyesUrl);
            const uFbMouth = resolveSidecarUrl(baseUrl, fb?.mouthUrl);
            const uFbBrows = resolveSidecarUrl(baseUrl, fb?.browsUrl);
            const uLit = resolveSidecarUrl(baseUrl, cel?.colorLitUrl);
            const uShd = resolveSidecarUrl(baseUrl, cel?.colorShadedUrl);
            const uDfl = resolveSidecarUrl(baseUrl, cel?.dflUrl);
            const uStt = resolveSidecarUrl(baseUrl, cel?.sttUrl);
            const uCelEmis = resolveSidecarUrl(baseUrl, cel?.emissiveUrl);
            const uCelStarsMask = resolveSidecarUrl(baseUrl, cel?.starsMaskUrl);
            const uCelStarsTex = resolveSidecarUrl(baseUrl, cel?.starsTexUrl);
            const uToonAtlas = resolveSidecarUrl(baseUrl, cel?.toonAtlasUrl);
            const uPupil = resolveSidecarUrl(baseUrl, ae?.pupilUrl);
            const uPupilL = resolveSidecarUrl(baseUrl, ae?.pupilUrlL);
            const uPupilR = resolveSidecarUrl(baseUrl, ae?.pupilUrlR);
            const uEyeMask = resolveSidecarUrl(baseUrl, ae?.eyeMaskUrl);
            const uAeMouth = resolveSidecarUrl(baseUrl, ae?.fbMouthUrl);
            const uAeEye = resolveSidecarUrl(baseUrl, ae?.fbEyeUrl);
            const uAeBrow = resolveSidecarUrl(baseUrl, ae?.fbBrowUrl);
            const uUv2Diff = resolveSidecarUrl(baseUrl, uv2?.diffuseUrl);
            const uUv2Alpha = resolveSidecarUrl(baseUrl, uv2?.alphaUrl);
            const uSlurpBubble = resolveSidecarUrl(baseUrl, sl?.bubbleUrl);
            const uSlurpMask = resolveSidecarUrl(baseUrl, sl?.maskUrl);
            const uRegionMask = resolveSidecarUrl(baseUrl, rt?.maskUrl);
            const uElasticPat = resolveSidecarUrl(baseUrl, el?.patternUrl);
            const uNtsMask = resolveSidecarUrl(baseUrl, nts?.maskUrl);
            const uNtsRamp = resolveSidecarUrl(baseUrl, nts?.rampUrl);
            const uNtsStripe = resolveSidecarUrl(baseUrl, nts?.stripeUrl);
            const stItem0 = cel?.stickers?.items?.[0] ?? null;
            const stItem1 = cel?.stickers?.items?.[1] ?? null;
            const uCelSt0 = resolveSidecarUrl(baseUrl, stItem0?.url);
            const uCelSt1 = resolveSidecarUrl(baseUrl, stItem1?.url);
            const fcTint = cel?.firstClass ?? null;
            const uFcMask = resolveSidecarUrl(baseUrl, fcTint?.maskUrl);
            const penTint = cel?.pencilTint ?? null;
            const uPenMask = resolveSidecarUrl(baseUrl, penTint?.maskUrl);
            const uElasticM = resolveSidecarUrl(baseUrl, el?.maskUrl);
            const uCosmicGal = resolveSidecarUrl(baseUrl, cg?.galaxyUrl);
            const uCosmicStars = resolveSidecarUrl(baseUrl, cg?.starsUrl);
            const uCosmicFx = resolveSidecarUrl(baseUrl, cg?.fxMaskUrl);
            const uGlassThinFilm = resolveSidecarUrl(baseUrl, tg?.thinFilmUrl);
            const uGlassDiff = resolveSidecarUrl(baseUrl, tg?.diffuseUrl);
            const uVfxNoise = resolveSidecarUrl(baseUrl, ve?.noiseUrl);
            const uVfxMask = resolveSidecarUrl(baseUrl, ve?.maskUrl);
            const uVoidNoise = resolveSidecarUrl(baseUrl, vd?.noiseUrl);
            const uVoidEmis = resolveSidecarUrl(baseUrl, vd?.emissiveMapUrl);
            const uVoidFx = resolveSidecarUrl(baseUrl, vd?.fxMaskUrl);
            const uVoidAo = resolveSidecarUrl(baseUrl, vd?.aoUrl);
            const uCrystalMask = resolveSidecarUrl(baseUrl, cc?.maskUrl);
            const uCrystalGrad = resolveSidecarUrl(baseUrl, cc?.gradientUrl);
            const uCrystalSecGrad = resolveSidecarUrl(baseUrl, cc?.secondaryGradUrl);
            const uCrystalThin = resolveSidecarUrl(baseUrl, cc?.thinFilmUrl);
            const uSlvMask = resolveSidecarUrl(baseUrl, slv?.maskUrl);
            const uSlvMask2 = resolveSidecarUrl(baseUrl, slv?.mask2Url);
            const uSlvGrad = resolveSidecarUrl(baseUrl, slv?.gradientUrl);
            const uIgMask = resolveSidecarUrl(baseUrl, ig?.maskUrl);
            const uIgNoise = resolveSidecarUrl(baseUrl, ig?.noiseUrl);
            const uIgGrad = resolveSidecarUrl(baseUrl, ig?.gradientUrl);
            const uDvDf = resolveSidecarUrl(baseUrl, dv?.dfUrl);
            const uDvMask = resolveSidecarUrl(baseUrl, dv?.maskUrl);
            const uBsSkin = resolveSidecarUrl(baseUrl, bs?.skinDiffuseUrl);
            const uBsFx = resolveSidecarUrl(baseUrl, bs?.fxMaskUrl);
            const uBsMask = resolveSidecarUrl(baseUrl, bs?.maskUrl);
            const uPpFx = resolveSidecarUrl(baseUrl, pp?.fxMaskUrl);
            const uPpFx1 = resolveSidecarUrl(baseUrl, pp?.fx1MaskUrl);
            const uPpAo = resolveSidecarUrl(baseUrl, pp?.aoMaskUrl);
            const uScEye = resolveSidecarUrl(baseUrl, sc?.eyeUrl);
            const uScMouth = resolveSidecarUrl(baseUrl, sc?.mouthUrl);
            const uFpFxMask = resolveSidecarUrl(baseUrl, fpFx?.fxMaskUrl);
            const uFpPulse = resolveSidecarUrl(baseUrl, fpFx?.pulseFxUrl);

            const [
              eyesTex,
              mouthTex,
              browsTex,
              litTex,
              shadedTex,
              dflTex,
              sttTex,
              celEmisTex,
              celStarsMaskTex,
              celStarsTex,
              toonAtlasTex,
              pupilTexMain,
              pupilTexL,
              pupilTexR,
              eyeMaskTex,
              aeMouthTex,
              aeEyeTex,
              aeBrowTex,
              uv2DiffTex,
              uv2AlphaTex,
              slurpBubbleTex,
              slurpMaskTex,
              regionMaskTex,
              elasticPatTex,
              elasticMTex,
              cosmicGalTex,
              cosmicStarsTex,
              cosmicFxTex,
              glassThinFilmTex,
              glassDiffTex,
              vfxNoiseTex,
              vfxMaskTex,
              voidNoiseTex,
              voidEmisTex,
              voidFxTex,
              voidAoTex,
              crystalMaskTex,
              crystalGradTex,
              crystalSecGradTex,
              crystalThinTex,
              slvMaskTex,
              slvMask2Tex,
              slvGradTex,
              igMaskTex,
              igNoiseTex,
              igGradTex,
              dvDfTex,
              dvMaskTex,
              bsSkinTex,
              bsFxTex,
              bsMaskTex,
              ppFxTex,
              ppFx1Tex,
              ppAoTex,
              scEyeTex,
              scMouthTex,
              fpFxMaskTex,
              fpPulseTex,
              ntsMaskTex,
              ntsRampTex,
              ntsStripeTex,
              celSt0Tex,
              celSt1Tex,
              fcMaskTex,
              penMaskTex,
              imVisorTex,
              imFbTex,
              acMaskTex,
              acNoiseTex,
              gmMaskTex,
              gmL1Tex,
              gmL2Tex,
              gmL3Tex,
              gmL4Tex,
              gmL5Tex,
              cdFxTex,
            ] = await Promise.all([
              uFbEyes ? loadFlipbookCellTexture(uFbEyes, eyesSub, eyeIdx, true) : null,
              uFbMouth ? loadFlipbookCellTexture(uFbMouth, mouthSub, mouthIdx, true) : null,
              uFbBrows ? loadFlipbookCellTexture(uFbBrows, browsSub, browIdx, false) : null,
              uLit ? loadSrgbTexture(uLit) : null,
              uShd ? loadSrgbTexture(uShd) : null,
              uDfl ? loadLinearTexture(uDfl) : null,
              uStt ? loadLinearTexture(uStt) : null,
              uCelEmis ? loadSrgbTexture(uCelEmis) : null,
              uCelStarsMask ? loadLinearTexture(uCelStarsMask, false) : null,
              uCelStarsTex ? loadSrgbTexture(uCelStarsTex, false, true) : null,
              uToonAtlas ? loadSrgbTexture(uToonAtlas, true) : null,
              uPupil ? loadSrgbTexture(uPupil, true) : null,
              uPupilL ? loadSrgbTexture(uPupilL, true) : null,
              uPupilR ? loadSrgbTexture(uPupilR, true) : null,
              uEyeMask ? loadLinearTexture(uEyeMask) : null,
              uAeMouth ? loadFlipbookCellTexture(uAeMouth, ae?.mouthCols || 4, aeMouthIdx, true, ae?.mouthRows || ae?.mouthCols || 4) : null,
              uAeEye ? loadFlipbookCellTexture(uAeEye, ae?.eyeCols || 3, aeEyeIdx, true, ae?.eyeRows || ae?.eyeCols || 3) : null,
              uAeBrow ? loadFlipbookCellTexture(uAeBrow, ae?.browCols || 4, 0, true, ae?.browRows || 1) : null,
              uUv2Diff ? loadSrgbTexture(uUv2Diff, true, false, true) : null,
              uUv2Alpha ? loadLinearTexture(uUv2Alpha) : null,
              uSlurpBubble ? loadLinearTexture(uSlurpBubble, true) : null,
              uSlurpMask ? loadLinearTexture(uSlurpMask, false) : null,
              uRegionMask ? loadLinearTexture(uRegionMask, false) : null,
              uElasticPat ? loadLinearTexture(uElasticPat, false) : null,
              uElasticM ? loadLinearTexture(uElasticM, false) : null,
              uCosmicGal ? loadSrgbTexture(uCosmicGal, false, true, true) : null,
              uCosmicStars ? loadLinearTexture(uCosmicStars, true) : null,
              uCosmicFx ? loadLinearTexture(uCosmicFx, false) : null,
              uGlassThinFilm ? loadSrgbTexture(uGlassThinFilm, true) : null,
              uGlassDiff ? loadSrgbTexture(uGlassDiff) : null,
              uVfxNoise ? loadLinearTexture(uVfxNoise, true) : null,
              uVfxMask ? loadLinearTexture(uVfxMask, false) : null,
              uVoidNoise ? loadLinearTexture(uVoidNoise, true) : null,
              uVoidEmis ? loadSrgbTexture(uVoidEmis) : null,
              uVoidFx ? loadLinearTexture(uVoidFx, false) : null,
              uVoidAo ? loadLinearTexture(uVoidAo, false) : null,
              uCrystalMask ? loadLinearTexture(uCrystalMask, false) : null,
              uCrystalGrad ? loadSrgbTexture(uCrystalGrad, true) : null,
              uCrystalSecGrad ? loadSrgbTexture(uCrystalSecGrad, true) : null,
              uCrystalThin ? loadSrgbTexture(uCrystalThin, true) : null,
              uSlvMask ? loadLinearTexture(uSlvMask, false) : null,
              uSlvMask2 ? loadLinearTexture(uSlvMask2, false) : null,
              uSlvGrad ? loadSrgbTexture(uSlvGrad, true) : null,
              uIgMask ? loadLinearTexture(uIgMask, false) : null,
              uIgNoise ? loadLinearTexture(uIgNoise, true) : null,
              uIgGrad ? loadSrgbTexture(uIgGrad, true) : null,
              uDvDf ? loadLinearTexture(uDvDf, true) : null,
              uDvMask ? loadLinearTexture(uDvMask, false) : null,
              uBsSkin ? loadSrgbTexture(uBsSkin) : null,
              uBsFx ? loadLinearTexture(uBsFx, false) : null,
              uBsMask ? loadLinearTexture(uBsMask, false) : null,
              uPpFx ? loadLinearTexture(uPpFx, false) : null,
              uPpFx1 ? loadLinearTexture(uPpFx1, false) : null,
              uPpAo ? loadLinearTexture(uPpAo, false) : null,
              uScEye ? loadFlipbookCellTexture(uScEye, sc?.eyeCols || 3, 0, true, sc?.eyeRows || 3) : null,
              uScMouth ? loadFlipbookCellTexture(uScMouth, sc?.mouthCols || 4, 0, true, sc?.mouthRows || 4) : null,
              uFpFxMask ? loadLinearTexture(uFpFxMask, false) : null,
              uFpPulse ? loadLinearTexture(uFpPulse, false) : null,
              uNtsMask ? loadLinearTexture(uNtsMask, true) : null,
              uNtsRamp ? loadLinearTexture(uNtsRamp, false) : null,
              uNtsStripe ? loadSrgbTexture(uNtsStripe, true) : null,
              uCelSt0 ? loadLinearTexture(uCelSt0, true) : null,
              uCelSt1 ? loadLinearTexture(uCelSt1, true) : null,
              uFcMask ? loadLinearTexture(uFcMask, false) : null,
              uPenMask ? loadLinearTexture(uPenMask, false) : null,
              imF?.visorEmissiveUrl
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, imF.visorEmissiveUrl)!)
                : null,
              imF?.flipbookUrl
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, imF.flipbookUrl)!)
                : null,
              ac?.coatMaskUrl
                ? loadLinearTexture(resolveSidecarUrl(baseUrl, ac.coatMaskUrl)!, false)
                : null,
              ac?.noiseUrl
                ? loadLinearTexture(resolveSidecarUrl(baseUrl, ac.noiseUrl)!, true)
                : null,
              gm?.maskUrl
                ? loadLinearTexture(resolveSidecarUrl(baseUrl, gm.maskUrl)!, false)
                : null,
              gm?.layer1Url
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, gm.layer1Url)!, false, false, true)
                : null,
              gm?.layer2Url
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, gm.layer2Url)!, false, false, true)
                : null,
              gm?.layer3Url
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, gm.layer3Url)!, false, false, true)
                : null,
              gm?.layer4Url
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, gm.layer4Url)!, false, false, true)
                : null,
              gm?.layer5Url
                ? loadSrgbTexture(resolveSidecarUrl(baseUrl, gm.layer5Url)!, false, false, true)
                : null,
              isCupidDarkFx && fix.emissiveUrl
                ? loadLinearTexture(resolveSidecarUrl(baseUrl, fix.emissiveUrl)!, false)
                : null,
            ]);

            if (toonAtlasTex) {
              toonAtlasTex.minFilter = THREE.NearestFilter;
              toonAtlasTex.magFilter = THREE.NearestFilter;
              toonAtlasTex.generateMipmaps = false;
              toonAtlasTex.needsUpdate = true;
            }

            if (litTex) targetMat.map = litTex;

            const finalPupilL = ae?.usePupilMap ? (pupilTexL || pupilTexMain) : null;
            const finalPupilR = ae?.usePupilMap ? (pupilTexR || pupilTexMain) : null;
            const hasPupilTex = Boolean(ae?.usePupilMap && (finalPupilL || finalPupilR));
            const pupilIsMono = hasPupilTex
              ? isTextureMonochrome(finalPupilL || finalPupilR)
              : false;

            const gScale =
              fb && Array.isArray(fb.uvGlobalScale) && fb.uvGlobalScale.length >= 2
                ? new THREE.Vector2(
                    fb.uvGlobalScale[0] || 1,
                    fb.uvGlobalScale[1] || 1
                  )
                : new THREE.Vector2(1, 1);

            const specArr =
              cel && Array.isArray(cel.specColor) && cel.specColor.length >= 3
                ? cel.specColor
                : [1, 1, 1];
            const inkArr =
              cel && Array.isArray(cel.inkColor) && cel.inkColor.length >= 3
                ? cel.inkColor
                : [0.02, 0.02, 0.028];
            const pColArr =
              ae && Array.isArray(ae.pupilColor) && ae.pupilColor.length >= 3
                ? ae.pupilColor
                : [0, 0, 0];
            const offLArr =
              ae && Array.isArray(ae.offsetL) && ae.offsetL.length >= 2
                ? ae.offsetL
                : [0, 0];
            const offRArr =
              ae && Array.isArray(ae.offsetR) && ae.offsetR.length >= 2
                ? ae.offsetR
                : [0, 0];
            const hideMaskArr =
              he && Array.isArray(he.mask) && he.mask.length === 21
                ? he.mask
                : new Array<number>(21).fill(0);
            const hideMaskGArr =
              he && Array.isArray(he.maskG) && he.maskG.length === 21
                ? he.maskG
                : new Array<number>(21).fill(0);
            const hideMaskBArr =
              he && Array.isArray(he.maskB) && he.maskB.length === 21
                ? he.maskB
                : new Array<number>(21).fill(0);
            const hasHideG = Boolean(he && Array.isArray(he.maskG) && he.maskG.length === 21);
            const hasHideB = Boolean(he && Array.isArray(he.maskB) && he.maskB.length === 21);
            const hideChArr =
              he && Array.isArray(he.channel) && he.channel.length >= 4
                ? he.channel
                : [1, 0, 0, 0];

            const vec3Of = (arr?: number[] | null, def: [number, number, number] = [0, 0, 0]) =>
              Array.isArray(arr) && arr.length >= 3
                ? new THREE.Vector3(arr[0], arr[1], arr[2])
                : new THREE.Vector3(def[0], def[1], def[2]);

            const rawEdge = cg?.edgeFresnel && cg.edgeFresnel.length >= 3
              ? cg.edgeFresnel
              : [5.09, 8.59, 10.0];
            const edgeMax = Math.max(1.0, rawEdge[0], rawEdge[1], rawEdge[2]);
            const cosmicEdgeNorm = new THREE.Vector3(
              (rawEdge[0] / edgeMax) * 1.15,
              (rawEdge[1] / edgeMax) * 1.15,
              (rawEdge[2] / edgeMax) * 1.15
            );
            const cosmicFxHasGreen = cosmicFxTex
              ? detectMaskHasGreen(cosmicFxTex)
              : true;

            const uniforms = {
              uHoloTime: sharedHoloTime,
              uFaceEyes: { value: eyesTex || dummy },
              uFaceMouth: { value: mouthTex || dummy },
              uFaceBrows: { value: browsTex || dummy },
              uHasEyes: { value: eyesTex ? 1.0 : 0.0 },
              uHasMouth: { value: mouthTex ? 1.0 : 0.0 },
              uHasBrows: { value: browsTex ? 1.0 : 0.0 },
              uFaceGlobalScale: { value: gScale },
              uEyesTransform: {
                value: new THREE.Vector3(
                  fb?.eyesScale ?? 1.0,
                  fb?.eyesShiftX ?? 0.0,
                  fb?.eyesShiftY ?? 0.0
                ),
              },
              uMouthTransform: {
                value: new THREE.Vector3(
                  fb?.mouthScale ?? 2.0,
                  fb?.mouthShiftX ?? 0.0,
                  fb?.mouthShiftY ?? 0.0
                ),
              },
              uMouthTint: {
                value: new THREE.Vector4(
                  fb?.mouthTint?.[0] ?? 1.0,
                  fb?.mouthTint?.[1] ?? 1.0,
                  fb?.mouthTint?.[2] ?? 1.0,
                  fb?.mouthTint ? (fb?.mouthEmissive ? 2.0 : 1.0) : 0.0
                ),
              },
              uBrowsTransform: {
                value: new THREE.Vector3(
                  fb?.browsScale ?? 1.0,
                  fb?.browsShiftX ?? 0.0,
                  fb?.browsShiftY ?? 0.0
                ),
              },
              uCelLightDirView: sharedCelLightDirView,
              uColorShadedMap: { value: shadedTex || dummy },
              uHasColorShaded: { value: shadedTex ? 1.0 : 0.0 },
              uDflMap: { value: dflTex || dummy },
              uHasDflMap: { value: dflTex ? 1.0 : 0.0 },
              uSttMap: { value: sttTex || dummy },
              uHasSttMap: { value: sttTex ? 1.0 : 0.0 },
              uCelInkColor: {
                value: new THREE.Vector3(inkArr[0], inkArr[1], inkArr[2]),
              },
              uCelParams: {
                value: new THREE.Vector4(
                  cel ? cel.shadingBias ?? -0.05 : -0.1,
                  Math.min(0.14, Math.max(0.03, cel ? cel.shadingWidth ?? 0.12 : 0.12)),
                  cel ? Math.min(0.35, cel.specIntensity ?? 0.08) : 0.06,
                  cel ? cel.specHardness ?? 0.55 : 0.55
                ),
              },
              uCelSpecColor: {
                value: new THREE.Vector3(specArr[0], specArr[1], specArr[2]),
              },
              uCelRimExp: { value: Math.max(2.2, cel ? cel.rimExp ?? 3.8 : 3.8) },
              uCelLutDarken: { value: cel?.lutDarken ?? 0.0 },
              uToonAtlasTex: { value: toonAtlasTex || dummy },
              uHasToonAtlas: { value: toonAtlasTex && hasToonAtlas ? 1.0 : 0.0 },
              uToonParams: {
                value: new THREE.Vector2(
                  cel?.toonIndex ?? 0.0,
                  toonVcNeedsSrgb ? 1.0 : 0.0
                ),
              },
              uCelEmisMap: { value: celEmisTex || dummy },
              uHasCelEmis: { value: celEmisTex ? 1.0 : 0.0 },
              uCelStarsMask: { value: celStarsMaskTex || dummy },
              uCelStarsTex: { value: celStarsTex || dummy },
              uHasCelStars: { value: celStarsMaskTex ? 1.0 : 0.0 },
              uHasCelStarsTex: { value: celStarsTex ? 1.0 : 0.0 },
              uCelSt0Tex: { value: celSt0Tex || dummy },
              uCelSt1Tex: { value: celSt1Tex || dummy },
              uHasCelSt0: { value: celSt0Tex ? 1.0 : 0.0 },
              uHasCelSt1: { value: celSt1Tex ? 1.0 : 0.0 },
              uCelSt0Rect: {
                value: new THREE.Vector4(
                  stItem0?.offsetU ?? 0.0,
                  stItem0?.offsetV ?? 0.0,
                  stItem0?.scaleU ?? 1.0,
                  stItem0?.scaleV ?? 1.0
                ),
              },
              uCelSt1Rect: {
                value: new THREE.Vector4(
                  stItem1?.offsetU ?? 0.0,
                  stItem1?.offsetV ?? 0.0,
                  stItem1?.scaleU ?? 1.0,
                  stItem1?.scaleV ?? 1.0
                ),
              },
              uCelSt0Lit: { value: vec3Of(stItem0?.colorLit, [1.0, 1.0, 1.0]) },
              uCelSt0Shd: { value: vec3Of(stItem0?.colorShaded, [0.5, 0.5, 0.5]) },
              uCelSt1Lit: { value: vec3Of(stItem1?.colorLit, [1.0, 1.0, 1.0]) },
              uCelSt1Shd: { value: vec3Of(stItem1?.colorShaded, [0.33, 0.33, 0.33]) },
              uFcMaskTex: { value: fcMaskTex || dummy },
              uHasFcMask: { value: fcMaskTex ? 1.0 : 0.0 },
              uFcIsCap: { value: fcTint?.isCap ? 1.0 : 0.0 },
              uFcSkin: { value: vec3Of(fcTint?.skin, [0.5, 0.3, 0.2]) },
              uFcUpperR: { value: vec3Of(fcTint?.upperR, [0.7, 0.1, 0.1]) },
              uFcUpperG: { value: vec3Of(fcTint?.upperG, [0.1, 0.2, 0.5]) },
              uFcUpperB: { value: vec3Of(fcTint?.upperB, [0.9, 0.9, 0.9]) },
              uFcLowerR: { value: vec3Of(fcTint?.lowerR, [0.7, 0.1, 0.1]) },
              uFcLowerG: { value: vec3Of(fcTint?.lowerG, [0.1, 0.2, 0.5]) },
              uFcLowerB: { value: vec3Of(fcTint?.lowerB, [0.9, 0.9, 0.9]) },
              uFcShoesR: { value: vec3Of(fcTint?.shoesR, [0.7, 0.1, 0.1]) },
              uFcShoesG: { value: vec3Of(fcTint?.shoesG, [0.1, 0.2, 0.5]) },
              uFcShoesB: { value: vec3Of(fcTint?.shoesB, [0.9, 0.9, 0.9]) },
              uFcCapR: { value: vec3Of(fcTint?.capR, [0.7, 0.1, 0.1]) },
              uFcCapG: { value: vec3Of(fcTint?.capG, [0.1, 0.2, 0.5]) },
              uFcCapB: { value: vec3Of(fcTint?.capB, [0.1, 0.2, 0.5]) },
              uPenMaskTex: { value: penMaskTex || dummy },
              uHasPenMask: { value: penMaskTex ? 1.0 : 0.0 },
              uPenHasR: { value: penTint?.colorR ? 1.0 : 0.0 },
              uPenHasG: { value: penTint?.colorG ? 1.0 : 0.0 },
              uPenHasB: { value: penTint?.colorB ? 1.0 : 0.0 },
              uPenR: { value: vec3Of(penTint?.colorR, [1.0, 1.0, 1.0]) },
              uPenG: { value: vec3Of(penTint?.colorG, [1.0, 1.0, 1.0]) },
              uPenB: { value: vec3Of(penTint?.colorB, [1.0, 1.0, 1.0]) },
              uPenHasSkin: { value: hasPencilSkinVc && penTint?.colorSkin ? 1.0 : 0.0 },
              uPenSkin: { value: vec3Of(penTint?.colorSkin, [1.0, 1.0, 1.0]) },
              uCelStarsInvert: { value: cel?.starsInvert ? 1.0 : 0.0 },
              uCelStarsCh: {
                value:
                  cel?.starsMaskChannel && cel.starsMaskChannel.length >= 4
                    ? new THREE.Vector4(
                        cel.starsMaskChannel[0],
                        cel.starsMaskChannel[1],
                        cel.starsMaskChannel[2],
                        cel.starsMaskChannel[3]
                      )
                    : new THREE.Vector4(0, 1, 0, 0),
              },
              uPupilTexL: { value: finalPupilL || dummy },
              uPupilTexR: { value: finalPupilR || dummy },
              uEyeMaskTex: { value: eyeMaskTex || dummy },
              uAeMouthTex: { value: aeMouthTex || dummy },
              uAeEyeTex: { value: aeEyeTex || dummy },
              uAeBrowTex: { value: aeBrowTex || dummy },
              uHasPupilTex: { value: hasPupilTex ? 1.0 : 0.0 },
              uHasEyeMask: { value: eyeMaskTex ? 1.0 : 0.0 },
              uHasAeMouth: { value: aeMouthTex ? 1.0 : 0.0 },
              uHasAeEye: { value: aeEyeTex ? 1.0 : 0.0 },
              uHasAeBrow: { value: aeBrowTex ? 1.0 : 0.0 },
              uAeUseUv0: { value: ae?.useUv0 ? 1.0 : 0.0 },
              uAeBrowScale: {
                value: new THREE.Vector2(
                  ae?.browScaleX ?? 0.13,
                  ae?.browScaleY ?? 0.2
                ),
              },
              uAeBrowOffset: {
                value: new THREE.Vector2(
                  ae?.browOffsetX ?? 0.08,
                  ae?.browOffsetY ?? -0.112
                ),
              },
              uPupilMultiply: { value: pupilIsMono ? 1.0 : 0.0 },
              uPupilScale: {
                value: new THREE.Vector2(ae?.scaleL ?? 1.0, ae?.scaleR ?? 1.0),
              },
              uPupilOffsetL: {
                value: new THREE.Vector2(offLArr[0], offLArr[1]),
              },
              uPupilOffsetR: {
                value: new THREE.Vector2(offRArr[0], offRArr[1]),
              },
              uPupilColor: {
                value: new THREE.Vector3(pColArr[0], pColArr[1], pColArr[2]),
              },
              uAeEyeScale: {
                value: new THREE.Vector2(
                  ae?.eyeScaleX ?? 0.45,
                  ae?.eyeScaleY ?? 0.45
                ),
              },
              uAeEyeOffset: {
                value: new THREE.Vector2(
                  ae?.eyeOffsetX ?? 0.22,
                  ae?.eyeOffsetY ?? 0.08
                ),
              },
              uAeEyeMirror: { value: ae?.eyeMirrorLeft === false ? 0.0 : 1.0 },
              uAeEyeTint: {
                value: isNekoVisor
                  ? new THREE.Vector3(1.0, 1.0, 1.0)
                  : vec3Of(ae?.eyeTint, [1.0, 1.0, 1.0]),
              },
              uAeEyeEmissive: { value: ae?.eyeEmissive ? 1.0 : 0.0 },
              uAeMouthTint: {
                value: isNekoVisor
                  ? new THREE.Vector3(1.0, 1.0, 1.0)
                  : vec3Of(ae?.mouthTint, [1.0, 1.0, 1.0]),
              },
              uAeMouthEmissive: { value: ae?.mouthEmissive ? 1.0 : 0.0 },
              uAeIrisColor: { value: vec3Of(ae?.irisColor, [0.0, 0.0, 0.0]) },
              uAeExtraFlags: {
                value: new THREE.Vector4(
                  ae?.mouthUseUv0 ? 1.0 : 0.0,
                  ae?.browUseUv0 ? 1.0 : 0.0,
                  ae?.pupilScaleDirect ? 1.0 : 0.0,
                  ae?.irisColor && ae.irisColor.length >= 3 ? 1.0 : 0.0
                ),
              },
              uAeFlags2: {
                value: new THREE.Vector4(
                  ae?.uvRotate90 ? 1.0 : 0.0,
                  typeof ae?.eyeCenterX === "number" ? ae.eyeCenterX : 0.5,
                  hasAeVc ? 1.0 : 0.0,
                  ae?.mouthSolidTint ? 1.0 : 0.0
                ),
              },
              uAeMouthScale: {
                value: new THREE.Vector2(
                  ae?.mouthScaleX ?? 0.4,
                  ae?.mouthScaleY ?? 0.4
                ),
              },
              uAeMouthOffset: {
                value: new THREE.Vector2(
                  ae?.mouthOffsetX ?? 0.0,
                  ae?.mouthOffsetY ?? 0.0
                ),
              },
              uHideMask: { value: hideMaskArr },
              uHideMaskG: { value: hideMaskGArr },
              uHideMaskB: { value: hideMaskBArr },
              uHideChannel: {
                value: new THREE.Vector4(
                  hideChArr[0],
                  hideChArr[1],
                  hideChArr[2],
                  hideChArr[3]
                ),
              },
              uHideFlags: {
                value: new THREE.Vector4(
                  hideNeedsSrgb ? 1.0 : 0.0,
                  hasHideG ? 1.0 : 0.0,
                  hasHideB ? 1.0 : 0.0,
                  he?.preserveBlueNonZero
                    ? 2.0
                    : he?.preserveWhiteBody
                    ? 1.0
                    : 0.0
                ),
              },
              uUv2DiffTex: { value: uv2DiffTex || dummy },
              uUv2AlphaTex: { value: uv2AlphaTex || dummy },
              uHasUv2Overlay: {
                value: uv2DiffTex && uv2AlphaTex ? 1.0 : 0.0,
              },
              uUv2AlphaCh: {
                value: new THREE.Vector4(
                  uv2?.alphaChannel?.[0] ?? 1.0,
                  uv2?.alphaChannel?.[1] ?? 0.0,
                  uv2?.alphaChannel?.[2] ?? 0.0,
                  uv2?.alphaChannel?.[3] ?? 0.0
                ),
              },
              // Slurp Liquid Gel uniforms
              uSlurpInner: { value: vec3Of(sl?.innerColor, [0.0, 0.12, 0.25]) },
              uSlurpInnerB: { value: vec3Of(sl?.innerColorB ?? sl?.innerColor, [0.0, 0.12, 0.25]) },
              uSlurpOuterA: { value: vec3Of(sl?.outerColorA, [0.0, 0.85, 0.65]) },
              uSlurpOuterB: { value: vec3Of(sl?.outerColorB, [0.0, 0.18, 0.95]) },
              uSlurpScatter: { value: vec3Of(sl?.scatterColor, [0.08, 0.0, 0.2]) },
              uSlurpEyeInner: { value: vec3Of(sl?.eyeInnerColor, [0.0, 0.0, 0.0]) },
              uSlurpEyeOuter: { value: vec3Of(sl?.eyeOuterColor, [0.0, 0.32, 0.26]) },
              uSlurpMouth: { value: vec3Of(sl?.mouthColor, [0.0, 0.15, 0.38]) },
              uSlurpBubbleTex: { value: slurpBubbleTex || dummy },
              uHasSlurpBubble: { value: slurpBubbleTex ? 1.0 : 0.0 },
              uSlurpMaskTex: { value: slurpMaskTex || dummy },
              uHasSlurpMask: { value: slurpMaskTex && hasMaskedSlurp ? 1.0 : 0.0 },
              uSlurpMaskChannel: {
                value:
                  Array.isArray(sl?.maskChannel) && sl.maskChannel.length >= 4
                    ? new THREE.Vector4(
                        sl.maskChannel[0],
                        sl.maskChannel[1],
                        sl.maskChannel[2],
                        sl.maskChannel[3]
                      )
                    : new THREE.Vector4(1, 0, 0, 0),
              },
              uSlurpIsHead: { value: sl?.isHead ? 1.0 : 0.0 },
              uSlurpIsOuterShell: { value: sl?.isOuterShell ? 1.0 : 0.0 },
              uSlurpGradMode: {
                value: new THREE.Vector2(
                  sl?.isHairGradient ? 1.0 : 0.0,
                  Math.max(0.6, Math.min(2.0, sl?.emissiveBoost ?? 1.0))
                ),
              },
              // Multi-Region Customizable Clothing / Accessory Tinting uniforms
              uRegionMaskTex: { value: regionMaskTex || dummy },
              uHasRegionMask: { value: regionMaskTex && hasRegionTint ? 1.0 : 0.0 },
              uRegionCh0: {
                value: (() => {
                  const ch = rt?.regions?.[0]?.channel;
                  return ch && ch.length >= 4
                    ? new THREE.Vector4(ch[0], ch[1], ch[2], ch[3])
                    : new THREE.Vector4(0, 0, 0, 0);
                })(),
              },
              uRegionCol0: { value: vec3Of(rt?.regions?.[0]?.color, [1, 1, 1]) },
              uRegionCh1: {
                value: (() => {
                  const ch = rt?.regions?.[1]?.channel;
                  return ch && ch.length >= 4
                    ? new THREE.Vector4(ch[0], ch[1], ch[2], ch[3])
                    : new THREE.Vector4(0, 0, 0, 0);
                })(),
              },
              uRegionCol1: { value: vec3Of(rt?.regions?.[1]?.color, [1, 1, 1]) },
              uRegionCh2: {
                value: (() => {
                  const ch = rt?.regions?.[2]?.channel;
                  return ch && ch.length >= 4
                    ? new THREE.Vector4(ch[0], ch[1], ch[2], ch[3])
                    : new THREE.Vector4(0, 0, 0, 0);
                })(),
              },
              uRegionCol2: { value: vec3Of(rt?.regions?.[2]?.color, [1, 1, 1]) },
              uRegionPres: {
                value: new THREE.Vector3(
                  rt?.regions?.[0]?.preserveHighlight ?? 0.2,
                  rt?.regions?.[1]?.preserveHighlight ?? 0.2,
                  rt?.regions?.[2]?.preserveHighlight ?? 0.2
                ),
              },
              uRegionRep: {
                value: new THREE.Vector3(
                  rt?.regions?.[0]?.replace ? 1.0 : 0.0,
                  rt?.regions?.[1]?.replace ? 1.0 : 0.0,
                  rt?.regions?.[2]?.replace ? 1.0 : 0.0
                ),
              },
              // ImpulseSpring / World Cup preset color zone tinting uniforms
              uImpTop: { value: vec3Of(impC?.top, [1, 1, 1]) },
              uImpPants: { value: vec3Of(impC?.pants, [1, 1, 1]) },
              uImpScarf: { value: vec3Of(impC?.scarf, [1, 1, 1]) },
              uImpGloves: { value: vec3Of(impC?.gloves, [1, 1, 1]) },
              uImpSocks: { value: vec3Of(impC?.socks, [1, 1, 1]) },
              uImpBoots: { value: vec3Of(impC?.boots, [1, 1, 1]) },
              // Imitator LED visor face uniforms
              uImVisorTex: { value: imVisorTex || dummy },
              uHasImVisor: { value: imVisorTex ? 1.0 : 0.0 },
              uImFbTex: { value: imFbTex || dummy },
              uHasImFb: { value: imFbTex ? 1.0 : 0.0 },
              uImFaceTint: { value: vec3Of(imF?.faceTint, [0.85, 0.12, 0.22]) },
              uImFbTint: { value: vec3Of(imF?.flipbookTint, [1.0, 0.18, 0.28]) },
              uSkinBoostTint: { value: vec3Of(fix.skinBoostTint, [1.0, 1.0, 1.0]) },
              // Elastic / Boundless Suit uniforms
              uElasticPatTex: { value: elasticPatTex || dummy },
              uElasticMTex: { value: elasticMTex || dummy },
              uHasElasticPat: { value: elasticPatTex ? 1.0 : 0.0 },
              uHasElasticM: { value: elasticMTex ? 1.0 : 0.0 },
              uElasticPrimCol: { value: vec3Of(el?.primaryColor, [0.8, 0.8, 0.8]) },
              uElasticSecCol: { value: vec3Of(el?.secondaryColor, [0.027, 0.2, 0.9]) },
              uElasticAccCol: { value: vec3Of(el?.accessoryColor, [0.8, 0.8, 0.8]) },
              uElasticPrimMat: { value: vec3Of(el?.primaryMaterial, [0.0, 0.5, 0.72]) },
              uElasticSecMat: { value: vec3Of(el?.secondaryMaterial, [0.0, 0.5, 0.72]) },
              uElasticAccMat: { value: vec3Of(el?.accessoryMaterial, [0.5, 0.3, 0.5]) },
              // M_NeonTightSuit_v3 (AuroraJump / AuroraDart)
              uNtsMaskTex: { value: ntsMaskTex || dummy },
              uNtsRampTex: { value: ntsRampTex || dummy },
              uNtsStripeTex: { value: ntsStripeTex || dummy },
              uHasNtsStripe: { value: ntsStripeTex ? 1.0 : 0.0 },
              uNtsParams: {
                value: new THREE.Vector3(
                  nts?.brightness ?? 1.0,
                  nts?.stripeEmissive ?? 1.0,
                  nts?.metalRoughness ?? 0.35
                ),
              },
              // Cosmic Galaxy uniforms
              uCosmicGalTex: { value: cosmicGalTex || dummy },
              uCosmicStarsTex: { value: cosmicStarsTex || dummy },
              uCosmicFxTex: { value: cosmicFxTex || dummy },
              uHasCosmicGal: { value: cosmicGalTex ? 1.0 : 0.0 },
              uHasCosmicStars: { value: cosmicStarsTex ? 1.0 : 0.0 },
              uHasCosmicFx: { value: cosmicFxTex ? 1.0 : 0.0 },
              uCosmicEdgeCol: { value: cosmicEdgeNorm },
              uCosmicParams: {
                value: new THREE.Vector4(
                  Math.max(0.45, Math.min(2.0, (cg?.galaxyTiling ?? 0.5) * 1.9)),
                  Math.max(1.5, Math.min(6.0, (cg?.smallStarTiling ?? 5.0) * 0.65)),
                  Math.max(0.9, Math.min(3.5, (cg?.brightStarTiling ?? 2.0) * 0.85)),
                  Math.max(2.0, Math.min(5.0, (cg?.fresnelExp ?? 5.0) * 0.68))
                ),
              },
              uCosmicBrightHead: {
                value: new THREE.Vector2(
                  Math.max(0.5, Math.min(1.6, cg?.brightness ?? 1.0)),
                  cg?.isHead ? 1.0 : 0.0
                ),
              },
              uCosmicFxUseGreen: { value: cosmicFxHasGreen ? 1.0 : 0.0 },
              uCosmicFxCh: {
                value:
                  cg?.fxMaskChannel && cg.fxMaskChannel.length >= 4
                    ? new THREE.Vector4(
                        cg.fxMaskChannel[0],
                        cg.fxMaskChannel[1],
                        cg.fxMaskChannel[2],
                        cg.fxMaskChannel[3]
                      )
                    : cosmicFxHasGreen
                    ? new THREE.Vector4(0, 1, 0, 0)
                    : new THREE.Vector4(1, 0, 0, 0),
              },
              // Translucent Glass / Visor / Fishbowl uniforms
              uGlassTint: { value: vec3Of(tg?.tintColor, [0.72, 0.84, 0.94]) },
              uGlassRim: { value: vec3Of(tg?.rimColor, [0.85, 0.94, 1.0]) },
              uGlassThinFilmTex: { value: glassThinFilmTex || dummy },
              uHasGlassThinFilm: { value: glassThinFilmTex ? 1.0 : 0.0 },
              uGlassDiffTex: { value: glassDiffTex || dummy },
              uHasGlassDiff: { value: glassDiffTex ? 1.0 : 0.0 },
              uGlassParams: {
                value: new THREE.Vector4(
                  tg?.innerOpacity ?? 0.13,
                  tg?.outerOpacity ?? 0.76,
                  tg?.fresnelExp ?? 2.0,
                  tg?.roughness ?? 0.08
                ),
              },
              // Translucent / Additive VFX Fire / Ribbon / Energy uniforms
              uVfxColA: { value: vec3Of(ve?.colorA, [0.3, 0.72, 1.0]) },
              uVfxColB: { value: vec3Of(ve?.colorB, [0.5, 0.92, 1.0]) },
              uVfxNoiseTex: { value: vfxNoiseTex || dummy },
              uVfxMaskTex: { value: vfxMaskTex || dummy },
              uHasVfxNoise: { value: vfxNoiseTex ? 1.0 : 0.0 },
              uHasVfxMask: { value: vfxMaskTex ? 1.0 : 0.0 },
              uVfxParams: {
                value: new THREE.Vector3(
                  ve?.speed ?? 1.0,
                  ve?.fresnelExp ?? 1.5,
                  ve?.isAdditive ? 1.0 : 0.0
                ),
              },
              // Opaque Procedural Void / Phase / Nebula Energy uniforms
              uVoidCore: { value: vec3Of(vd?.coreColor, [0.04, 0.01, 0.06]) },
              uVoidNebA: { value: vec3Of(vd?.nebulaColorA, [0.55, 0.02, 0.25]) },
              uVoidNebB: { value: vec3Of(vd?.nebulaColorB, [0.35, 0.02, 0.55]) },
              uVoidRim: { value: vec3Of(vd?.rimColor, [1.0, 0.15, 0.85]) },
              uVoidEmisCol: { value: vec3Of(vd?.emissiveColor, [1.2, 0.28, 0.02]) },
              uVoidNoiseTex: { value: voidNoiseTex || dummy },
              uVoidEmisTex: { value: voidEmisTex || dummy },
              uVoidFxTex: { value: voidFxTex || dummy },
              uVoidAoTex: { value: voidAoTex || dummy },
              uHasVoidNoise: { value: voidNoiseTex ? 1.0 : 0.0 },
              uHasVoidEmis: { value: voidEmisTex ? 1.0 : 0.0 },
              uHasVoidFx: { value: voidFxTex ? 1.0 : 0.0 },
              uHasVoidAo: { value: voidAoTex ? 1.0 : 0.0 },
              uVoidFresExp: { value: vd?.fresnelExp ?? 2.2 },
              // Masked Iridescent Crystal / Chrome Overlay uniforms
              uCrystalMaskTex: { value: crystalMaskTex || dummy },
              uCrystalMaskCh: {
                value:
                  cc?.maskChannel && cc.maskChannel.length >= 4
                    ? new THREE.Vector4(
                        cc.maskChannel[0],
                        cc.maskChannel[1],
                        cc.maskChannel[2],
                        cc.maskChannel[3]
                      )
                    : new THREE.Vector4(1, 0, 0, 0),
              },
              uCrystalSecMaskCh: {
                value:
                  cc?.secondaryMaskChannel && cc.secondaryMaskChannel.length >= 4
                    ? new THREE.Vector4(
                        cc.secondaryMaskChannel[0],
                        cc.secondaryMaskChannel[1],
                        cc.secondaryMaskChannel[2],
                        cc.secondaryMaskChannel[3]
                      )
                    : new THREE.Vector4(0, 0, 0, 0),
              },
              uCrystalGradTex: { value: crystalGradTex || dummy },
              uCrystalSecGradTex: { value: crystalSecGradTex || crystalGradTex || dummy },
              uHasCrystalSecGrad: { value: crystalSecGradTex ? 1.0 : 0.0 },
              uCrystalThinTex: { value: crystalThinTex || dummy },
              uHasCrystalThin: { value: crystalThinTex ? 1.0 : 0.0 },
              uCrystalThinMode: { value: cc?.isThinFilm ? 1.0 : 0.0 },
              uCrystalExtraFlags: {
                value: new THREE.Vector2(
                  cc?.isEqualizerScreen
                    ? 4.0
                    : cc?.isCustomColorThinFilm
                    ? 3.0
                    : cc?.isPlatinum
                    ? 2.0
                    : cc?.isMetalLut
                    ? 1.0
                    : 0.0,
                  cc?.rainbowShift ? 1.0 : 0.0
                ),
              },
              uCrystalParams: {
                value: new THREE.Vector3(
                  cc?.metallic ?? 0.78,
                  cc?.fresnelExp ?? 0.85,
                  cc?.thinFilmIntensity ?? 1.0
                ),
              },
              // Universal Super Level Overlay uniforms
              uSlvMaskTex: { value: slvMaskTex || dummy },
              uSlvMask2Tex: { value: slvMask2Tex || dummy },
              uSlvGradTex: { value: slvGradTex || dummy },
              uHasSlvMask: { value: slvMaskTex ? 1.0 : 0.0 },
              uHasSlvMask2: { value: slvMask2Tex ? 1.0 : 0.0 },
              uHasSlvGrad: { value: slvGradTex ? 1.0 : 0.0 },
              uSlvBaseCol: { value: vec3Of(slv?.baseColor, [0.22, 0.16, 0.34]) },
              uSlvSecCol: { value: vec3Of(slv?.secondaryColor, [0.35, 0.25, 0.55]) },
              uSlvTertCol: { value: vec3Of(slv?.tertiaryColor, [0.10, 0.08, 0.14]) },
              uSlvEmisCol: { value: vec3Of(slv?.emissiveColor, [0.55, 0.2, 0.95]) },
              uSlvAccentCol: { value: vec3Of(slv?.accentColor, [0.9, 0.4, 1.0]) },
              uSlvHairCol: { value: vec3Of(slv?.hairColor, [0.45, 0.2, 0.85]) },
              uSlvHairCol2: { value: vec3Of(slv?.hairColor2, [0.25, 0.15, 0.65]) },
              uHasSlvHairCol: { value: slv?.hairColor && slv.hairColor.length >= 3 ? 1.0 : 0.0 },
              uSlvFlags: {
                value: new THREE.Vector4(
                  slv?.useDataColors ? 1.0 : 0.0,
                  slv?.isHairMat ? 1.0 : 0.0,
                  typeof slv?.gradMix === "number" ? slv.gradMix : 0.22,
                  typeof slv?.slMode === "number" ? slv.slMode : (slv?.invertBaseCover ? 1.0 : 0.0)
                ),
              },
              uSlvChRemap: {
                value: new THREE.Vector3(
                  slv?.channelRemap && slv.channelRemap.length >= 3 ? slv.channelRemap[0] : 0,
                  slv?.channelRemap && slv.channelRemap.length >= 3 ? slv.channelRemap[1] : 1,
                  slv?.channelRemap && slv.channelRemap.length >= 3 ? slv.channelRemap[2] : 2
                ),
              },
              uSlvParams: {
                value: new THREE.Vector2(
                  slv?.intensity ?? 1.25,
                  slv?.tier ?? 0
                ),
              },
              // Inner-Fire / Phantom Skeleton Glow uniforms
              uIgMaskTex: { value: igMaskTex || dummy },
              uIgNoiseTex: { value: igNoiseTex || dummy },
              uIgGradTex: { value: igGradTex || dummy },
              uHasIgMask: { value: igMaskTex ? 1.0 : 0.0 },
              uHasIgNoise: { value: igNoiseTex ? 1.0 : 0.0 },
              uHasIgGrad: { value: igGradTex ? 1.0 : 0.0 },
              uIgCoreCol: { value: vec3Of(ig?.coreColor, [1.0, 0.85, 0.25]) },
              uIgEdgeCol: { value: vec3Of(ig?.edgeColor, [1.0, 0.28, 0.02]) },
              uIgParams: {
                value: new THREE.Vector2(
                  ig?.fullMesh ? 1.0 : 0.0,
                  ig?.intensity ?? 1.5
                ),
              },
              // Signed Distance Field Flipbook Visor uniforms (Foundation / Seven)
              uDvDfTex: { value: dvDfTex || dummy },
              uDvMaskTex: { value: dvMaskTex || dummy },
              uHasDvMask: { value: dvMaskTex && dv?.maskChannel ? 1.0 : 0.0 },
              uDvMaskCh: {
                value:
                  dv?.maskChannel && dv.maskChannel.length >= 4
                    ? new THREE.Vector4(
                        dv.maskChannel[0],
                        dv.maskChannel[1],
                        dv.maskChannel[2],
                        dv.maskChannel[3]
                      )
                    : new THREE.Vector4(0, 0, 0, 0),
              },
              uDvColor: { value: vec3Of(dv?.color, [0.92, 0.02, 0.05]) },
              uDvParams: {
                value: new THREE.Vector4(
                  dv?.uvOffsetX ?? 0.0,
                  dv?.uvOffsetY ?? 0.0,
                  dv?.distOffset ?? -0.36,
                  dv?.intensity ?? 1.55
                ),
              },
              uDvScanlines: { value: dv?.scanlines === false ? 0.0 : 1.0 },
              uDvUseUv1: { value: hasDvUv1 ? 1.0 : 0.0 },
              // BlockStack (Wrixel) Skin + Clothing + Color Customization uniforms
              uBsSkinTex: { value: bsSkinTex || dummy },
              uBsFxTex: { value: bsFxTex || dummy },
              uBsMaskTex: { value: bsMaskTex || dummy },
              uHasBsSkin: { value: bsSkinTex ? 1.0 : 0.0 },
              uHasBsFx: { value: bsFxTex ? 1.0 : 0.0 },
              uHasBsMask: { value: bsMaskTex ? 1.0 : 0.0 },
              uBsColR: { value: vec3Of(bs?.colorR, [0.08, 0.34, 0.88]) },
              uBsColG: { value: vec3Of(bs?.colorG, [0.92, 0.78, 0.10]) },
              uBsUseColorCustom: { value: bs?.useColorCustom ? 1.0 : 0.0 },
              // PixieParts 5-zone customizable mech armor uniforms
              uPpFxTex: { value: ppFxTex || dummy },
              uPpFx1Tex: { value: ppFx1Tex || dummy },
              uPpAoTex: { value: ppAoTex || dummy },
              uHasPpFx: { value: ppFxTex ? 1.0 : 0.0 },
              uHasPpFx1: { value: ppFx1Tex ? 1.0 : 0.0 },
              uHasPpAo: { value: ppAoTex ? 1.0 : 0.0 },
              uPpMat1: { value: vec3Of(pp?.mat1Color, [0.60, 0.66, 0.85]) },
              uPpMat2: { value: vec3Of(pp?.mat2Color, [0.20, 0.48, 0.81]) },
              uPpMat3: { value: vec3Of(pp?.mat3Color, [0.37, 0.38, 0.41]) },
              uPpMat4: { value: vec3Of(pp?.mat4Color, [0.10, 0.10, 0.10]) },
              uPpMat5: { value: vec3Of(pp?.mat5Color, [0.02, 0.02, 0.02]) },
              uPpMetalA: {
                value: new THREE.Vector4(
                  pp?.matMetal?.[0] ?? 0.65,
                  pp?.matMetal?.[1] ?? 0.85,
                  pp?.matMetal?.[2] ?? 0.85,
                  pp?.matMetal?.[3] ?? 0.85
                ),
              },
              uPpRoughA: {
                value: new THREE.Vector4(
                  pp?.matRough?.[0] ?? 0.55,
                  pp?.matRough?.[1] ?? 0.45,
                  pp?.matRough?.[2] ?? 0.50,
                  pp?.matRough?.[3] ?? 0.38
                ),
              },
              uPpMat5MR: {
                value: new THREE.Vector3(
                  pp?.matMetal?.[4] ?? 0.75,
                  pp?.matRough?.[4] ?? 0.25,
                  pp?.energyIntensity ?? 2.2
                ),
              },
              uPpEnergy1: { value: vec3Of(pp?.energyColor1, [0.35, 0.01, 0.01]) },
              uPpEnergy2: { value: vec3Of(pp?.energyColor2, [0.71, 0.32, 0.28]) },
              // Sprite Creature (Pilots) uniforms
              uScHasBodyTex: { value: sc?.hasBodyTexture ? 1.0 : 0.0 },
              uScColA: { value: vec3Of(sc?.baseColorA, [0.0, 0.16, 0.22]) },
              uScColB: { value: vec3Of(sc?.baseColorB, [0.0, 0.35, 0.55]) },
              uScColC: { value: vec3Of(sc?.baseColorC, [0.0, 0.90, 0.72]) },
              uScGlow: { value: vec3Of(sc?.innerGlowColor, [0.0, 0.52, 0.70]) },
              uScRim: { value: vec3Of(sc?.rimColor, [0.08, 1.0, 0.82]) },
              uScEyeTex: { value: scEyeTex || dummy },
              uScMouthTex: { value: scMouthTex || dummy },
              uHasScEye: { value: scEyeTex ? 1.0 : 0.0 },
              uHasScMouth: { value: scMouthTex ? 1.0 : 0.0 },
              uScEyeXform: {
                value: new THREE.Vector4(
                  sc?.eyeScale ?? 0.35,
                  sc?.eyeOffsetX ?? 0.24,
                  sc?.eyeOffsetY ?? 0.03,
                  0.0
                ),
              },
              uScMouthXform: {
                value: new THREE.Vector4(
                  sc?.mouthScale ?? 0.60,
                  sc?.mouthOffsetX ?? 0.0,
                  sc?.mouthOffsetY ?? 0.0,
                  0.0
                ),
              },
              // FortnitePorting Surface FX (EmissiveFXMask, EmissiveFresnel, ClothFuzz, Silk, ClearCoat, Sequin)
              uFpFxMaskTex: { value: fpFxMaskTex || dummy },
              uHasFpFxMask: { value: fpFxMaskTex ? 1.0 : 0.0 },
              uHasFpEmFx: { value: fpFx?.emissiveFxChannel && fpFxMaskTex ? 1.0 : 0.0 },
              uFpEmFxCh: {
                value: new THREE.Vector4(
                  fpFx?.emissiveFxChannel?.[0] ?? 0,
                  fpFx?.emissiveFxChannel?.[1] ?? 0,
                  fpFx?.emissiveFxChannel?.[2] ?? 0,
                  fpFx?.emissiveFxChannel?.[3] ?? 0
                ),
              },
              uHasFpEmFresnel: { value: fpFx?.emissiveFresnel ? 1.0 : 0.0 },
              uFpEmFresnelParams: {
                value: new THREE.Vector2(
                  fpFx?.emissiveFresnelPow ?? 2.0,
                  fpFx?.emissiveFresnelInv ? 1.0 : 0.0
                ),
              },
              uHasFpFuzz: { value: fpFx?.clothFuzzChannel && fpFxMaskTex ? 1.0 : 0.0 },
              uFpFuzzCh: {
                value: new THREE.Vector4(
                  fpFx?.clothFuzzChannel?.[0] ?? 0,
                  fpFx?.clothFuzzChannel?.[1] ?? 0,
                  fpFx?.clothFuzzChannel?.[2] ?? 0,
                  fpFx?.clothFuzzChannel?.[3] ?? 0
                ),
              },
              uFpFuzzTint: { value: vec3Of(fpFx?.clothFuzzTint, [0.85, 0.85, 0.85]) },
              uFpFuzzParams: {
                value: new THREE.Vector2(
                  fpFx?.clothFuzzExp ?? 3.2,
                  fpFx?.clothFuzzBlend ?? 0.35
                ),
              },
              uHasFpSilk: { value: fpFx?.silkChannel && fpFx?.silkTint && fpFxMaskTex ? 1.0 : 0.0 },
              uFpSilkCh: {
                value: new THREE.Vector4(
                  fpFx?.silkChannel?.[0] ?? 0,
                  fpFx?.silkChannel?.[1] ?? 0,
                  fpFx?.silkChannel?.[2] ?? 0,
                  fpFx?.silkChannel?.[3] ?? 0
                ),
              },
              uFpSilkTint: { value: vec3Of(fpFx?.silkTint, [1.0, 1.0, 1.0]) },
              uFpSilkPow: { value: fpFx?.silkFresnel ?? 2.0 },
              uHasFpClearCoat: { value: fpFx?.clearCoatChannel && fpFxMaskTex ? 1.0 : 0.0 },
              uFpClearCoatCh: {
                value: new THREE.Vector4(
                  fpFx?.clearCoatChannel?.[0] ?? 0,
                  fpFx?.clearCoatChannel?.[1] ?? 0,
                  fpFx?.clearCoatChannel?.[2] ?? 0,
                  fpFx?.clearCoatChannel?.[3] ?? 0
                ),
              },
              uHasFpSequin: { value: fpFx?.sequinChannel && fpFxMaskTex ? 1.0 : 0.0 },
              uFpSequinCh: {
                value: new THREE.Vector4(
                  fpFx?.sequinChannel?.[0] ?? 0,
                  fpFx?.sequinChannel?.[1] ?? 0,
                  fpFx?.sequinChannel?.[2] ?? 0,
                  fpFx?.sequinChannel?.[3] ?? 0
                ),
              },
              uFpSequinCol1: { value: vec3Of(fpFx?.sequinCol1, [0.95, 0.82, 0.45]) },
              uFpSequinCol2: { value: vec3Of(fpFx?.sequinCol2, [0.75, 0.35, 0.88]) },
              uFpSequinSparkle: { value: vec3Of(fpFx?.sequinSparkle, [1.0, 0.98, 0.92]) },
              uFpSequinTile: { value: fpFx?.sequinTile ?? 48.0 },
              uFpPulseTex: { value: fpPulseTex || dummy },
              uHasFpPulse: { value: fpPulseTex ? 1.0 : 0.0 },
              uFpPulseLineCol: { value: vec3Of(fpFx?.pulseLineColor, [1.0, 0.09, 0.06]) },
              uFpPulseGradCol: { value: vec3Of(fpFx?.pulseGradColor, [1.0, 0.09, 0.27]) },
              uFpPulseCrop: {
                value:
                  fpFx?.pulseCrop && fpFx.pulseCrop.length >= 4
                    ? new THREE.Vector4(
                        fpFx.pulseCrop[0],
                        fpFx.pulseCrop[1],
                        fpFx.pulseCrop[2],
                        fpFx.pulseCrop[3]
                      )
                    : new THREE.Vector4(0, 0, 1, 1),
              },
              uAcMaskTex: { value: acMaskTex || dummy },
              uAcNoiseTex: { value: acNoiseTex || dummy },
              uHasAcNoise: { value: acNoiseTex ? 1.0 : 0.0 },
              uAcPan: {
                value: new THREE.Vector2(
                  ac?.panSpeed?.[0] ?? 0.04,
                  ac?.panSpeed?.[1] ?? 0.04
                ),
              },
              uGmMaskTex: { value: gmMaskTex || dummy },
              uGmL1Tex: { value: gmL1Tex || dummy },
              uGmL2Tex: { value: gmL2Tex || dummy },
              uGmL3Tex: { value: gmL3Tex || dummy },
              uGmL4Tex: { value: gmL4Tex || dummy },
              uGmL5Tex: { value: gmL5Tex || dummy },
              uHasGmL1: { value: gmL1Tex ? 1.0 : 0.0 },
              uHasGmL2: { value: gmL2Tex ? 1.0 : 0.0 },
              uHasGmL3: { value: gmL3Tex ? 1.0 : 0.0 },
              uHasGmL4: { value: gmL4Tex ? 1.0 : 0.0 },
              uHasGmL5: { value: gmL5Tex ? 1.0 : 0.0 },
              uGmUseAlpha: { value: gm?.useAlphaMask ? 1.0 : 0.0 },
              uCdFxTex: { value: cdFxTex || dummy },
            };

            const needFaceUv = hasFlipbook || hasAnimeEye;
            const prevCompile = targetMat.onBeforeCompile;
            const prevKey = targetMat.customProgramCacheKey
              ? targetMat.customProgramCacheKey()
              : "";
            const aeSubMask = hasAnimeEye
              ? ((ae?.useUv0 ? 1 : 0) |
                  (aeEyeTex ? 2 : 0) |
                  (aeMouthTex ? 4 : 0) |
                  (aeBrowTex ? 8 : 0) |
                  (hasPupilTex ? 16 : 0) |
                  (eyeMaskTex ? 32 : 0) |
                  (ae?.drawPupilWithFbEye ? 64 : 0) |
                  (hasAeVc ? 128 : 0))
              : 0;
            const fbKeepWhiteEyes = Boolean(
              hasHideElements && he?.preserveBlueNonZero && fb?.mouthEmissive
            );
            const cacheTag = `${prevKey}|fn_u_cel${cel ? (hasToonAtlas ? 4 : hasCelStars ? 2 : hasCelDflUv ? 3 : 1) : 0}_cs${hasCelStickers ? 1 : 0}_fc${hasFirstClassTint ? 1 : 0}_pn${hasPencilTint ? (hasPencilSkinVc ? 2 : 1) : 0}_ce${hasCelEmissive ? 1 : 0}_fb${hasFlipbook ? (fbKeepWhiteEyes ? 2 : 1) : 0}_ae${aeSubMask}_he${hasHideElements ? (hasHideG || hasHideB ? 2 : 1) : 0}_uv2${hasUv2Overlay ? 1 : 0}_sl${hasSlurp ? (hasMaskedSlurp ? 4 : hasSlurpUv1 ? 2 : sl?.isOuterShell ? 3 : 1) : 0}_rt${hasRegionTint ? 1 : 0}_imp${hasImpVc ? 1 : 0}_imf${hasImitatorFace ? 1 : 0}_sbt${hasSkinBoostTint ? 1 : 0}_el${hasElasticSuit ? (hasElasticVc ? 2 : 1) : 0}_nt${hasNeonTightSuit ? 1 : 0}_cg${hasCosmicGalaxy ? 1 : 0}_gl${hasTranslucentGlass ? 1 : 0}_vf${hasVfxEnergy ? 1 : 0}_vd${hasVoidEnergy ? 1 : 0}_cc${hasCrystalChrome ? 1 : 0}_slv${hasSuperLevel ? 1 : 0}_ig${hasInfernoGlow ? 1 : 0}_dv${hasDfVisor ? (hasDvUv1 ? 2 : 1) : 0}_bs${hasBlockStack ? 1 : 0}_pp${hasPixieParts ? 1 : 0}_sc${hasSpriteCreature ? (sc?.hasBodyTexture ? 2 : 1) : 0}_fp${hasFpSurfaceFx ? (fpPulseTex ? 3 : fpFxMaskTex && obj.geometry.attributes.uv ? 2 : 1) : 0}_rs${isRepsSlateHead ? 1 : 0}_gv${isGrizzlyVeil ? 1 : 0}_nk${isNekoVisor ? 1 : 0}_tc${isTallChoreGhost ? 1 : 0}_tl${isTwinkleLoopHead ? 1 : 0}_cf${isCyberFncsMask ? 1 : 0}_sp${isSouthParkHead ? 1 : 0}_br${isBriskFaceAcc ? 1 : 0}_af${isAccumulateFace ? 1 : 0}_ah${isAccumulateHood ? (acVcAttr ? 2 : 1) : 0}_ab${isAccumulateBody ? 1 : 0}_cw${isCupidWinterIce ? 1 : 0}_sb${isStarsBlack ? 1 : 0}_sw${isStarsWire ? 1 : 0}_le${isLexaEyes ? 1 : 0}_fe${isFirecrackerEye ? 1 : 0}_fm${isFirecrackerMouth ? 1 : 0}_fbw${isFirecrackerBrow ? 1 : 0}_cm${isCornyMouth ? 1 : 0}_bc${isBuffCatComicHead ? (bcVcAttr ? 2 : 1) : 0}_scv${isSpaceCuddlesVisor ? 1 : 0}_nb${isNeonBlackBody ? 1 : 0}_nr${isNeonRibbon ? 1 : 0}_b18${(isNeonTsA?1:0)+(isNeonTsB?2:0)+(isNeonTsC?4:0)+(isNeonTsBase?8:0)+(isNeonTsHairA?16:0)+(isNeonTsHairB?32:0)+(isNeonTsHairC?64:0)+(isNeonTsHairBase?128:0)}_${(isMarianaBody?1:0)+(isLoofahBody?2:0)+(isNeonCatBody?4:0)+(isNeonCatHood?8:0)+(isAstroJackBody?16:0)+(isNeonAnimalMHead?32:0)+(isNeonAnimalFHead?64:0)+(isCandyHead?128:0)+(isBuffCatOrigHead?256:0)}_b9${(isZeroBody?1:0)+(isZeroHead?2:0)+(isInfinityHelmet?4:0)+(isAstroEvilHelmet?8:0)+(isToyPlastic?16:0)+(isNeonLinesBody?32:0)+(isNeonLinesHat?64:0)+(isNeonLinesHead?128:0)+(isStrawberryPilotBody?256:0)+(isDummyFncs?512:0)+(isBadBearBody?1024:0)}_ac${hasAstroCoat?1:0}_gm${hasGmapLayers?1:0}_cd${isCupidDarkFx?1:0}_lm${isLexaMouth?1:0}_eb${isEternityBody?1:0}_cg${isCelestialGlowBody?1:0}_gb${isGumballFaceExpr?1:0}_ml${isMikeLowreyBody?1:0}_v101`;
            targetMat.customProgramCacheKey = () => cacheTag;
            targetMat.onBeforeCompile = (shader, rendererRef) => {
              if (prevCompile) prevCompile.call(targetMat, shader, rendererRef);
              Object.assign(shader.uniforms, uniforms);
              let vDecls = "";
              let vAssigns = "";
              if (needFaceUv) {
                vDecls +=
                  "attribute vec2 aFaceUv;\nvarying vec2 vFaceUv;\nattribute vec2 aBaseUv;\nvarying vec2 vBaseUv;\n";
                vAssigns += "\nvFaceUv = aFaceUv;\nvBaseUv = aBaseUv;";
              }
              if (hasAeVc) {
                vDecls += "attribute vec4 aAeVc;\nvarying vec4 vAeVc;\n";
                vAssigns += "\nvAeVc = aAeVc;";
              }
              if (hasToonAtlas) {
                vDecls += "attribute vec4 aToonVc;\nvarying vec4 vToonVc;\n";
                vAssigns += "\nvToonVc = aToonVc;";
              }
              if (hasHideElements) {
                vDecls += `attribute vec4 aHideColor;\nuniform float uHideMask[21];\nuniform float uHideMaskG[21];\nuniform float uHideMaskB[21];\nuniform vec4 uHideChannel;\nuniform vec4 uHideFlags;\nvarying float vHideFlag;\n${fbKeepWhiteEyes ? "varying float vFbKeepWhite;\n" : ""}`;
                vAssigns += `\n{ vec4 _hc = clamp(aHideColor, 0.0, 1.0); if (uHideFlags.x > 0.5) { _hc.r = (_hc.r <= 0.0031308) ? (_hc.r * 12.92) : (1.055 * pow(_hc.r, 1.0 / 2.4) - 0.055); _hc.g = (_hc.g <= 0.0031308) ? (_hc.g * 12.92) : (1.055 * pow(_hc.g, 1.0 / 2.4) - 0.055); _hc.b = (_hc.b <= 0.0031308) ? (_hc.b * 12.92) : (1.055 * pow(_hc.b, 1.0 / 2.4) - 0.055); } float _hf = 0.0; if (uHideFlags.w > 1.5 && _hc.b > 0.02) { _hf = 0.0; } else if (uHideFlags.w > 0.5 && uHideFlags.w < 1.5 && _hc.r > 0.90 && _hc.g > 0.90 && _hc.b > 0.90) { _hf = 0.0; } else if (uHideFlags.y > 0.5 || uHideFlags.z > 0.5) { if (_hc.r > 0.02) { int _iR = int(clamp(floor(_hc.r * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _iR && uHideMask[_hi] > 0.5) _hf = 1.0; } } else if (uHideFlags.y > 0.5 && _hc.g > 0.02) { int _iG = int(clamp(floor(_hc.g * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _iG && uHideMaskG[_hi] > 0.5) _hf = 1.0; } } else if (uHideFlags.z > 0.5 && _hc.b > 0.02) { int _iB = int(clamp(floor(_hc.b * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _iB && uHideMaskB[_hi] > 0.5) _hf = 1.0; } } else { if (uHideMask[0] > 0.5) _hf = 1.0; } } else { float _hv = clamp(dot(_hc, uHideChannel), 0.0, 1.0); int _hIdx = int(clamp(floor(_hv * 20.0 + 0.5), 0.0, 20.0)); for (int _hi = 0; _hi < 21; _hi++) { if (_hi == _hIdx && uHideMask[_hi] > 0.5) _hf = 1.0; } } vHideFlag = _hf; ${fbKeepWhiteEyes ? "vFbKeepWhite = (_hc.b <= 0.02 && _hf < 0.5) ? 1.0 : 0.0;" : ""} }`;
              }
              if (hasUv2Overlay) {
                vDecls += "attribute vec2 aUv2Overlay;\nvarying vec2 vUv2Overlay;\n";
                vAssigns += "\nvUv2Overlay = aUv2Overlay;";
              }
              if (hasSlurp) {
                vDecls += "varying vec3 vSlurpWorldPos;\n";
                if (hasSlurpUv1) {
                  vDecls += "attribute vec2 aSlurpUv1;\nvarying vec2 vSlurpUv1;\n";
                  vAssigns += "\nvSlurpUv1 = aSlurpUv1;";
                }
                if (hasMaskedSlurp) {
                  vDecls += "attribute vec2 aSlurpUv;\nvarying vec2 vSlurpUv;\n";
                  vAssigns += "\nvSlurpUv = aSlurpUv;";
                }
              }
              if (hasRegionTint) {
                vDecls += "attribute vec2 aRegionUv;\nvarying vec2 vRegionUv;\n";
                vAssigns += "\nvRegionUv = aRegionUv;";
              }
              if (hasImpVc) {
                vDecls += "attribute vec4 aImpColor;\nvarying vec4 vImpVc;\n";
                vAssigns += "\nvImpVc = aImpColor;";
              }
              if (hasImitatorFace && obj.geometry.attributes.uv) {
                vDecls += "attribute vec2 aImUv;\nvarying vec2 vImUv;\n";
                vAssigns += "\nvImUv = aImUv;";
              }
              if (hasElasticSuit) {
                vDecls += "attribute vec2 aElasticUv;\nvarying vec2 vElasticUv;\n";
                vAssigns += "\nvElasticUv = aElasticUv;";
                if (hasElasticVc) {
                  vDecls += "attribute vec4 aElasticVc;\nvarying vec4 vElasticVc;\n";
                  vAssigns += "\nvElasticVc = aElasticVc;";
                }
              }
              if (hasPencilSkinVc) {
                vDecls += "attribute vec4 aPenColor;\nvarying vec4 vPenVc;\n";
                vAssigns += "\nvPenVc = aPenColor;";
              }
              if (hasNeonTightSuit) {
                vDecls += "attribute vec2 aNtsUv;\nvarying vec2 vNtsUv;\n";
                vAssigns += "\nvNtsUv = aNtsUv;";
              }
              if (hasAstroCoat || hasGmapLayers || isCupidDarkFx) {
                vDecls += "varying vec2 vAcGmUv;\n";
                vAssigns += "\nvAcGmUv = uv;";
              }
              if (isCyberFncsMask) {
                vDecls += "varying vec3 vCfBindPos;\n";
                vAssigns += "\nvCfBindPos = position;";
              }
              if (isPartyBuffetHead) {
                vDecls += "varying vec3 vPtBindPos;\n";
                vAssigns += "\nvPtBindPos = position;";
              }
              if (isPeelyTechVisor) {
                vDecls += "varying vec3 vPeBindPos;\n";
                vAssigns += "\nvPeBindPos = position;";
              }
              if (isSouthParkHead) {
                vDecls += "varying vec3 vSpBindPos;\n";
                vAssigns += "\nvSpBindPos = position;";
              }
              if (isAccumulateFace || isLexaEyes || isEternityBody || isCelestialGlowBody || isGumballFaceExpr || isMikeLowreyBody || isFirecrackerEye || isFirecrackerMouth || isFirecrackerBrow || isCornyMouth || isBuffCatComicHead || anyB18Suit || anyB18Fx) {
                vDecls += "varying vec3 vB19BindPos;\n";
                vAssigns += "\nvB19BindPos = position;";
              }
              if (isAccumulateHood && acVcAttr) {
                vDecls += "attribute vec4 aAcVc;\nvarying vec4 vAcVc;\n";
                vAssigns += "\nvAcVc = aAcVc;";
              }
              if (isBuffCatComicHead && bcVcAttr) {
                vDecls += "attribute vec4 aBcVc;\nvarying vec4 vBcVc;\n";
                vAssigns += "\nvBcVc = aBcVc;";
              }
              if (hasCosmicGalaxy) {
                vDecls += "attribute vec2 aCosmicUv;\nvarying vec2 vCosmicUv;\nvarying vec4 vCosmicClipPos;\n";
                vAssigns += "\nvCosmicUv = aCosmicUv;";
              }
              if (hasVfxEnergy) {
                vDecls += "varying vec3 vVfxWorldPos;\n";
                if (obj.geometry.attributes.uv) {
                  vDecls += "attribute vec2 aVfxUv;\nvarying vec2 vVfxUv;\n";
                  vAssigns += "\nvVfxUv = aVfxUv;";
                }
              }
              if (hasVoidEnergy) {
                vDecls += "varying vec3 vVoidWorldPos;\nvarying vec4 vVoidClipPos;\n";
                if (obj.geometry.attributes.uv) {
                  vDecls += "attribute vec2 aVoidUv;\nvarying vec2 vVoidUv;\n";
                  vAssigns += "\nvVoidUv = aVoidUv;";
                }
              }
              if (hasCelStars || hasCelDflUv) {
                vDecls += `attribute vec2 aCelUv;\nvarying vec2 vCelUv;\n${hasCelStars ? "varying vec4 vCelClipPos;\n" : ""}`;
                vAssigns += "\nvCelUv = aCelUv;";
              }
              if (hasCrystalChrome) {
                vDecls += "attribute vec2 aCrystalUv;\nvarying vec2 vCrystalUv;\n";
                vAssigns += "\nvCrystalUv = aCrystalUv;";
              }
              if ((hasSuperLevel || hasInfernoGlow || hasDfVisor) && obj.geometry.attributes.uv) {
                vDecls += "attribute vec2 aFxExtraUv;\nvarying vec2 vFxExtraUv;\n";
                vAssigns += "\nvFxExtraUv = aFxExtraUv;";
              }
              if (hasDfVisor && (hasDvUv1 || obj.geometry.attributes.uv)) {
                vDecls += "attribute vec2 aDvUv;\nvarying vec2 vDvUv;\n";
                vAssigns += "\nvDvUv = aDvUv;";
              }
              if (hasSuperLevel || hasInfernoGlow) {
                vDecls += "varying vec3 vFxExtraWorldPos;\n";
              }
              if (hasBlockStack && obj.geometry.attributes.uv) {
                vDecls += "attribute vec2 aBsUv;\nvarying vec2 vBsUv;\n";
                vAssigns += "\nvBsUv = aBsUv;";
              }
              if (hasPixieParts && obj.geometry.attributes.uv) {
                vDecls += "attribute vec2 aPpUv;\nvarying vec2 vPpUv;\n";
                vAssigns += "\nvPpUv = aPpUv;";
              }
              if (hasSpriteCreature) {
                vDecls += "varying vec3 vScLocalPos;\n";
                if (obj.geometry.attributes.uv1 || obj.geometry.attributes.uv) {
                  vDecls += "attribute vec2 aScFaceUv;\nvarying vec2 vScFaceUv;\n";
                  vAssigns += "\nvScFaceUv = aScFaceUv;";
                }
              }
              if (hasTranslucentGlass && obj.geometry.attributes.uv) {
                vDecls += "attribute vec2 aGlassUv;\nvarying vec2 vGlassUv;\n";
                vAssigns += "\nvGlassUv = aGlassUv;";
              }
              if (hasFpSurfaceFx && obj.geometry.attributes.uv) {
                vDecls += "attribute vec2 aFpFxUv;\nvarying vec2 vFpFxUv;\n";
                vAssigns += "\nvFpFxUv = aFpFxUv;";
              }
              if (isRepsSlateHead) {
                vDecls += "varying vec3 vRsBindPos;\nvarying vec3 vRsRightAxis;\nvarying vec3 vRsFwdAxis;\n";
                vAssigns += "\nvRsBindPos = position;";
              }
              if (vDecls) {
                shader.vertexShader = vDecls + shader.vertexShader;
              }
              if (vAssigns) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <uv_vertex>",
                  `#include <uv_vertex>${vAssigns}`
                );
              }
              if (isStarsWire || isNeonRibbon) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <project_vertex>",
                  `vec4 mvPosition = vec4( transformed, 1.0 );
#ifdef USE_BATCHING
  mvPosition = batchingMatrix * mvPosition;
#endif
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
#endif
mvPosition = modelViewMatrix * mvPosition;
mvPosition.z += ${isStarsWire ? "0.004" : "0.003"};
gl_Position = projectionMatrix * mvPosition;`
                );
              }
              if (isRepsSlateHead) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <skinbase_vertex>",
                  `#include <skinbase_vertex>
#ifdef USE_SKINNING
  mat4 _rsSkin = boneMatX * skinWeight.x + boneMatY * skinWeight.y + boneMatZ * skinWeight.z + boneMatW * skinWeight.w;
  mat4 _rsM = modelViewMatrix * bindMatrixInverse * _rsSkin * bindMatrix;
  vRsRightAxis = normalize((_rsM * vec4(1.0, 0.0, 0.0, 0.0)).xyz);
  vRsFwdAxis   = normalize((_rsM * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
#else
  vRsRightAxis = normalize((modelViewMatrix * vec4(1.0, 0.0, 0.0, 0.0)).xyz);
  vRsFwdAxis   = normalize((modelViewMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
#endif`
                );
              }
              if (hasSlurp) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <worldpos_vertex>",
                  "#include <worldpos_vertex>\nvSlurpWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;"
                );
              }
              if (hasVfxEnergy) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <worldpos_vertex>",
                  "#include <worldpos_vertex>\nvVfxWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;"
                );
              }
              if (hasCosmicGalaxy) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <project_vertex>",
                  "#include <project_vertex>\nvCosmicClipPos = gl_Position;"
                );
              }
              if (hasVoidEnergy) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <worldpos_vertex>",
                  "#include <worldpos_vertex>\nvVoidWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;"
                );
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <project_vertex>",
                  "#include <project_vertex>\nvVoidClipPos = gl_Position;"
                );
              }
              if (hasSuperLevel || hasInfernoGlow) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <worldpos_vertex>",
                  "#include <worldpos_vertex>\nvFxExtraWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;"
                );
              }
              if (hasCelStars) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <project_vertex>",
                  "#include <project_vertex>\nvCelClipPos = gl_Position;"
                );
              }
              if (hasSpriteCreature) {
                shader.vertexShader = shader.vertexShader.replace(
                  "#include <begin_vertex>",
                  "#include <begin_vertex>\nvScLocalPos = position;"
                );
              }

              shader.fragmentShader =
                `uniform float uHoloTime;
uniform sampler2D uFaceEyes;
uniform sampler2D uFaceMouth;
uniform sampler2D uFaceBrows;
uniform float uHasEyes;
uniform float uHasMouth;
uniform float uHasBrows;
uniform vec2 uFaceGlobalScale;
uniform vec3 uEyesTransform;
uniform vec3 uMouthTransform;
uniform vec4 uMouthTint;
uniform vec3 uBrowsTransform;
uniform vec3 uCelLightDirView;
uniform sampler2D uColorShadedMap;
uniform float uHasColorShaded;
uniform sampler2D uDflMap;
uniform float uHasDflMap;
uniform sampler2D uSttMap;
uniform float uHasSttMap;
uniform vec3 uCelInkColor;
uniform vec4 uCelParams;
uniform vec3 uCelSpecColor;
uniform float uCelRimExp;
uniform float uCelLutDarken;
uniform sampler2D uToonAtlasTex;
uniform float uHasToonAtlas;
uniform vec2 uToonParams;
uniform sampler2D uCelEmisMap;
uniform float uHasCelEmis;
uniform sampler2D uCelStarsMask;
uniform sampler2D uCelStarsTex;
uniform float uHasCelStars;
uniform float uHasCelStarsTex;
uniform vec4 uCelStarsCh;
uniform float uCelStarsInvert;
uniform sampler2D uCelSt0Tex;
uniform sampler2D uCelSt1Tex;
uniform float uHasCelSt0;
uniform float uHasCelSt1;
uniform vec4 uCelSt0Rect;
uniform vec4 uCelSt1Rect;
uniform vec3 uCelSt0Lit;
uniform vec3 uCelSt0Shd;
uniform vec3 uCelSt1Lit;
uniform vec3 uCelSt1Shd;
uniform sampler2D uFcMaskTex;
uniform float uHasFcMask;
uniform float uFcIsCap;
uniform vec3 uFcSkin;
uniform vec3 uFcUpperR;
uniform vec3 uFcUpperG;
uniform vec3 uFcUpperB;
uniform vec3 uFcLowerR;
uniform vec3 uFcLowerG;
uniform vec3 uFcLowerB;
uniform vec3 uFcShoesR;
uniform vec3 uFcShoesG;
uniform vec3 uFcShoesB;
uniform vec3 uFcCapR;
uniform vec3 uFcCapG;
uniform vec3 uFcCapB;
uniform sampler2D uPenMaskTex;
uniform float uHasPenMask;
uniform float uPenHasR;
uniform float uPenHasG;
uniform float uPenHasB;
uniform vec3 uPenR;
uniform vec3 uPenG;
uniform vec3 uPenB;
uniform float uPenHasSkin;
uniform vec3 uPenSkin;
uniform sampler2D uPupilTexL;
uniform sampler2D uPupilTexR;
uniform sampler2D uEyeMaskTex;
uniform sampler2D uAeMouthTex;
uniform sampler2D uAeEyeTex;
uniform float uHasPupilTex;
uniform float uHasEyeMask;
uniform float uHasAeMouth;
uniform float uHasAeEye;
uniform float uPupilMultiply;
uniform vec2 uPupilScale;
uniform vec2 uPupilOffsetL;
uniform vec2 uPupilOffsetR;
uniform vec3 uPupilColor;
uniform vec2 uAeEyeScale;
uniform vec2 uAeEyeOffset;
uniform float uAeEyeMirror;
uniform vec3 uAeEyeTint;
uniform float uAeEyeEmissive;
uniform vec3 uAeMouthTint;
uniform float uAeMouthEmissive;
uniform vec3 uAeIrisColor;
uniform vec4 uAeExtraFlags;
uniform vec4 uAeFlags2;
uniform vec2 uAeMouthScale;
uniform vec2 uAeMouthOffset;
uniform float uHideMask[21];
uniform vec4 uHideChannel;
uniform sampler2D uUv2DiffTex;
uniform sampler2D uUv2AlphaTex;
uniform float uHasUv2Overlay;
uniform vec4 uUv2AlphaCh;
uniform vec3 uSlurpInner;
uniform vec3 uSlurpInnerB;
uniform vec3 uSlurpOuterA;
uniform vec3 uSlurpOuterB;
uniform vec3 uSlurpScatter;
uniform vec3 uSlurpEyeInner;
uniform vec3 uSlurpEyeOuter;
uniform vec3 uSlurpMouth;
uniform sampler2D uSlurpBubbleTex;
uniform float uHasSlurpBubble;
uniform sampler2D uSlurpMaskTex;
uniform float uHasSlurpMask;
uniform vec4 uSlurpMaskChannel;
uniform float uSlurpIsHead;
uniform float uSlurpIsOuterShell;
uniform vec2 uSlurpGradMode;
uniform sampler2D uRegionMaskTex;
uniform float uHasRegionMask;
uniform vec4 uRegionCh0;
uniform vec3 uRegionCol0;
uniform vec4 uRegionCh1;
uniform vec3 uRegionCol1;
uniform vec4 uRegionCh2;
uniform vec3 uRegionCol2;
uniform vec3 uRegionPres;
uniform vec3 uRegionRep;
uniform vec3 uImpTop;
uniform vec3 uImpPants;
uniform vec3 uImpScarf;
uniform vec3 uImpGloves;
uniform vec3 uImpSocks;
uniform vec3 uImpBoots;
uniform sampler2D uImVisorTex;
uniform float uHasImVisor;
uniform sampler2D uImFbTex;
uniform float uHasImFb;
uniform vec3 uImFaceTint;
uniform vec3 uImFbTint;
uniform vec3 uSkinBoostTint;
uniform sampler2D uElasticPatTex;
uniform sampler2D uElasticMTex;
uniform float uHasElasticPat;
uniform float uHasElasticM;
uniform vec3 uElasticPrimCol;
uniform vec3 uElasticSecCol;
uniform vec3 uElasticAccCol;
uniform vec3 uElasticPrimMat;
uniform vec3 uElasticSecMat;
uniform vec3 uElasticAccMat;
uniform sampler2D uNtsMaskTex;
uniform sampler2D uNtsRampTex;
uniform sampler2D uNtsStripeTex;
uniform float uHasNtsStripe;
uniform vec3 uNtsParams;
uniform sampler2D uCosmicGalTex;
uniform sampler2D uCosmicStarsTex;
uniform sampler2D uCosmicFxTex;
uniform float uHasCosmicGal;
uniform float uHasCosmicStars;
uniform float uHasCosmicFx;
uniform vec3 uCosmicEdgeCol;
uniform vec4 uCosmicParams;
uniform vec2 uCosmicBrightHead;
uniform float uCosmicFxUseGreen;
uniform vec4 uCosmicFxCh;
uniform vec3 uGlassTint;
uniform vec3 uGlassRim;
uniform sampler2D uGlassThinFilmTex;
uniform float uHasGlassThinFilm;
uniform sampler2D uGlassDiffTex;
uniform float uHasGlassDiff;
uniform vec4 uGlassParams;
uniform vec3 uVfxColA;
uniform vec3 uVfxColB;
uniform sampler2D uVfxNoiseTex;
uniform sampler2D uVfxMaskTex;
uniform float uHasVfxNoise;
uniform float uHasVfxMask;
uniform vec3 uVfxParams;
uniform vec3 uVoidCore;
uniform vec3 uVoidNebA;
uniform vec3 uVoidNebB;
uniform vec3 uVoidRim;
uniform vec3 uVoidEmisCol;
uniform sampler2D uVoidNoiseTex;
uniform sampler2D uVoidEmisTex;
uniform sampler2D uVoidFxTex;
uniform sampler2D uVoidAoTex;
uniform float uHasVoidNoise;
uniform float uHasVoidEmis;
uniform float uHasVoidFx;
uniform float uHasVoidAo;
uniform float uVoidFresExp;
uniform sampler2D uCrystalMaskTex;
uniform vec4 uCrystalMaskCh;
uniform vec4 uCrystalSecMaskCh;
uniform sampler2D uCrystalGradTex;
uniform sampler2D uCrystalSecGradTex;
uniform float uHasCrystalSecGrad;
uniform sampler2D uCrystalThinTex;
uniform float uHasCrystalThin;
uniform float uCrystalThinMode;
uniform vec2 uCrystalExtraFlags;
uniform vec3 uCrystalParams;
uniform sampler2D uSlvMaskTex;
uniform sampler2D uSlvMask2Tex;
uniform sampler2D uSlvGradTex;
uniform float uHasSlvMask;
uniform float uHasSlvMask2;
uniform float uHasSlvGrad;
uniform vec3 uSlvBaseCol;
uniform vec3 uSlvSecCol;
uniform vec3 uSlvTertCol;
uniform vec3 uSlvEmisCol;
uniform vec3 uSlvAccentCol;
uniform vec3 uSlvHairCol;
uniform vec3 uSlvHairCol2;
uniform float uHasSlvHairCol;
uniform vec4 uSlvFlags;
uniform vec3 uSlvChRemap;
uniform vec2 uSlvParams;
uniform sampler2D uIgMaskTex;
uniform sampler2D uIgNoiseTex;
uniform sampler2D uIgGradTex;
uniform float uHasIgMask;
uniform float uHasIgNoise;
uniform float uHasIgGrad;
uniform vec3 uIgCoreCol;
uniform vec3 uIgEdgeCol;
uniform vec2 uIgParams;
uniform sampler2D uDvDfTex;
uniform sampler2D uDvMaskTex;
uniform float uHasDvMask;
uniform vec4 uDvMaskCh;
uniform vec3 uDvColor;
uniform vec4 uDvParams;
uniform float uDvScanlines;
uniform float uDvUseUv1;
uniform sampler2D uAeBrowTex;
uniform float uHasAeBrow;
uniform float uAeUseUv0;
uniform vec2 uAeBrowScale;
uniform vec2 uAeBrowOffset;
uniform sampler2D uBsSkinTex;
uniform sampler2D uBsFxTex;
uniform sampler2D uBsMaskTex;
uniform float uHasBsSkin;
uniform float uHasBsFx;
uniform float uHasBsMask;
uniform vec3 uBsColR;
uniform vec3 uBsColG;
uniform float uBsUseColorCustom;
uniform sampler2D uPpFxTex;
uniform sampler2D uPpFx1Tex;
uniform sampler2D uPpAoTex;
uniform float uHasPpFx;
uniform float uHasPpFx1;
uniform float uHasPpAo;
uniform vec3 uPpMat1;
uniform vec3 uPpMat2;
uniform vec3 uPpMat3;
uniform vec3 uPpMat4;
uniform vec3 uPpMat5;
uniform vec4 uPpMetalA;
uniform vec4 uPpRoughA;
uniform vec3 uPpMat5MR;
uniform vec3 uPpEnergy1;
uniform vec3 uPpEnergy2;
uniform float uScHasBodyTex;
uniform vec3 uScColA;
uniform vec3 uScColB;
uniform vec3 uScColC;
uniform vec3 uScGlow;
uniform vec3 uScRim;
uniform sampler2D uScEyeTex;
uniform sampler2D uScMouthTex;
uniform float uHasScEye;
uniform float uHasScMouth;
uniform vec4 uScEyeXform;
uniform vec4 uScMouthXform;
uniform sampler2D uFpFxMaskTex;
uniform float uHasFpFxMask;
uniform float uHasFpEmFx;
uniform vec4 uFpEmFxCh;
uniform float uHasFpEmFresnel;
uniform vec2 uFpEmFresnelParams;
uniform float uHasFpFuzz;
uniform vec4 uFpFuzzCh;
uniform vec3 uFpFuzzTint;
uniform vec2 uFpFuzzParams;
uniform float uHasFpSilk;
uniform vec4 uFpSilkCh;
uniform vec3 uFpSilkTint;
uniform float uFpSilkPow;
uniform float uHasFpClearCoat;
uniform vec4 uFpClearCoatCh;
uniform float uHasFpSequin;
uniform vec4 uFpSequinCh;
uniform vec3 uFpSequinCol1;
uniform vec3 uFpSequinCol2;
uniform vec3 uFpSequinSparkle;
uniform float uFpSequinTile;
uniform sampler2D uFpPulseTex;
uniform float uHasFpPulse;
uniform vec3 uFpPulseLineCol;
uniform vec3 uFpPulseGradCol;
uniform vec4 uFpPulseCrop;
uniform sampler2D uAcMaskTex;
uniform sampler2D uAcNoiseTex;
uniform float uHasAcNoise;
uniform vec2 uAcPan;
uniform sampler2D uGmMaskTex;
uniform sampler2D uGmL1Tex;
uniform sampler2D uGmL2Tex;
uniform sampler2D uGmL3Tex;
uniform sampler2D uGmL4Tex;
uniform sampler2D uGmL5Tex;
uniform float uHasGmL1;
uniform float uHasGmL2;
uniform float uHasGmL3;
uniform float uHasGmL4;
uniform float uHasGmL5;
uniform float uGmUseAlpha;
uniform sampler2D uCdFxTex;
${hasAstroCoat || hasGmapLayers || isCupidDarkFx ? "varying vec2 vAcGmUv;\n" : ""}
${needFaceUv ? "varying vec2 vFaceUv;\nvarying vec2 vBaseUv;\n" : ""}${hasAeVc ? "varying vec4 vAeVc;\n" : ""}${hasToonAtlas ? "varying vec4 vToonVc;\n" : ""}${hasHideElements ? `varying float vHideFlag;\n${fbKeepWhiteEyes ? "varying float vFbKeepWhite;\n" : ""}` : ""}${hasUv2Overlay ? "varying vec2 vUv2Overlay;\n" : ""}${hasSlurp ? "varying vec3 vSlurpWorldPos;\n" : ""}${hasSlurpUv1 ? "varying vec2 vSlurpUv1;\n" : ""}${hasMaskedSlurp ? "varying vec2 vSlurpUv;\n" : ""}${hasRegionTint ? "varying vec2 vRegionUv;\n" : ""}${hasImpVc ? "varying vec4 vImpVc;\n" : ""}${hasImitatorFace && obj.geometry.attributes.uv ? "varying vec2 vImUv;\n" : ""}${hasElasticSuit ? "varying vec2 vElasticUv;\n" : ""}${hasNeonTightSuit ? "varying vec2 vNtsUv;\n" : ""}${hasElasticVc ? "varying vec4 vElasticVc;\n" : ""}${hasPencilSkinVc ? "varying vec4 vPenVc;\n" : ""}${hasCosmicGalaxy ? "varying vec2 vCosmicUv;\nvarying vec4 vCosmicClipPos;\n" : ""}${hasVfxEnergy ? `varying vec3 vVfxWorldPos;\n${obj.geometry.attributes.uv ? "varying vec2 vVfxUv;\n" : ""}` : ""}${hasVoidEnergy ? `varying vec3 vVoidWorldPos;\nvarying vec4 vVoidClipPos;\n${obj.geometry.attributes.uv ? "varying vec2 vVoidUv;\n" : ""}` : ""}${hasCelStars ? "varying vec2 vCelUv;\nvarying vec4 vCelClipPos;\n" : hasCelDflUv ? "varying vec2 vCelUv;\n" : ""}${hasCrystalChrome ? "varying vec2 vCrystalUv;\n" : ""}${(hasSuperLevel || hasInfernoGlow || hasDfVisor) && obj.geometry.attributes.uv ? "varying vec2 vFxExtraUv;\n" : ""}${hasDfVisor && (hasDvUv1 || obj.geometry.attributes.uv) ? "varying vec2 vDvUv;\n" : ""}${hasSuperLevel || hasInfernoGlow ? "varying vec3 vFxExtraWorldPos;\n" : ""}${hasBlockStack && obj.geometry.attributes.uv ? "varying vec2 vBsUv;\n" : ""}${hasPixieParts && obj.geometry.attributes.uv ? "varying vec2 vPpUv;\n" : ""}${hasSpriteCreature ? `varying vec3 vScLocalPos;\n${obj.geometry.attributes.uv1 || obj.geometry.attributes.uv ? "varying vec2 vScFaceUv;\n" : ""}` : ""}${hasTranslucentGlass && obj.geometry.attributes.uv ? "varying vec2 vGlassUv;\n" : ""}${hasFpSurfaceFx && obj.geometry.attributes.uv ? "varying vec2 vFpFxUv;\n" : ""}${isRepsSlateHead ? "varying vec3 vRsBindPos;\nvarying vec3 vRsRightAxis;\nvarying vec3 vRsFwdAxis;\n" : ""}${isCyberFncsMask ? "varying vec3 vCfBindPos;\n" : ""}${isPartyBuffetHead ? "varying vec3 vPtBindPos;\n" : ""}${isPeelyTechVisor ? "varying vec3 vPeBindPos;\n" : ""}${isSouthParkHead ? "varying vec3 vSpBindPos;\n" : ""}${isAccumulateFace || isLexaEyes || isEternityBody || isCelestialGlowBody || isGumballFaceExpr || isMikeLowreyBody || isFirecrackerEye || isFirecrackerMouth || isFirecrackerBrow || isCornyMouth || isBuffCatComicHead || anyB18Suit || anyB18Fx ? "varying vec3 vB19BindPos;\n" : ""}${isAccumulateHood && acVcAttr ? "varying vec4 vAcVc;\n" : ""}${isBuffCatComicHead && bcVcAttr ? "varying vec4 vBcVc;\n" : ""}` +
                shader.fragmentShader
                  .replace(
                    "#include <map_fragment>",
                    `vec3 _fnSpecialEmissive = vec3(0.0);
${
                      hasHideElements
                        ? `if (vHideFlag > 0.95) discard;`
                        : ""
                    }
#include <map_fragment>
${
  hasToonAtlas
    ? `if (uHasToonAtlas > 0.5) {
  float _tR = clamp(vToonVc.r, 0.0, 1.0);
  if (uToonParams.y > 0.5) {
    _tR = (_tR <= 0.0031308) ? (_tR * 12.92) : (1.055 * pow(_tR, 1.0 / 2.4) - 0.055);
  }
  float _tRow = clamp((uToonParams.x + 0.5) / 49.0, 0.005, 0.995);
  float _tU = (floor(clamp(_tR, 0.0, 1.0) * 39.0 + 0.5) + 0.5) / 40.0;
  vec3 _tCol = texture2D(uToonAtlasTex, vec2(_tU, _tRow)).rgb;
  diffuseColor = vec4(_tCol, 1.0);
}`
    : ""
}
${
  hasRegionTint
    ? `if (uHasRegionMask > 0.5) {
  vec4 _rtM = texture2D(uRegionMaskTex, vRegionUv);
  float _rtLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float _rtShade = pow(clamp(_rtLuma / 0.34, 0.02, 1.55), 0.75);
  float _rtW0 = clamp(dot(_rtM, uRegionCh0), 0.0, 1.0);
  if (_rtW0 > 0.01) {
    vec3 _c0 = uRegionRep.x > 0.5 ? (uRegionCol0 * mix(0.85, 1.15, clamp(_rtLuma / 0.05, 0.0, 1.0))) : (uRegionCol0 * _rtShade);
    _c0 = mix(_c0, vec3(_rtLuma), uRegionPres.x * smoothstep(0.45, 0.92, _rtLuma));
    diffuseColor.rgb = mix(diffuseColor.rgb, _c0, _rtW0);
  }
  float _rtW1 = clamp(dot(_rtM, uRegionCh1), 0.0, 1.0);
  if (_rtW1 > 0.01) {
    vec3 _c1 = uRegionRep.y > 0.5 ? (uRegionCol1 * mix(0.85, 1.15, clamp(_rtLuma / 0.05, 0.0, 1.0))) : (uRegionCol1 * _rtShade);
    _c1 = mix(_c1, vec3(_rtLuma), uRegionPres.y * smoothstep(0.45, 0.92, _rtLuma));
    diffuseColor.rgb = mix(diffuseColor.rgb, _c1, _rtW1);
  }
  float _rtW2 = clamp(dot(_rtM, uRegionCh2), 0.0, 1.0);
  if (_rtW2 > 0.01) {
    vec3 _c2 = uRegionRep.z > 0.5 ? (uRegionCol2 * mix(0.85, 1.15, clamp(_rtLuma / 0.05, 0.0, 1.0))) : (uRegionCol2 * _rtShade);
    _c2 = mix(_c2, vec3(_rtLuma), uRegionPres.z * smoothstep(0.45, 0.92, _rtLuma));
    diffuseColor.rgb = mix(diffuseColor.rgb, _c2, _rtW2);
  }
}`
    : ""
}
${
  hasSkinBoostTint
    ? `{
  // Match pale-baked bare skin (hands/arms/legs/neck) to UE5 Skin Boost Color And Exponent (dark brown head parity)
  vec3 _sb = diffuseColor.rgb;
  float _sbMaxC = max(_sb.r, max(_sb.g, _sb.b));
  float _sbMinC = min(_sb.r, min(_sb.g, _sb.b));
  float _sbSat = _sbMaxC - _sbMinC;
  float _sbSkin = smoothstep(0.28, 0.42, _sb.r)
    * smoothstep(0.14, 0.24, _sb.g)
    * smoothstep(0.08, 0.16, _sb.b)
    * smoothstep(0.0, 0.08, _sb.r - _sb.g * 1.12)
    * smoothstep(0.0, 0.06, _sb.g - _sb.b * 1.08)
    * (1.0 - smoothstep(0.38, 0.56, _sbSat))
    * (1.0 - smoothstep(0.18, 0.30, (_sb.r - _sb.g) - (_sb.g - _sb.b) * 1.2));
  float _sbIsAlien = (uSkinBoostTint.b > 0.45 && uSkinBoostTint.r < 0.25) ? 1.0 : 0.0;
  float _sbAlienSkin = smoothstep(0.14, 0.26, _sb.r)
    * smoothstep(0.08, 0.18, _sb.g)
    * smoothstep(0.06, 0.13, _sb.b)
    * smoothstep(0.01, 0.06, _sb.r - _sb.g)
    * (1.0 - smoothstep(0.46, 0.62, _sb.r - _sb.b))
    * (1.0 - smoothstep(0.12, 0.22, (_sb.g - _sb.b) - (_sb.r - _sb.g) * 0.4));
  float _sbMask = mix(_sbSkin, _sbAlienSkin, _sbIsAlien);
  float _sbLuma = dot(_sb, vec3(0.299, 0.587, 0.114));
  vec3 _sbTarget = _sbIsAlien > 0.5
    ? (uSkinBoostTint * mix(0.25, 1.35, clamp(_sbLuma / 0.55, 0.0, 1.2)))
    : (_sb * clamp(uSkinBoostTint * 1.25, vec3(0.06), vec3(1.0)));
  diffuseColor.rgb = mix(_sb, _sbTarget, _sbMask);
}`
    : ""
}
${
  hasImpVc
    ? `{
  float _isLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float _isShade = clamp(_isLuma / 0.72, 0.30, 1.18);
  vec3 _isCol = diffuseColor.rgb;
  bool _isTint = true;
  if (vImpVc.g < 0.25) {
    _isTint = false;
  } else if (vImpVc.r < 0.25) {
    _isCol = uImpScarf;
  } else if (vImpVc.b < 0.10) {
    _isCol = uImpPants;
  } else if (vImpVc.b < 0.30) {
    _isCol = uImpBoots;
  } else if (vImpVc.b < 0.50) {
    _isCol = uImpSocks;
  } else if (vImpVc.b < 0.70) {
    _isCol = uImpTop;
  } else {
    _isCol = uImpGloves;
  }
  if (_isTint) {
    diffuseColor.rgb = _isCol * _isShade;
  }
}`
    : ""
}
${
  hasImitatorFace && obj.geometry.attributes.uv
    ? `{
  vec2 _imUv = vImUv;
  vec3 _imVis = uHasImVisor > 0.5 ? texture2D(uImVisorTex, _imUv).rgb : vec3(0.95, 0.14, 0.28);
  if (length(_imVis) < 0.05) _imVis = vec3(0.95, 0.14, 0.28);
  float _imScan = 0.80 + 0.20 * sin(_imUv.y * 160.0 + uHoloTime * 2.0);
  vec3 _imGlow = mix(vec3(0.95, 0.06, 0.20), _imVis, 0.55) * _imScan;
  float _imFace = 0.0;
  if (uHasImFb > 0.5) {
    // T_Imitator_Flipbook (loadSrgbTexture flipY=false -> V=0 top, V=1 bottom):
    //   Row 0 (V 0.00..0.25, U 0.00..0.50) G = oval eyes
    //   Row 2 (V 0.50..0.75, U 0.00..0.25) G = pixel smile \_/
    vec2 _imEuv = (_imUv - vec2(0.5, 0.36)) / vec2(0.68, 0.56) + vec2(0.5, 0.5);
    if (_imEuv.x > 0.0 && _imEuv.x < 1.0 && _imEuv.y > 0.0 && _imEuv.y < 1.0) {
      vec2 _eCell = vec2(_imEuv.x * 0.50, _imEuv.y * 0.25);
      _imFace = max(_imFace, texture2D(uImFbTex, _eCell).g);
    }
    vec2 _imMuv = (_imUv - vec2(0.5, 0.64)) / vec2(0.64, 0.56) + vec2(0.5, 0.5);
    if (_imMuv.x > 0.0 && _imMuv.x < 1.0 && _imMuv.y > 0.0 && _imMuv.y < 1.0) {
      vec2 _mCell = vec2(_imMuv.x * 0.25, 0.50 + _imMuv.y * 0.25);
      _imFace = max(_imFace, texture2D(uImFbTex, _mCell).g);
    }
  }
  _imGlow = mix(_imGlow, vec3(0.03, 0.0, 0.01), clamp(_imFace * 1.45, 0.0, 0.98));
  diffuseColor.rgb = _imGlow * 0.42;
  _fnSpecialEmissive += _imGlow * 0.72;
}`
    : ""
}
${
  hasElasticSuit
    ? `vec4 _elZoneW = vec4(0.0);
if (uHasElasticPat > 0.5) {
  vec4 _ep = texture2D(uElasticPatTex, vElasticUv);
  vec4 _em = uHasElasticM > 0.5 ? texture2D(uElasticMTex, vElasticUv) : vec4(1.0, 0.58, 0.0, 1.0);
  float _wPrim = _ep.r;
  float _wSec = _ep.g;
  bool _isBeltV = ${hasElasticVc ? "(abs(vElasticVc.r - 0.1) < 0.035)" : "false"};
  float _wAcc = _isBeltV ? max(_ep.b, 0.85) : clamp(_ep.b * (1.0 - max(_wPrim, _wSec)), 0.0, 1.0);
  float _wSeam = _ep.b * max(_wPrim, _wSec);
  float _wDark = clamp(1.0 - (_wPrim + _wSec + _wAcc), 0.0, 1.0);
  float _wSum = max(_wPrim + _wSec + _wAcc + _wDark, 0.001);
  _elZoneW = vec4(_wPrim, _wSec, _wAcc, _wDark) / _wSum;
  vec3 _darkCol = mix(vec3(0.025, 0.028, 0.034), uElasticSecCol * 0.16, 0.18);
  vec3 _suitCol = uElasticPrimCol * _elZoneW.x + uElasticSecCol * _elZoneW.y + uElasticAccCol * _elZoneW.z + _darkCol * _elZoneW.w;
  _suitCol = mix(_suitCol, _suitCol * 0.52, clamp(_wSeam * 0.72, 0.0, 0.72));
  float _sAo = mix(0.48, 1.0, _em.r);
  float _sCav = mix(0.76, 1.14, _em.g);
  diffuseColor = vec4(_suitCol * _sAo * _sCav, 1.0);
}`
    : ""
}
${
  hasNeonTightSuit
    ? `{
  vec3 _nm = texture2D(uNtsMaskTex, vNtsUv * 1.35).rgb;
  float _ru = fract(_nm.r * 1.15 + vNtsUv.y * 0.42 + uHoloTime * 0.035);
  float _baseG = pow(max(texture2D(uNtsRampTex, vec2(_ru, 0.16)).r, 0.001), 2.2);
  float _metalW = texture2D(uNtsRampTex, vec2(_ru, 0.50)).r;
  float _stripeW = smoothstep(0.28, 0.62, texture2D(uNtsRampTex, vec2(_ru, 0.84)).r);
  vec3 _ntsN = normalize(vNormal);
  vec3 _ntsV = vec3(0.0, 0.0, 1.0);
  float _ntsFres = pow(1.0 - clamp(abs(dot(_ntsN, _ntsV)), 0.0, 1.0), 1.8);
  vec3 _baseCol = mix(vec3(0.018, 0.020, 0.026), vec3(0.84, 0.85, 0.88), _baseG) * uNtsParams.x;
  vec3 _stripeCol = uHasNtsStripe > 0.5
    ? mix(vec3(1.0, 0.04, 0.46), texture2D(uNtsStripeTex, vNtsUv * 1.15 + vec2(uHoloTime * 0.025, 0.0)).rgb, 0.22)
    : vec3(1.0, 0.04, 0.46);
  vec3 _ntsCol = mix(_baseCol, mix(_baseCol * 1.45, vec3(0.84, 0.86, 0.90), 0.25), _metalW * 0.55);
  _ntsCol = mix(_ntsCol, _stripeCol, _stripeW);
  diffuseColor = vec4(_ntsCol, 1.0);
  _fnSpecialEmissive += _stripeCol * _stripeW * (0.42 + 0.45 * _ntsFres) * uNtsParams.y;
}`
    : ""
}
${
  hasUv2Overlay
    ? `if (uHasUv2Overlay > 0.5 && vUv2Overlay.x > 0.005 && vUv2Overlay.x < 0.995 && vUv2Overlay.y > 0.005 && vUv2Overlay.y < 0.995) {
  float _uv2A = clamp(dot(texture2D(uUv2AlphaTex, vUv2Overlay), uUv2AlphaCh), 0.0, 1.0);
  if (_uv2A > 0.01) {
    vec3 _uv2C = texture2D(uUv2DiffTex, vUv2Overlay).rgb;
    diffuseColor.rgb = mix(diffuseColor.rgb, _uv2C, _uv2A);
  }
}`
    : ""
}
float fnFaceOverlayMask = 0.0;
${
  isRepsSlateHead
    ? `{
  // Smiling Friends Charlie (M_RepsSlate_Head_Parent UseRotatingEyePlane):
  // Project a camera-facing pair of crisp black dot eyes onto the head surface (max yaw ~105 deg).
  vec3 _rsV = normalize(vViewPosition);
  float _rsSideDot = dot(normalize(vRsRightAxis), _rsV);
  float _rsFwdDot  = dot(normalize(vRsFwdAxis), _rsV);
  float _rsVis     = smoothstep(-0.70, -0.35, _rsFwdDot);
  float _rsIsSkin  = step(0.32, diffuseColor.r) * step(0.32, diffuseColor.g) * step(diffuseColor.b, 0.48);
  float _rsEyeM = 0.0;
  if (_rsVis > 0.01 && _rsIsSkin > 0.5) {
    vec2 _rsCamXZ = vec2(_rsSideDot, _rsFwdDot);
    float _rsCamLen = max(length(_rsCamXZ), 1e-4);
    vec2 _rsViewXZ = _rsCamXZ / _rsCamLen;
    vec2 _rsRightXZ = vec2(_rsViewXZ.y, -_rsViewXZ.x);
    float _rsFrontAmt = smoothstep(0.50, 0.98, _rsFwdDot);
    vec3 _rsCenter = vec3(0.0, mix(1.696, 1.688, _rsFrontAmt), 0.155);
    vec3 _rsP = vRsBindPos - _rsCenter;
    float _rsDepth = dot(_rsP.xz, _rsViewXZ);
    if (_rsDepth > 0.02) {
      float _rsU = dot(_rsP.xz, _rsRightXZ);
      float _rsW = _rsP.y;
      float _rsHalfSep = mix(0.056, 0.042, _rsFrontAmt);
      float _rsR = 0.0185;
      float _d1 = length(vec2(_rsU + _rsHalfSep, _rsW)) / _rsR;
      float _d2 = length(vec2(_rsU - _rsHalfSep, _rsW)) / _rsR;
      float _m = max(1.0 - smoothstep(0.80, 1.0, _d1), 1.0 - smoothstep(0.80, 1.0, _d2));
      _rsEyeM = _m * _rsVis;
    }
  }
  if (_rsEyeM > 0.01) {
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.012, 0.012, 0.015), _rsEyeM);
    fnFaceOverlayMask = max(fnFaceOverlayMask, _rsEyeM);
  }
}`
    : ""
}
${
  hasFlipbook
    ? `
if (vFaceUv.x > 0.02 && vFaceUv.y < 0.98) {
  vec2 gScale = max(uFaceGlobalScale, vec2(0.01));
  vec2 uvG = (vFaceUv - 0.5) / gScale + 0.5;
  vec3 baseSkinColor = diffuseColor.rgb;
  if (uHasEyes > 0.5) {
    vec2 uvE = uvG * uEyesTransform.x + uEyesTransform.yz;
    if (uvE.x >= 0.0 && uvE.x <= 1.0 && uvE.y >= 0.0 && uvE.y <= 1.0) {
      vec4 eS = texture2D(uFaceEyes, uvE);
      float eMask = smoothstep(0.42, 0.58, eS.a);
      diffuseColor.rgb = mix(diffuseColor.rgb, eS.rgb, eMask);
      fnFaceOverlayMask = max(fnFaceOverlayMask, eMask);
    }
  }
  if (uHasBrows > 0.5) {
    vec2 uvB = uvG * uBrowsTransform.x + uBrowsTransform.yz;
    if (uvB.x >= 0.0 && uvB.x <= 1.0 && uvB.y >= 0.0 && uvB.y <= 1.0) {
      vec4 bS = texture2D(uFaceBrows, uvB);
      float lidMask = smoothstep(0.42, 0.58, bS.r);
      diffuseColor.rgb = mix(diffuseColor.rgb, baseSkinColor, lidMask);
      float browMask = smoothstep(0.42, 0.58, bS.g);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.01), browMask);
      fnFaceOverlayMask = max(fnFaceOverlayMask, browMask);
    }
  }
  if (uHasMouth > 0.5) {
    vec2 uvM = uvG * uMouthTransform.x + uMouthTransform.yz;
    if (uvM.x >= 0.0 && uvM.x <= 1.0 && uvM.y >= 0.0 && uvM.y <= 1.0) {
      vec4 mS = texture2D(uFaceMouth, uvM);
      float mMask = smoothstep(0.42, 0.58, mS.a);
      vec3 mRgb = uMouthTint.w > 0.5 ? uMouthTint.rgb : mS.rgb;
      diffuseColor.rgb = mix(diffuseColor.rgb, mRgb, mMask);
      if (uMouthTint.w > 1.5) _fnSpecialEmissive += mRgb * mMask * 0.95;
      fnFaceOverlayMask = max(fnFaceOverlayMask, mMask);
    }
  }
}`
    : ""
}
${
  fbKeepWhiteEyes
    ? `if (vFbKeepWhite > 0.5) {
  diffuseColor.rgb = vec3(0.97, 0.97, 0.99);
  _fnSpecialEmissive += vec3(0.92, 0.92, 0.95);
}`
    : ""
}
${
  hasBlockStack
    ? `{
  float _bsSkinW = uHasBsMask > 0.5 ? smoothstep(0.35, 0.72, texture2D(uBsMaskTex, vBsUv).b) : 0.0;
  vec3 _bsCloth = diffuseColor.rgb;
  if (uBsUseColorCustom > 0.5 && uHasBsFx > 0.5) {
    vec4 _bsFx = texture2D(uBsFxTex, vBsUv);
    float _bsLuma = dot(_bsCloth, vec3(0.299, 0.587, 0.114));
    float _bsShade = clamp(_bsLuma * 1.65, 0.15, 1.35);
    if (_bsFx.r > 0.05) {
      _bsCloth = mix(_bsCloth, uBsColR * _bsShade, clamp(_bsFx.r, 0.0, 1.0));
    }
    if (_bsFx.g > 0.05) {
      _bsCloth = mix(_bsCloth, uBsColG * _bsShade, clamp(_bsFx.g, 0.0, 1.0));
    }
  }
  vec3 _bsFinal = _bsCloth;
  if (uHasBsSkin > 0.5 && _bsSkinW > 0.01) {
    vec3 _bsSkin = texture2D(uBsSkinTex, vBsUv).rgb;
    _bsFinal = mix(_bsCloth, _bsSkin, _bsSkinW);
  }
  diffuseColor.rgb = _bsFinal;
}`
    : ""
}
${
  hasPixieParts
    ? `float _ppSavedEnergyMask = 0.0;
float _ppSavedEnergyCore = 0.0;
float _ppSavedMetal = 0.65;
float _ppSavedRough = 0.42;
{
  float _ppRawR = pow(clamp(diffuseColor.r, 0.0001, 1.0), 0.454545);
  float _ppRawB = pow(clamp(diffuseColor.b, 0.0, 1.0), 0.454545);
  float _ppShade = clamp(0.46 + (_ppRawR - 0.36) * 1.55, 0.32, 1.32);
  vec3 _ppFx = uHasPpFx > 0.5 ? texture2D(uPpFxTex, vPpUv).rgb : vec3(0.0);
  vec3 _ppFx1 = uHasPpFx1 > 0.5 ? texture2D(uPpFx1Tex, vPpUv).rgb : vec3(0.0);
  vec3 _ppAoS = uHasPpAo > 0.5 ? texture2D(uPpAoTex, vPpUv).rgb : vec3(1.0);
  float _ppAo = mix(0.44, 1.04, min(_ppAoS.r, _ppAoS.g));

  float _w1 = _ppFx.r;
  float _w2 = _ppFx.g;
  float _w3 = _ppFx.b;
  float _w4 = _ppFx1.r;
  float _w5 = _ppFx1.g;
  float _wSum = _w1 + _w2 + _w3 + _w4 + _w5;
  if (_wSum < 0.05) { _w4 = 1.0; _wSum = 1.0; }
  float _invW = 1.0 / _wSum;
  _w1 *= _invW; _w2 *= _invW; _w3 *= _invW; _w4 *= _invW; _w5 *= _invW;

  vec3 _ppBase = uPpMat1 * _w1 + uPpMat2 * _w2 + uPpMat3 * _w3 + uPpMat4 * _w4 + uPpMat5 * _w5;
  _ppSavedMetal = clamp(
    uPpMetalA.x * _w1 + uPpMetalA.y * _w2 + uPpMetalA.z * _w3 + uPpMetalA.w * _w4 + uPpMat5MR.x * _w5,
    0.08, 0.90
  );
  _ppSavedRough = clamp(
    uPpRoughA.x * _w1 + uPpRoughA.y * _w2 + uPpRoughA.z * _w3 + uPpRoughA.w * _w4 + uPpMat5MR.y * _w5,
    0.16, 0.84
  );

  _ppSavedEnergyCore = smoothstep(0.05, 0.42, _ppRawB);
  _ppSavedEnergyMask = max(_ppSavedEnergyCore, smoothstep(0.25, 0.72, _ppFx1.b));

  vec3 _ppFinal = _ppBase * _ppShade * _ppAo;
  _ppFinal = mix(_ppFinal, uPpEnergy1 * 0.45, _ppSavedEnergyMask * 0.75);
  diffuseColor = vec4(_ppFinal, 1.0);
}`
    : ""
}
${
  hasSpriteCreature
    ? `float _scFaceMask = 0.0;
{
  if (uScHasBodyTex < 0.5) {
    float _scH = clamp((vScLocalPos.y - 0.015) / 0.185, 0.0, 1.0);
    vec3 _scGrad = mix(uScColC, mix(uScColB, uScColA, smoothstep(0.32, 0.92, _scH)), smoothstep(0.04, 0.82, _scH));
    diffuseColor = vec4(mix(_scGrad, uScGlow, 0.32), 1.0);
  }
  ${
    obj.geometry.attributes.uv1 || obj.geometry.attributes.uv
      ? `if (vScFaceUv.x > 0.005 && vScFaceUv.x < 0.995 && vScFaceUv.y > 0.005 && vScFaceUv.y < 0.995) {
    if (uHasScEye > 0.5) {
      float _eScl = max(abs(uScEyeXform.x), 0.06);
      vec2 _rCen = vec2(0.5 - abs(uScEyeXform.y), 0.5 - uScEyeXform.z);
      vec2 _rUv = (vScFaceUv - _rCen) / _eScl + vec2(0.5);
      if (_rUv.x > 0.01 && _rUv.x < 0.99 && _rUv.y > 0.01 && _rUv.y < 0.99) {
        vec4 _eR = texture2D(uScEyeTex, _rUv);
        float _mR = smoothstep(0.18, 0.55, _eR.a);
        diffuseColor.rgb = mix(diffuseColor.rgb, _eR.rgb, _mR);
        _scFaceMask = max(_scFaceMask, _mR);
      }
      vec2 _lCen = vec2(0.5 + abs(uScEyeXform.y), 0.5 - uScEyeXform.z);
      vec2 _lUv = (vScFaceUv - _lCen) / _eScl + vec2(0.5);
      _lUv.x = 1.0 - _lUv.x;
      if (_lUv.x > 0.01 && _lUv.x < 0.99 && _lUv.y > 0.01 && _lUv.y < 0.99) {
        vec4 _eL = texture2D(uScEyeTex, _lUv);
        float _mL = smoothstep(0.18, 0.55, _eL.a);
        diffuseColor.rgb = mix(diffuseColor.rgb, _eL.rgb, _mL);
        _scFaceMask = max(_scFaceMask, _mL);
      }
    }
    if (uHasScMouth > 0.5) {
      float _mScl = max(abs(uScMouthXform.x), 0.06);
      vec2 _mCen = vec2(0.5 + uScMouthXform.y, 0.5 - uScMouthXform.z);
      vec2 _mUv = (vScFaceUv - _mCen) / _mScl + vec2(0.5);
      if (_mUv.x > 0.01 && _mUv.x < 0.99 && _mUv.y > 0.01 && _mUv.y < 0.99) {
        vec4 _mS = texture2D(uScMouthTex, _mUv);
        float _mM = smoothstep(0.18, 0.55, _mS.a);
        diffuseColor.rgb = mix(diffuseColor.rgb, _mS.rgb, _mM);
        _scFaceMask = max(_scFaceMask, _mM);
      }
    }
  }`
      : ""
  }
}`
    : ""
}
${
  hasAnimeEye
    ? `
${
  isNekoVisor && obj.geometry.attributes.uv
    ? `  if (uHasFpFxMask > 0.5) {
    vec4 _nkFx = texture2D(uFpFxMaskTex, vFpFxUv);
    float _nkScreen = smoothstep(0.28, 0.62, _nkFx.g);
    if (_nkScreen > 0.01) {
      float _nkGradT = clamp((vFpFxUv.x - 0.744) / 0.146, 0.0, 1.0);
      vec3 _nkBg = mix(vec3(0.95, 0.12, 0.56), vec3(0.03, 0.80, 0.76), _nkGradT);
      diffuseColor.rgb = mix(diffuseColor.rgb, _nkBg, _nkScreen);
      _fnSpecialEmissive += _nkBg * _nkScreen * 0.28;
    }
  }`
    : ""
}
{
${
  aeEyeTex
    ? `  {
    vec2 _eBaseRaw = (uAeUseUv0 > 0.5) ? vBaseUv : vFaceUv;
    vec2 _eBase = (uAeUseUv0 > 0.5 && uAeFlags2.x > 0.5) ? vec2(1.0 - _eBaseRaw.y, _eBaseRaw.x) : _eBaseRaw;
    if (_eBase.x > 0.002 && _eBase.x < 0.998 && _eBase.y > 0.002 && _eBase.y < 0.998) {
      vec2 eScaleAbs = max(abs(uAeEyeScale), vec2(0.02));
      bool isCenteredUniqueEye = abs(uAeEyeOffset.x) < 0.015 && uAeEyeMirror < 0.5;
      float _eMid = uAeFlags2.y;
      float _eHalf = (abs(_eMid - 0.5) > 0.005) ? abs((0.5 - uAeEyeOffset.x) - _eMid) : abs(uAeEyeOffset.x);
      vec2 rCenter = isCenteredUniqueEye
        ? vec2(0.5 - uAeEyeOffset.x, 0.5 - uAeEyeOffset.y)
        : vec2(_eMid - _eHalf, 0.5 - uAeEyeOffset.y);
      vec2 rUv = (_eBase - rCenter) / eScaleAbs + vec2(0.5);
      if (uAeEyeScale.x < 0.0) rUv.x = 1.0 - rUv.x;
      if (rUv.x > 0.01 && rUv.x < 0.99 && rUv.y > 0.01 && rUv.y < 0.99) {
        vec4 eS = texture2D(uAeEyeTex, rUv);
        float eLuma = max(eS.r, max(eS.g, eS.b));
        float eM = uAeEyeEmissive > 0.5
          ? smoothstep(0.14, 0.50, eS.a * eLuma)
          : smoothstep(0.18, 0.55, eS.a);
        vec3 eCol = uAeEyeEmissive > 0.5 ? (uAeEyeTint * max(0.35, eLuma)) : (eS.rgb * uAeEyeTint);
        bool _isGreenMask = ${isAcidHead ? "true" : "false"} && (eS.a > 0.25);
        if (_isGreenMask) {
          // Real Alastor UE5 channel layout:
          //   A = full eye shape, R = dark maroon upper eyelid, G = bright red lower sclera window (cx=0.514, cy=0.446).
          //   Sample real T_AcidWhale_Eye.png directly centered in G so the crisp black vertical slit & bright iris appear!
          vec3 _acidDark = vec3(0.32, 0.015, 0.018);
          vec3 _acidBright = vec3(0.92, 0.05, 0.04);
          float _gWin = smoothstep(0.18, 0.45, eS.g);
          eCol = mix(_acidDark, _acidBright, _gWin);
          if (uHasPupilTex > 0.5 && _gWin > 0.10) {
            vec2 _apUv = (rUv - vec2(0.514, 0.562)) / vec2(0.95, 0.85) + vec2(0.5);
            if (_apUv.x > 0.02 && _apUv.x < 0.98 && _apUv.y > 0.02 && _apUv.y < 0.98) {
              vec3 _apCol = texture2D(uPupilTexL, _apUv).rgb;
              float _hiIris = smoothstep(0.45, 0.80, _apCol.r);
              float _slit = 1.0 - smoothstep(0.08, 0.28, _apCol.r);
              eCol = mix(eCol, vec3(1.0, 0.12, 0.08), _hiIris * _gWin * 0.75);
              eCol = mix(eCol, vec3(0.04, 0.0, 0.0), _slit * _gWin);
            }
          }
          float _gEdge = smoothstep(0.10, 0.25, eS.g) * (1.0 - smoothstep(0.45, 0.65, eS.g));
          eCol = mix(eCol, vec3(0.04, 0.0, 0.0), _gEdge * 0.65);
        }
        ${
          ae?.drawPupilWithFbEye || isCedarHead
            ? `if (eM > 0.35 && eLuma > 0.50 && !_isGreenMask) {
          if (isCenteredUniqueEye) {
            float _dL = length(rUv - vec2(0.225, 0.50));
            float _dR = length(rUv - vec2(0.775, 0.50));
            float _dMin = min(_dL, _dR);
            if (uAeExtraFlags.w > 0.5) {
              float _iM = 1.0 - smoothstep(0.080, 0.096, _dMin);
              float _pM = 1.0 - smoothstep(0.036, 0.048, _dMin);
              eCol = mix(eCol, uAeIrisColor, _iM);
              eCol = mix(eCol, uPupilColor, _pM);
            } else {
              float _pM = 1.0 - smoothstep(0.055, 0.070, _dMin);
              eCol = mix(eCol, uPupilColor, _pM);
            }
          } else {
            float _dC = length(rUv - vec2(${isCedarHead ? "0.518, 0.524" : "0.50, 0.50"}));
            float _pr = ${isCedarHead ? "0.068" : "clamp(max(abs(uPupilScale.x), 0.20) * 0.68, 0.12, 0.24)"};
            if (uAeExtraFlags.w > 0.5) {
              float _ir = _pr + 0.13;
              float _iM = 1.0 - smoothstep(_ir - 0.02, _ir + 0.02, _dC);
              eCol = mix(eCol, uAeIrisColor, _iM);
            }
            float _pM = 1.0 - smoothstep(_pr - 0.015, _pr + 0.015, _dC);
            eCol = mix(eCol, uPupilColor, _pM);
          }
        }`
            : ""
        }
        diffuseColor.rgb = mix(diffuseColor.rgb, eCol, eM);
        if (uAeEyeEmissive > 0.5 && eM > 0.02) {
          _fnSpecialEmissive += uAeEyeTint * eM * 1.65;
        }
        fnFaceOverlayMask = max(fnFaceOverlayMask, eM);
      }
      if (!isCenteredUniqueEye) {
        vec2 lCenter = vec2(_eMid + _eHalf, 0.5 - uAeEyeOffset.y);
        vec2 lUv = (_eBase - lCenter) / eScaleAbs + vec2(0.5);
        if ((uAeEyeScale.x < 0.0) != (uAeEyeMirror > 0.5)) lUv.x = 1.0 - lUv.x;
        if (lUv.x > 0.01 && lUv.x < 0.99 && lUv.y > 0.01 && lUv.y < 0.99) {
          vec4 eS = texture2D(uAeEyeTex, lUv);
          float eLuma = max(eS.r, max(eS.g, eS.b));
          float eM = uAeEyeEmissive > 0.5
            ? smoothstep(0.14, 0.50, eS.a * eLuma)
            : smoothstep(0.18, 0.55, eS.a);
          vec3 eCol = uAeEyeEmissive > 0.5 ? (uAeEyeTint * max(0.35, eLuma)) : (eS.rgb * uAeEyeTint);
          bool _isGreenMaskL = ${isAcidHead ? "true" : "false"} && (eS.a > 0.25);
          if (_isGreenMaskL) {
            vec3 _acidDarkL = vec3(0.32, 0.015, 0.018);
            vec3 _acidBrightL = vec3(0.92, 0.05, 0.04);
            float _gWinL = smoothstep(0.18, 0.45, eS.g);
            eCol = mix(_acidDarkL, _acidBrightL, _gWinL);
            if (uHasPupilTex > 0.5 && _gWinL > 0.10) {
              vec2 _apUvL = (lUv - vec2(0.514, 0.562)) / vec2(0.95, 0.85) + vec2(0.5);
              if (_apUvL.x > 0.02 && _apUvL.x < 0.98 && _apUvL.y > 0.02 && _apUvL.y < 0.98) {
                vec3 _apColL = texture2D(uPupilTexL, _apUvL).rgb;
                float _hiIrisL = smoothstep(0.45, 0.80, _apColL.r);
                float _slitL = 1.0 - smoothstep(0.08, 0.28, _apColL.r);
                eCol = mix(eCol, vec3(1.0, 0.12, 0.08), _hiIrisL * _gWinL * 0.75);
                eCol = mix(eCol, vec3(0.04, 0.0, 0.0), _slitL * _gWinL);
              }
            }
            float _gEdgeL = smoothstep(0.10, 0.25, eS.g) * (1.0 - smoothstep(0.45, 0.65, eS.g));
            eCol = mix(eCol, vec3(0.04, 0.0, 0.0), _gEdgeL * 0.65);
          }
          ${
            ae?.drawPupilWithFbEye || isCedarHead
              ? `if (eM > 0.35 && eLuma > 0.50 && !_isGreenMaskL) {
            float _dC = length(lUv - vec2(${isCedarHead ? "0.482, 0.524" : "0.50, 0.50"}));
            float _pr = ${isCedarHead ? "0.068" : "clamp(max(abs(uPupilScale.y), 0.20) * 0.68, 0.12, 0.24)"};
            if (uAeExtraFlags.w > 0.5) {
              float _ir = _pr + 0.13;
              float _iM = 1.0 - smoothstep(_ir - 0.02, _ir + 0.02, _dC);
              eCol = mix(eCol, uAeIrisColor, _iM);
            }
            float _pM = 1.0 - smoothstep(_pr - 0.015, _pr + 0.015, _dC);
            eCol = mix(eCol, uPupilColor, _pM);
          }`
              : ""
          }
          diffuseColor.rgb = mix(diffuseColor.rgb, eCol, eM);
          if (uAeEyeEmissive > 0.5 && eM > 0.02) {
            _fnSpecialEmissive += uAeEyeTint * eM * 1.65;
          }
          fnFaceOverlayMask = max(fnFaceOverlayMask, eM);
        }
      }
    }
  }`
    : ""
}
${
  !aeEyeTex
    ? `  if (vFaceUv.x > 0.002 && vFaceUv.x < 1.998 && vFaceUv.y > 0.002 && vFaceUv.y < 0.998${hasAeVc ? " && vAeVc.r < 0.5" : ""}) {
    float eyeAlpha = ${eyeMaskTex ? "smoothstep(0.35, 0.65, texture2D(uEyeMaskTex, vBaseUv).r)" : "1.0"};
    if (eyeAlpha > 0.02) {
      bool isLeftEye = vFaceUv.x >= 1.0;
      vec2 euv = vec2(fract(vFaceUv.x), vFaceUv.y);
      float pScale = isLeftEye ? uPupilScale.x : uPupilScale.y;
      vec2 pOff = isLeftEye ? uPupilOffsetL : uPupilOffsetR;
      float pMult = uAeExtraFlags.z > 0.5
        ? clamp(abs(pScale), 0.35, 2.5)
        : (1.0 / clamp(abs(pScale), 0.28, 2.2));
      vec2 pUv = (euv - vec2(0.5)) * pMult + vec2(0.5) + pOff;
      ${
        hasPupilTex
          ? isWidowHead
            ? `vec3 _wBgSample = texture2D(uPupilTexL, vec2(0.02, 0.02)).rgb;
      vec2 _wUv = vec2(mix(0.18, 0.32, euv.x), mix(0.28, 0.72, euv.y));
      vec4 pS = texture2D(uPupilTexL, clamp(_wUv, vec2(0.002), vec2(0.998)));
      float _wKey = smoothstep(0.06, 0.16, length(pS.rgb - _wBgSample));
      if (_wKey > 0.02) {
        diffuseColor.rgb = mix(diffuseColor.rgb, pS.rgb, eyeAlpha * _wKey);
      }`
            : `if (uHasEyeMask > 0.5 || (pUv.x > 0.005 && pUv.x < 0.995 && pUv.y > 0.005 && pUv.y < 0.995)) {
        vec2 cUv = clamp(pUv, vec2(0.002), vec2(0.998));
        vec4 pS = isLeftEye ? texture2D(uPupilTexL, cUv) : texture2D(uPupilTexR, cUv);
        float _pKey = 1.0;
        if (uHasEyeMask < 0.5 && uPupilMultiply < 0.5 && pS.a > 0.95) {
          vec3 _pBg = texture2D(uPupilTexL, vec2(0.01, 0.01)).rgb;
          float _pSat = max(_pBg.r, max(_pBg.g, _pBg.b)) - min(_pBg.r, min(_pBg.g, _pBg.b));
          if (_pSat > 0.18) {
            _pKey = smoothstep(0.06, 0.15, length(pS.rgb - _pBg));
          }
        }
        if (uPupilMultiply > 0.5) {
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * pS.rgb, eyeAlpha);
        } else {
          diffuseColor.rgb = mix(diffuseColor.rgb, pS.rgb, eyeAlpha * pS.a * _pKey);
        }
      }`
          : isSmoothGriffinHead
          ? `vec2 _sgD = (euv - vec2(0.5)) / vec2(0.16, 0.30);
      float _sgIris = 1.0 - smoothstep(0.82, 1.0, length(_sgD));
      vec2 _sgP = (euv - vec2(0.5)) / vec2(0.075, 0.21);
      float _sgPup = 1.0 - smoothstep(0.78, 1.0, length(_sgP));
      diffuseColor.rgb = mix(diffuseColor.rgb, uPupilColor, _sgIris * eyeAlpha);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.02, 0.01, 0.02), _sgPup * eyeAlpha);`
          : isHeaterHead
          ? `vec2 _hvP = (euv - vec2(0.50, 0.51)) / vec2(0.32, 0.34);
      float _hvScl = smoothstep(0.58, 0.78, min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b)));
      float _hvM = (1.0 - smoothstep(0.84, 1.0, length(_hvP))) * _hvScl;
      diffuseColor.rgb = mix(diffuseColor.rgb, uPupilColor, _hvM * eyeAlpha);`
          : `float pr = length(euv - vec2(0.5) + pOff);
      if (uAeExtraFlags.w > 0.5) {
        float irisR = clamp(0.24 * max(abs(pScale), 0.35), 0.14, 0.26);
        float pupR = irisR * 0.48;
        float iMask = 1.0 - smoothstep(irisR - 0.014, irisR + 0.014, pr);
        float pMask = 1.0 - smoothstep(pupR - 0.012, pupR + 0.012, pr);
        float ringMask = iMask * (1.0 - smoothstep(irisR - 0.04, irisR - 0.01, pr));
        diffuseColor.rgb = mix(diffuseColor.rgb, uAeIrisColor, iMask * eyeAlpha);
        diffuseColor.rgb = mix(diffuseColor.rgb, uAeIrisColor * 0.45, ringMask * 0.6 * eyeAlpha);
        diffuseColor.rgb = mix(diffuseColor.rgb, uPupilColor, pMask * eyeAlpha);
      } else {
        float _sclMask = smoothstep(0.58, 0.78, min(diffuseColor.r, min(diffuseColor.g, diffuseColor.b)));
        float dotR = clamp(0.165 * max(abs(pScale), 0.15), 0.055, 0.115);
        float pMask = (1.0 - smoothstep(dotR - 0.010, dotR + 0.010, pr)) * _sclMask;
        diffuseColor.rgb = mix(diffuseColor.rgb, uPupilColor, pMask * eyeAlpha);
      }`
      }
      fnFaceOverlayMask = max(fnFaceOverlayMask, eyeAlpha);
    }
  }`
    : ""
}
${
  aeMouthTex
    ? `  {
    bool _mUv0 = (uAeUseUv0 > 0.5 || uAeExtraFlags.x > 0.5);
    vec2 _mBaseRaw = _mUv0 ? vBaseUv : vFaceUv;
    vec2 _mBase = (_mUv0 && uAeFlags2.x > 0.5) ? vec2(1.0 - _mBaseRaw.y, _mBaseRaw.x) : _mBaseRaw;
    bool _mInUdim = !_mUv0 && (_mBase.x > 2.002 && _mBase.x < 2.998 && _mBase.y > 0.002 && _mBase.y < 0.998);
    bool _mInNeg  = !_mUv0 && (uAeMouthOffset.x > 0.5) && (_mBase.x > -0.998 && _mBase.x < -0.002 && _mBase.y > 0.002 && _mBase.y < 0.998);
    bool _mInZero = (_mBase.x > 0.002 && _mBase.x < 0.998 && _mBase.y > 0.002 && _mBase.y < 0.998);
    if (_mInUdim || _mInNeg || _mInZero) {
      vec2 mLocal = _mInUdim ? vec2(_mBase.x - 2.0, _mBase.y) : _mBase;
      vec2 mCenter = _mInUdim
        ? vec2(0.5 - uAeMouthOffset.x, 0.5 + uAeMouthOffset.y)
        : vec2(0.5 - uAeMouthOffset.x, ${isAcidHead ? "0.785" : isHeaterHead ? "0.745" : "0.5 - uAeMouthOffset.y"});
      vec2 mScaleUse = ${isAcidHead ? "vec2(max(abs(uAeMouthScale.x), 0.02) * 0.96, max(abs(uAeMouthScale.y), 0.02) * 0.85)" : "max(abs(uAeMouthScale), vec2(0.02))"};
      vec2 mUv = (mLocal - mCenter) / mScaleUse + vec2(0.5);
      if (mUv.x > 0.01 && mUv.x < 0.99 && mUv.y > 0.01 && mUv.y < 0.99) {
        vec4 mS = texture2D(uAeMouthTex, mUv);
        float mLuma = max(mS.r, max(mS.g, mS.b));
        float mM = uAeFlags2.w > 0.5
          ? smoothstep(0.14, 0.52, max(mS.a, mS.g))
          : (uAeMouthEmissive > 0.5
              ? smoothstep(0.14, 0.50, mS.a * mLuma)
              : smoothstep(0.18, 0.55, mS.a));
        vec3 mCol = uAeFlags2.w > 0.5
          ? mix(uAeMouthTint, mix(uAeMouthTint * 1.9, vec3(0.55, 0.86, 1.0), 0.45), clamp(mS.r * 0.85, 0.0, 0.85))
          : (uAeMouthEmissive > 0.5 ? (uAeMouthTint * max(0.35, mLuma)) : (mS.rgb * uAeMouthTint));
        diffuseColor.rgb = mix(diffuseColor.rgb, mCol, mM);
        if (uAeMouthEmissive > 0.5 && mM > 0.02) {
          _fnSpecialEmissive += uAeMouthTint * mM * 1.55;
        }
        fnFaceOverlayMask = max(fnFaceOverlayMask, mM);
      }
    }
  }`
    : ""
}
${
  aeBrowTex
    ? `  {
    vec2 _bBase = (uAeUseUv0 > 0.5 || uAeExtraFlags.y > 0.5) ? vBaseUv : vFaceUv;
    if (_bBase.x > 0.002 && _bBase.x < 0.998 && _bBase.y > 0.002 && _bBase.y < 0.998) {
      vec2 bScaleAbs = max(abs(uAeBrowScale), vec2(0.05));
      bool isCenteredBrow = abs(uAeBrowOffset.x) < 0.015;
      if (isCenteredBrow) {
        vec2 bCenter = vec2(0.5 - uAeBrowOffset.x, 0.5 - uAeBrowOffset.y);
        vec2 bUv = (_bBase - bCenter) / bScaleAbs + vec2(0.5);
        if (uAeBrowScale.x < 0.0) bUv.x = 1.0 - bUv.x;
        if (bUv.x > 0.01 && bUv.x < 0.99 && bUv.y > 0.01 && bUv.y < 0.99) {
          vec4 bS = texture2D(uAeBrowTex, bUv);
          float bLuma = max(bS.r, max(bS.g, bS.b));
          float bM = uAeEyeEmissive > 0.5 ? smoothstep(0.14, 0.50, bS.a * bLuma) : smoothstep(0.18, 0.55, bS.a);
          vec3 bCol = uAeEyeEmissive > 0.5 ? (uAeEyeTint * max(0.35, bLuma)) : (bS.rgb * uAeEyeTint);
          diffuseColor.rgb = mix(diffuseColor.rgb, bCol, bM);
          if (uAeEyeEmissive > 0.5 && bM > 0.02) _fnSpecialEmissive += uAeEyeTint * bM * 1.45;
          fnFaceOverlayMask = max(fnFaceOverlayMask, bM);
        }
      } else {
        vec2 brCenter = vec2(0.5 - abs(uAeBrowOffset.x), 0.5 - uAeBrowOffset.y);
        vec2 brUv = (_bBase - brCenter) / bScaleAbs + vec2(0.5);
        if (uAeBrowScale.x < 0.0) brUv.x = 1.0 - brUv.x;
        if (brUv.x > 0.01 && brUv.x < 0.99 && brUv.y > 0.01 && brUv.y < 0.99) {
          vec4 bS = texture2D(uAeBrowTex, brUv);
          float bLuma = max(bS.r, max(bS.g, bS.b));
          float bM = uAeEyeEmissive > 0.5 ? smoothstep(0.14, 0.50, bS.a * bLuma) : smoothstep(0.18, 0.55, bS.a);
          vec3 bCol = uAeEyeEmissive > 0.5 ? (uAeEyeTint * max(0.35, bLuma)) : (bS.rgb * uAeEyeTint);
          diffuseColor.rgb = mix(diffuseColor.rgb, bCol, bM);
          if (uAeEyeEmissive > 0.5 && bM > 0.02) _fnSpecialEmissive += uAeEyeTint * bM * 1.45;
          fnFaceOverlayMask = max(fnFaceOverlayMask, bM);
        }
        vec2 blCenter = vec2(0.5 + abs(uAeBrowOffset.x), 0.5 - uAeBrowOffset.y);
        vec2 blUv = (_bBase - blCenter) / bScaleAbs + vec2(0.5);
        if (uAeBrowScale.x >= 0.0) blUv.x = 1.0 - blUv.x;
        if (blUv.x > 0.01 && blUv.x < 0.99 && blUv.y > 0.01 && blUv.y < 0.99) {
          vec4 bS = texture2D(uAeBrowTex, blUv);
          float bLuma = max(bS.r, max(bS.g, bS.b));
          float bM = uAeEyeEmissive > 0.5 ? smoothstep(0.14, 0.50, bS.a * bLuma) : smoothstep(0.18, 0.55, bS.a);
          vec3 bCol = uAeEyeEmissive > 0.5 ? (uAeEyeTint * max(0.35, bLuma)) : (bS.rgb * uAeEyeTint);
          diffuseColor.rgb = mix(diffuseColor.rgb, bCol, bM);
          if (uAeEyeEmissive > 0.5 && bM > 0.02) _fnSpecialEmissive += uAeEyeTint * bM * 1.45;
          fnFaceOverlayMask = max(fnFaceOverlayMask, bM);
        }
      }
    }
  }`
    : ""
}
}`
    : ""
}`
                  )
                  .replace(
                    "#include <roughnessmap_fragment>",
                    `#include <roughnessmap_fragment>
${
  hasElasticSuit
    ? `if (uHasElasticPat > 0.5) {
  float _elR = clamp(uElasticPrimMat.z * _elZoneW.x + uElasticSecMat.z * _elZoneW.y + uElasticAccMat.z * _elZoneW.z + 0.42 * _elZoneW.w, 0.18, 0.95);
  roughnessFactor = clamp(mix(_elR, roughnessFactor * _elR, 0.45), 0.18, 0.95);
}`
    : ""
}`
                  )
                  .replace(
                    "#include <metalnessmap_fragment>",
                    `#include <metalnessmap_fragment>
${
  hasElasticSuit
    ? `if (uHasElasticPat > 0.5) {
  float _elMet = clamp(uElasticPrimMat.x * _elZoneW.x + uElasticSecMat.x * _elZoneW.y + uElasticAccMat.x * _elZoneW.z + 0.15 * _elZoneW.w, 0.0, 0.92);
  metalnessFactor = clamp(max(metalnessFactor * 0.35, _elMet), 0.0, 0.92);
}`
    : ""
}`
                  )
                  .replace(
                    "#include <normal_fragment_maps>",
                    `#include <normal_fragment_maps>
${
  hasSlurp
    ? `{
  vec3 _sN = normalize(normal);
  vec3 _sV = normalize(vViewPosition);
  float _sNdotV = clamp(abs(dot(_sN, _sV)), 0.0, 1.0);
  float _sFres = pow(1.0 - _sNdotV, 1.75);
  float _bMask = 0.0;
  if (uHasSlurpBubble > 0.5) {
    float _ang = atan(vSlurpWorldPos.x, vSlurpWorldPos.z) * 0.48 + vSlurpWorldPos.x * 1.4;
    vec2 _bUv1 = vec2(_ang, vSlurpWorldPos.y * 2.2 - uHoloTime * 0.07);
    vec2 _bUv2 = vec2(_ang * 1.65 + 0.33, vSlurpWorldPos.y * 3.6 - uHoloTime * 0.12);
    float _bBig = texture2D(uSlurpBubbleTex, _bUv1).r;
    float _bMed = texture2D(uSlurpBubbleTex, _bUv2).b;
    float _bSm  = texture2D(uSlurpBubbleTex, _bUv2 * 1.6 + vec2(0.41, 0.27)).g;
    _bMask = clamp(_bBig * 0.42 + _bMed * 0.34 + _bSm * 0.28, 0.0, 1.0) * smoothstep(0.18, 0.72, _sNdotV);
  }
  ${
    hasSlurpUv1
      ? `if (uSlurpIsHead > 0.5 && vSlurpUv1.y < -0.5) {
    float _eyeFres = pow(1.0 - _sNdotV, 1.35);
    diffuseColor.rgb = mix(uSlurpEyeInner * 0.25, uSlurpEyeOuter * 1.45, smoothstep(0.18, 0.88, _eyeFres));
    roughnessFactor = 0.04;
    _fnSpecialEmissive = uSlurpEyeOuter * (0.14 + _eyeFres * 1.05);
  } else if (uSlurpIsHead > 0.5 && vSlurpUv1.y < 0.72) {
    float _mT = smoothstep(0.0, 0.72, vSlurpUv1.y);
    vec3 _gBase = mix(uSlurpInner, uSlurpOuterA, _sFres * 0.85);
    diffuseColor.rgb = mix(uSlurpMouth * 0.25, _gBase, _mT);
    roughnessFactor = mix(0.32, 0.11, _mT);
    _fnSpecialEmissive = mix(uSlurpMouth * 0.04, uSlurpOuterA * (0.16 + _sFres * 0.45), _mT);
  } else if (uSlurpIsHead > 0.5) {
    vec3 _hCore = mix(uSlurpOuterB, uSlurpInner, smoothstep(-0.35, 0.50, _sN.z));
    vec3 _gCol = mix(_hCore, uSlurpOuterA, smoothstep(0.05, 0.82, _sFres));
    _gCol += (uSlurpOuterA * 0.55 + vec3(0.32)) * _bMask * 0.42;
    diffuseColor.rgb = _gCol;
    roughnessFactor = 0.10;
    _fnSpecialEmissive = uSlurpInner * 0.30 + uSlurpOuterA * (0.18 + _sFres * 0.65) + (uSlurpOuterA * 0.55 + vec3(0.24)) * _bMask * 0.35;
  } else`
      : ""
  } {
    float _slurpW = ${
      hasMaskedSlurp
        ? "uHasSlurpMask > 0.5 ? clamp(dot(texture2D(uSlurpMaskTex, vSlurpUv), uSlurpMaskChannel), 0.0, 1.0) : 1.0"
        : "1.0"
    };
    if (_slurpW > 0.005) {
      float _hGrad = uHasSlurpMask > 0.5
        ? (uSlurpGradMode.x > 0.5
            ? smoothstep(1.36, 1.66, vSlurpWorldPos.y)
            : smoothstep(0.32, 1.46, vSlurpWorldPos.y))
        : smoothstep(0.68, 1.55, vSlurpWorldPos.y);
      vec3 _outMix = mix(uSlurpOuterB, uSlurpOuterA, _hGrad);
      vec3 _inMix = uHasSlurpMask > 0.5 ? mix(uSlurpInnerB, uSlurpInner, _hGrad) : uSlurpInner;
      vec3 _scMix = uHasSlurpMask > 0.5 ? mix(uSlurpOuterB, uSlurpScatter, _hGrad) : uSlurpScatter;
      vec3 _coreMix = mix(_inMix, _scMix, 0.45 * (1.0 - _sNdotV));
      vec3 _gCol = mix(_coreMix, _outMix, smoothstep(0.05, 0.80, _sFres * 0.82 + 0.18 * _hGrad));
      _gCol += (_outMix * 0.55 + vec3(0.32)) * _bMask * 0.46;
      if (uHasSlurpMask > 0.5) {
        // Preserve subtle hand-painted UE5 crease/AO shading baked into the neutral-grey base diffuse
        float _baseLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
        float _creaseAo = mix(0.68, 1.12, smoothstep(0.04, 0.48, _baseLuma));
        _gCol *= _creaseAo;
        diffuseColor.rgb = mix(diffuseColor.rgb, _gCol, _slurpW);
        roughnessFactor = mix(roughnessFactor, 0.16, _slurpW);
        metalnessFactor = mix(metalnessFactor, 0.04, _slurpW);
        vec3 _gEmis = (_inMix * 0.22 + _scMix * 0.24 + _outMix * (0.14 + _sFres * 0.52) + (_outMix * 0.5 + vec3(0.2)) * _bMask * 0.3) * _creaseAo * uSlurpGradMode.y;
        _fnSpecialEmissive = _gEmis * _slurpW;
      } else {
        diffuseColor.rgb = _gCol;
        roughnessFactor = 0.11;
        if (uSlurpIsOuterShell > 0.5) {
          diffuseColor.a = clamp(0.16 + _sFres * 0.76 + _bMask * 0.22, 0.14, 0.92);
          _fnSpecialEmissive = _outMix * (0.08 + _sFres * 0.72) + (_outMix * 0.55 + vec3(0.24)) * _bMask * 0.32;
        } else {
          _fnSpecialEmissive = uSlurpScatter * 0.25 + _outMix * (0.18 + _sFres * 0.68) + (_outMix * 0.55 + vec3(0.24)) * _bMask * 0.38;
        }
      }
    }
  }
  _fnSpecialEmissive = min(_fnSpecialEmissive, vec3(uSlurpGradMode.y > 1.1 ? 1.48 : 1.16));
}`
    : ""
}
${
  hasCosmicGalaxy
    ? `vec3 _etOrigD = diffuseColor.rgb;
if (uHasCosmicGal > 0.5) {
  vec4 _cFx = uHasCosmicFx > 0.5 ? texture2D(uCosmicFxTex, vCosmicUv) : vec4(1.0, 1.0, 0.0, 1.0);
  float _fxRaw = clamp(dot(_cFx, uCosmicFxCh), 0.0, 1.0);
  float _cMask = uCosmicBrightHead.y > 0.5
    ? smoothstep(0.03, 0.34, _fxRaw)
    : smoothstep(0.08, 0.55, _fxRaw);
  float _cAo = (uCosmicFxUseGreen > 0.5 && uCosmicBrightHead.y < 0.5)
    ? mix(0.68, 1.15, _cFx.r)
    : mix(0.84, 1.12, _fxRaw);
  vec3 _cN = normalize(normal);
  vec3 _cV = normalize(vViewPosition);
  float _cNdotV = clamp(abs(dot(_cN, _cV)), 0.0, 1.0);
  vec2 _ndc = vCosmicClipPos.xy / max(abs(vCosmicClipPos.w), 0.001);
  vec2 _cBaseUv = vec2(_ndc.x * 0.72, _ndc.y * 0.96) * 0.5 + 0.5 + _cN.xy * 0.065;
  float _ct = uHoloTime;
  vec2 _nebUv = _cBaseUv * uCosmicParams.x + vec2(_ct * 0.008, -_ct * 0.013);
  vec3 _neb1 = texture2D(uCosmicGalTex, _nebUv).rgb;
  vec3 _neb2 = texture2D(uCosmicGalTex, _nebUv * 1.65 + vec2(0.37, 0.61) - vec2(_ct * 0.005, 0.0)).rgb;
  float _swirl = uHasCosmicStars > 0.5
    ? texture2D(uCosmicStarsTex, _cBaseUv * (uCosmicParams.x * 1.45) + vec2(-_ct * 0.011, _ct * 0.009)).g
    : 0.5;
  vec3 _nebRaw = (_neb1 * 1.55 + _neb2 * 0.65) * (0.76 + 0.48 * _swirl) * uCosmicBrightHead.x;
  vec3 _nebCol = pow(max(_nebRaw, vec3(0.0001)), vec3(1.18)) * 1.28;
  vec3 _starCol = vec3(0.0);
  if (uHasCosmicStars > 0.5) {
    float _smS = texture2D(uCosmicStarsTex, _cBaseUv * uCosmicParams.y + vec2(-_ct * 0.015, _ct * 0.010) + _cN.xy * 0.03).b;
    float _brS = texture2D(uCosmicStarsTex, _cBaseUv * uCosmicParams.z + vec2(_ct * 0.020, _ct * 0.014) + _cN.xy * 0.08).r;
    _starCol = vec3(0.76, 0.90, 1.0) * (_smS * 1.45) + vec3(0.95, 0.98, 1.0) * (_brS * 2.35);
  }
  float _cFres = pow(1.0 - _cNdotV, uCosmicParams.w);
  vec3 _rimGlow = uCosmicEdgeCol * _cFres * mix(0.0, 1.05, _cMask);
  diffuseColor.rgb = mix(diffuseColor.rgb, _nebCol * 0.06, _cMask);
  roughnessFactor = mix(roughnessFactor, 0.94, _cMask);
  metalnessFactor = mix(metalnessFactor, 0.0, _cMask);
  _fnSpecialEmissive += min((_nebCol * _cAo + _starCol) * _cMask + _rimGlow, vec3(1.32));
}`
    : ""
}
${
  isEternityBody
    ? `{
  // Evren (Eternity): true midnight-black starry space suit + crisp rainbow diagonal stripe/star (from saved _etOrigD!) + glowing electric-cyan gradient boots (E)!
  vec3 _etD = _etOrigD;
  float _etMax = max(_etD.r, max(_etD.g, _etD.b));
  float _etMin = min(_etD.r, min(_etD.g, _etD.b));
  float _etSat = _etMax - _etMin;
  // Detect the bright yellow/green/pink/cyan rainbow stripe & outlined star painted in T_F_MED_Eternity_Elite_Body_D.png
  float _etStripe = smoothstep(0.10, 0.24, _etSat) * smoothstep(0.14, 0.32, _etMax) * smoothstep(1.02, 1.15, vB19BindPos.y);
  // Subtle procedural nebula wisps & crisp tiny twinkling white/cyan/pink stars (Eternity has starsUrl=null in UE5!)
  vec3 _etP = vB19BindPos * 38.0;
  vec2 _etG = vB19BindPos.xy;
  float _etWisp = sin(_etG.x * 7.5 + _etG.y * 5.2) * cos(_etG.y * 8.1 - _etG.x * 4.3);
  float _etWisp2 = sin(_etG.x * 13.0 - _etG.y * 11.0 + 1.7);
  vec3 _etSpace = vec3(0.012, 0.010, 0.036);
  // Concentrate rich purple/magenta nebula softly around center torso & thighs
  float _etCore = exp(-pow((_etG.y - 1.05) * 2.2, 2.0)) * (1.0 - smoothstep(0.14, 0.30, abs(_etG.x)));
  _etSpace += vec3(0.28, 0.03, 0.36) * smoothstep(-0.2, 0.9, _etWisp) * (0.28 + 0.85 * _etCore);
  _etSpace += vec3(0.04, 0.14, 0.34) * smoothstep(0.1, 0.95, _etWisp2) * 0.45;
  // Fine crisp 2-layer starfield
  vec2 _sc1 = floor(vB19BindPos.xy * 95.0 + vB19BindPos.z * 42.0);
  vec2 _sf1 = fract(vB19BindPos.xy * 95.0 + vB19BindPos.z * 42.0) - 0.5;
  float _sh1 = fract(sin(dot(_sc1, vec2(127.1, 311.7))) * 43758.5453);
  float _sd1 = smoothstep(0.16, 0.02, length(_sf1)) * step(0.935, _sh1);
  vec2 _sc2 = floor(vB19BindPos.xy * 52.0 - vB19BindPos.z * 28.0);
  vec2 _sf2 = fract(vB19BindPos.xy * 52.0 - vB19BindPos.z * 28.0) - 0.5;
  float _sh2 = fract(sin(dot(_sc2, vec2(269.5, 183.3))) * 43758.5453);
  float _sd2 = smoothstep(0.14, 0.015, length(_sf2)) * step(0.968, _sh2);
  vec3 _etStars = mix(vec3(0.75, 0.92, 1.0), vec3(1.0, 0.72, 0.98), _sh1) * (_sd1 * 1.65)
                + vec3(0.95, 1.0, 1.0) * (_sd2 * 2.2);
  vec3 _etBase = _etSpace + _etStars;
  // Smooth glowing electric-cyan boots from T_F_MED_Eternity_Elite_Body_E.png
  float _etBoot = 0.0;
  vec3 _etEm = vec3(0.0);
  #ifdef USE_EMISSIVEMAP
    _etEm = texture2D(emissiveMap, vEmissiveMapUv).rgb;
    _etBoot = smoothstep(0.06, 0.30, _etEm.b + _etEm.g * 0.55) * (1.0 - smoothstep(0.62, 0.86, vB19BindPos.y));
  #endif
  float _etShinGrad = smoothstep(0.72, 0.10, vB19BindPos.y);
  _etBoot = max(_etBoot, _etShinGrad * 0.92);
  vec3 _etCyan = mix(vec3(0.04, 0.42, 0.96), vec3(0.06, 0.92, 1.0), smoothstep(0.50, 0.05, vB19BindPos.y));
  // Subtle magenta/purple hands
  float _etHand = smoothstep(0.16, 0.25, abs(vB19BindPos.x)) * (1.0 - smoothstep(0.82, 0.98, vB19BindPos.y)) * smoothstep(0.58, 0.76, vB19BindPos.y);
  _etBase = mix(_etBase, vec3(0.42, 0.05, 0.34) + _etStars * 0.8, _etHand * 0.75);
  diffuseColor.rgb = mix(_etBase * 0.25, _etD * 1.15, _etStripe);
  _fnSpecialEmissive = mix(_etBase * 0.95, _etD * 1.05, _etStripe);
  _fnSpecialEmissive = mix(_fnSpecialEmissive, _etCyan * (0.72 + 0.22 * _etShinGrad), _etBoot * (1.0 - _etStripe));
}`
    : ""
}
${
  isCelestialGlowBody
    ? `{
  // Galaxy Savaşçısı (CelestialGlow): deep midnight-black legs/arms + vivid magenta-pink & electric-cyan galaxy core + crisp stars!
  vec2 _cgG = vB19BindPos.xy;
  float _cgCore = exp(-pow((_cgG.y - 1.18) * 3.1, 2.0) - pow(_cgG.x * 4.5, 2.0));
  float _cgUpper = smoothstep(0.65, 1.38, _cgG.y);
  float _cgW1 = sin(_cgG.x * 11.0 + _cgG.y * 9.0) * cos(_cgG.y * 12.0 - _cgG.x * 7.0);
  float _cgW2 = cos(_cgG.x * 17.0 - _cgG.y * 14.0 + 1.1);
  vec3 _cgNeb = vec3(0.015, 0.006, 0.032);
  _cgNeb += vec3(0.58, 0.05, 0.48) * smoothstep(-0.15, 0.95, _cgW1) * (0.12 + 0.52 * _cgCore + 0.18 * _cgUpper);
  _cgNeb += vec3(0.05, 0.38, 0.88) * smoothstep(0.15, 0.95, _cgW2) * (0.08 + 0.55 * _cgCore + 0.18 * _cgUpper);
  vec2 _cc1 = floor(vB19BindPos.xy * 105.0 + vB19BindPos.z * 38.0);
  vec2 _cf1 = fract(vB19BindPos.xy * 105.0 + vB19BindPos.z * 38.0) - 0.5;
  float _ch1 = fract(sin(dot(_cc1, vec2(127.1, 311.7))) * 43758.5453);
  float _cs1 = smoothstep(0.16, 0.02, length(_cf1)) * step(0.945, _ch1);
  vec2 _cc2 = floor(vB19BindPos.xy * 56.0 - vB19BindPos.z * 26.0);
  vec2 _cf2 = fract(vB19BindPos.xy * 56.0 - vB19BindPos.z * 26.0) - 0.5;
  float _ch2 = fract(sin(dot(_cc2, vec2(269.5, 183.3))) * 43758.5453);
  float _cs2 = smoothstep(0.14, 0.015, length(_cf2)) * step(0.972, _ch2);
  vec3 _cgStars = mix(vec3(0.45, 0.90, 1.0), vec3(1.0, 0.55, 0.95), _ch1) * (_cs1 * 1.9)
                + vec3(0.98, 0.99, 1.0) * (_cs2 * 2.4);
  diffuseColor.rgb = vec3(0.018, 0.006, 0.036);
  _fnSpecialEmissive = _cgNeb * 0.92 + _cgStars * (0.55 + 0.75 * _cgUpper);
}`
    : ""
}
${
  hasTranslucentGlass
    ? `{
  vec3 _gN = normalize(normal);
  vec3 _gV = normalize(vViewPosition);
  float _gNdotV = clamp(abs(dot(_gN, _gV)), 0.0, 1.0);
  float _gFres = pow(1.0 - _gNdotV, uGlassParams.z);
  vec3 _gCol = uGlassTint;
  vec3 _gSpecRim = uGlassRim;
  ${
    obj.geometry.attributes.uv
      ? `if (uHasGlassDiff > 0.5) {
    vec3 _gTex = texture2D(uGlassDiffTex, vGlassUv).rgb;
    _gCol = _gTex;
    _gSpecRim = mix(vec3(0.42, 0.50, 0.62), _gTex * 0.65 + vec3(0.28), 0.5);
  }`
      : ""
  }
  if (uHasGlassThinFilm > 0.5) {
    vec3 _tf = texture2D(uGlassThinFilmTex, vec2(clamp(_gFres * 0.92 + 0.04, 0.02, 0.98), 0.5)).rgb;
    _gSpecRim = mix(_gSpecRim, _tf * 1.25, 0.72);
    _gCol = mix(_gCol, _tf * 0.65, 0.30);
  }
  diffuseColor.rgb = uHasGlassDiff > 0.5
    ? mix(_gCol, _gSpecRim, _gFres * 0.45)
    : mix(_gCol * 0.65, _gSpecRim, _gFres * 0.65);
  diffuseColor.a = clamp(mix(uGlassParams.x, uGlassParams.y, _gFres), 0.07, 0.96);
  roughnessFactor = uGlassParams.w;
  _fnSpecialEmissive += _gSpecRim * (_gFres * (uHasGlassDiff > 0.5 ? 0.24 : 0.42));
}`
    : ""
}
${
  hasVfxEnergy
    ? `{
  vec3 _vN = normalize(normal);
  vec3 _vV = normalize(vViewPosition);
  float _vNdotV = clamp(abs(dot(_vN, _vV)), 0.0, 1.0);
  float _vFres = pow(1.0 - _vNdotV, uVfxParams.y);
  float _vT = uHoloTime * clamp(abs(uVfxParams.x), 0.25, 3.0) * 0.35;
  vec2 _vUv = ${obj.geometry.attributes.uv ? "vVfxUv" : "vVfxWorldPos.xy"};
  float _vPattern = 0.5;
  if (uHasVfxNoise > 0.5) {
    float _n1 = texture2D(uVfxNoiseTex, _vUv * vec2(1.4, 1.6) + vec2(0.0, -_vT)).r;
    float _n2 = texture2D(uVfxNoiseTex, _vUv * vec2(2.6, 2.2) + vec2(_vT * 0.4, -_vT * 1.35)).r;
    _vPattern = clamp(_n1 * 0.65 + _n2 * 0.55, 0.0, 1.0);
  } else {
    float _w1 = sin(vVfxWorldPos.y * 28.0 - _vT * 12.0 + sin(vVfxWorldPos.x * 24.0 + _vT * 5.0) * 1.6);
    float _w2 = cos(vVfxWorldPos.x * 34.0 + vVfxWorldPos.z * 30.0 - _vT * 9.0);
    _vPattern = clamp(0.5 + 0.32 * _w1 + 0.22 * _w2, 0.0, 1.0);
  }
  float _vEdgeMask = uHasVfxMask > 0.5 ? texture2D(uVfxMaskTex, _vUv).r : 1.0;
  float _vIntensity = clamp((0.28 + _vPattern * 0.72) * (0.45 + _vFres * 0.75) * _vEdgeMask, 0.0, 1.0);
  vec3 _vCol = mix(uVfxColA, uVfxColB, smoothstep(0.22, 0.85, _vPattern * 0.7 + _vFres * 0.45));
  diffuseColor.rgb = vec3(0.0);
  diffuseColor.a = clamp(_vIntensity * (uVfxParams.z > 0.5 ? 0.72 : 0.78), 0.04, 0.85);
  _fnSpecialEmissive += min(_vCol * (0.55 + _vIntensity * 0.78), vec3(1.22));
}`
    : ""
}
${
  hasVoidEnergy
    ? `{
  vec3 _vdN = normalize(normal);
  vec3 _vdV = normalize(vViewPosition);
  float _vdNdotV = clamp(abs(dot(_vdN, _vdV)), 0.0, 1.0);
  float _vdFres = pow(1.0 - _vdNdotV, uVoidFresExp);
  vec2 _vdNdc = vVoidClipPos.xy / max(abs(vVoidClipPos.w), 0.001);
  vec2 _vdScreenUv = vec2(_vdNdc.x * 0.72, _vdNdc.y * 0.96) * 0.5 + 0.5 + _vdN.xy * 0.07;
  float _vdT = uHoloTime * 0.09;
  float _vdCloud = 0.5;
  float _vdWisp = 0.3;
  if (uHasVoidNoise > 0.5) {
    float _n1 = texture2D(uVoidNoiseTex, _vdScreenUv * 1.65 + vec2(_vdT * 0.45, -_vdT * 0.85)).r;
    float _n2 = texture2D(uVoidNoiseTex, _vdScreenUv * 2.9 - vec2(_vdT * 0.6, _vdT * 0.45)).r;
    _vdCloud = clamp(_n1 * 0.62 + _n2 * 0.48, 0.0, 1.0);
    _vdWisp = smoothstep(0.32, 0.86, _n1 * _n2 * 1.65);
  } else {
    float _w = 0.5 + 0.5 * sin(vVoidWorldPos.y * 10.0 - _vdT * 6.0 + cos(vVoidWorldPos.x * 9.0) * 1.5);
    _vdCloud = _w;
    _vdWisp = smoothstep(0.45, 0.92, _w);
  }
  float _vdAo = 1.0;
  vec3 _vdEmisTex = vec3(0.0);
  vec3 _vdFx = vec3(0.0);
  ${
    obj.geometry.attributes.uv
      ? `if (uHasVoidAo > 0.5) _vdAo = mix(0.45, 1.0, texture2D(uVoidAoTex, vVoidUv).r);
  if (uHasVoidEmis > 0.5) _vdEmisTex = texture2D(uVoidEmisTex, vVoidUv).rgb;
  if (uHasVoidFx > 0.5) _vdFx = texture2D(uVoidFxTex, vVoidUv).rgb;`
      : ""
  }
  vec3 _nebBlend = mix(uVoidNebB, uVoidNebA, smoothstep(0.22, 0.82, _vdCloud));
  vec3 _voidBody = mix(uVoidCore, _nebBlend * 0.42, (0.28 + 0.52 * _vdWisp) * _vdAo);
  if (uHasVoidFx > 0.5) {
    float _fxW = clamp(_vdFx.r * 0.55 + _vdFx.g * 0.65 + _vdFx.b * 0.45, 0.0, 1.0);
    _voidBody += _nebBlend * _fxW * 0.24 * (0.45 + 0.55 * _vdCloud);
  }
  vec3 _rimEnergy = uVoidRim * _vdFres * (0.58 + 0.65 * _vdCloud);
  vec3 _sigilEmis = _vdEmisTex * uVoidEmisCol * 1.55;
  diffuseColor.rgb = uVoidCore * 0.45;
  roughnessFactor = 0.92;
  metalnessFactor = 0.0;
  _fnSpecialEmissive += min(_voidBody * 0.82 + _rimEnergy * 0.85 + _sigilEmis, vec3(1.55));
}`
    : ""
}
${
  hasCrystalChrome
    ? `{
  vec4 _ccM = texture2D(uCrystalMaskTex, vCrystalUv);
  float _ccW = smoothstep(0.14, 0.52, clamp(dot(_ccM, uCrystalMaskCh), 0.0, 1.0));
  float _ccSecW = (uCrystalExtraFlags.x > 1.5 && uCrystalExtraFlags.x < 2.5)
    ? 0.0
    : smoothstep(0.18, 0.58, clamp(dot(_ccM, uCrystalSecMaskCh), 0.0, 1.0)) * (1.0 - _ccW);
  if (_ccW > 0.01 || _ccSecW > 0.01) {
    vec3 _ccN = normalize(normal);
    vec3 _ccV = normalize(vViewPosition);
    float _ccNdotV = clamp(abs(dot(_ccN, _ccV)), 0.0, 1.0);
    float _ccFres = pow(1.0 - _ccNdotV, max(uCrystalParams.y, 0.45));
    if (uCrystalThinMode > 0.5) {
      float _tfShift = uCrystalExtraFlags.y > 0.5 ? (uHoloTime * 0.06) : 0.0;
      float _tfU = fract(_ccFres * 0.85 + (_ccN.x * 0.24 - _ccN.y * 0.22) + (vCrystalUv.y * 0.45) + 0.14 + _tfShift);
      vec3 _tfCol = texture2D(uCrystalGradTex, vec2(_tfU, 0.5)).rgb;
      if (_ccW > 0.01) {
        if (uCrystalExtraFlags.x > 3.5) {
          // Audio Equalizer LED Visor Screen (Lamabot 3000 / M_RadioPaca_Parent Screen Intensity = 1.0):
          // Deep glossy dark-navy LED glass + animated vertical spectrum equalizer bars colored from PanningEmissiveColorGradient!
          vec3 _eqBg = vec3(0.008, 0.028, 0.072);
          float _eqCol = floor(vCrystalUv.x * 58.0);
          float _eqFracX = fract(vCrystalUv.x * 58.0);
          float _eqRow = fract(vCrystalUv.y * 120.0);
          float _eqBarMask = step(0.18, _eqFracX) * step(_eqFracX, 0.84) * step(0.24, _eqRow);
          float _eqWave = 0.28 + 0.28 * sin(_eqCol * 0.95 + uHoloTime * 2.8) + 0.22 * cos(_eqCol * 1.75 - uHoloTime * 3.4) + 0.16 * sin(_eqCol * 3.1 + 0.7);
          float _eqLocalY = clamp((0.55 - vCrystalUv.y) / 0.15, 0.0, 1.0);
          float _eqLit = step(_eqLocalY, clamp(_eqWave, 0.18, 0.92)) * _eqBarMask;
          vec3 _eqGrad = texture2D(uCrystalGradTex, vec2(clamp(fract(_eqLocalY * 0.85 + 0.08), 0.03, 0.97), 0.5)).rgb;
          diffuseColor.rgb = mix(diffuseColor.rgb, _eqBg, _ccW * 0.95);
          metalnessFactor = mix(metalnessFactor, 0.22, _ccW);
          roughnessFactor = mix(roughnessFactor, 0.10, _ccW);
          _fnSpecialEmissive += (_eqGrad * (0.20 + _eqLit * 1.55) + vec3(0.02, 0.12, 0.22) * _ccFres) * _ccW;
        } else if (uCrystalExtraFlags.x > 2.5) {
          // Calibrated PBR custom-gradient ThinFilm (FNCS shields, Green Ranger, Starry Kitty, Medusa, etc.):
          // Preserve painted diffuse logos/artwork (e.g. RubyWarden/FNCS26 shields) and apply thin-film
          // primarily as a Fresnel iridescent sheen instead of overwriting 82% of the base albedo!
          float _ctU = clamp(_ccFres * 0.78 + (_ccN.y * 0.16) + 0.12, 0.03, 0.97);
          vec3 _ctGrad = texture2D(uCrystalGradTex, vec2(_ctU, 0.5)).rgb;
          float _ctLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          float _ctShade = clamp(0.55 + _ctLuma * 1.05, 0.35, 1.30);
          float _ctStr = clamp(uCrystalParams.z, 0.35, 1.0);
          float _ctMix = _ccW * _ctStr * (0.06 + 0.28 * _ccFres);
          vec3 _ctLit = _ctGrad * _ctShade;
          diffuseColor.rgb = mix(diffuseColor.rgb, _ctLit, _ctMix);
          metalnessFactor = mix(metalnessFactor, max(metalnessFactor, uCrystalParams.x * 0.62), _ccW * 0.42);
          roughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.26), _ccW * 0.48);
          _fnSpecialEmissive += _ctGrad * (0.03 + 0.26 * _ccFres) * _ccW * _ctStr;
        } else if (uCrystalExtraFlags.x > 1.5) {
          // Platinum metallic outfit shader (Platin Karol G, Platin Billie Eilish, etc.):
          // Uses TechArtMask R channel (not SRM.b which is 0 on Platinum skins) for gleaming silver-platinum chrome!
          float _ptLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          float _ptShade = clamp(0.62 + _ptLuma * 1.15, 0.45, 1.25);
          vec3 _ptCol = mix(vec3(0.78, 0.81, 0.87), max(_tfCol, vec3(0.66, 0.69, 0.76)), 0.55) * _ptShade;
          diffuseColor.rgb = mix(diffuseColor.rgb, _ptCol, _ccW * 0.94);
          metalnessFactor = mix(metalnessFactor, 0.88, _ccW);
          roughnessFactor = mix(roughnessFactor, 0.17, _ccW);
          _fnSpecialEmissive += _ptCol * (0.16 + 0.30 * _ccFres) * _ccW;
        } else if (uCrystalExtraFlags.x > 0.5) {
          // MetalLUT + ThinFilm primary glowing spectrum region (e.g. Arya/Serenade electric cyan/blue/magenta flames)
          vec3 _lutCol = _tfCol * 1.18;
          diffuseColor.rgb = mix(diffuseColor.rgb, _lutCol, _ccW);
          metalnessFactor = mix(metalnessFactor, 0.62, _ccW);
          roughnessFactor = mix(roughnessFactor, 0.18, _ccW);
          _fnSpecialEmissive += _tfCol * (0.62 + 0.78 * _ccFres) * _ccW;
        } else {
          diffuseColor.rgb = mix(diffuseColor.rgb, _tfCol * 1.08, _ccW);
          metalnessFactor = mix(metalnessFactor, max(0.82, uCrystalParams.x), _ccW);
          roughnessFactor = mix(roughnessFactor, 0.14, _ccW);
          _fnSpecialEmissive += _tfCol * (0.28 + 0.52 * _ccFres) * _ccW;
        }
      }
      if (_ccSecW > 0.01) {
        if (uCrystalExtraFlags.x > 2.5) {
          float _s2U = clamp(_ccFres * 0.78 + 0.12, 0.03, 0.97);
          vec3 _s2Col = texture2D(uCrystalSecGradTex, vec2(_s2U, 0.5)).rgb;
          float _s2Luma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
          float _s2Shade = clamp(0.45 + _s2Luma * 1.10, 0.30, 1.22);
          diffuseColor.rgb = mix(diffuseColor.rgb, _s2Col * _s2Shade, _ccSecW * 0.76);
          metalnessFactor = mix(metalnessFactor, max(metalnessFactor, 0.45), _ccSecW * 0.55);
          roughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.28), _ccSecW * 0.50);
          _fnSpecialEmissive += _s2Col * (0.04 + 0.12 * _ccFres) * _ccSecW;
        } else {
          // Secondary silver/chrome pearlescent thin-film region (e.g. Arya silver flames & iridescent boots)
          float _secU = fract(_ccFres * 0.95 + (_ccN.y * 0.28) + 0.28 + _tfShift * 0.7);
          vec3 _secTf = texture2D(uCrystalGradTex, vec2(_secU, 0.5)).rgb;
          vec3 _pearl = mix(diffuseColor.rgb, mix(diffuseColor.rgb, _secTf * 1.15, 0.30 + 0.28 * _ccFres), _ccSecW);
          diffuseColor.rgb = _pearl;
          metalnessFactor = mix(metalnessFactor, 0.80, _ccSecW);
          roughnessFactor = mix(roughnessFactor, 0.16, _ccSecW);
          _fnSpecialEmissive += _secTf * (0.10 + 0.24 * _ccFres) * _ccSecW;
        }
      }
    } else if (_ccW > 0.01) {
      float _ccU = clamp(_ccFres * 0.68 + (_ccN.x * 0.18 + _ccN.y * 0.14) + 0.18, 0.02, 0.98);
      vec3 _ccGrad = texture2D(uCrystalGradTex, vec2(_ccU, 0.5)).rgb;
      vec3 _ccSilver = vec3(0.84, 0.89, 0.97);
      vec3 _ccChrome = mix(_ccSilver, max(_ccGrad, vec3(0.58, 0.72, 0.92)), 0.42);
      if (uHasCrystalThin > 0.5) {
        vec3 _ccTf = texture2D(uCrystalThinTex, vec2(clamp(_ccFres * 0.85 + 0.08, 0.02, 0.98), 0.5)).rgb;
        _ccChrome = mix(_ccChrome, mix(_ccSilver, _ccTf, 0.65), 0.45);
      }
      diffuseColor.rgb = mix(diffuseColor.rgb, _ccChrome, _ccW);
      metalnessFactor = mix(metalnessFactor, max(0.86, uCrystalParams.x), _ccW);
      roughnessFactor = mix(roughnessFactor, 0.10, _ccW);
      _fnSpecialEmissive += _ccChrome * (0.26 + 0.46 * _ccFres) * _ccW;
    }
  }
}`
    : ""
}
${
  hasSuperLevel
    ? `{
  vec3 _slN = normalize(normal);
  vec3 _slV = normalize(vViewPosition);
  float _slNdotV = clamp(abs(dot(_slN, _slV)), 0.0, 1.0);
  float _slFres = pow(1.0 - _slNdotV, 2.2);
  float _slLum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float _slShade = clamp(0.32 + _slLum * 1.35, 0.22, 1.35);
  float _slTier = uSlvParams.y;
  float _slW1 = 0.5 + 0.5 * sin(vFxExtraWorldPos.y * 9.5 - uHoloTime * 1.2 + sin(vFxExtraWorldPos.x * 7.0 + vFxExtraWorldPos.z * 6.0) * 1.4);
  float _slW2 = 0.5 + 0.5 * cos(vFxExtraWorldPos.y * 16.0 + vFxExtraWorldPos.x * 11.0 - uHoloTime * 1.8);
  ${
    obj.geometry.attributes.uv
      ? `if (uSlvFlags.y > 0.5) {
    // Dedicated Super Level Hair / FlyAway Hair material (e.g. Mali Decrypted/Override/Mainframe Face_SL / FlyAway_SL):
    // Use exact SL.HairColor01 -> SL.HairColor02 gradient, never blowing out hair to blinding white!
    vec3 _hc1 = uHasSlvHairCol > 0.5 ? uSlvHairCol : uSlvBaseCol;
    vec3 _hc2 = uHasSlvHairCol > 0.5 ? uSlvHairCol2 : uSlvSecCol;
    float _hMix = clamp(_slFres * 0.65 + (1.0 - smoothstep(1.35, 1.75, vFxExtraWorldPos.y)) * 0.45, 0.0, 1.0);
    vec3 _hCol = mix(_hc1, _hc2, _hMix);
    float _hMask = 1.0;
    float _hAccent = 0.0;
    if (uHasSlvMask2 > 0.5 && uSlvFlags.w < 3.5) {
      vec4 _hm2 = texture2D(uSlvMask2Tex, vFxExtraUv);
      _hAccent = smoothstep(0.25, 0.70, _hm2.g);
    }
    vec3 _hShaded = _hCol * clamp(0.42 + _slLum * 1.45, 0.28, 1.38);
    if (_hAccent > 0.05) {
      _hShaded = mix(_hShaded, uSlvAccentCol * clamp(0.55 + _slLum * 1.1, 0.35, 1.25), _hAccent);
    }
    diffuseColor.rgb = mix(diffuseColor.rgb, _hShaded, _hMask * 0.94);
    roughnessFactor = mix(roughnessFactor, 0.48, 0.7);
    metalnessFactor = mix(metalnessFactor, 0.08, 0.7);
    _fnSpecialEmissive += min(_hCol * (0.08 + 0.22 * _slFres), vec3(0.45));
  } else if (uSlvFlags.x > 0.5) {
    // Universal data-driven Super Level material (ALL 25 seasons Ch2S5–Ch7S4):
    // Respects exact per-template UE5 channel remap (uSlvChRemap), inverted base cover (Ch2S7),
    // gradient blend weight (uSlvFlags.z), and true authored linear colors!
    vec4 _slM = uHasSlvMask > 0.5 ? texture2D(uSlvMaskTex, vFxExtraUv) : vec4(0.85, 0.0, 0.0, 1.0);
    float _chR = uSlvChRemap.x < 0.5 ? _slM.r : (uSlvChRemap.x < 1.5 ? _slM.g : _slM.b);
    float _chG = uSlvChRemap.y < 0.5 ? _slM.r : (uSlvChRemap.y < 1.5 ? _slM.g : _slM.b);
    float _chB = uSlvChRemap.z < 0.5 ? _slM.r : (uSlvChRemap.z < 1.5 ? _slM.g : _slM.b);
    float _mPrim = 0.0;
    float _mTrim = 0.0;
    float _mSec  = 0.0;
    if (uSlvFlags.w > 0.5 && uSlvFlags.w < 1.5) {
      // M_S17_Superlevel (Ch2S7 Sunny/Zyg): coat cloth/pants metallic, preserve warm human skin pixels naturally!
      // Distinguish true skin (G/R ~= 0.45..0.85) from pure red cloth (G/R < 0.22) or cool/black cloth (R-B < 0.05).
      float _gr1 = diffuseColor.g / max(diffuseColor.r, 0.001);
      float _skinWarm = smoothstep(0.05, 0.14, diffuseColor.r - diffuseColor.b) * smoothstep(0.06, 0.16, diffuseColor.r) * smoothstep(0.24, 0.42, _gr1);
      float _nonSkin = 1.0 - clamp(_skinWarm, 0.0, 1.0);
      _mTrim = smoothstep(0.25, 0.70, _slM.r) * _nonSkin;
      _mPrim = clamp((1.0 - smoothstep(0.25, 0.70, _slM.r)) * _nonSkin, 0.0, 1.0);
    } else if (uSlvFlags.w > 3.5) {
      // M_S28_SL_Parent with dedicated UV texture (e.g. Hope SL3 Glasswork T_VoidRedemption_Rebel_SL_Body_D)
      _mPrim = smoothstep(0.15, 0.65, _chR);
      _mTrim = smoothstep(0.18, 0.62, _chG);
      _mSec  = smoothstep(0.18, 0.62, _chB) * (1.0 - _mPrim) * (1.0 - _mTrim);
    } else if (uSlvFlags.w > 2.5) {
      // M_MED_SL21Parent Head (Adira S21T1/T2/T3): SLMask.G = glowing eyeballs (R=0,B=0); tint skin cleanly preserving brows/lips!
      _mTrim = smoothstep(0.18, 0.62, _slM.g);
      _mPrim = clamp(1.0 - _mTrim, 0.0, 1.0);
    } else if (uSlvFlags.w > 1.5) {
      // M_MED_SL21Parent (Ch3S3 Evie/Malik): ENTIRE non-skin body (including red pants G/R<0.22!) turns metallic chrome/lapis/gold!
      float _gr2 = diffuseColor.g / max(diffuseColor.r, 0.001);
      float _skinWarm2 = smoothstep(0.05, 0.14, diffuseColor.r - diffuseColor.b) * smoothstep(0.06, 0.16, diffuseColor.r) * smoothstep(0.24, 0.42, _gr2);
      float _nonSkin2 = 1.0 - clamp(_skinWarm2, 0.0, 1.0);
      _mTrim = smoothstep(0.18, 0.62, _chG) * _nonSkin2;
      _mSec  = smoothstep(0.18, 0.62, _chB) * _nonSkin2 * (1.0 - _mTrim);
      _mPrim = clamp(_nonSkin2 * (1.0 - _mTrim) * (1.0 - _mSec), 0.0, 1.0);
    } else {
      _mPrim = smoothstep(0.15, 0.65, _chR);
      _mTrim = smoothstep(0.18, 0.62, _chG);
      _mSec  = smoothstep(0.18, 0.62, _chB) * (1.0 - _mPrim) * (1.0 - _mTrim);
    }
    float _mHair = 0.0;
    float _mTert = 0.0;
    if (uHasSlvMask2 > 0.5 && uSlvFlags.w < 3.5) {
      vec4 _slM2 = texture2D(uSlvMask2Tex, vFxExtraUv);
      _mTert = smoothstep(0.20, 0.65, _slM2.r) * (1.0 - _mTrim);
      _mHair = smoothstep(0.20, 0.65, _slM2.b);
    }
    vec3 _safeBase = min(uSlvBaseCol, vec3(1.0));
    vec3 _safeSec = min(uSlvSecCol, vec3(1.0));
    vec3 _safeTert = min(uSlvTertCol, vec3(1.0));
    vec3 _safeAcc = min(uSlvAccentCol, vec3(1.0));
    vec3 _safeEmis = min(uSlvEmisCol, vec3(1.05));
    if (_mHair > 0.02 && uHasSlvHairCol > 0.5) {
      vec3 _hc = min(mix(uSlvHairCol, uSlvHairCol2, _slFres * 0.55), vec3(1.0));
      diffuseColor.rgb = mix(diffuseColor.rgb, _hc * clamp(0.45 + _slLum * 1.20, 0.28, 1.18), _mHair * 0.94);
      _fnSpecialEmissive += min(_hc * (0.04 + 0.14 * _slFres) * _mHair, vec3(0.24));
    }
    if (_mSec > 0.02) {
      // Respect exact tertiary/secondary-inner color for B-channel cloth/pants (e.g. Lorenzo obsidian pants, Evie chrome pants)
      diffuseColor.rgb = mix(diffuseColor.rgb, _safeTert * clamp(0.62 + _slLum * 0.92, 0.30, 1.15), _mSec * 0.92);
      metalnessFactor = mix(metalnessFactor, 0.38, _mSec);
      roughnessFactor = mix(roughnessFactor, 0.36, _mSec);
    }
    if (_mTert > 0.02) {
      vec3 _tertMix = mix(_safeTert, _safeSec, 0.16 + 0.14 * _slFres);
      diffuseColor.rgb = mix(diffuseColor.rgb, _tertMix * clamp(0.55 + _slLum * 0.95, 0.30, 1.14), _mTert * 0.86);
      metalnessFactor = mix(metalnessFactor, 0.42, _mTert);
      roughnessFactor = mix(roughnessFactor, 0.32, _mTert);
    }
    if (_mPrim > 0.02) {
      float _gradT = clamp(0.16 + _slW1 * 0.38 + _slFres * 0.34, 0.0, 1.0);
      vec3 _suitCol = mix(_safeBase, _safeSec, _gradT);
      if (uHasSlvGrad > 0.5 && uSlvFlags.z > 0.01) {
        float _gu = fract(_slFres * 0.65 + _slW1 * 0.28 + _slN.x * 0.12);
        vec3 _gSample = min(texture2D(uSlvGradTex, vec2(_gu, 0.5)).rgb, vec3(1.0));
        _suitCol = mix(_suitCol, _gSample, uSlvFlags.z);
      }
      if (uSlvFlags.w > 3.5 && uHasSlvGrad > 0.5) {
        // Ch5S1 (M_S28_SL_Parent) authentic authored textures:
        //   T1 Expressionist  -> T_S28_SL1_BG_A (painterly violet/indigo/lavender swirls)
        //   T2 Prismatic Trz  -> T_S28_SL2_StrokesLayer (silver + orange/blue geometric strokes)
        //   T3 Glasswork      -> T_VoidRedemption_Rebel_SL_Body_D + _M (deep stained glass + black lead lines)
        if (uSlvParams.y < 1.5) {
          float _sw = texture2D(uSlvGradTex, vFxExtraUv * 2.4).r;
          vec3 _pCol = mix(vec3(0.08, 0.04, 0.24), vec3(0.32, 0.14, 0.78), smoothstep(0.10, 0.50, _sw));
          _pCol = mix(_pCol, vec3(0.64, 0.42, 0.96), smoothstep(0.45, 0.78, _sw));
          _pCol = mix(_pCol, vec3(0.84, 0.78, 1.0), smoothstep(0.76, 0.96, _sw));
          float _strokeHi = smoothstep(0.62, 0.92, _sw);
          diffuseColor.rgb = mix(diffuseColor.rgb, _pCol * clamp(0.64 + _slLum * 0.72, 0.42, 1.22), _mPrim * 0.96);
          metalnessFactor = mix(metalnessFactor, 0.48, _mPrim);
          roughnessFactor = mix(roughnessFactor, 0.28, _mPrim);
          _fnSpecialEmissive += min((_pCol * (0.08 + 0.18 * _slFres) + vec3(0.55, 0.32, 0.95) * _strokeHi * 0.18) * _mPrim, vec3(0.42));
        } else if (uSlvParams.y < 2.5) {
          vec3 _st = texture2D(uSlvGradTex, vFxExtraUv * 1.8).rgb;
          float _gBand = smoothstep(0.18, 0.58, _st.g);
          float _rBg = smoothstep(0.20, 0.62, _st.r) * (1.0 - _gBand);
          float _edgeDark = clamp(1.0 - max(_rBg, _gBand), 0.0, 1.0);
          float _hueT = clamp(0.5 + 0.5 * sin(vFxExtraWorldPos.y * 5.2 + vFxExtraWorldPos.x * 4.1 + _slFres * 2.4), 0.0, 1.0);
          vec3 _bandCol = mix(vec3(0.98, 0.42, 0.18), vec3(0.12, 0.56, 0.98), _hueT);
          vec3 _t2Col = vec3(0.06, 0.08, 0.16) * _edgeDark
                      + vec3(0.80, 0.84, 0.92) * _rBg
                      + _bandCol * _gBand;
          diffuseColor.rgb = mix(diffuseColor.rgb, _t2Col * clamp(0.68 + _slLum * 0.68, 0.46, 1.22), _mPrim * 0.96);
          metalnessFactor = mix(metalnessFactor, mix(0.62, 0.38, _gBand), _mPrim);
          roughnessFactor = mix(roughnessFactor, mix(0.20, 0.28, _edgeDark), _mPrim);
          _fnSpecialEmissive += min((_bandCol * _gBand * (0.20 + 0.25 * _slFres) + vec3(0.68, 0.82, 0.98) * _rBg * _slFres * 0.18) * _mPrim, vec3(0.48));
        } else {
          vec2 _gUv = vFxExtraUv * 1.45;
          vec3 _rawGlass = texture2D(uSlvGradTex, _gUv).rgb;
          // Deepen pastel stained-glass source to rich crimson / amber / gold matching Glasswork icon!
          vec3 _glassCol = pow(max(_rawGlass, vec3(0.001)), vec3(1.55)) * vec3(1.22, 0.84, 0.66);
          _glassCol = clamp(_glassCol, vec3(0.0), vec3(1.0));
          float _grout = 0.0;
          if (uHasSlvMask2 > 0.5) {
            float _gm = texture2D(uSlvMask2Tex, _gUv).r;
            _grout = 1.0 - smoothstep(0.30, 0.44, _gm);
          }
          vec3 _t3Col = mix(_glassCol, vec3(0.02, 0.02, 0.03), _grout * 0.92);
          diffuseColor.rgb = mix(diffuseColor.rgb, _t3Col * clamp(0.72 + _slLum * 0.62, 0.50, 1.24), _mPrim * 0.97);
          metalnessFactor = mix(metalnessFactor, mix(0.54, 0.82, _grout), _mPrim);
          roughnessFactor = mix(roughnessFactor, mix(0.16, 0.34, _grout), _mPrim);
          _fnSpecialEmissive += min(_glassCol * (1.0 - _grout) * (0.14 + 0.28 * _slFres) * _mPrim, vec3(0.52));
        }
      } else if (uSlvFlags.w > 2.5) {
        // S21 Head (Adira): preserve crisp facial shading (_slLum), tint full face cool platinum (T1), blue (T2), or gold (T3)
        float _isT1 = uSlvParams.y < 1.5 ? 1.0 : 0.0;
        vec3 _headTint = mix(_safeBase, _safeSec, 0.35 + _slFres * 0.28);
        vec3 _tinted = _headTint * clamp(0.32 + _slLum * 1.18, 0.18, 1.24);
        diffuseColor.rgb = mix(diffuseColor.rgb, _tinted, _mPrim * mix(0.94, 0.72, _isT1));
        metalnessFactor = mix(metalnessFactor, mix(0.46, 0.20, _isT1), _mPrim);
        roughnessFactor = mix(roughnessFactor, mix(0.28, 0.42, _isT1), _mPrim);
        _fnSpecialEmissive += min(_headTint * (0.04 + 0.14 * _slFres) * _mPrim * mix(0.95, 0.45, _isT1), vec3(0.34));
      } else {
        float _vein = smoothstep(0.66, 0.96, _slW1 * 0.62 + _slW2 * 0.38);
        _suitCol = mix(_suitCol, _safeEmis, _vein * 0.16);
        diffuseColor.rgb = mix(diffuseColor.rgb, _suitCol * clamp(0.56 + _slLum * 0.92, 0.34, 1.12), _mPrim * 0.92);
        metalnessFactor = mix(metalnessFactor, 0.44, _mPrim);
        roughnessFactor = mix(roughnessFactor, 0.30, _mPrim);
        _fnSpecialEmissive += min((_suitCol * (0.06 + 0.15 * _slFres) + _safeEmis * (_vein * 0.18 + _slFres * 0.14)) * _mPrim * clamp(uSlvParams.x, 0.38, 1.0), vec3(0.42));
      }
    }
    if (_mTrim > 0.02) {
      vec3 _trCol = mix(_safeAcc, _safeEmis, 0.50);
      if (uSlvFlags.w > 2.5 && uSlvFlags.w < 3.5) {
        // S21 Head glowing eyeballs: crisp luminous eyes matching Platinum Rift / LapisSlurp / Auric Blaze icons
        vec3 _eyeGlow = mix(vec3(0.88, 0.90, 1.0), _trCol, 0.65);
        diffuseColor.rgb = mix(diffuseColor.rgb, _eyeGlow, _mTrim * 0.92);
        _fnSpecialEmissive += _eyeGlow * (0.55 + 0.35 * _slFres) * _mTrim;
      } else {
        diffuseColor.rgb = mix(diffuseColor.rgb, _trCol * 0.78, _mTrim * 0.90);
        metalnessFactor = mix(metalnessFactor, 0.42, _mTrim);
        roughnessFactor = mix(roughnessFactor, 0.26, _mTrim);
        _fnSpecialEmissive += min(_trCol * (0.28 + 0.32 * _slFres) * _mTrim * clamp(uSlvParams.x, 0.38, 1.0), vec3(0.64));
      }
    }
  } else if (uHasSlvMask2 > 0.5 && uHasSlvMask > 0.5) {
    // Modern 2-mask Super Level system (_SL_FX: R=primary suit, G=glowing seams/trim, B=dark secondary cloth;
    // _SL_FX2: R=tertiary armor/trim, G=metallic hardware, B=hair)
    vec4 _slM = texture2D(uSlvMaskTex, vFxExtraUv);
    vec4 _slM2 = texture2D(uSlvMask2Tex, vFxExtraUv);
    float _mPrim = smoothstep(0.15, 0.65, _slM.r);
    float _mTrim = smoothstep(0.15, 0.60, _slM.g);
    float _mSec  = smoothstep(0.20, 0.65, _slM.b) * (1.0 - _mPrim) * (1.0 - _mTrim);
    float _mTert = smoothstep(0.20, 0.65, _slM2.r) * (1.0 - _mTrim);
    float _mHair = smoothstep(0.20, 0.65, _slM2.b);

    // 1. Hair recolor (_SL_FX2.B) preserving natural strand lighting
    if (_mHair > 0.02) {
      vec3 _hairCol = _slTier < 1.5
        ? vec3(0.42, 0.90, 0.86)
        : (_slTier < 2.5 ? vec3(0.76, 0.06, 0.07) : vec3(0.19, 0.18, 0.21));
      vec3 _hairShaded = _hairCol * clamp(0.45 + _slLum * 1.55, 0.30, 1.45);
      diffuseColor.rgb = mix(diffuseColor.rgb, _hairShaded, _mHair * 0.95);
      _fnSpecialEmissive += _hairCol * (_slFres * 0.22) * _mHair;
    }

    // 2. Secondary cloth (_SL_FX.B — pants/leggings): sleek dark contrast tone
    if (_mSec > 0.02) {
      vec3 _secCol = _slTier < 1.5
        ? vec3(0.05, 0.14, 0.22)
        : (_slTier < 2.5 ? vec3(0.055, 0.052, 0.062) : vec3(0.075, 0.068, 0.105));
      diffuseColor.rgb = mix(diffuseColor.rgb, _secCol * (0.65 + _slLum * 0.9), _mSec * 0.88);
      roughnessFactor = mix(roughnessFactor, 0.58, _mSec);
      metalnessFactor = mix(metalnessFactor, 0.15, _mSec);
    }

    // 3. Tertiary trim/armor (_SL_FX2.R): dark charcoal-metal accent
    if (_mTert > 0.02) {
      vec3 _tertCol = _slTier < 1.5 ? vec3(0.08, 0.22, 0.30) : vec3(0.07, 0.07, 0.09);
      diffuseColor.rgb = mix(diffuseColor.rgb, _tertCol * _slShade, _mTert * 0.85);
      metalnessFactor = mix(metalnessFactor, 0.55, _mTert);
      roughnessFactor = mix(roughnessFactor, 0.34, _mTert);
    }

    // 4. Primary Super Level fabric/armor (_SL_FX.R)
    if (_mPrim > 0.02) {
      if (_slTier < 1.5) {
        // Tier 1 (Rimeflow / Frost): deep glacial teal-blue + swirling frosted ice-cyan veins
        float _iceVein = smoothstep(0.42, 0.88, _slW1 * 0.65 + _slW2 * 0.45);
        vec3 _iceBase = mix(vec3(0.06, 0.22, 0.34), vec3(0.48, 0.92, 0.98), _iceVein * 0.72 + _slFres * 0.38);
        diffuseColor.rgb = mix(diffuseColor.rgb, _iceBase * _slShade, _mPrim * 0.92);
        metalnessFactor = mix(metalnessFactor, 0.55, _mPrim);
        roughnessFactor = mix(roughnessFactor, 0.26, _mPrim);
        _fnSpecialEmissive += vec3(0.12, 0.78, 0.95) * (0.14 + 0.48 * _slFres + 0.26 * _iceVein) * _mPrim;
      } else if (_slTier < 2.5) {
        // Tier 2 (Voidburn): crisp metallic silver-white base + dark smoky void patches + crimson edge fire
        float _voidPatch = smoothstep(0.56, 0.86, _slW1 * 0.72 + _slW2 * 0.32);
        float _emberCrack = smoothstep(0.48, 0.62, _slW1 * 0.72 + _slW2 * 0.32) * (1.0 - smoothstep(0.62, 0.76, _slW1 * 0.72 + _slW2 * 0.32));
        vec3 _vbSilver = uSlvBaseCol * clamp(0.68 + _slLum * 0.75, 0.48, 1.12);
        vec3 _vbDark = vec3(0.07, 0.055, 0.065);
        vec3 _vbCol = mix(_vbSilver, _vbDark, _voidPatch * 0.82);
        diffuseColor.rgb = mix(diffuseColor.rgb, _vbCol, _mPrim * 0.92);
        metalnessFactor = mix(metalnessFactor, 0.52, _mPrim);
        roughnessFactor = mix(roughnessFactor, 0.32, _mPrim);
        _fnSpecialEmissive += uSlvEmisCol * (_emberCrack * 1.15 + _slFres * 0.42 * _voidPatch) * _mPrim;
      } else {
        // Tier 3 (Entropic / Prismatic): holographic shifting cyan/magenta/violet/chrome foil
        float _ph = fract(_slFres * 1.25 + _slW1 * 0.48 + _slN.x * 0.25 + vFxExtraWorldPos.y * 0.55);
        vec3 _prism = 0.52 + 0.48 * cos(6.28318 * (_ph + vec3(0.55, 0.82, 0.12)));
        // Bias toward Fortnite Entropic palette (cyan, hot magenta, deep violet, silver-white)
        float _chromeBand = smoothstep(0.68, 0.92, _slW2);
        vec3 _entCol = mix(_prism * vec3(0.92, 0.72, 1.10), vec3(0.86, 0.88, 0.96), _chromeBand * 0.52);
        vec3 _entDark = vec3(0.10, 0.07, 0.16);
        float _darkRib = smoothstep(0.62, 0.88, _slW1) * 0.45;
        vec3 _entFinal = mix(_entCol, _entDark, _darkRib);
        diffuseColor.rgb = mix(diffuseColor.rgb, _entFinal * clamp(0.62 + _slLum * 0.75, 0.45, 1.15), _mPrim * 0.94);
        metalnessFactor = mix(metalnessFactor, 0.82, _mPrim);
        roughnessFactor = mix(roughnessFactor, 0.16, _mPrim);
        _fnSpecialEmissive += _prism * (0.18 + 0.52 * _slFres + 0.16 * _chromeBand) * _mPrim;
      }
    }

    // 5. Glowing seams/piping/trim (_SL_FX.G): crisp neon outline in tier accent color
    if (_mTrim > 0.02) {
      vec3 _trimGlow = _slTier < 1.5
        ? vec3(0.15, 0.92, 1.0)
        : (_slTier < 2.5 ? vec3(1.0, 0.05, 0.04) : vec3(0.76, 0.22, 1.0));
      diffuseColor.rgb = mix(diffuseColor.rgb, _trimGlow * 0.55, _mTrim * 0.9);
      metalnessFactor = mix(metalnessFactor, 0.35, _mTrim);
      roughnessFactor = mix(roughnessFactor, 0.22, _mTrim);
      _fnSpecialEmissive += min(_trimGlow * (0.85 + 0.65 * _slFres) * _mTrim, vec3(1.75));
    }
  } else {
    // Classic 1-mask Super Level system (e.g. Spider-Gwen Celestial/Spectral/Aurelian: SL_FX R=suit, G=webbing/accent)
    float _slPrimary = 0.72;
    float _slAccent = 0.0;
    if (uHasSlvMask > 0.5) {
      vec4 _slM = texture2D(uSlvMaskTex, vFxExtraUv);
      _slPrimary = smoothstep(0.15, 0.65, _slM.r);
      _slAccent = smoothstep(0.15, 0.60, _slM.g);
    }
    if (_slPrimary > 0.03 || _slAccent > 0.03) {
      vec3 _slCol = uSlvBaseCol;
      if (uHasSlvGrad > 0.5) {
        float _slGu = fract(_slFres * 0.85 + _slW1 * 0.25 + (_slN.x * 0.15));
        vec3 _slG = texture2D(uSlvGradTex, vec2(_slGu, 0.5)).rgb;
        _slCol = mix(_slCol, _slG, 0.50);
      }
      vec3 _slStyled = _slCol * clamp(0.45 + _slLum * 1.15, 0.28, 1.28);
      diffuseColor.rgb = mix(diffuseColor.rgb, _slStyled, clamp(_slPrimary * 0.88, 0.0, 0.90));
      metalnessFactor = mix(metalnessFactor, 0.68, _slPrimary * 0.85);
      roughnessFactor = mix(roughnessFactor, 0.24, _slPrimary * 0.85);
      vec3 _slGlow = uSlvEmisCol * (_slPrimary * (0.20 + 0.58 * _slFres + 0.18 * _slW1));
      _slGlow += uSlvAccentCol * (_slAccent * (0.55 + 0.55 * _slFres));
      _fnSpecialEmissive += min(_slGlow * uSlvParams.x, vec3(1.65));
    }
  }`
      : ""
  }
}`
    : ""
}
${
  hasInfernoGlow
    ? `{
  vec3 _igN = normalize(normal);
  vec3 _igV = normalize(vViewPosition);
  float _igNdotV = clamp(abs(dot(_igN, _igV)), 0.0, 1.0);
  float _igFres = pow(1.0 - _igNdotV, 1.65);
  float _igW = uIgParams.x > 0.5 ? 1.0 : 0.0;
  ${
    obj.geometry.attributes.uv
      ? `if (uIgParams.x < 0.5) {
    float _igLum = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
    float _igDark = 1.0 - smoothstep(0.08, 0.32, _igLum);
    if (uHasIgMask > 0.5) {
      vec4 _igM = texture2D(uIgMaskTex, vFxExtraUv);
      _igW = max(_igDark, clamp(max(_igM.r, _igM.b), 0.0, 1.0) * (1.0 - smoothstep(0.35, 0.65, _igLum)));
    } else {
      _igW = _igDark;
    }
  }`
      : ""
  }
  if (_igW > 0.03) {
    float _igNoise = 0.5 + 0.5 * sin(vFxExtraWorldPos.y * 9.0 - uHoloTime * 2.4 + sin(vFxExtraWorldPos.x * 7.0 + uHoloTime * 1.3));
    ${
      obj.geometry.attributes.uv
        ? `if (uHasIgNoise > 0.5) {
      vec2 _igNuv = fract(vFxExtraUv * 2.2 + vec2(0.0, -uHoloTime * 0.18));
      _igNoise = mix(_igNoise, texture2D(uIgNoiseTex, _igNuv).r, 0.65);
    }`
        : ""
    }
    float _igHeat = clamp(0.25 + _igNdotV * 0.48 + _igNoise * 0.32, 0.0, 1.0);
    vec3 _igCol = mix(uIgEdgeCol, uIgCoreCol, _igHeat);
    if (uHasIgGrad > 0.5) {
      vec3 _igG = texture2D(uIgGradTex, vec2(clamp(_igHeat, 0.04, 0.96), 0.5)).rgb;
      _igCol = mix(_igCol, max(_igG, uIgEdgeCol * 0.6), 0.55);
    }
    diffuseColor.rgb = mix(diffuseColor.rgb, _igCol * 0.45, _igW);
    metalnessFactor = mix(metalnessFactor, 0.12, _igW);
    roughnessFactor = mix(roughnessFactor, 0.38, _igW);
    _fnSpecialEmissive += min(_igCol * (0.78 + 0.55 * _igFres + 0.25 * _igNoise) * uIgParams.y * _igW, vec3(2.2));
  }
}`
    : ""
}
${
  hasDfVisor
    ? `{
  vec2 _dvRawUv = ${hasDvUv1 || obj.geometry.attributes.uv ? "vDvUv" : "vFxExtraUv"};
  bool _dvInBounds = (_dvRawUv.x >= 0.0 && _dvRawUv.x <= 1.0 && _dvRawUv.y >= 0.0 && _dvRawUv.y <= 1.0);
  if (_dvInBounds) {
    if (uDvMaskCh.x < -0.5) {
      // SynthContact / Visitor Reality Unknown: direct 1:1 UV0 into the top-left 2x2 DF quadrant (matches authored helmet rails + visor glass)
      vec2 _dvCellUv = clamp(_dvRawUv, vec2(0.002), vec2(0.998)) * 0.5;
      float _dvDf = texture2D(uDvDfTex, _dvCellUv).r;
      // Preserve crisp double-rail neon lines in SynthContact flipbooks instead of filling them into thick blobs
      float _dvRail = smoothstep(0.14, 0.52, _dvDf) * (0.45 + 0.95 * _dvDf);
      float _dvScan = uDvScanlines > 0.5 ? (0.90 + 0.10 * sin(_dvRawUv.y * 420.0 + uHoloTime * 3.0)) : 1.0;
      if (_dvRail > 0.02) {
        _fnSpecialEmissive += vec3(1.0, 0.035, 0.018) * _dvRail * _dvScan * 1.55;
      }
    } else {
      vec2 _dvCellUv = clamp(_dvRawUv * 0.5 + vec2(0.5, 0.5) + uDvParams.xy, vec2(0.002), vec2(0.998));
      float _dvDf = texture2D(uDvDfTex, _dvCellUv).r;
      float _dvShape = smoothstep(0.18, 0.46, _dvDf);
      float _dvMask = uHasDvMask > 0.5 ? smoothstep(0.12, 0.48, clamp(dot(texture2D(uDvMaskTex, vFxExtraUv), uDvMaskCh), 0.0, 1.0)) : 1.0;
      float _dvVis = _dvShape * _dvMask;
      float _dvScan = uDvScanlines > 0.5 ? (0.78 + 0.22 * sin(_dvRawUv.y * 420.0 + uHoloTime * 3.0)) : 1.0;
      if (_dvVis > 0.02) {
        _fnSpecialEmissive += uDvColor * _dvVis * _dvScan * uDvParams.w;
      }
    }
  }
}`
    : ""
}
${
  hasPixieParts
    ? `{
  metalnessFactor = _ppSavedMetal;
  roughnessFactor = clamp(_ppSavedRough * mix(0.76, 1.16, roughnessFactor), 0.14, 0.86);
  if (_ppSavedEnergyMask > 0.02) {
    vec3 _ppEC = mix(uPpEnergy1, uPpEnergy2, clamp(_ppSavedEnergyCore * 1.15, 0.0, 1.0));
    _fnSpecialEmissive += min(_ppEC * _ppSavedEnergyMask * uPpMat5MR.z, vec3(3.0));
    metalnessFactor = mix(metalnessFactor, 0.10, _ppSavedEnergyMask);
    roughnessFactor = mix(roughnessFactor, 0.20, _ppSavedEnergyMask);
  }
}`
    : ""
}
${
  hasSpriteCreature
    ? `{
  if (uScHasBodyTex < 0.5) {
    vec3 _scN = normalize(normal);
    vec3 _scV = normalize(vViewPosition);
    float _scNdotV = clamp(abs(dot(_scN, _scV)), 0.0, 1.0);
    float _scFres = pow(1.0 - _scNdotV, 2.25);
    float _scCore = pow(_scNdotV, 1.4);
    float _scKeep = 1.0 - _scFaceMask;
    _fnSpecialEmissive += (uScGlow * (0.28 + 0.34 * _scCore) + uScRim * _scFres * 0.55) * _scKeep;
    roughnessFactor = mix(0.14, 0.22, _scFaceMask);
    metalnessFactor = 0.0;
  }
}`
    : ""
}${
  hasFpSurfaceFx
    ? `{
  vec3 _fpN = normalize(normal);
  vec3 _fpV = normalize(vViewPosition);
  float _fpNdotV = clamp(abs(dot(_fpN, _fpV)), 0.0, 1.0);
  vec4 _fpMask = ${obj.geometry.attributes.uv ? "(uHasFpFxMask > 0.5) ? texture2D(uFpFxMaskTex, vFpFxUv) : vec4(0.0)" : "vec4(0.0)"};
  if (uHasFpFuzz > 0.5) {
    float _fW = smoothstep(0.15, 0.55, clamp(dot(_fpMask, uFpFuzzCh), 0.0, 1.0));
    if (_fW > 0.01) {
      float _fSheen = pow(1.0 - _fpNdotV, uFpFuzzParams.x) * uFpFuzzParams.y * _fW;
      diffuseColor.rgb = mix(diffuseColor.rgb, max(diffuseColor.rgb, uFpFuzzTint * 0.52), _fSheen * 0.30);
      roughnessFactor = mix(roughnessFactor, max(roughnessFactor, 0.80), _fW * 0.35);
    }
  }
  if (uHasFpSilk > 0.5) {
    float _sW = smoothstep(0.15, 0.55, clamp(dot(_fpMask, uFpSilkCh), 0.0, 1.0));
    if (_sW > 0.01) {
      float _sFres = pow(1.0 - _fpNdotV, uFpSilkPow) * _sW;
      diffuseColor.rgb += uFpSilkTint * _sFres * 0.28;
      roughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.36), _sW * 0.40);
    }
  }
  if (uHasFpClearCoat > 0.5) {
    float _ccW = smoothstep(0.15, 0.55, clamp(dot(_fpMask, uFpClearCoatCh), 0.0, 1.0));
    if (_ccW > 0.01) {
      roughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.22), _ccW * 0.55);
    }
  }
  ${
    obj.geometry.attributes.uv
      ? `if (uHasFpSequin > 0.5) {
    float _qW = smoothstep(0.15, 0.55, clamp(dot(_fpMask, uFpSequinCh), 0.0, 1.0));
    if (_qW > 0.01) {
      vec2 _qGrid = vFpFxUv * max(uFpSequinTile * 4.5, 220.0);
      vec2 _qCell = floor(_qGrid);
      vec2 _qFrac = fract(_qGrid) - 0.5;
      float _qDisc = 1.0 - smoothstep(0.28, 0.44, length(_qFrac));
      float _qRand = fract(sin(dot(_qCell, vec2(127.1, 311.7))) * 43758.5453);
      float _qGlint = step(0.88, fract(_qRand + _fpNdotV * 0.65 + uHoloTime * 0.12)) * _qDisc;
      vec3 _qCol = mix(uFpSequinCol1, uFpSequinCol2, pow(1.0 - _fpNdotV, 1.4));
      diffuseColor.rgb = mix(diffuseColor.rgb, mix(diffuseColor.rgb, _qCol, 0.36), _qW * _qDisc);
      metalnessFactor = mix(metalnessFactor, max(metalnessFactor, 0.55), _qW * _qDisc * 0.45);
      roughnessFactor = mix(roughnessFactor, min(roughnessFactor, 0.26), _qW * _qDisc * 0.45);
      _fnSpecialEmissive += uFpSequinSparkle * _qGlint * _qW * 0.55;
    }
  }
  if (uHasFpPulse > 0.5) {
    vec2 _pSz = max(uFpPulseCrop.zw - uFpPulseCrop.xy, vec2(0.001));
    vec2 _pUv = (vFpFxUv - uFpPulseCrop.xy) / _pSz;
    if (_pUv.x > 0.002 && _pUv.x < 0.998 && _pUv.y > 0.002 && _pUv.y < 0.998) {
      vec3 _pS = texture2D(uFpPulseTex, _pUv).rgb;
      float _pLine = smoothstep(0.15, 0.60, _pS.r);
      float _pGrad = smoothstep(0.12, 0.65, _pS.g);
      float _pB = smoothstep(0.15, 0.65, _pS.b);
      vec3 _pEm = uFpPulseLineCol * _pLine * 1.55 + uFpPulseGradCol * max(_pGrad, _pB * 0.7) * 0.88;
      _fnSpecialEmissive += _pEm;
    }
  }`
      : ""
  }
}`
    : ""
}`
                  )
                  .replace(
                    "#include <emissivemap_fragment>",
                    `#include <emissivemap_fragment>
${
  hasFpSurfaceFx
    ? `{
  vec3 _fpEN = normalize(normal);
  vec3 _fpEV = normalize(vViewPosition);
  float _fpENdotV = clamp(abs(dot(_fpEN, _fpEV)), 0.0, 1.0);
  ${
    obj.geometry.attributes.uv
      ? `if (uHasFpEmFx > 0.5) {
    vec4 _fpEM = texture2D(uFpFxMaskTex, vFpFxUv);
    totalEmissiveRadiance *= smoothstep(0.10, 0.45, clamp(dot(_fpEM, uFpEmFxCh), 0.0, 1.0));
  }`
      : ""
  }
  if (uHasFpEmFresnel > 0.5) {
    float _ef = uFpEmFresnelParams.y > 0.5 ? pow(_fpENdotV, uFpEmFresnelParams.x) : pow(1.0 - _fpENdotV, uFpEmFresnelParams.x);
    totalEmissiveRadiance *= mix(0.28, 1.35, clamp(_ef, 0.0, 1.0));
  }
}`
    : ""
}
totalEmissiveRadiance += _fnSpecialEmissive;`
                  )
                  .replace(
                    "#include <opaque_fragment>",
                    `${
                      cel
                        ? `
{
  vec3 celN = normalize(normal);
  vec3 celV = normalize(vViewPosition);
  vec3 celL = normalize(uCelLightDirView);
  float ndl = dot(celN, celL);
  float celBias = uCelParams.x - 0.08;
  float celW = uCelParams.y;
  float celStep = smoothstep(celBias - celW * 0.5, celBias + celW * 0.5, ndl);
  vec3 litCol = diffuseColor.rgb * 1.02;
  #ifdef USE_MAP
    ${
      hasFirstClassTint
        ? `if (uHasFcMask > 0.5) {
      vec4 _fcm = texture2D(uFcMaskTex, vMapUv);
      vec3 _fcTint = diffuseColor.rgb;
      bool _fcHit = false;
      if (uFcIsCap > 0.5) {
        if (_fcm.r > 0.5) { _fcTint = uFcCapR; _fcHit = true; }
        else if (_fcm.g > 0.5) { _fcTint = uFcCapG; _fcHit = true; }
        else if (_fcm.b > 0.5) { _fcTint = uFcCapB; _fcHit = true; }
      } else {
        if (_fcm.a > 0.85) {
          if (max(_fcm.r, max(_fcm.g, _fcm.b)) < 0.25) { _fcTint = uFcSkin; _fcHit = true; }
        } else if (_fcm.a > 0.55) {
          if (_fcm.r > 0.5) { _fcTint = uFcShoesR; _fcHit = true; }
          else if (_fcm.g > 0.5) { _fcTint = uFcShoesG; _fcHit = true; }
          else if (_fcm.b > 0.5) { _fcTint = uFcShoesB; _fcHit = true; }
        } else if (_fcm.a > 0.29) {
          if (_fcm.r > 0.5) { _fcTint = uFcLowerR; _fcHit = true; }
          else if (_fcm.g > 0.5) { _fcTint = uFcLowerG; _fcHit = true; }
          else if (_fcm.b > 0.5) { _fcTint = uFcLowerB; _fcHit = true; }
        } else if (_fcm.a > 0.08) {
          if (_fcm.r > 0.5) { _fcTint = uFcUpperR; _fcHit = true; }
          else if (_fcm.g > 0.5) { _fcTint = uFcUpperG; _fcHit = true; }
          else if (_fcm.b > 0.5) { _fcTint = uFcUpperB; _fcHit = true; }
        }
      }
      if (_fcHit) {
        diffuseColor.rgb = _fcTint;
        litCol = _fcTint * 1.02;
      }
    }`
        : ""
    }
    vec3 shdRaw = uHasColorShaded > 0.5 ? texture2D(uColorShadedMap, vMapUv).rgb : (diffuseColor.rgb * vec3(0.73, 0.70, 0.77));
    ${
      hasPencilTint
        ? `if (uHasPenMask > 0.5) {
      vec3 _pm = texture2D(uPenMaskTex, vMapUv).rgb;
      float _pwR = _pm.r * uPenHasR;
      float _pwG = _pm.g * uPenHasG;
      float _pwB = _pm.b * uPenHasB;
      float _pwSum = _pwR + _pwG + _pwB;
      if (_pwSum > 0.08) {
        vec3 _pCol = (_pwR * uPenR + _pwG * uPenG + _pwB * uPenB) / _pwSum;
        vec3 _pMul = mix(vec3(1.0), _pCol, clamp(_pwSum, 0.0, 1.0));
        diffuseColor.rgb *= _pMul;
        litCol = diffuseColor.rgb * 1.02;
        shdRaw = diffuseColor.rgb * vec3(0.73, 0.70, 0.77);
      }
    }
    ${
      hasPencilSkinVc
        ? `if (uPenHasSkin > 0.5 && vPenVc.g > 0.5 && vPenVc.r < 0.25 && vPenVc.b < 0.25) {
      diffuseColor.rgb = uPenSkin;
      litCol = diffuseColor.rgb * 1.02;
      shdRaw = diffuseColor.rgb * vec3(0.73, 0.70, 0.77);
    }`
        : ""
    }`
        : ""
    }
  #else
    vec3 shdRaw = diffuseColor.rgb * vec3(0.73, 0.70, 0.77);
  #endif
  if (uCelLutDarken > 0.5) {
    litCol = mix(shdRaw * 1.38, pow(max(litCol, vec3(0.001)), vec3(1.85)), 0.55);
  }
  // Dark comic-book cel suits (e.g. Batman Beyond GuideQuiz, Joker Beyond FinchVisit):
  // when shaded color is near-black while lit color is bright, shadow owns the suit body
  // and lit color only paints sharp comic highlight edges along the lit rim.
  {
    float _litL = dot(litCol, vec3(0.299, 0.587, 0.114));
    float _shdL = dot(shdRaw, vec3(0.299, 0.587, 0.114));
    float _darkSuit = uHasColorShaded > 0.5
      ? smoothstep(0.06, 0.02, _shdL) * smoothstep(0.06, 0.14, _litL)
      : 0.0;
    if (_darkSuit > 0.01) {
      float _dcEdge = smoothstep(0.46, 0.62, max(ndl, 0.0) * 0.55 + (1.0 - abs(dot(celN, celV))) * 0.65);
      celStep = mix(celStep, _dcEdge, _darkSuit);
    }
  }
  vec3 shdCol = mix(shdRaw, diffuseColor.rgb, fnFaceOverlayMask);
  vec3 celOut = mix(shdCol, litCol, celStep);
  vec3 celH = normalize(celL + celV);
  float ndh = max(dot(celN, celH), 0.0);
  float specPow = mix(32.0, 72.0, clamp(uCelParams.w, 0.0, 1.0));
  float specBand = smoothstep(0.55, 0.75, pow(ndh, specPow));
  #ifdef USE_MAP
    float sttSpecMask = uHasSttMap > 0.5 ? texture2D(uSttMap, vMapUv).r : 1.0;
  #else
    float sttSpecMask = 1.0;
  #endif
  celOut += uCelSpecColor * specBand * sttSpecMask * uCelParams.z * 0.28 * celStep * (1.0 - fnFaceOverlayMask);
  ${
    hasCelDflUv
      ? `if (uHasDflMap > 0.5) {
    float dfl = texture2D(uDflMap, vCelUv).r;
    float inkMask = smoothstep(0.46, 0.62, dfl);
    celOut = mix(celOut, uCelInkColor, inkMask * 0.94 * (1.0 - fnFaceOverlayMask));
  }`
      : `#ifdef USE_MAP
    if (uHasDflMap > 0.5) {
      float dfl = texture2D(uDflMap, vMapUv).r;
      float inkMask = smoothstep(0.46, 0.62, dfl);
      celOut = mix(celOut, uCelInkColor, inkMask * 0.90 * (1.0 - fnFaceOverlayMask));
    }
  #endif`
  }
  #ifdef USE_MAP
    ${
      hasCelStars
        ? `if (uHasCelStars > 0.5) {
      vec4 _csFx = texture2D(uCelStarsMask, vMapUv) * uCelStarsCh;
      float _csMask = uCelStarsInvert > 0.5
        ? 1.0 - smoothstep(0.3, 0.7, max(max(_csFx.r, _csFx.g), _csFx.b))
        : clamp(_csFx.r + _csFx.g + _csFx.b + _csFx.a, 0.0, 1.0);
      if (_csMask > 0.04) {
        vec2 _csNdc = vCelClipPos.xy / max(abs(vCelClipPos.w), 0.001);
        vec2 _csUv = vec2(_csNdc.x * 0.85, _csNdc.y * 1.05) * 0.5 + 0.5 + celN.xy * 0.06;
        vec3 _starField = vec3(0.0);
        if (uHasCelStarsTex > 0.5) {
          vec3 _s1 = texture2D(uCelStarsTex, _csUv * 1.85).rgb;
          vec3 _s2 = texture2D(uCelStarsTex, _csUv * 3.45 + vec2(0.37, 0.61)).rgb;
          _starField = (_s1 * 1.15 + _s2 * 0.72);
        } else {
          vec2 _cell = fract(_csUv * 42.0) - 0.5;
          float _h = fract(sin(dot(floor(_csUv * 42.0), vec2(127.1, 311.7))) * 43758.5453);
          float _pt = step(0.92, _h) * (1.0 - smoothstep(0.06, 0.19, length(_cell)));
          _starField = vec3(_pt);
        }
        float _csFres = pow(1.0 - clamp(abs(dot(celN, celV)), 0.0, 1.0), 2.15);
        float _csRimBand = smoothstep(0.48, 0.66, _csFres);
        vec3 _cosmicCel = vec3(0.005, 0.006, 0.011) + _starField * 1.25 + vec3(0.95, 0.97, 1.0) * _csRimBand * 0.92;
        celOut = mix(celOut, _cosmicCel, _csMask);
      }
    }`
        : ""
    }
    if (uHasCelEmis > 0.5) {
      vec3 _celEm = texture2D(uCelEmisMap, vMapUv).rgb;
      celOut += _celEm * 1.15;
    }
    ${
      hasCelStickers
        ? `{
      vec3 _st0Col = mix(uCelSt0Shd, uCelSt0Lit, celStep);
      if (uHasCelSt0 > 0.5) {
        vec2 _st0Uv = (vMapUv - vec2(0.5 + uCelSt0Rect.x, 0.5 + uCelSt0Rect.y)) / uCelSt0Rect.zw + vec2(0.5);
        if (_st0Uv.x > 0.005 && _st0Uv.x < 0.995 && _st0Uv.y > 0.005 && _st0Uv.y < 0.995) {
          vec3 _s0 = texture2D(uCelSt0Tex, _st0Uv).rgb;
          float _st0Fill = smoothstep(0.35, 0.65, _s0.r) * (1.0 - smoothstep(0.35, 0.65, _s0.b));
          celOut = mix(celOut, _st0Col, _st0Fill);
        }
      }
      if (uHasCelSt1 > 0.5) {
        vec2 _st1Uv = (vMapUv - vec2(0.5 + uCelSt1Rect.x, 0.5 + uCelSt1Rect.y)) / uCelSt1Rect.zw + vec2(0.5);
        if (_st1Uv.x > 0.005 && _st1Uv.x < 0.995 && _st1Uv.y > 0.005 && _st1Uv.y < 0.995) {
          vec3 _s1 = texture2D(uCelSt1Tex, _st1Uv).rgb;
          float _st1Out = smoothstep(0.30, 0.60, _s1.b);
          float _st1In = smoothstep(0.35, 0.65, _s1.g);
          vec3 _st1Col = mix(uCelSt1Shd, uCelSt1Lit, celStep);
          celOut = mix(celOut, _st0Col, _st1Out);
          celOut = mix(celOut, _st1Col, _st1In);
        }
      }
    }`
        : ""
    }
  #endif
  #ifndef USE_MAP
    ${
      hasCelStars
        ? `if (uHasCelStars > 0.5) {
      vec4 _csFx = texture2D(uCelStarsMask, vCelUv) * uCelStarsCh;
      float _csMask = uCelStarsInvert > 0.5
        ? 1.0 - smoothstep(0.3, 0.7, max(max(_csFx.r, _csFx.g), _csFx.b))
        : clamp(_csFx.r + _csFx.g + _csFx.b + _csFx.a, 0.0, 1.0);
      if (_csMask > 0.04) {
        vec2 _csNdc = vCelClipPos.xy / max(abs(vCelClipPos.w), 0.001);
        vec2 _csUv = vec2(_csNdc.x * 0.85, _csNdc.y * 1.05) * 0.5 + 0.5 + celN.xy * 0.06;
        vec3 _starField = vec3(0.0);
        if (uHasCelStarsTex > 0.5) {
          vec3 _s1 = texture2D(uCelStarsTex, _csUv * 1.85).rgb;
          vec3 _s2 = texture2D(uCelStarsTex, _csUv * 3.45 + vec2(0.37, 0.61)).rgb;
          _starField = (_s1 * 1.15 + _s2 * 0.72);
        } else {
          vec2 _cell = fract(_csUv * 42.0) - 0.5;
          float _h = fract(sin(dot(floor(_csUv * 42.0), vec2(127.1, 311.7))) * 43758.5453);
          float _pt = step(0.92, _h) * (1.0 - smoothstep(0.06, 0.19, length(_cell)));
          _starField = vec3(_pt);
        }
        float _csFres = pow(1.0 - clamp(abs(dot(celN, celV)), 0.0, 1.0), 2.15);
        float _csRimBand = smoothstep(0.48, 0.66, _csFres);
        vec3 _cosmicCel = vec3(0.005, 0.006, 0.011) + _starField * 1.25 + vec3(0.95, 0.97, 1.0) * _csRimBand * 0.92;
        celOut = mix(celOut, _cosmicCel, _csMask);
      }
    }`
        : ""
    }
  #endif
${
  isTwinkleLoopHead
    ? `{
  #ifdef USE_MAP
    // TwinkleLoop (Jake the Dog): black circles in T_TwinkleLoop_Head_CL inside the bottom-right red DFL mask
    // are Jake's wide-open white eyeballs, occluded in-game by hidden/selected 3D FaceAcc eyelid pieces.
    if (vMapUv.x > 0.65 && vMapUv.y > 0.58) {
      float _tlLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
      float _tlDfl = uHasDflMap > 0.5 ? texture2D(uDflMap, vMapUv).r : 0.0;
      float _tlWhite = smoothstep(0.08, 0.015, _tlLuma) * (1.0 - smoothstep(0.32, 0.50, _tlDfl));
      celOut = mix(celOut, vec3(0.97, 0.97, 0.98), _tlWhite);
    }
  #endif
}`
    : ""
}
${
  isSouthParkHead
    ? `{
  // South Park (Kenny/Butters/Stan/Kyle): crisp touching white oval eyes + dot pupils + subtle smile
  // directly on front face plane (matching official icons when FB_EyeFlipbook cell 0 is empty).
  float _spZMin = ${/pacificsweater/i.test(mat.name || "") ? "0.125" : /lemurclam/i.test(mat.name || "") ? "0.105" : "0.140"};
  float _spEyeY = ${/lemurclam/i.test(mat.name || "") ? "1.628" : /liquidcouch/i.test(mat.name || "") ? "1.616" : "1.622"};
  if (vSpBindPos.z > _spZMin) {
    vec2 _spL = (vSpBindPos.xy - vec2(-0.025, _spEyeY)) / vec2(0.028, 0.036);
    vec2 _spR = (vSpBindPos.xy - vec2( 0.025, _spEyeY)) / vec2(0.028, 0.036);
    float _spSclL = 1.0 - smoothstep(0.92, 1.02, length(_spL));
    float _spSclR = 1.0 - smoothstep(0.92, 1.02, length(_spR));
    float _spOutL = (1.0 - smoothstep(0.98, 1.08, length(_spL))) * (1.0 - _spSclL);
    float _spOutR = (1.0 - smoothstep(0.98, 1.08, length(_spR))) * (1.0 - _spSclR);
    float _spPupL = 1.0 - smoothstep(0.0048, 0.0068, length(vSpBindPos.xy - vec2(-0.015, _spEyeY)));
    float _spPupR = 1.0 - smoothstep(0.0048, 0.0068, length(vSpBindPos.xy - vec2( 0.015, _spEyeY)));
    float _spScl = max(_spSclL, _spSclR);
    float _spOut = max(_spOutL, _spOutR);
    float _spPup = max(_spPupL, _spPupR);
    celOut = mix(celOut, vec3(0.02, 0.02, 0.025), _spOut * 0.55);
    celOut = mix(celOut, vec3(0.97, 0.97, 0.98), _spScl);
    celOut = mix(celOut, vec3(0.015, 0.015, 0.02), _spPup);
    ${
      /pacificsweater/i.test(mat.name || "")
        ? ""
        : `vec2 _spM = vSpBindPos.xy - vec2(0.0, _spEyeY - 0.056);
    float _spArc = abs(_spM.y - (0.006 * (_spM.x / 0.024) * (_spM.x / 0.024)));
    float _spSmile = (1.0 - smoothstep(0.0022, 0.0038, _spArc)) * (1.0 - smoothstep(0.020, 0.025, abs(_spM.x)));
    celOut = mix(celOut, vec3(0.02, 0.02, 0.025), _spSmile);`
    }
  }
}`
    : ""
}
  outgoingLight = celOut;
}`
                        : ""
                    }
${
  isGrizzlyVeil
    ? `{
  float _gvNdotV = clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0);
  float _gvAlpha = mix(0.28, 0.80, pow(1.0 - _gvNdotV, 1.45));
  diffuseColor.a = _gvAlpha;
}`
    : ""
}
${
  isTallChoreGhost
    ? `{
  float _tcNdotV = clamp(abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0);
  float _tcFres = pow(1.0 - _tcNdotV, 1.35);
  outgoingLight = outgoingLight * mix(0.85, 1.35, _tcFres) + vec3(0.04, 0.82, 0.36) * (0.24 + 0.55 * _tcFres);
  diffuseColor.a = mix(0.42, 0.90, _tcFres);
}`
    : ""
}
${
  isBriskFaceAcc
    ? `{
  // Soylu Buz Kralı (MI_BriskReign_Glacier_FaceAcc): kill mirror white specular orb inside the dark hood
  // while keeping his icy crown & glowing blue eyes crisp.
  float _brLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float _brIsBlueEye = smoothstep(0.04, 0.14, totalEmissiveRadiance.b - totalEmissiveRadiance.r * 1.2);
  float _brIsHood = (1.0 - smoothstep(0.06, 0.16, _brLuma)) * (1.0 - _brIsBlueEye);
  if (_brIsHood > 0.05) {
    outgoingLight = mix(outgoingLight, vec3(0.003, 0.005, 0.010), _brIsHood * 0.98);
  }
  if (_brIsBlueEye > 0.02) {
    outgoingLight = mix(outgoingLight, vec3(0.14, 0.84, 1.0) * 1.95, _brIsBlueEye);
  }
}`
    : ""
}
${
  isCyberFncsMask
    ? `{
  // Champion Focus (MI_CyberFNCS_FaceAcc): procedural glowing cyan-blue concentric FNCS target emblem on front mask.
  if (vCfBindPos.z > 0.025) {
    vec2 _cfP = vCfBindPos.xy - vec2(0.0, 1.545);
    float _cfR = length(_cfP);
    float _cfOuter = (1.0 - smoothstep(0.0032, 0.0052, abs(_cfR - 0.041)));
    float _cfMid   = (1.0 - smoothstep(0.0026, 0.0044, abs(_cfR - 0.026)));
    float _cfDot   = (1.0 - smoothstep(0.0085, 0.0115, _cfR));
    float _cfAng   = abs(sin(atan(_cfP.y, _cfP.x) * 2.0));
    float _cfGap   = smoothstep(0.14, 0.24, _cfAng);
    float _cfRing  = clamp(_cfOuter * _cfGap + _cfMid * 0.95 + _cfDot, 0.0, 1.0);
    vec3 _cfCol    = vec3(0.04, 0.72, 1.0);
    outgoingLight += _cfCol * _cfRing * 1.45;
  }
}`
    : ""
}
${
  isPartyBuffetHead
    ? `{
  // Party Trooper Buffet (Simli Kurukafa): crisp dark-indigo skull sockets + glowing white-cyan eyes, nose & teeth.
  if (vPtBindPos.z > 0.028 && vPtBindPos.y > 1.43 && vPtBindPos.y < 1.62 && abs(vPtBindPos.x) < 0.072) {
    float _ptIsPlate = smoothstep(0.03, 0.12, diffuseColor.b);
    vec2 _ptP = vPtBindPos.xy;
    float _dEL = length((_ptP - vec2(-0.029, 1.558)) * vec2(0.95, 1.15));
    float _dER = length((_ptP - vec2( 0.029, 1.558)) * vec2(0.95, 1.15));
    float _ptEyeL = 1.0 - smoothstep(0.015, 0.019, _dEL);
    float _ptEyeR = 1.0 - smoothstep(0.015, 0.019, _dER);
    float _ptEyeLI = 1.0 - smoothstep(0.008, 0.011, _dEL);
    float _ptEyeRI = 1.0 - smoothstep(0.008, 0.011, _dER);
    float _ptNose = 1.0 - smoothstep(0.008, 0.012, length((_ptP - vec2(0.0, 1.524)) * vec2(1.25, 0.85)));
    float _ptMouthBand = (1.0 - smoothstep(0.009, 0.012, abs(_ptP.y - 1.486))) * (1.0 - smoothstep(0.024, 0.029, abs(_ptP.x)));
    float _ptTeeth = smoothstep(0.10, 0.45, cos(_ptP.x * 460.0)) * _ptMouthBand;
    float _ptDark = clamp(max(max(_ptEyeL, _ptEyeR), max(_ptNose, _ptMouthBand)), 0.0, 1.0) * _ptIsPlate;
    outgoingLight = mix(outgoingLight, vec3(0.02, 0.05, 0.28), _ptDark * 0.90);
    float _ptBright = clamp(max(max(_ptEyeLI, _ptEyeRI), _ptTeeth), 0.0, 1.0) * _ptIsPlate;
    outgoingLight = mix(outgoingLight, vec3(1.0, 1.0, 1.0) * 1.45, _ptBright * 0.95);
  }
}`
    : ""
}
${
  isCrazyEightVisor
    ? `{
  // Cyber Eight (Siber Sekiz): dark obsidian mask + neon purple '8' from T_M_CrazyEightTech_Head_Mask.B
  #ifdef USE_EMISSIVEMAP
    vec3 _ce = texture2D(emissiveMap, vEmissiveMapUv).rgb;
    float _ceEight = smoothstep(0.22, 0.58, _ce.b) * smoothstep(0.05, 0.45, 1.0 - _ce.r * 0.65);
    float _ceHalo  = smoothstep(0.08, 0.45, _ce.b) * (1.0 - _ceEight);
    vec3 _ceBase = vec3(0.016, 0.016, 0.024);
    vec3 _ceGlow = vec3(0.86, 0.08, 1.0) * (2.15 * _ceEight + 0.55 * _ceHalo);
    outgoingLight = _ceBase + _ceGlow;
  #endif
}`
    : ""
}
${
  isPeelyTechVisor
    ? `{
  // Peely Tech (MUZ4FF3R): dark cyber visor + two slanted glowing amber-orange eye slits.
  vec2 _peP = vPeBindPos.xy;
  vec2 _peL = _peP - vec2(-0.044, 1.542);
  vec2 _peR = _peP - vec2( 0.044, 1.542);
  float _slL = _peL.y + _peL.x * 0.24;
  float _slR = _peR.y - _peR.x * 0.24;
  float _eL = (1.0 - smoothstep(0.006, 0.011, abs(_slL))) * (1.0 - smoothstep(0.020, 0.028, abs(_peL.x)));
  float _eR = (1.0 - smoothstep(0.006, 0.011, abs(_slR))) * (1.0 - smoothstep(0.020, 0.028, abs(_peR.x)));
  float _peEye = clamp(max(_eL, _eR), 0.0, 1.0);
  outgoingLight = vec3(0.018, 0.018, 0.022) + vec3(1.0, 0.50, 0.03) * _peEye * 2.1;
}`
    : ""
}
${
  isAccumulateFace
    ? `{
  // Ruh Emici (Accumulate / M_MED_Accumulate_Head): black void face + cyan rim + vertical pill eyes + jagged teeth grin.
  vec2 _acP = vB19BindPos.xy;
  vec2 _acC = (_acP - vec2(0.0, 1.53)) / vec2(0.056, 0.088);
  float _acRim = smoothstep(0.76, 1.02, length(_acC));
  vec2 _eL = (_acP - vec2(-0.016, 1.562));
  vec2 _eR = (_acP - vec2( 0.016, 1.562));
  float _eyeL = (1.0 - smoothstep(0.0045, 0.0068, abs(_eL.x))) * (1.0 - smoothstep(0.017, 0.021, abs(_eL.y)));
  float _eyeR = (1.0 - smoothstep(0.0045, 0.0068, abs(_eR.x))) * (1.0 - smoothstep(0.017, 0.021, abs(_eR.y)));
  float _acEyes = clamp(max(_eyeL, _eyeR), 0.0, 1.0);
  // Wide crescent smile filled with jagged white teeth triangles
  float _mCurve = _acP.y - (1.494 + 3.2 * _acP.x * _acP.x);
  float _mMask = (1.0 - smoothstep(0.010, 0.013, abs(_mCurve))) * (1.0 - smoothstep(0.034, 0.040, abs(_acP.x)));
  float _toothWave = abs(fract(_acP.x * 64.0 + 0.5) - 0.5) * 2.0;
  float _teeth = _mMask * step(abs(_mCurve) / 0.012, _toothWave * 0.92 + 0.10);
  float _mBorder = _mMask * smoothstep(0.007, 0.011, abs(_mCurve));
  vec3 _acBase = vec3(0.008, 0.012, 0.018);
  _acBase = mix(_acBase, vec3(0.06, 0.85, 0.96) * 0.95, _acRim * 0.82);
  _acBase = mix(_acBase, vec3(0.90, 0.98, 1.0) * 1.45, clamp(max(_acEyes, max(_teeth, _mBorder * 0.6)), 0.0, 1.0));
  outgoingLight = _acBase;
}`
    : ""
}
${
  isAccumulateHood
    ? `{
  // Ruh Emici (Accumulate / M_MED_Accumulate_Head_02): VC.g=1 cyan glowing hood trim/drawstrings, VC.g=0 matte black hood.
  float _ahN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _ahFr = pow(1.0 - _ahN, 2.8);
  float _ahCyan = ${acVcAttr ? "smoothstep(0.35, 0.65, vAcVc.g)" : "0.0"};
  vec3 _ahBlack = vec3(0.010, 0.013, 0.019) + vec3(0.05, 0.72, 0.88) * _ahFr * 0.35;
  vec3 _ahTrim = vec3(0.08, 0.84, 0.96) * (0.85 + 0.65 * _ahFr);
  outgoingLight = mix(_ahBlack, _ahTrim, _ahCyan);
}`
    : ""
}
${
  isAccumulateBody
    ? `{
  float _abN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _abFr = pow(1.0 - _abN, 3.0);
  outgoingLight = vec3(0.012, 0.015, 0.022) + vec3(0.04, 0.68, 0.86) * _abFr * 0.32;
}`
    : ""
}
${
  isStarsBlack
    ? `{
  // Stars_F / Stars_M: matte jet-black silhouette with subtle emerald-green edge fresnel.
  float _sbN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _sbFr = pow(1.0 - _sbN, 2.6);
  outgoingLight = vec3(0.010, 0.012, 0.016) + vec3(0.06, 0.88, 0.44) * _sbFr * 0.62;
}`
    : ""
}
${
  isCupidWinterIce
    ? `{
  // Buzliçe (CupidWinter): black areas in _Head_D / _Body_D are the ice-skin mask; keep clothes & glowing eyes intact!
  float _cwMax = max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b));
  float _cwEye = smoothstep(0.03, 0.20, totalEmissiveRadiance.b);
  float _cwIsSkin = (1.0 - smoothstep(0.012, 0.055, _cwMax)) * (1.0 - _cwEye);
  if (_cwEye > 0.05) {
    outgoingLight = mix(outgoingLight, vec3(0.65, 0.96, 1.0) * 1.9, _cwEye);
  }
  if (_cwIsSkin > 0.01) {
    float _cwN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
    float _cwFr = pow(1.0 - _cwN, 2.2);
    float _cwSpec = pow(max(0.0, reflect(-normalize(vec3(0.3, 0.7, 0.65)), normalize(vNormal)).z), 18.0);
    vec3 _cwIce = mix(vec3(0.03, 0.30, 0.70), vec3(0.62, 0.94, 1.0), _cwFr * 0.82 + 0.10);
    float _cwShade = 0.22 + 0.78 * pow(_cwN, 1.35);
    outgoingLight = mix(outgoingLight, _cwIce * _cwShade + vec3(0.38, 0.86, 1.0) * (_cwFr * 0.65 + _cwSpec * 0.45), _cwIsSkin);
  }
}`
    : ""
}
${
  isStarsWire
    ? `{
  // Stars_F / Stars_M wireframe & lines: vivid glowing neon magenta-pink
  outgoingLight = vec3(1.0, 0.14, 0.80) * 2.15;
}`
    : ""
}
${
  isNeonRibbon
    ? `{
  // Dalga (Neon_M) neon lines & ribbons: vivid glowing yellow-gold/lime
  outgoingLight = vec3(1.0, 0.94, 0.10) * 2.25;
}`
    : ""
}
${
  isGumballFaceExpr
    ? `{
  // Kabasakız (Gumball): authentic cyan glass dome + crisp black flat unibrow + half-lidded white eyes w/ amber-gold pupils + wide toothy grin!
  vec2 _gp = vB19BindPos.xy;
  vec3 _gbBase = vec3(0.24, 0.58, 0.64);
  float _gbNv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  vec3 _gbCol = _gbBase * (0.48 + 0.65 * _gbNv) + vec3(0.32, 0.80, 0.88) * pow(1.0 - _gbNv, 2.2) * 0.35;
  if (vB19BindPos.z > 0.03) {
    // Center eye-line around y = 1.615, smile around y = 1.545 (aligned to Gumball's head sphere)
    vec2 _ep = vec2(abs(_gp.x) - 0.036, _gp.y - 1.612);
    // Half-lidded eye: flat top at y=+0.008, rounded bottom
    float _eTop = step(_ep.y, 0.008);
    float _eR = length(_ep / vec2(0.025, 0.024));
    float _eFill = (1.0 - smoothstep(0.92, 1.0, _eR)) * _eTop;
    float _eOut = (1.0 - smoothstep(0.92, 1.0, abs(_eR - 0.92) / 0.16)) * _eTop;
    float _pR = length((_ep - vec2(-0.002, -0.002)) / vec2(0.011, 0.012));
    float _pFill = (1.0 - smoothstep(0.86, 1.0, _pR)) * _eTop;
    float _pCore = (1.0 - smoothstep(0.82, 1.0, length((_ep - vec2(-0.002, -0.002)) / vec2(0.0045, 0.005)))) * _eTop;
    _gbCol = mix(_gbCol, vec3(0.96, 0.97, 0.99), _eFill);
    _gbCol = mix(_gbCol, vec3(0.98, 0.68, 0.08), _pFill);
    _gbCol = mix(_gbCol, vec3(0.06, 0.04, 0.02), _pCore);
    _gbCol = mix(_gbCol, vec3(0.04, 0.05, 0.07), clamp(_eOut, 0.0, 1.0));
    // Signature straight horizontal black unibrow across top of both eyes
    float _brow = (1.0 - smoothstep(0.0055, 0.0080, abs(_gp.y - 1.622))) * (1.0 - smoothstep(0.068, 0.076, abs(_gp.x)));
    _gbCol = mix(_gbCol, vec3(0.04, 0.04, 0.06), _brow);
    // Wide toothy grin with zig-zag teeth!
    float _mx = _gp.x;
    float _my = _gp.y - 1.546 - 1.8 * _mx * _mx;
    float _mHalfW = 0.052;
    float _inM = (1.0 - smoothstep(0.015, 0.018, abs(_my))) * (1.0 - smoothstep(_mHalfW - 0.004, _mHalfW + 0.002, abs(_mx))) * step(_my, 0.012);
    float _zig = abs(fract(_mx * 26.0) - 0.5) * 0.014 - 0.003;
    float _mLine = (1.0 - smoothstep(0.0018, 0.0032, abs(_my - _zig))) * _inM;
    float _mOut = (1.0 - smoothstep(0.0022, 0.0040, abs(abs(_my) - 0.015))) * (1.0 - smoothstep(_mHalfW - 0.003, _mHalfW + 0.003, abs(_mx)));
    _gbCol = mix(_gbCol, vec3(0.95, 0.96, 0.98), _inM);
    _gbCol = mix(_gbCol, vec3(0.06, 0.08, 0.12), clamp(max(_mLine, _mOut), 0.0, 1.0));
    // Small white specular dot on forehead
    float _glint = 1.0 - smoothstep(0.013, 0.016, length(_gp - vec2(0.0, 1.656)));
    _gbCol = mix(_gbCol, vec3(0.92, 0.98, 1.0), _glint * 0.55);
  }
  outgoingLight = _gbCol;
}`
    : ""
}
${
  isMikeLowreyBody
    ? `{
  // Mike Lowrey (Lavish): tint desaturated cool grey-sage ribbed turtleneck shirt to deep dark pine/forest-teal green (#1e3a37),
  // preserving warm brown skin arms, black pants, silver belt/watch!
  float _mlL = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float _mlIsShirt = step(0.92, vB19BindPos.y)
    * (1.0 - smoothstep(0.20, 0.25, abs(vB19BindPos.x)))
    * smoothstep(0.030, 0.060, _mlL)
    * (1.0 - smoothstep(0.26, 0.36, _mlL))
    * (1.0 - smoothstep(0.025, 0.055, diffuseColor.r - diffuseColor.g));
  // Also catch short sleeves on upper arms (y ~ 1.24..1.42)
  float _mlSleeve = smoothstep(1.22, 1.29, vB19BindPos.y)
    * smoothstep(0.030, 0.060, _mlL)
    * (1.0 - smoothstep(0.26, 0.36, _mlL))
    * (1.0 - smoothstep(0.020, 0.050, diffuseColor.r - diffuseColor.g));
  float _mlMask = clamp(max(_mlIsShirt, _mlSleeve), 0.0, 1.0);
  outgoingLight = mix(outgoingLight, outgoingLight * vec3(0.18, 0.44, 0.38), _mlMask);
}`
    : ""
}
${
  isLexaMouth
    ? `{
  // Lexa / Orin mouth card: unlit warm tan anime skin matching head (removes both grey shadow and pale patch!)
  outgoingLight = vec3(0.56, 0.37, 0.30);
}`
    : ""
}
${
  isLexaEyes
    ? `{
  // Lexa / Orin eyes: crisp white sclera + vivid crimson-red anime iris + dark pupil + white catchlight.
  vec2 _lxP = vec2(abs(vB19BindPos.x) - 0.030, vB19BindPos.y - 1.556);
  float _lxR = length(_lxP * vec2(1.0, 0.88));
  float _lxIris = 1.0 - smoothstep(0.0135, 0.0160, _lxR);
  float _lxPupil = 1.0 - smoothstep(0.0062, 0.0078, _lxR);
  float _lxSpark = 1.0 - smoothstep(0.0022, 0.0036, length(_lxP - vec2(-0.0042, 0.0045)));
  vec3 _lxCol = vec3(0.96, 0.96, 0.98);
  _lxCol = mix(_lxCol, vec3(0.86, 0.05, 0.09), _lxIris);
  _lxCol = mix(_lxCol, vec3(0.04, 0.01, 0.02), _lxPupil);
  _lxCol = mix(_lxCol, vec3(1.0, 1.0, 1.0), _lxSpark * 0.98);
  outgoingLight = _lxCol;
}`
    : ""
}
${
  isFirecrackerEye
    ? `{
  // Delifişek (Firecracker): single visible cartoon eye at (+0.049, 1.568)
  vec2 _feP = vB19BindPos.xy - vec2(0.049, 1.568);
  float _feOval = length(_feP / vec2(0.032, 0.019));
  if (_feOval > 1.05 || _feP.y > 0.011) discard;
  float _feBorder = smoothstep(0.84, 0.98, _feOval);
  float _fePupil = 1.0 - smoothstep(0.009, 0.0115, length((_feP - vec2(-0.004, -0.001)) * vec2(1.0, 0.95)));
  float _feSpark = 1.0 - smoothstep(0.0026, 0.0040, length(_feP - vec2(-0.007, 0.004)));
  vec3 _feCol = vec3(0.96, 0.97, 1.0);
  _feCol = mix(_feCol, vec3(0.05, 0.14, 0.34), _fePupil);
  _feCol = mix(_feCol, vec3(1.0), _feSpark * 0.95);
  _feCol = mix(_feCol, vec3(0.04, 0.05, 0.10), _feBorder);
  outgoingLight = _feCol;
}`
    : ""
}
${
  isFirecrackerBrow
    ? `{
  // Delifişek (Firecracker): crisp arched black brow above (+0.049, 1.592)
  vec2 _fbP = vB19BindPos.xy - vec2(0.049, 1.588);
  float _fbArc = abs(_fbP.y - (0.003 - 10.0 * _fbP.x * _fbP.x));
  if (_fbArc > 0.0055 || abs(_fbP.x) > 0.036) discard;
  outgoingLight = vec3(0.03, 0.04, 0.08);
}`
    : ""
}
${
  isFirecrackerMouth
    ? `{
  // Delifişek (Firecracker): crisp white grinning mouth centered at (0.0, 1.512)
  vec2 _fmP = vB19BindPos.xy - vec2(0.0, 1.512);
  float _fmSmile = _fmP.y - (0.008 * (_fmP.x / 0.034) * (_fmP.x / 0.034) - 0.004 + _fmP.x * 0.14);
  float _fmDist = length(vec2(_fmP.x / 0.034, _fmSmile / 0.013));
  if (_fmDist > 1.05 || _fmSmile > 0.006) discard;
  float _fmBorder = smoothstep(0.76, 0.95, _fmDist) + step(0.004, _fmSmile);
  outgoingLight = mix(vec3(0.97, 0.98, 1.0), vec3(0.05, 0.08, 0.18), clamp(_fmBorder, 0.0, 1.0));
}`
    : ""
}
${
  isCornyMouth
    ? `{
  // Koçanberk (Corny): crisp grinning cartoon mouth centered at (0.0, 1.495)
  vec2 _cmP = vB19BindPos.xy - vec2(0.0, 1.495);
  float _cmSmile = _cmP.y - (0.010 * (_cmP.x / 0.042) * (_cmP.x / 0.042) - 0.006 + _cmP.x * 0.12);
  float _cmDist = length(vec2(_cmP.x / 0.042, _cmSmile / 0.015));
  if (_cmDist > 1.04 || _cmSmile > 0.007) discard;
  float _cmBorder = smoothstep(0.76, 0.94, _cmDist) + step(0.0045, _cmSmile);
  outgoingLight = mix(vec3(0.97, 0.98, 1.0), vec3(0.03, 0.03, 0.04), clamp(_cmBorder, 0.0, 1.0));
}`
    : ""
}
${
  isBuffCatComicHead
    ? `{
  // Çizgi Film Tehlikedi (BuffCatComic): white pie-cut oval eyes on VC.r=0.30 + cute ':3' smile below nose.
  float _bcIsEye = ${bcVcAttr ? "step(0.03, vBcVc.r) * (1.0 - step(0.45, vBcVc.r)) * (1.0 - step(0.05, vBcVc.g)) * (1.0 - step(0.05, vBcVc.b))" : "0.0"};
  if (_bcIsEye > 0.5) {
    vec2 _beP = vec2(abs(vB19BindPos.x) - 0.028, vB19BindPos.y - 1.565);
    float _beOval = length(_beP / vec2(0.025, 0.039));
    float _bePie = 1.0 - smoothstep(0.011, 0.014, length((_beP - vec2(-0.005, -0.001)) * vec2(1.0, 0.62)));
    float _beWedge = step(0.002, _beP.y - 0.002) * step(0.0, _beP.x + 0.004);
    float _bePupil = _bePie * (1.0 - _beWedge);
    float _beOut = smoothstep(0.84, 0.98, _beOval);
    outgoingLight = mix(vec3(0.96, 0.96, 0.97), vec3(0.04, 0.04, 0.05), clamp(max(_bePupil, _beOut), 0.0, 1.0));
  } else if (vB19BindPos.z > 0.055) {
    vec2 _bmP = vB19BindPos.xy - vec2(0.0, 1.516);
    float _bmArc = abs(_bmP.y - (-0.005 + 30.0 * pow(abs(_bmP.x) - 0.014, 2.0)));
    float _bmLine = (1.0 - smoothstep(0.0028, 0.0044, _bmArc)) * (1.0 - smoothstep(0.028, 0.032, abs(_bmP.x)));
    outgoingLight = mix(outgoingLight, vec3(0.03, 0.03, 0.04), _bmLine);
  }
}`
    : ""
}
${
  isSpaceCuddlesVisor
    ? `{
  // Meka Minnoş (SpaceCuddles): glossy dark magenta-purple dome visor + bright glowing pink eyes/trim from emissiveMap.
  float _svN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _svFr = pow(1.0 - _svN, 2.0);
  vec3 _svBase = mix(outgoingLight, vec3(0.16, 0.02, 0.14) + vec3(1.0, 0.28, 0.82) * _svFr * 0.88, 0.48);
  #ifdef USE_EMISSIVEMAP
    vec3 _svE = texture2D(emissiveMap, vEmissiveMapUv).rgb;
    _svBase += _svE * vec3(1.0, 0.48, 0.92) * 3.8;
  #endif
  outgoingLight = _svBase;
}`
    : ""
}
${
  isNeonBlackBody
    ? `{
  // Dalga (Neon_M): deep indigo-blue body with bright cyan-blue UV grid lines.
  float _nbN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _nbFr = pow(1.0 - _nbN, 2.3);
  vec3 _nbBase = vec3(0.02, 0.05, 0.26) + vec3(0.10, 0.42, 0.98) * _nbFr * 0.45;
  #ifdef USE_EMISSIVEMAP
    vec3 _nbG = texture2D(emissiveMap, vEmissiveMapUv).rgb;
    _nbBase += vec3(0.14, 0.58, 1.0) * _nbG.r * 0.85;
  #endif
  outgoingLight = _nbBase;
}`
    : ""
}
${
  isNeonTsA
    ? `{
  // Partinin Yıldızı (NeonTightSuit_A): vibrant swirling orange / golden-yellow / cyan / black ribbons
  float _nv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _fr = pow(1.0 - _nv, 2.2);
  float _w = sin(vB19BindPos.x * 11.0 + vB19BindPos.y * 8.5 + sin(vB19BindPos.z * 9.0) * 1.4) * 0.5 + 0.5;
  vec3 _c = mix(vec3(0.96, 0.36, 0.04), vec3(0.98, 0.86, 0.14), smoothstep(0.18, 0.42, _w));
  _c = mix(_c, vec3(0.06, 0.72, 0.96), smoothstep(0.55, 0.72, _w));
  _c = mix(_c, vec3(0.03, 0.04, 0.08), smoothstep(0.80, 0.90, _w));
  outgoingLight = _c * (0.48 + 0.58 * _nv) + vec3(0.45, 0.78, 1.0) * _fr * 0.35;
}`
    : ""
}
${
  isNeonTsB
    ? `{
  // Partinin Odağı (NeonTightSuit_B): teal-blue / sky-cyan organic suit with coral-red blobs
  float _nv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _fr = pow(1.0 - _nv, 2.2);
  float _b = sin(vB19BindPos.x * 13.0 + cos(vB19BindPos.y * 10.5) * 1.8) * cos(vB19BindPos.y * 9.0 + vB19BindPos.z * 11.0);
  vec3 _c = mix(vec3(0.04, 0.44, 0.62), vec3(0.14, 0.80, 0.94), smoothstep(-0.3, 0.4, _b));
  _c = mix(_c, vec3(0.90, 0.24, 0.22), smoothstep(0.42, 0.56, _b));
  outgoingLight = _c * (0.45 + 0.62 * _nv) + vec3(0.55, 0.92, 1.0) * _fr * 0.38;
}`
    : ""
}
${
  isNeonTsC
    ? `{
  // Partinin Neşesi (NeonTightSuit_C): pearlescent white / pastel pink / sky-blue / lavender waves
  float _nv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _fr = pow(1.0 - _nv, 2.2);
  float _w = sin(vB19BindPos.y * 12.0 - vB19BindPos.x * 9.5 + sin(vB19BindPos.z * 8.0) * 1.2) * 0.5 + 0.5;
  vec3 _c = mix(vec3(0.92, 0.90, 0.96), vec3(0.96, 0.48, 0.82), smoothstep(0.22, 0.46, _w));
  _c = mix(_c, vec3(0.42, 0.72, 1.0), smoothstep(0.60, 0.82, _w));
  outgoingLight = _c * (0.58 + 0.48 * _nv) + vec3(0.95, 0.88, 1.0) * _fr * 0.35;
}`
    : ""
}
${
  isNeonTsBase
    ? `{
  // Neoniçe (NeonTightSuit): bold diagonal rainbow neon stripes (cyan/pink/lime/yellow/black)
  float _nv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _fr = pow(1.0 - _nv, 2.0);
  float _t = fract((vB19BindPos.x * 3.8 + vB19BindPos.y * 2.4 + sin(vB19BindPos.z * 6.0) * 0.25));
  vec3 _c = vec3(0.04, 0.04, 0.07);
  if (_t < 0.20) _c = vec3(0.10, 0.88, 0.96);
  else if (_t < 0.40) _c = vec3(0.96, 0.16, 0.82);
  else if (_t < 0.60) _c = vec3(0.96, 0.88, 0.10);
  else if (_t < 0.80) _c = vec3(0.20, 0.94, 0.42);
  outgoingLight = _c * (0.52 + 0.56 * _nv) + _c * _fr * 0.42;
}`
    : ""
}
${
  isNeonTsHairA || isNeonTsHairB || isNeonTsHairC || isNeonTsHairBase
    ? `{
  float _nv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  vec3 _ha = ${isNeonTsHairA ? "vec3(0.08, 0.62, 0.78)" : isNeonTsHairB ? "vec3(0.92, 0.42, 0.62)" : isNeonTsHairC ? "vec3(0.36, 0.68, 1.0)" : "vec3(0.92, 0.28, 0.86)"};
  vec3 _hb = ${isNeonTsHairA ? "vec3(0.14, 0.86, 0.96)" : isNeonTsHairB ? "vec3(0.98, 0.64, 0.78)" : isNeonTsHairC ? "vec3(0.76, 0.44, 0.98)" : "vec3(0.46, 0.16, 0.78)"};
  float _mixH = smoothstep(1.48, 1.72, vB19BindPos.y);
  outgoingLight = mix(_ha, _hb, _mixH) * (0.45 + 0.62 * _nv);
}`
    : ""
}
${
  isMarianaBody
    ? `{
  // MARIANA (F_MED_Angler): glowing cyan dripping skull mask on face void + vibrant cyan/magenta body dots.
  if (vB19BindPos.z > 0.020 && vB19BindPos.y > 1.46 && vB19BindPos.y < 1.64 && abs(vB19BindPos.x) < 0.068) {
    vec2 _mp = vB19BindPos.xy - vec2(0.0, 1.545);
    float _face = 1.0 - smoothstep(0.044, 0.056, length(_mp * vec2(1.15, 0.78)));
    float _eyeL = 1.0 - smoothstep(0.008, 0.013, length((_mp - vec2(-0.019, 0.014)) * vec2(1.1, 0.78)));
    float _eyeR = 1.0 - smoothstep(0.008, 0.013, length((_mp - vec2( 0.019, 0.014)) * vec2(1.1, 0.78)));
    float _nose = 1.0 - smoothstep(0.004, 0.007, length((_mp - vec2(0.0, -0.006)) * vec2(1.3, 0.85)));
    float _drip = smoothstep(-0.032, -0.016, _mp.y + 0.011 * sin(_mp.x * 165.0));
    float _mask = _face * _drip * (1.0 - clamp(max(max(_eyeL, _eyeR), _nose), 0.0, 1.0));
    outgoingLight = mix(outgoingLight, vec3(0.08, 0.96, 0.88) * 1.65, _mask);
  }
}`
    : ""
}
${
  isLoofahBody
    ? `{
  // Loserfruit (Loofah): replace dark charcoal arm sleeves with vibrant rainbow holographic gradient.
  float _lfMax = max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b));
  float _lfIsArm = smoothstep(0.14, 0.21, abs(vB19BindPos.x)) * smoothstep(0.95, 1.06, vB19BindPos.y) * (1.0 - smoothstep(1.34, 1.41, vB19BindPos.y));
  float _lfDark = 1.0 - smoothstep(0.10, 0.26, _lfMax);
  float _lfMask = _lfIsArm * _lfDark;
  if (_lfMask > 0.01) {
    float _nv = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
    float _h = fract(vB19BindPos.y * 2.8 + vB19BindPos.x * 2.1 + _nv * 0.65);
    vec3 _rb = 0.5 + 0.5 * cos(6.28318 * (_h + vec3(0.0, 0.33, 0.67)));
    outgoingLight = mix(outgoingLight, _rb * (0.85 + 0.55 * _nv), _lfMask * 0.95);
  }
}`
    : ""
}
${
  hasGmapLayers
    ? `{
  // UE5 useGmapGradientLayers (NeonCatSpy, DragonNinja): exact Layer Mask (_GM / _FX) RGBA + Layer1..5_Gradient strips.
  vec4 _gmM = texture2D(uGmMaskTex, vAcGmUv);
  float _gmDMax = max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b));
  float _gmDLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  // Preserve already-painted albedo pixels (skin, silver dragon decals, shurikens, grey buckles, straps)
  float _gmIsBlank = 1.0 - smoothstep(0.015, 0.055, _gmDMax);
  float _gmShade = clamp(dot(normalize(vNormal), normalize(vec3(0.35, 0.72, 0.60))) * 0.42 + 0.62, 0.32, 1.18);
  ${
    /neoncatspy_body/i.test(mat.name || "")
      ? `// NeonCatSpy Body: _GM.R = sky-blue jumpsuit (Gradient_Blue), _GM.B = crimson-red armor/trim (Gradient_Red),
  // _GM.G = white trim (Gradient_White), _GM.A / unpainted straps/gloves/tail/boots/skin stay untouched!
  if (_gmIsBlank > 0.05) {
    vec3 _ncBlue = texture2D(uGmL2Tex, vec2(0.84, 0.5)).rgb;
    vec3 _ncRed  = texture2D(uGmL1Tex, vec2(0.88, 0.5)).rgb;
    vec3 _ncWht  = texture2D(uGmL3Tex, vec2(0.90, 0.5)).rgb;
    float _ncW = 0.0;
    vec3 _ncCol = outgoingLight;
    if (_gmM.r > 0.25) { _ncCol = _ncBlue * _gmShade; _ncW = smoothstep(0.25, 0.65, _gmM.r); }
    if (_gmM.g > 0.25) { _ncCol = _ncWht * _gmShade; _ncW = smoothstep(0.25, 0.65, _gmM.g); }
    if (_gmM.b > 0.25) { _ncCol = _ncRed * _gmShade; _ncW = smoothstep(0.25, 0.65, _gmM.b); }
    outgoingLight = mix(outgoingLight, _ncCol, _gmIsBlank * _ncW * 0.96);
  }`
      : /neoncatspy_faceacc/i.test(mat.name || "")
      ? `// NeonCatSpy Hood/Hair: _GM.R = sky-blue cat hood, _GM.B = crimson-red inner ears/hood,
  // _GM.A / rest = dark plum-purple hair & black goggles untouched!
  if (_gmM.r > 0.25) {
    vec3 _ncBlue = texture2D(uGmL2Tex, vec2(0.84, 0.5)).rgb;
    outgoingLight = mix(outgoingLight, _ncBlue * _gmShade, smoothstep(0.25, 0.65, _gmM.r) * 0.95);
  } else if (_gmM.b > 0.25) {
    vec3 _ncRed = texture2D(uGmL1Tex, vec2(0.88, 0.5)).rgb;
    outgoingLight = mix(outgoingLight, _ncRed * _gmShade, smoothstep(0.25, 0.65, _gmM.b) * 0.95);
  } else if (_gmIsBlank > 0.05 && _gmM.a > 0.25) {
    vec3 _ncPurp = texture2D(uGmL4Tex, vec2(0.75, 0.5)).rgb;
    outgoingLight = mix(outgoingLight, _ncPurp * _gmShade, smoothstep(0.25, 0.65, _gmM.a) * 0.92);
  }`
      : /dragon_ninja_t1_body/i.test(mat.name || "")
      ? `// DragonNinja Body (V1 crimson-red): keep silver dragon decals/shurikens (_gmDLuma > 0.14);
  // _FX.R = rich terracotta-crimson ninja suit (T_Red_1), _FX.B = black belts/wraps/boots (T_Black_1).
  if (_gmDLuma < 0.14) {
    vec3 _dnRed = texture2D(uGmL2Tex, vec2(0.68, 0.5)).rgb * vec3(0.86, 0.72, 0.66);
    vec3 _dnBlk = texture2D(uGmL1Tex, vec2(0.55, 0.5)).rgb * 0.85;
    float _dnS = clamp(pow(max(_gmShade, 0.01), 1.32), 0.22, 1.12);
    vec3 _dnCol = mix(_dnRed, _dnBlk, smoothstep(0.25, 0.65, _gmM.b));
    outgoingLight = mix(outgoingLight, _dnCol * _dnS, (1.0 - smoothstep(0.08, 0.14, _gmDLuma)) * 0.96);
  }`
      : /dragon_ninja_t1_head/i.test(mat.name || "")
      ? `// DragonNinja Head (V1 crimson-red): preserve glowing yellow eyes, tint mask rich terracotta-crimson.
  float _dnIsEye = smoothstep(0.18, 0.35, totalEmissiveRadiance.r + totalEmissiveRadiance.g);
  if (_dnIsEye < 0.5) {
    vec3 _dnHRed = texture2D(uGmL1Tex, vec2(0.68, 0.5)).rgb * vec3(0.86, 0.72, 0.66);
    float _dnHS = clamp(pow(max(_gmShade, 0.01), 1.32), 0.22, 1.12);
    outgoingLight = mix(outgoingLight, _dnHRed * _dnHS, (1.0 - _dnIsEye) * 0.96);
  }`
      : `float _gmU = clamp(pow(max(_gmDLuma, 0.02), 0.72), 0.02, 0.98);
  float _gmSum = 0.0;
  vec3 _gmCol = vec3(0.0);
  if (uHasGmL1 > 0.5 && _gmM.r > 0.05) { _gmCol += texture2D(uGmL1Tex, vec2(_gmU, 0.5)).rgb * _gmM.r; _gmSum += _gmM.r; }
  if (uHasGmL2 > 0.5 && _gmM.g > 0.05) { _gmCol += texture2D(uGmL2Tex, vec2(_gmU, 0.5)).rgb * _gmM.g; _gmSum += _gmM.g; }
  if (uHasGmL3 > 0.5 && _gmM.b > 0.05) { _gmCol += texture2D(uGmL3Tex, vec2(_gmU, 0.5)).rgb * _gmM.b; _gmSum += _gmM.b; }
  if (uHasGmL4 > 0.5 && uGmUseAlpha > 0.5 && _gmM.a > 0.05) { _gmCol += texture2D(uGmL4Tex, vec2(_gmU, 0.5)).rgb * _gmM.a; _gmSum += _gmM.a; }
  if (_gmSum > 0.04) { outgoingLight = mix(outgoingLight, (_gmCol / max(_gmSum, 0.001)) * _gmShade, clamp(_gmSum, 0.0, 1.0) * 0.94); }`
  }
}`
    : ""
}
${
  hasAstroCoat
    ? `{
  // Astro Jack (M_Med_CycloneSpace_T3_BodyMASTER): EXACT coat-only mask (diffuse == 0 island) +
  // live animated NoisePattern panning at UE5 Jacket Pan Speed (0.04, 0.04) + metallic iridescent
  // copper-orange <-> fiery gold <-> deep royal cobalt-blue coat matching AstroJack.png!
  float _ajDMax = max(diffuseColor.r, max(diffuseColor.g, diffuseColor.b));
  float _ajMask = 1.0 - smoothstep(0.006, 0.022, _ajDMax);
  // Keep emissive Cactus Jack pendant glowing red-orange cleanly on chest!
  float _ajEmLuma = max(totalEmissiveRadiance.r, max(totalEmissiveRadiance.g, totalEmissiveRadiance.b));
  if (_ajMask > 0.02 && _ajEmLuma < 0.08) {
    vec3 _ajN = normalize(vNormal);
    vec3 _ajV = normalize(vViewPosition);
    float _ajNdotV = clamp(dot(_ajN, _ajV), 0.0, 1.0);
    float _ajFres = pow(1.0 - _ajNdotV, 1.35);
    float _ajNoise1 = uHasAcNoise > 0.5
      ? texture2D(uAcNoiseTex, vAcGmUv * 2.1 + uAcPan * uHoloTime).r
      : 0.5 + 0.5 * sin(vAcGmUv.x * 16.0 + vAcGmUv.y * 12.0 + uHoloTime * 0.5);
    float _ajNoise2 = uHasAcNoise > 0.5
      ? texture2D(uAcNoiseTex, vAcGmUv * 3.6 - uAcPan * uHoloTime * 0.78 + vec2(0.31, 0.17)).r
      : 0.5;
    float _ajAnim = (_ajNoise1 - 0.5) * 0.52 + (_ajNoise2 - 0.5) * 0.28;
    // Vivid copper-orange outer coat <-> electric royal cobalt-blue inner lapels/sleeves/rim + live NoisePattern wave!
    float _ajNdotX = clamp(-_ajN.x * 0.5 + 0.5, 0.0, 1.0);
    float _ajWave = sin(uHoloTime * 0.72 + _ajNoise1 * 5.0 + vAcGmUv.y * 4.5) * 0.18;
    float _ajT = clamp(smoothstep(0.24, 0.78, _ajFres * 0.72 + _ajNdotX * 0.42 + _ajAnim * 0.55 + _ajWave), 0.0, 1.0);
    vec3 _cCopper = vec3(0.32, 0.065, 0.004);
    vec3 _cOrange = vec3(0.96, 0.28, 0.012);
    vec3 _cBlue   = vec3(0.008, 0.18, 0.92);
    vec3 _cCyan   = vec3(0.04, 0.52, 1.0);
    vec3 _ajIr = mix(_cCopper, _cOrange, smoothstep(0.02, 0.34, _ajT));
    _ajIr = mix(_ajIr, _cBlue, smoothstep(0.42, 0.72, _ajT));
    _ajIr = mix(_ajIr, _cCyan, smoothstep(0.76, 0.98, _ajT));
    vec3 _ajKey = normalize(vec3(0.42, 0.72, 0.56));
    vec3 _ajRimL = normalize(vec3(-0.68, 0.38, 0.36));
    float _ajSpec1 = pow(max(dot(reflect(-_ajKey, _ajN), _ajV), 0.0), 16.0);
    float _ajSpec2 = pow(max(dot(reflect(-_ajRimL, _ajN), _ajV), 0.0), 12.0);
    float _ajDiff = clamp(0.34 + 0.72 * max(dot(_ajN, _ajKey), 0.0), 0.26, 1.08);
    vec3 _ajCol = _ajIr * _ajDiff
      + vec3(1.0, 0.52, 0.10) * _ajSpec1 * 0.54
      + vec3(0.08, 0.56, 1.0) * _ajSpec2 * 0.62
      + _cCyan * pow(1.0 - _ajNdotV, 2.2) * 0.52;
    outgoingLight = mix(outgoingLight, _ajCol, _ajMask);
  }
}`
    : ""
}
${
  isCupidDarkFx
    ? `{
  // Kara Sevda Kolcusu (CupidDark): real T_Cupid_Dark_Body_FX / Head_FX R channel = glowing magenta spirals & face cracks!
  float _cdR = smoothstep(0.18, 0.72, texture2D(uCdFxTex, vAcGmUv).r);
  outgoingLight += vec3(1.0, 0.14, 0.84) * _cdR * 2.15;
}`
    : ""
}
${
  isNeonAnimalMHead
    ? `{
  // Fırlama (NeonAnimal_M): matte dark purple-black llama head + crisp magenta facet edges + neon lime-green ears/snout.
  float _nmN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _nmFr = pow(1.0 - _nmN, 2.2);
  float _edge = clamp(length(fwidth(normalize(vNormal))) * 2.1, 0.0, 1.0);
  float _nmWire = smoothstep(0.28, 0.56, _edge);
  float _nmGreen = smoothstep(1.69, 1.75, vB19BindPos.y) * 0.9 + smoothstep(0.095, 0.135, vB19BindPos.z) * 0.8;
  vec3 _nmBase = vec3(0.08, 0.02, 0.14) * (0.45 + 0.55 * _nmN);
  vec3 _nmLineCol = mix(vec3(0.96, 0.18, 0.88), vec3(0.12, 1.0, 0.22), clamp(_nmGreen, 0.0, 1.0));
  outgoingLight = _nmBase + _nmLineCol * (_nmWire * 1.45 + _nmFr * 0.38);
}`
    : ""
}
${
  isNeonAnimalFHead
    ? `{
  // Dişli Tavşan (NeonAnimal_F): deep royal-blue geometric bunny head + crisp sky-blue facet edges + pink emissive ears/X-eyes.
  float _nfN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _nfFr = pow(1.0 - _nfN, 2.2);
  float _edge = clamp(length(fwidth(normalize(vNormal))) * 2.1, 0.0, 1.0);
  float _nfWire = smoothstep(0.28, 0.56, _edge);
  vec3 _nfBase = vec3(0.03, 0.10, 0.42) * (0.42 + 0.58 * _nfN) + vec3(0.20, 0.78, 1.0) * (_nfWire * 1.55 + _nfFr * 0.42);
  #ifdef USE_EMISSIVEMAP
    vec3 _nfE = texture2D(emissiveMap, vEmissiveMapUv).rgb;
    _nfBase += _nfE * vec3(1.0, 0.28, 0.92) * 1.9;
  #endif
  outgoingLight = _nfBase;
}`
    : ""
}
${
  isCandyEyes
    ? `{
  // Şeker Şen (Candy): discard square card outside two cute slanted purple winking eyes!
  vec2 _ep = vec2(abs(vB19BindPos.x) - 0.032, vB19BindPos.y - 1.592);
  float _d = length(_ep / vec2(0.015, 0.0085));
  if (_d > 1.05 || _ep.y > 0.0035) discard;
  outgoingLight = vec3(0.38, 0.10, 0.34);
}`
    : ""
}
${
  isZeroBody || isZeroHead
    ? `{
  // Sıfır (Zero / Haunt): deep obsidian-navy shards + crisp cyan-blue zero-point rim + fierce glowing cyan eyes.
  float _zn = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _zf = pow(1.0 - _zn, 2.35);
  float _zSwirl = sin(vB19BindPos.y * 13.0 + vB19BindPos.x * 10.0 + sin(vB19BindPos.z * 9.0) * 1.4) * 0.5 + 0.5;
  vec3 _zCore = vec3(0.008, 0.022, 0.068) + vec3(0.02, 0.22, 0.48) * _zSwirl * 0.34;
  vec3 _zRim = mix(vec3(0.08, 0.82, 1.0), vec3(0.75, 0.32, 0.88), _zf * 0.22);
  vec3 _zCol = _zCore * (0.48 + 0.58 * _zn) + _zRim * (_zf * 1.32 + 0.03);
  ${
    isZeroHead
      ? `if (vB19BindPos.z > 0.035 && vB19BindPos.y > 1.50 && vB19BindPos.y < 1.62) {
    vec2 _ze = vec2(abs(vB19BindPos.x) - 0.032, vB19BindPos.y - 1.545);
    float _zSlant = _ze.y - _ze.x * 0.32;
    float _zEye = (1.0 - smoothstep(0.008, 0.014, abs(_zSlant))) * (1.0 - smoothstep(0.015, 0.024, abs(_ze.x)));
    _zCol = mix(_zCol, vec3(0.62, 0.98, 1.0) * 2.2, _zEye);
  }`
      : ""
  }
  outgoingLight = _zCol;
}`
    : ""
}
${
  isInfinityHelmet
    ? `{
  // Sonsuzluk (Infinity / StarWalker): deep cosmic galaxy portal visor + glowing cyan-white core orb.
  float _in = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _ifr = pow(1.0 - _in, 1.85);
  float _isVisor = smoothstep(0.015, 0.055, vB19BindPos.z);
  vec2 _ip = vB19BindPos.xy - vec2(0.0, 1.565);
  float _ir = length(_ip * vec2(1.1, 0.92));
  float _orb = 1.0 - smoothstep(0.012, 0.032, _ir);
  float _portal = (1.0 - smoothstep(0.035, 0.072, _ir));
  vec3 _visorCol = mix(vec3(0.02, 0.08, 0.32), vec3(0.18, 0.72, 1.0), _portal * 0.85) + vec3(0.88, 0.98, 1.0) * _orb * 1.9 + vec3(0.88, 0.16, 0.92) * _ifr * 0.55;
  outgoingLight = mix(outgoingLight, _visorCol, _isVisor * 0.92);
}`
    : ""
}
${
  isAstroEvilHelmet
    ? `{
  // Karadelik Yolcusu (AstronautEvil): helmet has a hollow front visor opening; paint the glowing crimson-red
  // Visitor emblem onto the inner back wall visible ONLY through the opening (!gl_FrontFacing, never on exterior!).
  if (!gl_FrontFacing && vB19BindPos.z < -0.05 && vB19BindPos.y > 1.48 && vB19BindPos.y < 1.64 && abs(vB19BindPos.x) < 0.082) {
    vec2 _ap = vB19BindPos.xy - vec2(0.0, 1.555);
    float _ar = length(_ap * vec2(1.05, 0.90));
    float _aRing = 1.0 - smoothstep(0.0040, 0.0072, abs(_ar - 0.044));
    float _aSide = (1.0 - smoothstep(0.0036, 0.0065, abs(abs(_ap.x) - 0.022))) * (1.0 - smoothstep(0.026, 0.034, abs(_ap.y)));
    float _aV = (1.0 - smoothstep(0.0036, 0.0065, abs(_ap.y + 0.020 - abs(_ap.x) * 0.95))) * (1.0 - smoothstep(0.022, 0.030, abs(_ap.x)));
    float _aTop = (1.0 - smoothstep(0.0036, 0.0065, abs(_ap.y - 0.026))) * (1.0 - smoothstep(0.018, 0.026, abs(_ap.x)));
    float _aGlow = clamp(max(max(_aRing, _aSide), max(_aV, _aTop)), 0.0, 1.0);
    outgoingLight = mix(vec3(0.018, 0.010, 0.022), vec3(1.0, 0.05, 0.14) * 2.2, _aGlow);
  }
}`
    : ""
}
${
  isToyPlastic
    ? `{
  // Oyuncak Onbaşı / Plastik Piyade: classic rich olive army-green glossy plastic preserving scuffs/dirt!
  float _tn = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _tSpec = pow(max(0.0, reflect(-normalize(vec3(0.3, 0.7, 0.65)), normalize(vNormal)).z), 22.0);
  vec3 _tGreen = diffuseColor.rgb * vec3(0.24, 0.34, 0.075);
  outgoingLight = _tGreen * (0.45 + 0.72 * _tn) + vec3(0.72, 0.86, 0.48) * _tSpec * 0.30;
}`
    : ""
}
${
  isNeonLinesBody || isNeonLinesHat
    ? `{
  // Neon Casus (NeonLines): sleek dark indigo stealth suit + fine subtle cyan-green holographic scanlines (dark boots!).
  float _nn = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _nf = pow(1.0 - _nn, 2.35);
  float _scan = smoothstep(0.68, 0.96, sin(vB19BindPos.y * 210.0) * 0.5 + 0.5);
  float _nlIsBoot = 1.0 - smoothstep(0.22, 0.30, vB19BindPos.y);
  float _nlLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  vec3 _nlBase = mix(vec3(0.03, 0.04, 0.10), clamp(diffuseColor.rgb, vec3(0.0), vec3(0.45)) * 0.55, 0.50) * (0.50 + 0.52 * _nn);
  _nlBase = mix(_nlBase, vec3(0.035, 0.045, 0.11) * (0.55 + 0.50 * _nn), _nlIsBoot * smoothstep(0.35, 0.65, _nlLuma) * 0.88);
  vec3 _nlHolo = mix(vec3(0.06, 0.86, 0.68), vec3(0.42, 0.24, 1.0), smoothstep(1.15, 1.55, vB19BindPos.y));
  outgoingLight = _nlBase + _nlHolo * (_nf * 0.62 + _scan * 0.10);
}`
    : ""
}
${
  isStrawberryPilotBody
    ? `{
  // Pembeli Savaşçı (StrawberryPilot): MI_F_Strawberry_Pilot_Body_02 is her bomber jacket!
  // Color it UE5 hot pink + cyan inner collar lining + white collar rim (leaving silver zippers/buckles crisp!).
  float _spLuma = dot(diffuseColor.rgb, vec3(0.299, 0.587, 0.114));
  float _spIsMetal = smoothstep(0.32, 0.56, _spLuma);
  float _spN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _spIsCollar = smoothstep(1.30, 1.38, vB19BindPos.y) * (1.0 - smoothstep(0.11, 0.18, abs(vB19BindPos.x)));
  float _spIsInnerCyan = _spIsCollar * smoothstep(0.01, 0.06, vB19BindPos.z);
  float _spIsWhiteRim = smoothstep(1.36, 1.42, vB19BindPos.y) * (1.0 - smoothstep(0.09, 0.14, abs(vB19BindPos.x)));
  vec3 _spPink = vec3(0.92, 0.14, 0.36);
  vec3 _spCyan = vec3(0.04, 0.76, 0.88);
  vec3 _spCol = mix(_spPink, _spCyan, _spIsInnerCyan * 0.88);
  _spCol = mix(_spCol, vec3(0.90, 0.90, 0.94), _spIsWhiteRim * 0.78);
  outgoingLight = mix(outgoingLight, _spCol * (0.44 + 0.62 * _spN), (1.0 - _spIsMetal) * 0.95);
}`
    : ""
}
${
  isDummyFncs
    ? `{
  // Süper Çarpışma Mankeni (Dummy_FNCS): shift dark orange/red chrome toward bright lemon-yellow + hot magenta iridescence,
  // preserving purple joints/shins and white scarf/gloves.
  float _dmMax = max(outgoingLight.r, max(outgoingLight.g, outgoingLight.b));
  float _dmMin = min(outgoingLight.r, min(outgoingLight.g, outgoingLight.b));
  float _dmIsWhite = smoothstep(0.55, 0.78, _dmMin);
  float _dmIsPurple = smoothstep(0.08, 0.28, outgoingLight.b - outgoingLight.g) * (1.0 - smoothstep(0.25, 0.55, outgoingLight.r - outgoingLight.b * 0.55));
  float _dmIsChrome = (1.0 - _dmIsWhite) * (1.0 - _dmIsPurple) * smoothstep(0.08, 0.25, _dmMax);
  if (_dmIsChrome > 0.05) {
    float _dmN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
    float _dmF = pow(1.0 - _dmN, 1.35);
    vec3 _dmYel = vec3(1.0, 0.92, 0.08);
    vec3 _dmMag = vec3(0.98, 0.14, 0.72);
    vec3 _dmCol = mix(_dmYel, _dmMag, clamp(_dmF * 1.15 + smoothstep(0.15, 0.65, 1.0 - _dmN) * 0.35, 0.0, 1.0));
    outgoingLight = mix(outgoingLight, _dmCol * (0.68 + 0.42 * _dmN), _dmIsChrome * 0.88);
  }
}`
    : ""
}
${
  isBadBearBody
    ? `{
  // Oyunayı (Grriz / BadBear): glowing cyan-teal slurp gummy bear + neon lime-yellow forearms/hands/feet + electric veins!
  float _bbN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  float _bbF = pow(1.0 - _bbN, 1.65);
  float _bbArm = smoothstep(0.32, 0.46, abs(vB19BindPos.x)) * (1.0 - smoothstep(1.22, 1.38, vB19BindPos.y));
  float _bbFoot = 1.0 - smoothstep(0.18, 0.48, vB19BindPos.y);
  float _bbLime = clamp(max(_bbArm, _bbFoot), 0.0, 1.0);
  float _bbV1 = pow(1.0 - abs(sin(vB19BindPos.y * 9.5 + vB19BindPos.x * 7.2 + sin(vB19BindPos.z * 8.0) * 1.3)), 10.0);
  float _bbV2 = pow(1.0 - abs(sin(vB19BindPos.x * 11.5 - vB19BindPos.y * 6.4 + cos(vB19BindPos.z * 9.0) * 1.1)), 12.0);
  float _bbVein = clamp(max(_bbV1, _bbV2), 0.0, 1.0);
  vec3 _bbCyan = vec3(0.01, 0.44, 0.62);
  vec3 _bbDeep = vec3(0.01, 0.16, 0.42);
  vec3 _bbYelG = vec3(0.42, 0.84, 0.08);
  vec3 _bbBase = mix(_bbDeep, _bbCyan, smoothstep(0.55, 1.25, vB19BindPos.y) * 0.65 + _bbF * 0.55);
  _bbBase = mix(_bbBase, _bbYelG, _bbLime * 0.88);
  vec3 _bbVCol = mix(vec3(0.32, 0.92, 0.76), vec3(0.88, 1.0, 0.18), _bbLime * 0.85 + 0.15);
  outgoingLight = _bbBase * (0.50 + 0.52 * _bbN) + _bbCyan * (_bbF * 0.48) + _bbVCol * (_bbVein * 0.62);
}`
    : ""
}
${
  isNeonLinesHead
    ? `{
  // Neon Casus (NeonLines): glowing bright cyan eyes inside visor/mask opening.
  if (vB19BindPos.z > 0.035 && vB19BindPos.y > 1.50 && vB19BindPos.y < 1.58) {
    vec2 _ne = vec2(abs(vB19BindPos.x) - 0.025, vB19BindPos.y - 1.538);
    float _nEye = (1.0 - smoothstep(0.005, 0.009, abs(_ne.y))) * (1.0 - smoothstep(0.008, 0.014, abs(_ne.x)));
    outgoingLight = mix(outgoingLight, vec3(0.32, 0.94, 1.0) * 1.9, _nEye);
  }
}`
    : ""
}
${
  isCandyHead
    ? `{
  // Şeker Şen (Candy): sweet bubblegum-pink heart head + subtle purple smiling face.
  float _cyN = clamp(dot(normalize(vNormal), normalize(vViewPosition)), 0.0, 1.0);
  vec3 _cyBase = vec3(0.96, 0.44, 0.80) * (0.62 + 0.42 * _cyN);
  if (vB19BindPos.z > 0.025) {
    vec2 _cp = vB19BindPos.xy - vec2(0.0, 1.545);
    float _sm = abs(_cp.y - (-0.018 + 14.0 * _cp.x * _cp.x));
    float _smile = (1.0 - smoothstep(0.0025, 0.0042, _sm)) * (1.0 - smoothstep(0.028, 0.034, abs(_cp.x)));
    _cyBase = mix(_cyBase, vec3(0.42, 0.12, 0.36), _smile * 0.95);
  }
  outgoingLight = _cyBase;
}`
    : ""
}
${
  isBuffCatOrigHead
    ? `{
  // Tehlikedi (BuffCat): cute crisp black ':3' smile below nose.
  if (vB19BindPos.z > 0.075 && vB19BindPos.y > 1.48 && vB19BindPos.y < 1.55) {
    vec2 _bp = vB19BindPos.xy - vec2(0.0, 1.520);
    float _ba = abs(_bp.y - (-0.004 + 28.0 * pow(abs(_bp.x) - 0.012, 2.0)));
    float _bl = (1.0 - smoothstep(0.0022, 0.0038, _ba)) * (1.0 - smoothstep(0.024, 0.028, abs(_bp.x)));
    outgoingLight = mix(outgoingLight, vec3(0.04, 0.04, 0.05), _bl);
  }
}`
    : ""
}
#include <opaque_fragment>`
                  );
            };
            targetMat.needsUpdate = true;
          })()
        );
      }
    });
  });

  if (jobs.length > 0) await Promise.all(jobs);

  // Smooth-normal inverted-hull anime outlines
  for (const item of pendingOutlines) {
    if (!item.mesh.parent) continue;
    const vCount = item.mesh.geometry?.attributes?.position?.count || 0;
    if (vCount > 28000) continue;
    const outlineClone = createAnimeOutlineClone(
      item.mesh,
      item.inkColor,
      item.isHeadLike,
      item.hideFix
    );
    if (outlineClone) {
      item.mesh.parent.add(outlineClone);
    }
  }
}

export function disposeObject3D(rootObj: THREE.Object3D | null): void {
  if (!rootObj) return;
  const seenTex = new Set<THREE.Texture>();
  const seenMat = new Set<THREE.Material>();
  const seenGeo = new Set<THREE.BufferGeometry>();

  rootObj.traverse((node) => {
    const obj = node as THREE.Mesh;
    if (obj.geometry && !seenGeo.has(obj.geometry)) {
      seenGeo.add(obj.geometry);
      try {
        obj.geometry.dispose();
      } catch {
        // ignore
      }
    }
    if (obj.material) {
      const mats = Array.isArray(obj.material)
        ? obj.material
        : [obj.material];
      for (const mat of mats) {
        if (!mat || seenMat.has(mat)) continue;
        seenMat.add(mat);
        const rec = mat as unknown as Record<
          string,
          THREE.Texture | null | undefined
        >;
        for (const slot of TEX_SLOTS) {
          const t = rec[slot];
          if (t && !t.userData?.__sharedTex && !seenTex.has(t)) {
            seenTex.add(t);
            try {
              t.dispose();
            } catch {
              // ignore
            }
          }
        }
        try {
          mat.dispose();
        } catch {
          // ignore
        }
      }
    }
  });
}
