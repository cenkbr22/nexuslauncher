import * as THREE from "three";
import { resolveSidecarUrl } from "./fortniteShaders";
import type { EmoteVfxDef, ExportedCharacterVfx } from "./types";

let sharedGlowTex: THREE.CanvasTexture | null = null;
let sharedStarTex: THREE.CanvasTexture | null = null;
const vfxSpriteTexCache = new Map<string, Promise<THREE.CanvasTexture | null>>();
const subUvAtlasCache = new Map<string, Promise<HTMLCanvasElement | null>>();

export function getGlowSpriteTex(): THREE.CanvasTexture {
  if (sharedGlowTex) return sharedGlowTex;
  const c = document.createElement("canvas");
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext("2d");
  if (ctx) {
    const g = ctx.createRadialGradient(32, 32, 1, 32, 32, 31);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.25, "rgba(255,255,255,0.9)");
    g.addColorStop(0.6, "rgba(255,255,255,0.28)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 64, 64);
  }
  sharedGlowTex = new THREE.CanvasTexture(c);
  sharedGlowTex.colorSpace = THREE.SRGBColorSpace;
  sharedGlowTex.needsUpdate = true;
  return sharedGlowTex;
}

export function getStarFlareTex(): THREE.CanvasTexture {
  if (sharedStarTex) return sharedStarTex;
  const c = document.createElement("canvas");
  c.width = 128;
  c.height = 128;
  const ctx = c.getContext("2d");
  if (ctx) {
    const g = ctx.createRadialGradient(64, 64, 2, 64, 64, 58);
    g.addColorStop(0, "rgba(255,255,255,1)");
    g.addColorStop(0.18, "rgba(255,255,255,0.92)");
    g.addColorStop(0.45, "rgba(255,255,255,0.28)");
    g.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 128, 128);

    // Crisp 4-point lens flare spikes
    ctx.save();
    ctx.translate(64, 64);
    for (let k = 0; k < 2; k++) {
      const grad = ctx.createLinearGradient(-60, 0, 60, 0);
      grad.addColorStop(0, "rgba(255,255,255,0)");
      grad.addColorStop(0.42, "rgba(255,255,255,0.55)");
      grad.addColorStop(0.5, "rgba(255,255,255,1)");
      grad.addColorStop(0.58, "rgba(255,255,255,0.55)");
      grad.addColorStop(1, "rgba(255,255,255,0)");
      ctx.fillStyle = grad;
      ctx.fillRect(-60, -2.5, 120, 5);
      ctx.rotate(Math.PI / 2);
    }
    ctx.restore();
  }
  sharedStarTex = new THREE.CanvasTexture(c);
  sharedStarTex.colorSpace = THREE.SRGBColorSpace;
  sharedStarTex.needsUpdate = true;
  return sharedStarTex;
}

export function disposeSharedVfxTextures(): void {
  if (sharedGlowTex) {
    sharedGlowTex.dispose();
    sharedGlowTex = null;
  }
  if (sharedStarTex) {
    sharedStarTex.dispose();
    sharedStarTex = null;
  }
  for (const p of vfxSpriteTexCache.values()) {
    void p.then((t) => t?.dispose());
  }
  vfxSpriteTexCache.clear();
  subUvAtlasCache.clear();
}

function pickVfxFallbackColor(vfxName: string): THREE.Color {
  const n = (vfxName || "").toLowerCase();
  if (
    n.includes("saladdressing") ||
    n.includes("laser") ||
    n.includes("optic") ||
    n.includes("crimson") ||
    n.includes("red") ||
    n.includes("flame") ||
    n.includes("fire") ||
    n.includes("rage")
  ) {
    return new THREE.Color(0xff2a36);
  }
  if (
    n.includes("firework") ||
    n.includes("gold") ||
    n.includes("star") ||
    n.includes("crown")
  ) {
    return new THREE.Color(0xffcc33);
  }
  if (
    n.includes("heart") ||
    n.includes("love") ||
    n.includes("cupid") ||
    n.includes("pink")
  ) {
    return new THREE.Color(0xff5cb3);
  }
  if (
    n.includes("miku") ||
    n.includes("holo") ||
    n.includes("neon") ||
    n.includes("cyan") ||
    n.includes("ice")
  ) {
    return new THREE.Color(0x38e8ff);
  }
  if (
    n.includes("mint") ||
    n.includes("green") ||
    n.includes("emerald") ||
    n.includes("slurp")
  ) {
    return new THREE.Color(0x22e58a);
  }
  if (
    n.includes("lightning") ||
    n.includes("bolt") ||
    n.includes("purple") ||
    n.includes("galaxy")
  ) {
    return new THREE.Color(0xc084fc);
  }
  return new THREE.Color(0x52c4ff);
}

function resolveVfxPalette(
  name: string,
  color?: number[] | null,
  colors?: number[][] | null
): THREE.Color[] {
  const out: THREE.Color[] = [];
  const pushRgb = (arr: number[]) => {
    if (!Array.isArray(arr) || arr.length < 3) return;
    const c = new THREE.Color(arr[0], arr[1], arr[2]);
    const hsl = { h: 0, s: 0, l: 0 };
    c.getHSL(hsl);
    if (hsl.s < 0.14 && hsl.l > 0.72) {
      // Preserve crisp white firework/spark accents
      c.setRGB(1, 0.98, 0.94);
    } else {
      c.setHSL(
        hsl.h,
        Math.max(0.75, hsl.s),
        Math.min(0.62, Math.max(0.42, hsl.l))
      );
    }
    out.push(c);
  };

  if (Array.isArray(colors) && colors.length > 0) {
    for (const c of colors) pushRgb(c);
  }
  if (out.length === 0 && Array.isArray(color) && color.length >= 3) {
    pushRgb(color);
  }
  if (out.length === 0) {
    out.push(pickVfxFallbackColor(name));
  }

  // Captain America / Fireworks multi-color guarantee if Niagara only yielded 1 color
  if (
    out.length === 1 &&
    (name.toLowerCase().includes("firework") ||
      name.toLowerCase().includes("candyapple"))
  ) {
    out.push(
      new THREE.Color(0xfff6e5),
      new THREE.Color(0x2b8cff),
      new THREE.Color(0xffcc33)
    );
  }
  return out;
}

function loadVfxSpriteTexture(
  url: string,
  subImages: number[] | undefined,
  tintColor: THREE.Color
): Promise<THREE.CanvasTexture | null> {
  const cols =
    Array.isArray(subImages) && subImages[0] >= 1
      ? Math.round(subImages[0])
      : 1;
  const rows =
    Array.isArray(subImages) && subImages[1] >= 1
      ? Math.round(subImages[1])
      : 1;
  const key = `${url}|${cols}x${rows}|${tintColor.getHexString()}`;
  const cached = vfxSpriteTexCache.get(key);
  if (cached) return cached;

  const p = new Promise<THREE.CanvasTexture | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const fw = Math.max(1, Math.floor(img.naturalWidth / cols));
        const fh = Math.max(1, Math.floor(img.naturalHeight / rows));
        const cx = cols > 1 ? Math.floor(cols / 2) : 0;
        const cy = rows > 1 ? Math.floor(rows / 2) : 0;
        const size = 128;
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        const ctx = c.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.clearRect(0, 0, size, size);
        ctx.drawImage(img, cx * fw, cy * fh, fw, fh, 0, 0, size, size);

        const imgData = ctx.getImageData(0, 0, size, size);
        const d = imgData.data;
        const corners = [
          0,
          (size - 1) * 4,
          (size - 1) * size * 4,
          (size * size - 1) * 4,
        ];
        let darkOpaque = 0;
        let brightOpaque = 0;
        for (const ci of corners) {
          const lum = 0.299 * d[ci] + 0.587 * d[ci + 1] + 0.114 * d[ci + 2];
          if (d[ci + 3] > 220 && lum < 28) darkOpaque++;
          else if (d[ci + 3] > 200 && lum >= 28) brightOpaque++;
        }
        // Reject full-frame opaque gradients/ramps/noise cards so square VFX blocks never render
        if (brightOpaque >= 3) {
          resolve(null);
          return;
        }
        const isBlackBg = darkOpaque >= 3;

        let chromaSum = 0;
        let brightPixels = 0;
        for (let i = 0; i < d.length; i += 16) {
          const r = d[i],
            g = d[i + 1],
            b = d[i + 2],
            a = d[i + 3];
          const maxC = Math.max(r, g, b);
          const minC = Math.min(r, g, b);
          if (a > 30 && maxC > 30) {
            chromaSum += maxC - minC;
            brightPixels++;
          }
        }
        const isMono = brightPixels === 0 || chromaSum / brightPixels < 26;
        const tr = Math.round(tintColor.r * 255);
        const tg = Math.round(tintColor.g * 255);
        const tb = Math.round(tintColor.b * 255);

        for (let i = 0; i < d.length; i += 4) {
          const r = d[i],
            g = d[i + 1],
            b = d[i + 2],
            a = d[i + 3];
          const maxC = Math.max(r, g, b);
          if (isBlackBg) {
            d[i + 3] = Math.min(255, Math.round(maxC * 1.55));
            if (isMono) {
              d[i] = tr;
              d[i + 1] = tg;
              d[i + 2] = tb;
            } else if (maxC > 4) {
              const boost = Math.min(2.2, 255 / maxC);
              d[i] = Math.min(255, Math.round(r * boost));
              d[i + 1] = Math.min(255, Math.round(g * boost));
              d[i + 2] = Math.min(255, Math.round(b * boost));
            }
          } else if (isMono && a > 2) {
            const lum = maxC / 255;
            d[i] = Math.round(tr * (0.4 + 0.6 * lum));
            d[i + 1] = Math.round(tg * (0.4 + 0.6 * lum));
            d[i + 2] = Math.round(tb * (0.4 + 0.6 * lum));
          }
        }
        ctx.putImageData(imgData, 0, 0);
        const tex = new THREE.CanvasTexture(c);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.needsUpdate = true;
        resolve(tex);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });

  if (vfxSpriteTexCache.size > 32) {
    const oldest = vfxSpriteTexCache.keys().next().value;
    if (oldest) {
      const oldP = vfxSpriteTexCache.get(oldest);
      vfxSpriteTexCache.delete(oldest);
      void oldP?.then((t) => t?.dispose());
    }
  }
  vfxSpriteTexCache.set(key, p);
  return p;
}

function loadAnimatedSubUvAtlas(
  url: string,
  tintColor: THREE.Color
): Promise<HTMLCanvasElement | null> {
  const key = `subuv|${url}|${tintColor.getHexString()}`;
  const cached = subUvAtlasCache.get(key);
  if (cached) return cached;

  const p = new Promise<HTMLCanvasElement | null>((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const size = Math.min(
          512,
          Math.max(img.naturalWidth, img.naturalHeight, 128)
        );
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        const ctx = c.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, size, size);
        const imgData = ctx.getImageData(0, 0, size, size);
        const d = imgData.data;
        const corners = [
          0,
          (size - 1) * 4,
          (size - 1) * size * 4,
          (size * size - 1) * 4,
        ];
        let darkOpaque = 0;
        let brightOpaque = 0;
        for (const ci of corners) {
          const lum = 0.299 * d[ci] + 0.587 * d[ci + 1] + 0.114 * d[ci + 2];
          if (d[ci + 3] > 220 && lum < 28) darkOpaque++;
          else if (d[ci + 3] > 200 && lum >= 28) brightOpaque++;
        }
        // Reject full-frame opaque gradients/ramps/noise cards so square VFX blocks never render
        if (brightOpaque >= 3) {
          resolve(null);
          return;
        }
        const isBlackBg = darkOpaque >= 3;
        const tr = Math.round(tintColor.r * 255);
        const tg = Math.round(tintColor.g * 255);
        const tb = Math.round(tintColor.b * 255);

        for (let i = 0; i < d.length; i += 4) {
          const r = d[i],
            g = d[i + 1],
            b = d[i + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          if (isBlackBg) {
            d[i + 3] = Math.min(255, Math.round(Math.max(r, g, b) * 1.6));
          }
          if (d[i + 3] > 2) {
            const coreMix = lum < 170 ? (1.0 - lum / 170) * 0.55 : 0.0;
            d[i] = Math.min(255, Math.round(tr + (255 - tr) * coreMix));
            d[i + 1] = Math.min(255, Math.round(tg + (255 - tg) * coreMix));
            d[i + 2] = Math.min(255, Math.round(tb + (255 - tb) * coreMix));
          }
        }
        ctx.putImageData(imgData, 0, 0);
        resolve(c);
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });

  if (subUvAtlasCache.size > 12) subUvAtlasCache.clear();
  subUvAtlasCache.set(key, p);
  return p;
}

// ── Emote VFX Instances ──────────────────────────────────────────────────────

interface FireworkShell {
  launchPos: THREE.Vector3;
  burstPos: THREE.Vector3;
  delay: number;
  period: number;
  rocketSprite: THREE.Sprite;
  flashSprite: THREE.Sprite;
  sparkPoints: THREE.Points;
  sparkDirs: Float32Array;
  sparkSpeeds: Float32Array;
  ringMesh: THREE.Mesh;
  color: THREE.Color;
}

export interface ActiveEmoteVfxInstance {
  def: EmoteVfxDef;
  style: "firework" | "beam" | "burst" | "flame" | "ambient";
  group: THREE.Group;
  mountWorldSpace: boolean;
  startTime: number;
  endTime: number;
  light: THREE.PointLight | null;
  // Firework state
  shells?: FireworkShell[];
  // Beam state
  beamCore?: THREE.Mesh;
  beamOuter?: THREE.Mesh;
  beamMuzzle?: THREE.Sprite;
  beamRings?: THREE.Mesh[];
  beamSparks?: THREE.Points;
  beamSparkSeeds?: Array<{ phase: number; angle: number; rad: number; speed: number }>;
  // Burst / Flame / Ambient state
  points?: THREE.Points;
  ring?: THREE.Mesh | null;
  flashSprite?: THREE.Sprite | null;
  seeds?: Array<{
    angle: number;
    radius: number;
    speed: number;
    phase: number;
    maxH: number;
    dirX: number;
    dirY: number;
    dirZ: number;
  }>;
  dispose: () => void;
}

function makeHdrColor(col: THREE.Color, mult: number): THREE.Color {
  return new THREE.Color(col.r * mult, col.g * mult, col.b * mult);
}

export async function createEmoteVfxInstance(
  def: EmoteVfxDef,
  baseUrl: string
): Promise<ActiveEmoteVfxInstance> {
  const palette = resolveVfxPalette(def.name, def.color, def.colors);
  const primary = palette[0];
  const rawStyle = (def.effectStyle || "ambient").toLowerCase();
  const style: ActiveEmoteVfxInstance["style"] =
    rawStyle === "firework" ||
    rawStyle === "beam" ||
    rawStyle === "burst" ||
    rawStyle === "flame"
      ? rawStyle
      : "ambient";

  const group = new THREE.Group();
  group.name = `emote_vfx_${def.name}`;
  group.visible = false;

  const disposables: Array<{ dispose: () => void }> = [];

  // ── 1. AERIAL FIREWORKS (e.g. Grand Salute / EID_Fireworks_WKX2W) ─────────
  if (style === "firework") {
    // Keep bursts right behind & above the character inside the default studio camera frame
    const topY = Math.min(2.12, Math.max(1.75, (def.boundsMaxY ?? 2.4) * 0.68));
    const shellSpecs: Array<{
      x: number;
      y: number;
      z: number;
      delay: number;
      period: number;
    }> = [
      { x: -0.78, y: topY * 0.88, z: -0.92, delay: 0.0, period: 2.25 },
      { x: 0.76, y: topY * 0.95, z: -1.05, delay: 0.48, period: 2.25 },
      { x: 0.04, y: topY * 1.0, z: -1.25, delay: 0.96, period: 2.25 },
      { x: -0.52, y: topY * 0.78, z: -1.15, delay: 1.44, period: 2.25 },
      { x: 0.56, y: topY * 0.82, z: -0.88, delay: 1.88, period: 2.25 },
    ];

    const shells: FireworkShell[] = [];
    const sparkCount = 46;
    const glowTex = getGlowSpriteTex();
    const starTex = getStarFlareTex();

    shellSpecs.forEach((spec, idx) => {
      const col = palette[idx % palette.length];
      const hdrCol = makeHdrColor(col, 2.35);

      const rocketMat = new THREE.SpriteMaterial({
        map: glowTex,
        color: makeHdrColor(new THREE.Color(0xffe7a8), 2.4),
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      disposables.push(rocketMat);
      const rocketSprite = new THREE.Sprite(rocketMat);
      rocketSprite.scale.setScalar(0.16);
      group.add(rocketSprite);

      const flashMat = new THREE.SpriteMaterial({
        map: starTex,
        color: hdrCol,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      disposables.push(flashMat);
      const flashSprite = new THREE.Sprite(flashMat);
      flashSprite.position.set(spec.x, spec.y, spec.z);
      group.add(flashSprite);

      const positions = new Float32Array(sparkCount * 3);
      const colorsArr = new Float32Array(sparkCount * 3);
      const sparkDirs = new Float32Array(sparkCount * 3);
      const sparkSpeeds = new Float32Array(sparkCount);
      const goldenRatio = (1 + Math.sqrt(5)) / 2;

      for (let i = 0; i < sparkCount; i++) {
        // Fibonacci sphere distribution + organic jitter for realistic firework bouquet
        const theta = (2 * Math.PI * i) / goldenRatio + (Math.random() - 0.5) * 0.28;
        const phi = Math.acos(1 - (2 * (i + 0.5)) / sparkCount) + (Math.random() - 0.5) * 0.22;
        const dx = Math.sin(phi) * Math.cos(theta);
        const dy = Math.cos(phi);
        const dz = Math.sin(phi) * Math.sin(theta);
        sparkDirs[i * 3] = dx;
        sparkDirs[i * 3 + 1] = dy;
        sparkDirs[i * 3 + 2] = dz;
        sparkSpeeds[i] = 0.52 + Math.random() * 0.55;

        const accent = i % 5 === 0 ? palette[(idx + 1) % palette.length] : col;
        colorsArr[i * 3] = accent.r * 2.2;
        colorsArr[i * 3 + 1] = accent.g * 2.2;
        colorsArr[i * 3 + 2] = accent.b * 2.2;
      }

      const pGeo = new THREE.BufferGeometry();
      pGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      pGeo.setAttribute("color", new THREE.BufferAttribute(colorsArr, 3));
      disposables.push(pGeo);

      const pMat = new THREE.PointsMaterial({
        map: starTex,
        size: 0.19,
        vertexColors: true,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true,
        toneMapped: false,
      });
      disposables.push(pMat);
      const sparkPoints = new THREE.Points(pGeo, pMat);
      sparkPoints.frustumCulled = false;
      group.add(sparkPoints);

      const rGeo = new THREE.RingGeometry(0.12, 0.18, 32);
      disposables.push(rGeo);
      const rMat = new THREE.MeshBasicMaterial({
        color: hdrCol,
        transparent: true,
        opacity: 0,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      disposables.push(rMat);
      const ringMesh = new THREE.Mesh(rGeo, rMat);
      ringMesh.position.set(spec.x, spec.y, spec.z);
      group.add(ringMesh);

      shells.push({
        launchPos: new THREE.Vector3(spec.x * 0.55, 0.25, spec.z),
        burstPos: new THREE.Vector3(spec.x, spec.y, spec.z),
        delay: spec.delay,
        period: spec.period,
        rocketSprite,
        flashSprite,
        sparkPoints,
        sparkDirs,
        sparkSpeeds,
        ringMesh,
        color: col,
      });
    });

    const light = new THREE.PointLight(primary, 0, 7.5, 1.5);
    light.position.set(0, topY * 0.9, -0.8);
    group.add(light);

    return {
      def,
      style,
      group,
      mountWorldSpace: true,
      startTime: Number(def.startTime) || 0,
      endTime: Number(def.endTime) || 999,
      light,
      shells,
      dispose: () => {
        group.parent?.remove(group);
        for (const d of disposables) d.dispose();
      },
    };
  }

  // ── 2. VOLUMETRIC HDR ENERGY LASER / BEAM (e.g. Cyclops OPTIC BLAST!) ─────
  if (style === "beam") {
    const beamLen = 3.4;

    // Inner white-hot core cylinder extending along +Z from origin
    const coreGeo = new THREE.CylinderGeometry(0.028, 0.042, beamLen, 16, 1, true);
    coreGeo.rotateX(Math.PI / 2);
    coreGeo.translate(0, 0, beamLen * 0.5);
    disposables.push(coreGeo);
    const coreMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(
        1.8 + primary.r * 2.2,
        1.4 + primary.g * 1.4,
        1.4 + primary.b * 1.4
      ),
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    disposables.push(coreMat);
    const beamCore = new THREE.Mesh(coreGeo, coreMat);
    beamCore.frustumCulled = false;
    group.add(beamCore);

    // Outer vivid glowing plasma sheath
    const outerGeo = new THREE.CylinderGeometry(0.068, 0.145, beamLen, 20, 1, true);
    outerGeo.rotateX(Math.PI / 2);
    outerGeo.translate(0, 0, beamLen * 0.5);
    disposables.push(outerGeo);
    const outerMat = new THREE.MeshBasicMaterial({
      color: makeHdrColor(primary, 2.8),
      transparent: true,
      opacity: 0.62,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    disposables.push(outerMat);
    const beamOuter = new THREE.Mesh(outerGeo, outerMat);
    beamOuter.frustumCulled = false;
    group.add(beamOuter);

    // Muzzle star flare right at the visor/emitter origin
    const muzzleMat = new THREE.SpriteMaterial({
      map: getStarFlareTex(),
      color: makeHdrColor(primary, 3.0),
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    disposables.push(muzzleMat);
    const beamMuzzle = new THREE.Sprite(muzzleMat);
    beamMuzzle.scale.setScalar(0.38);
    beamMuzzle.position.set(0, 0, 0.04);
    group.add(beamMuzzle);

    // 4 animated shockwave energy rings streaking down the beam
    const beamRings: THREE.Mesh[] = [];
    const ringGeo = new THREE.TorusGeometry(0.085, 0.012, 8, 24);
    disposables.push(ringGeo);
    for (let r = 0; r < 4; r++) {
      const rMat = new THREE.MeshBasicMaterial({
        color: makeHdrColor(primary, 2.6),
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      });
      disposables.push(rMat);
      const rm = new THREE.Mesh(ringGeo, rMat);
      rm.frustumCulled = false;
      group.add(rm);
      beamRings.push(rm);
    }

    // Crackling sparks shooting along the beam
    const sparkCount = 28;
    const sparkPos = new Float32Array(sparkCount * 3);
    const beamSparkSeeds: Array<{
      phase: number;
      angle: number;
      rad: number;
      speed: number;
    }> = [];
    for (let i = 0; i < sparkCount; i++) {
      beamSparkSeeds.push({
        phase: Math.random(),
        angle: Math.random() * Math.PI * 2,
        rad: 0.04 + Math.random() * 0.13,
        speed: 1.6 + Math.random() * 1.4,
      });
    }
    const spGeo = new THREE.BufferGeometry();
    spGeo.setAttribute("position", new THREE.BufferAttribute(sparkPos, 3));
    disposables.push(spGeo);
    const spMat = new THREE.PointsMaterial({
      map: getGlowSpriteTex(),
      color: makeHdrColor(primary, 2.6),
      size: 0.11,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true,
      toneMapped: false,
    });
    disposables.push(spMat);
    const beamSparks = new THREE.Points(spGeo, spMat);
    beamSparks.frustumCulled = false;
    group.add(beamSparks);

    // Dynamic emitter point light illuminating the character's face & shoulders
    const light = new THREE.PointLight(primary, 3.2, 3.8, 1.8);
    light.position.set(0, 0, 0.18);
    group.add(light);

    return {
      def,
      style,
      group,
      mountWorldSpace: true,
      startTime: Number(def.startTime) || 0,
      endTime: Number(def.endTime) || 999,
      light,
      beamCore,
      beamOuter,
      beamMuzzle,
      beamRings,
      beamSparks,
      beamSparkSeeds,
      dispose: () => {
        group.parent?.remove(group);
        for (const d of disposables) d.dispose();
      },
    };
  }

  // ── 3. BURST / FLAME / AMBIENT VFX ────────────────────────────────────────
  const fullSpriteUrl = resolveSidecarUrl(baseUrl, def.spriteUrl);
  const realSpriteTex = fullSpriteUrl
    ? await loadVfxSpriteTexture(fullSpriteUrl, def.subImages, primary)
    : null;

  const isRootFx =
    !def.socketName ||
    ["root", "root_effect", "none"].includes(def.socketName.toLowerCase());
  const isHandFx = (def.socketName || "").toLowerCase().includes("hand");
  const isBurst = style === "burst";
  const count = isBurst ? 30 : isHandFx ? 16 : 26;

  const positions = new Float32Array(count * 3);
  const seeds: NonNullable<ActiveEmoteVfxInstance["seeds"]> = [];
  for (let i = 0; i < count; i++) {
    const angle = (i / count) * Math.PI * 2 + Math.random() * 0.55;
    const elev = (Math.random() - 0.35) * Math.PI * 0.7;
    const radius = isHandFx
      ? 0.04 + Math.random() * 0.14
      : isBurst
      ? 0.08 + Math.random() * 0.28
      : 0.32 + Math.random() * 0.56;
    const speed = isBurst
      ? 0.65 + Math.random() * 0.85
      : 0.5 + Math.random() * 0.85;
    const phase = Math.random();
    const maxH = isHandFx ? 0.28 : isBurst ? 0.6 : 1.8;
    seeds.push({
      angle,
      radius,
      speed,
      phase,
      maxH,
      dirX: Math.cos(angle) * Math.cos(elev),
      dirY: Math.sin(elev) + 0.18,
      dirZ: Math.sin(angle) * Math.cos(elev),
    });
  }

  const pGeo = new THREE.BufferGeometry();
  pGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  disposables.push(pGeo);

  const pMat = new THREE.PointsMaterial({
    color: realSpriteTex
      ? new THREE.Color(1.45, 1.45, 1.45)
      : makeHdrColor(primary, 2.2),
    map: realSpriteTex || (isBurst ? getStarFlareTex() : getGlowSpriteTex()),
    size: realSpriteTex
      ? isHandFx
        ? 0.15
        : 0.24
      : isBurst
      ? 0.15
      : isHandFx
      ? 0.1
      : 0.16,
    transparent: true,
    opacity: 0.92,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    sizeAttenuation: true,
    toneMapped: false,
  });
  disposables.push(pMat);
  const points = new THREE.Points(pGeo, pMat);
  points.frustumCulled = false;
  group.add(points);

  let flashSprite: THREE.Sprite | null = null;
  if (isBurst) {
    const fMat = new THREE.SpriteMaterial({
      map: getStarFlareTex(),
      color: makeHdrColor(primary, 2.6),
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    disposables.push(fMat);
    flashSprite = new THREE.Sprite(fMat);
    flashSprite.scale.setScalar(0.32);
    group.add(flashSprite);
  }

  let ring: THREE.Mesh | null = null;
  if ((isRootFx && !isBurst) || isBurst) {
    const rGeo = isBurst
      ? new THREE.RingGeometry(0.14, 0.19, 36)
      : new THREE.RingGeometry(0.48, 0.6, 48);
    if (!isBurst) rGeo.rotateX(-Math.PI / 2);
    disposables.push(rGeo);
    const rMat = new THREE.MeshBasicMaterial({
      color: makeHdrColor(primary, 1.85),
      transparent: true,
      opacity: 0.5,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    disposables.push(rMat);
    ring = new THREE.Mesh(rGeo, rMat);
    if (!isBurst) ring.position.y = 0.04;
    group.add(ring);
  }

  let light: THREE.PointLight | null = null;
  if (def.hasLight || isBurst || style === "flame") {
    light = new THREE.PointLight(primary, 1.4, 3.2, 1.8);
    group.add(light);
  }

  if (Array.isArray(def.locOffset) && def.locOffset.length >= 3) {
    group.position.set(def.locOffset[0], def.locOffset[1], def.locOffset[2]);
  }

  return {
    def,
    style,
    group,
    mountWorldSpace: false,
    startTime: Number(def.startTime) || 0,
    endTime: Number(def.endTime) || 999,
    light,
    points,
    ring,
    flashSprite,
    seeds,
    dispose: () => {
      group.parent?.remove(group);
      for (const d of disposables) d.dispose();
    },
  };
}

const _tmpV3 = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpLookTarget = new THREE.Vector3();

export function updateEmoteVfxInstance(
  vfx: ActiveEmoteVfxInstance,
  emoteTime: number,
  camera: THREE.Camera,
  beamOriginWorld: THREE.Vector3 | null,
  beamDirWorld: THREE.Vector3 | null
): void {
  const active =
    emoteTime >= vfx.startTime - 0.02 && emoteTime <= vfx.endTime + 0.08;
  vfx.group.visible = active;
  if (!active) {
    if (vfx.light) vfx.light.intensity = 0;
    return;
  }

  const age = Math.max(0, emoteTime - vfx.startTime);
  const fadeIn = Math.min(1, age / 0.12);
  const fadeOut =
    vfx.endTime < 900
      ? Math.min(1, Math.max(0, (vfx.endTime - emoteTime) / 0.28))
      : 1;
  const env = fadeIn * fadeOut;

  // ── Firework Simulation ───────────────────────────────────────────────────
  if (vfx.style === "firework" && vfx.shells) {
    let maxFlash = 0;
    let flashColor = vfx.shells[0]?.color;
    let flashPos = vfx.shells[0]?.burstPos;

    for (const sh of vfx.shells) {
      const tLocal = age - sh.delay;
      if (tLocal < 0) {
        sh.rocketSprite.visible = false;
        sh.flashSprite.visible = false;
        sh.sparkPoints.visible = false;
        sh.ringMesh.visible = false;
        continue;
      }

      const cycle = tLocal % sh.period;
      const launchDur = 0.42;
      const burstDur = 1.65;

      if (cycle < launchDur) {
        // Ascending shell streak
        const u = cycle / launchDur;
        const easeU = 1 - Math.pow(1 - u, 2.2);
        sh.rocketSprite.visible = true;
        sh.rocketSprite.position.lerpVectors(sh.launchPos, sh.burstPos, easeU);
        (sh.rocketSprite.material as THREE.SpriteMaterial).opacity =
          (0.35 + u * 0.65) * env;
        sh.rocketSprite.scale.setScalar(0.12 + u * 0.08);
        sh.flashSprite.visible = false;
        sh.sparkPoints.visible = false;
        sh.ringMesh.visible = false;
      } else if (cycle < launchDur + burstDur) {
        // Spherical starburst detonation!
        const bAge = cycle - launchDur;
        const bNorm = bAge / burstDur;
        sh.rocketSprite.visible = false;

        // Bright central detonation flash
        const flashEnv = Math.max(0, 1 - bNorm * 3.4);
        sh.flashSprite.visible = flashEnv > 0.01;
        if (sh.flashSprite.visible) {
          (sh.flashSprite.material as THREE.SpriteMaterial).opacity =
            flashEnv * 0.95 * env;
          sh.flashSprite.scale.setScalar(0.28 + (1 - flashEnv) * 0.72);
          if (flashEnv > maxFlash) {
            maxFlash = flashEnv;
            flashColor = sh.color;
            flashPos = sh.burstPos;
          }
        }

        // Expanding shockwave ring facing camera
        const ringEnv = Math.max(0, 1 - bNorm * 2.2);
        sh.ringMesh.visible = ringEnv > 0.01;
        if (sh.ringMesh.visible) {
          sh.ringMesh.quaternion.copy(camera.quaternion);
          const rs = 0.4 + bNorm * 3.6;
          sh.ringMesh.scale.setScalar(rs);
          (sh.ringMesh.material as THREE.MeshBasicMaterial).opacity =
            ringEnv * 0.48 * env;
        }

        // 46 radiating twinkling sparks with gravity droop
        sh.sparkPoints.visible = true;
        const posAttr = sh.sparkPoints.geometry.attributes
          .position as THREE.BufferAttribute;
        const arr = posAttr.array as Float32Array;
        const drag = 1 - Math.exp(-bAge * 2.4);
        const grav = 0.42 * bAge * bAge;
        const count = sh.sparkSpeeds.length;
        for (let i = 0; i < count; i++) {
          const dist = sh.sparkSpeeds[i] * 0.85 * drag;
          arr[i * 3] = sh.burstPos.x + sh.sparkDirs[i * 3] * dist;
          arr[i * 3 + 1] = sh.burstPos.y + sh.sparkDirs[i * 3 + 1] * dist - grav;
          arr[i * 3 + 2] = sh.burstPos.z + sh.sparkDirs[i * 3 + 2] * dist;
        }
        posAttr.needsUpdate = true;

        const twinkle = 0.82 + 0.18 * Math.sin(bAge * 36 + sh.delay * 10);
        const sparkAlpha = Math.pow(1 - bNorm, 1.35) * twinkle * env;
        (sh.sparkPoints.material as THREE.PointsMaterial).opacity = sparkAlpha;
        (sh.sparkPoints.material as THREE.PointsMaterial).size =
          0.14 + (1 - bNorm) * 0.1;
      } else {
        sh.rocketSprite.visible = false;
        sh.flashSprite.visible = false;
        sh.sparkPoints.visible = false;
        sh.ringMesh.visible = false;
      }
    }

    if (vfx.light) {
      vfx.light.intensity = maxFlash * 3.2 * env;
      if (flashColor) vfx.light.color.copy(flashColor);
      if (flashPos) vfx.light.position.copy(flashPos);
    }
    return;
  }

  // ── Volumetric HDR Laser / Beam Simulation ────────────────────────────────
  if (vfx.style === "beam") {
    if (beamOriginWorld && beamDirWorld) {
      vfx.group.position.copy(beamOriginWorld);
      _tmpLookTarget.copy(beamOriginWorld).add(beamDirWorld);
      vfx.group.lookAt(_tmpLookTarget);
    }

    const pulse = 1.0 + Math.sin(age * 48) * 0.16 + Math.cos(age * 23) * 0.08;
    const beamGrow = Math.min(1, age / 0.1);

    if (vfx.beamCore) {
      vfx.beamCore.scale.set(pulse * env, pulse * env, beamGrow);
      (vfx.beamCore.material as THREE.MeshBasicMaterial).opacity = 0.96 * env;
    }
    if (vfx.beamOuter) {
      const oPulse = 1.0 + Math.sin(age * 34 + 1.1) * 0.24;
      vfx.beamOuter.scale.set(oPulse * env, oPulse * env, beamGrow);
      (vfx.beamOuter.material as THREE.MeshBasicMaterial).opacity = 0.6 * env;
    }
    if (vfx.beamMuzzle) {
      const mScale = (0.34 + Math.sin(age * 52) * 0.08) * env;
      vfx.beamMuzzle.scale.setScalar(mScale);
      (vfx.beamMuzzle.material as THREE.SpriteMaterial).opacity = 0.96 * env;
    }
    if (vfx.beamRings) {
      const n = vfx.beamRings.length;
      for (let i = 0; i < n; i++) {
        const rm = vfx.beamRings[i];
        const u = (age * 3.6 + i / n) % 1.0;
        rm.position.set(0, 0, 0.12 + u * 2.9 * beamGrow);
        const s = 0.65 + u * 1.45;
        rm.scale.setScalar(s);
        (rm.material as THREE.MeshBasicMaterial).opacity =
          Math.sin(u * Math.PI) * 0.72 * env;
      }
    }
    if (vfx.beamSparks && vfx.beamSparkSeeds) {
      const posAttr = vfx.beamSparks.geometry.attributes
        .position as THREE.BufferAttribute;
      const arr = posAttr.array as Float32Array;
      for (let i = 0; i < vfx.beamSparkSeeds.length; i++) {
        const s = vfx.beamSparkSeeds[i];
        const u = (age * s.speed + s.phase) % 1.0;
        const a = s.angle + age * 8.0;
        const r = s.rad * (0.6 + u * 1.6);
        arr[i * 3] = Math.cos(a) * r;
        arr[i * 3 + 1] = Math.sin(a) * r;
        arr[i * 3 + 2] = u * 3.1 * beamGrow;
      }
      posAttr.needsUpdate = true;
      (vfx.beamSparks.material as THREE.PointsMaterial).opacity = 0.88 * env;
    }
    if (vfx.light) {
      vfx.light.intensity = (2.8 + Math.sin(age * 40) * 0.6) * env;
    }
    return;
  }

  // ── Burst / Flame / Ambient Simulation ────────────────────────────────────
  if (vfx.points && vfx.seeds) {
    const posAttr = vfx.points.geometry.attributes
      .position as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    const isBurst = vfx.style === "burst";
    const isFlame = vfx.style === "flame";

    for (let i = 0; i < vfx.seeds.length; i++) {
      const s = vfx.seeds[i];
      if (isBurst) {
        const life = (age * 1.45 + s.phase * 0.25) % 1.0;
        const r = s.radius * (0.35 + life * 2.4);
        arr[i * 3] = s.dirX * r;
        arr[i * 3 + 1] = s.dirY * r;
        arr[i * 3 + 2] = s.dirZ * r;
      } else if (isFlame) {
        const hNorm = (s.phase + age * s.speed * 0.85) % 1.0;
        const a = s.angle + age * 2.8;
        const r = s.radius * (1.0 - hNorm * 0.55);
        arr[i * 3] = Math.cos(a) * r;
        arr[i * 3 + 1] = 0.05 + hNorm * s.maxH;
        arr[i * 3 + 2] = Math.sin(a) * r;
      } else {
        const hNorm = (s.phase + age * s.speed * 0.44) % 1.0;
        const a = s.angle + age * (1.3 + s.speed * 0.45);
        const r = s.radius * (1.0 - hNorm * 0.35);
        arr[i * 3] = Math.cos(a) * r;
        arr[i * 3 + 1] = 0.08 + hNorm * s.maxH;
        arr[i * 3 + 2] = Math.sin(a) * r;
      }
    }
    posAttr.needsUpdate = true;
    (vfx.points.material as THREE.PointsMaterial).opacity = 0.9 * env;
  }

  if (vfx.flashSprite) {
    const pulse = Math.max(0, 1 - (age % 0.9) * 2.2);
    vfx.flashSprite.scale.setScalar(0.18 + (1 - pulse) * 0.38);
    (vfx.flashSprite.material as THREE.SpriteMaterial).opacity =
      pulse * 0.88 * env;
  }

  if (vfx.ring) {
    if (vfx.style === "burst") {
      vfx.ring.quaternion.copy(camera.quaternion);
      const u = (age * 1.4) % 1.0;
      vfx.ring.scale.setScalar(0.5 + u * 2.4);
      (vfx.ring.material as THREE.MeshBasicMaterial).opacity =
        (1 - u) * 0.55 * env;
    } else {
      const pulse = 1.0 + Math.sin(age * 5.2) * 0.14;
      vfx.ring.scale.set(pulse, 1, pulse);
      vfx.ring.rotation.z = age * 0.9;
      (vfx.ring.material as THREE.MeshBasicMaterial).opacity = 0.44 * env;
    }
  }

  if (vfx.light) {
    vfx.light.intensity =
      (vfx.style === "burst" ? 1.8 : 1.1) *
      (0.75 + 0.25 * Math.sin(age * 24)) *
      env;
  }
}

// ── Character Idle VFX Controller (Eye flames, Blaze fire, Auras) ────────────

interface CharVfxParticle {
  sprite: THREE.Sprite;
  tex: THREE.CanvasTexture | null;
  age: number;
  maxLife: number;
  baseSize: number;
  vel: THREE.Vector3;
  initialized: boolean;
  driftAngle: number;
}

interface CharVfxEmitter {
  bone: THREE.Object3D;
  isEye: boolean;
  cols: number;
  rows: number;
  totalFrames: number;
  coreSprite: THREE.Sprite | null;
  sharedAtlasTex: THREE.CanvasTexture | null;
  particles: CharVfxParticle[];
  phase: number;
}

export class CharacterVfxController {
  public readonly group = new THREE.Group();
  private emitters: CharVfxEmitter[] = [];
  private mountToken = 0;
  private clock = 0;

  constructor() {
    this.group.name = "character_idle_vfx";
  }

  public clear(): void {
    this.mountToken++;
    const seenTex = new Set<THREE.Texture>();
    for (const em of this.emitters) {
      if (em.coreSprite) {
        this.group.remove(em.coreSprite);
        (em.coreSprite.material as THREE.SpriteMaterial).dispose();
      }
      for (const p of em.particles) {
        this.group.remove(p.sprite);
        (p.sprite.material as THREE.SpriteMaterial).dispose();
      }
      if (em.sharedAtlasTex && !seenTex.has(em.sharedAtlasTex)) {
        seenTex.add(em.sharedAtlasTex);
        em.sharedAtlasTex.dispose();
      }
    }
    this.emitters = [];
  }

  public async mount(
    vfxDefs: ExportedCharacterVfx[] | undefined,
    baseUrl: string,
    findBoneFn: (candidates: string[]) => THREE.Object3D | null,
    fallbackNode: THREE.Object3D
  ): Promise<void> {
    this.clear();
    const myToken = this.mountToken;
    if (!Array.isArray(vfxDefs) || vfxDefs.length === 0) return;

    for (const def of vfxDefs) {
      const rawName = (def.name || "").toLowerCase();
      const spriteLow = (def.spriteUrl || "").toLowerCase();
      const isMint = rawName.includes("mint") || rawName.includes("elfmint");
      const isFire =
        rawName.includes("fire") ||
        rawName.includes("flame") ||
        rawName.includes("blaze") ||
        rawName.includes("ember");
      const cols =
        Array.isArray(def.subImages) && def.subImages[0] >= 1
          ? Math.round(def.subImages[0])
          : 1;
      const rows =
        Array.isArray(def.subImages) && def.subImages[1] >= 1
          ? Math.round(def.subImages[1])
          : 1;
      const rawTargets =
        Array.isArray(def.targetSockets) && def.targetSockets.length > 0
          ? def.targetSockets
          : [def.socketName || "root"];
      const hasEyeTarget =
        rawTargets.some((s) => (s || "").toLowerCase().includes("eye")) ||
        rawName.includes("eye");

      // Skip reactivity-only Niagara systems (inactive in lobby idle) and untextured generic
      // systems that would otherwise spawn giant fake glow orbs over faces/shoulders.
      const isIceKingFaceEyes = rawName.includes("iceking_faceeyes");
      if (
        rawName.includes("reactivity") ||
        rawName.includes("reactive") ||
        rawName.includes("badbear") ||
        rawName.includes("evilcowboy_stage03") ||
        (!def.spriteUrl && !isFire && !isMint && !isIceKingFaceEyes)
      ) {
        continue;
      }

      if (isIceKingFaceEyes) {
        const headBone = findBoneFn(["head", "Head"]) || fallbackNode;
        const makeEyeFlareTex = (): THREE.CanvasTexture => {
          const c = document.createElement("canvas");
          c.width = 64;
          c.height = 128;
          const ctx = c.getContext("2d")!;
          // Vertical electric-blue teardrop streak + bright cyan-white core near top
          const trail = ctx.createLinearGradient(32, 18, 32, 122);
          trail.addColorStop(0.0, "rgba(130,225,255,0.95)");
          trail.addColorStop(0.18, "rgba(24,140,255,0.90)");
          trail.addColorStop(0.65, "rgba(0,72,225,0.42)");
          trail.addColorStop(1.0, "rgba(0,28,160,0.0)");
          ctx.fillStyle = trail;
          ctx.beginPath();
          ctx.ellipse(32, 62, 11, 52, 0, 0, Math.PI * 2);
          ctx.fill();
          const core = ctx.createRadialGradient(32, 26, 1, 32, 26, 15);
          core.addColorStop(0.0, "rgba(235,252,255,1.0)");
          core.addColorStop(0.42, "rgba(80,195,255,0.95)");
          core.addColorStop(1.0, "rgba(0,90,255,0.0)");
          ctx.fillStyle = core;
          ctx.fillRect(0, 0, 64, 64);
          const tex = new THREE.CanvasTexture(c);
          tex.colorSpace = THREE.SRGBColorSpace;
          tex.needsUpdate = true;
          return tex;
        };
        const eyeTex = makeEyeFlareTex();
        for (const side of [-1, 1]) {
          const sMat = new THREE.SpriteMaterial({
            map: eyeTex,
            color: new THREE.Color(1.65, 1.85, 2.2),
            transparent: true,
            opacity: 0.98,
            depthTest: false,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          });
          const eyeSp = new THREE.Sprite(sMat);
          eyeSp.scale.set(0.046, 0.118, 1);
          eyeSp.renderOrder = 5;
          // Attach to the emitter group via a fixed-offset eye marker handled in update()
          this.group.add(eyeSp);
          this.emitters.push({
            bone: headBone,
            isEye: true,
            cols: 1,
            rows: 1,
            totalFrames: 1,
            coreSprite: eyeSp,
            sharedAtlasTex: eyeTex,
            particles: [],
            phase: side * 100.0, // encodes left/right (-1/+1) marker for IceKing hood eyes
          });
        }
        continue;
      }

      if (
        !hasEyeTarget &&
        !isFire &&
        !isMint &&
        cols * rows <= 1 &&
        (spriteLow.includes("trail") ||
          spriteLow.includes("ribbon") ||
          rawName.includes("gloss"))
      ) {
        continue;
      }

      const palette = resolveVfxPalette(def.name, def.color, def.colors);
      const tintColor = isMint
        ? new THREE.Color(0x16e86b)
        : isFire && (!def.color || def.color.length < 3)
        ? new THREE.Color(0xff5514)
        : palette[0];

      const fullSprite = resolveSidecarUrl(baseUrl, def.spriteUrl);
      const atlasCanvas = fullSprite
        ? await loadAnimatedSubUvAtlas(fullSprite, tintColor)
        : null;
      if (myToken !== this.mountToken) return;

      let sharedAtlasTex: THREE.CanvasTexture | null = null;
      if (atlasCanvas) {
        sharedAtlasTex = new THREE.CanvasTexture(atlasCanvas);
        sharedAtlasTex.colorSpace = THREE.SRGBColorSpace;
        sharedAtlasTex.wrapS = THREE.ClampToEdgeWrapping;
        sharedAtlasTex.wrapT = THREE.ClampToEdgeWrapping;
        sharedAtlasTex.needsUpdate = true;
      }

      const targets = rawTargets.slice(0, 4);
      for (const sName of targets) {
        const low = (sName || "").toLowerCase();
        const cands: string[] = [];
        if (low === "fx_eye_l" || low === "eye_l") {
          cands.push("l_eye", "facial_l_eye");
        } else if (low === "fx_eye_r" || low === "eye_r") {
          cands.push("r_eye", "facial_r_eye");
        } else {
          cands.push(low);
        }
        const bone = findBoneFn(cands);
        if (!bone && targets.length > 1) continue;
        const resolvedBone = bone || fallbackNode;
        const isEye = low.includes("eye") || rawName.includes("eye");

        let coreSprite: THREE.Sprite | null = null;
        if (isEye) {
          const coreMat = new THREE.SpriteMaterial({
            map: getGlowSpriteTex(),
            color: makeHdrColor(tintColor, 1.9),
            transparent: true,
            opacity: 0.9,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          });
          coreSprite = new THREE.Sprite(coreMat);
          coreSprite.scale.setScalar(0.058);
          coreSprite.renderOrder = 4;
          this.group.add(coreSprite);
        }

        const count = isEye ? 5 : 3;
        const particles: CharVfxParticle[] = [];
        for (let i = 0; i < count; i++) {
          let tex: THREE.CanvasTexture;
          if (sharedAtlasTex) {
            tex = sharedAtlasTex.clone();
            tex.repeat.set(1 / cols, 1 / rows);
            tex.needsUpdate = true;
          } else {
            tex = getGlowSpriteTex();
          }
          const sMat = new THREE.SpriteMaterial({
            map: tex,
            color: atlasCanvas
              ? new THREE.Color(1.4, 1.4, 1.4)
              : makeHdrColor(tintColor, 1.8),
            transparent: true,
            opacity: 0.88,
            depthWrite: false,
            blending: THREE.AdditiveBlending,
            toneMapped: false,
          });
          const sprite = new THREE.Sprite(sMat);
          sprite.renderOrder = 4;
          this.group.add(sprite);
          const maxLife = isEye
            ? 0.42 + Math.random() * 0.24
            : 0.55 + Math.random() * 0.35;
          particles.push({
            sprite,
            tex: atlasCanvas ? tex : null,
            age: (i / count) * maxLife,
            maxLife,
            baseSize: isEye
              ? 0.065 + Math.random() * 0.032
              : 0.14 + Math.random() * 0.08,
            vel: new THREE.Vector3(),
            initialized: false,
            driftAngle: Math.random() * Math.PI * 2,
          });
        }

        this.emitters.push({
          bone: resolvedBone,
          isEye,
          cols,
          rows,
          totalFrames: Math.max(1, cols * rows),
          coreSprite,
          sharedAtlasTex,
          particles,
          phase: Math.random() * Math.PI * 2,
        });
      }
    }
  }

  public update(dt: number, characterGroup: THREE.Object3D): void {
    if (this.emitters.length === 0) return;
    this.clock += dt;
    const clampedDt = Math.min(dt, 0.05);

    for (const em of this.emitters) {
      em.bone.getWorldPosition(_tmpV3);
      if (em.isEye && em.particles.length === 0 && Math.abs(em.phase) > 50 && em.coreSprite) {
        // Ice King glowing vertical electric-blue eyes anchored inside the dark hood.
        // Track the head bone's actual quaternion (Fortnite head local: +X=up, +Y=left, +Z=forward).
        const side = em.phase < 0 ? -1 : 1;
        em.bone.getWorldQuaternion(_tmpQuat);
        const up = new THREE.Vector3(1, 0, 0).applyQuaternion(_tmpQuat).normalize();
        const right = new THREE.Vector3(0, -1, 0).applyQuaternion(_tmpQuat).normalize();
        const fwd = new THREE.Vector3(0, 0, 1).applyQuaternion(_tmpQuat).normalize();
        _tmpV3
          .addScaledVector(right, side * 0.025)
          .addScaledVector(up, 0.032)
          .addScaledVector(fwd, 0.095);
        em.coreSprite.position.copy(_tmpV3);
        const pulse = 1.0 + Math.sin(this.clock * 4.5) * 0.04;
        em.coreSprite.scale.set(0.038 * pulse, 0.118 * pulse, 1);
        continue;
      }
      if (em.isEye) {
        characterGroup.getWorldQuaternion(_tmpQuat);
        const fwd = new THREE.Vector3(0, 0, 1)
          .applyQuaternion(_tmpQuat)
          .normalize();
        _tmpV3.addScaledVector(fwd, 0.018);
        if (em.coreSprite) {
          em.coreSprite.position.copy(_tmpV3);
          const pulse = 0.054 + Math.sin(this.clock * 11.0 + em.phase) * 0.01;
          em.coreSprite.scale.set(pulse * 1.15, pulse * 0.85, 1);
        }
      }

      for (const p of em.particles) {
        p.age += clampedDt;
        if (!p.initialized || p.age >= p.maxLife) {
          p.age = p.initialized ? p.age % p.maxLife : p.age;
          p.initialized = true;
          const spread = em.isEye ? 0.004 : 0.045;
          p.sprite.position.set(
            _tmpV3.x + (Math.random() - 0.5) * spread,
            _tmpV3.y + (Math.random() - 0.5) * spread,
            _tmpV3.z + (Math.random() - 0.5) * spread
          );
          const a = p.driftAngle + Math.random() * 0.5;
          if (em.isEye) {
            p.vel.set(
              Math.cos(a) * 0.042,
              0.22 + Math.random() * 0.14,
              Math.sin(a) * 0.042
            );
          } else {
            p.vel.set(
              Math.cos(a) * 0.12,
              0.42 + Math.random() * 0.32,
              Math.sin(a) * 0.12
            );
          }
        } else {
          p.sprite.position.addScaledVector(p.vel, clampedDt);
        }

        const t = Math.max(0, Math.min(1, p.age / p.maxLife));
        const env = Math.sin(t * Math.PI);
        const sc = p.baseSize * (0.65 + t * 0.85);
        p.sprite.scale.set(sc, sc * 1.35, 1);
        (p.sprite.material as THREE.SpriteMaterial).opacity =
          (em.isEye ? 0.9 : 0.82) * env;

        if (p.tex && em.totalFrames > 1) {
          const frame = Math.min(
            em.totalFrames - 1,
            Math.floor(t * em.totalFrames)
          );
          const col = frame % em.cols;
          const row = Math.floor(frame / em.cols);
          p.tex.offset.set(col / em.cols, 1 - (row + 1) / em.rows);
        }
      }
    }
  }
}
