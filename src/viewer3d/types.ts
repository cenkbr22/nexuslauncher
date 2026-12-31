export interface AnimeCelFix {
  colorLitUrl?: string | null;
  colorShadedUrl?: string | null;
  dflUrl?: string | null;
  sttUrl?: string | null;
  inkColor?: number[];
  wantsOutline?: boolean;
  shadingBias?: number;
  shadingWidth?: number;
  specColor?: number[];
  specIntensity?: number;
  specHardness?: number;
  rimExp?: number;
  shadedTint?: number[] | null;
  emissiveUrl?: string | null;
  starsMaskUrl?: string | null;
  starsMaskChannel?: number[] | null;
  starsTexUrl?: string | null;
  starsInvert?: boolean;
  lutDarken?: number;
  toonAtlasUrl?: string | null;
  toonIndex?: number;
  stickers?: {
    maskUrl?: string | null;
    items: Array<{
      url: string;
      offsetU: number;
      offsetV: number;
      scaleU: number;
      scaleV: number;
      colorLit: number[];
      colorShaded: number[];
    }>;
  } | null;
  firstClass?: {
    maskUrl: string;
    isCap?: boolean;
    skin?: number[] | null;
    skinTint?: number[] | null;
    upperR?: number[] | null;
    upperG?: number[] | null;
    upperB?: number[] | null;
    lowerR?: number[] | null;
    lowerG?: number[] | null;
    lowerB?: number[] | null;
    shoesR?: number[] | null;
    shoesG?: number[] | null;
    shoesB?: number[] | null;
    capR?: number[] | null;
    capG?: number[] | null;
    capB?: number[] | null;
  } | null;
  pencilTint?: {
    maskUrl: string;
    colorR?: number[] | null;
    colorG?: number[] | null;
    colorB?: number[] | null;
    colorSkin?: number[] | null;
  } | null;
}

export interface FlipbookFaceFix {
  eyesUrl?: string | null;
  mouthUrl?: string | null;
  browsUrl?: string | null;
  uvGlobalScale?: number[];
  eyesSubImages?: number;
  mouthSubImages?: number;
  browsSubImages?: number;
  eyesScale?: number;
  eyesShiftX?: number;
  eyesShiftY?: number;
  mouthScale?: number;
  mouthShiftX?: number;
  mouthShiftY?: number;
  browsScale?: number;
  browsShiftX?: number;
  browsShiftY?: number;
  mouthIndex?: number;
  eyeIndex?: number;
  browIndex?: number;
  mouthTint?: number[] | null;
  mouthEmissive?: boolean;
}

export interface HairCardsFix {
  color: number[];
  maskUrl?: string | null;
}

export interface EyeTeethFix {
  scleraUrl?: string | null;
  irisUrl?: string | null;
  useBakedEye?: boolean;
  useCloudyEye?: boolean;
  useCausticsComp?: boolean;
  useEmissiveEye?: boolean;
  enableHighlight?: boolean;
  disableEyeSpec?: boolean;
  cloudyEyeColor?: number[] | null;
  irisColorMult?: number[] | null;
  limbalRingColor?: number[] | null;
  scleraColorMult?: number[] | null;
  emissiveIrisTint?: number[] | null;
  emissiveIrisIntensity?: number;
  corneaSize?: number;
  irisScale?: number;
  causticsMult?: number;
  corneaRoughness?: number;
  highlightIntensity?: number;
}

export interface EyeShellFix {
  shadowMultiply?: number;
  topShadowRadius?: number;
  innerShadowRadius?: number;
  shadowTint?: number[];
}

export interface EyelashUdimFix {
  maskUrl: string;
  color?: number[];
}

export interface HideElementsFix {
  mask: number[];
  channel?: number[];
  maskG?: number[] | null;
  maskB?: number[] | null;
  preserveWhiteBody?: boolean;
  preserveBlueNonZero?: boolean;
}

export interface AnimeEyeFix {
  pupilUrl?: string | null;
  pupilUrlL?: string | null;
  pupilUrlR?: string | null;
  eyeMaskUrl?: string | null;
  fbMouthUrl?: string | null;
  fbEyeUrl?: string | null;
  fbBrowUrl?: string | null;
  usePupilMap?: boolean;
  useUv0?: boolean;
  mouthUseUv0?: boolean;
  browUseUv0?: boolean;
  pupilScaleDirect?: boolean;
  drawPupilWithFbEye?: boolean;
  uvRotate90?: boolean;
  eyeCenterX?: number | null;
  pupilVcMask?: boolean;
  mouthSolidTint?: boolean;
  irisColor?: number[] | null;
  scaleL?: number;
  scaleR?: number;
  offsetL?: number[];
  offsetR?: number[];
  pupilColor?: number[];
  eyeScaleX?: number;
  eyeScaleY?: number;
  eyeOffsetX?: number;
  eyeOffsetY?: number;
  eyeMirrorLeft?: boolean;
  eyeIndex?: number;
  eyeCols?: number;
  eyeRows?: number;
  eyeTint?: number[] | null;
  eyeEmissive?: boolean;
  mouthScaleX?: number;
  mouthScaleY?: number;
  mouthOffsetX?: number;
  mouthOffsetY?: number;
  mouthIndex?: number;
  mouthCols?: number;
  mouthRows?: number;
  mouthTint?: number[] | null;
  mouthEmissive?: boolean;
  browScaleX?: number;
  browScaleY?: number;
  browOffsetX?: number;
  browOffsetY?: number;
  browCols?: number;
  browRows?: number;
}

export interface HologramFix {
  baseColor?: number[];
  strokeColor?: number[];
}

export interface Uv2CompositeFix {
  diffuseUrl: string;
  alphaUrl: string;
  alphaChannel?: number[];
}

export interface SlurpLiquidFix {
  innerColor: number[];
  innerColorB?: number[] | null;
  outerColorA: number[];
  outerColorB: number[];
  scatterColor?: number[];
  eyeInnerColor?: number[] | null;
  eyeOuterColor?: number[] | null;
  mouthColor?: number[] | null;
  bubbleUrl?: string | null;
  maskUrl?: string | null;
  maskChannel?: number[] | null;
  isHead?: boolean;
  isOuterShell?: boolean;
  isHairGradient?: boolean;
  emissiveBoost?: number;
}

export interface RegionTintEntry {
  channel: number[];
  color: number[];
  preserveHighlight?: number;
  replace?: boolean;
}

export interface RegionTintFix {
  maskUrl: string;
  regions: RegionTintEntry[];
}

export interface ElasticSuitFix {
  patternUrl: string;
  maskUrl?: string | null;
  primaryColor: number[];
  secondaryColor: number[];
  accessoryColor: number[];
  primaryMaterial?: number[];
  secondaryMaterial?: number[];
  accessoryMaterial?: number[];
  primaryCloth?: number;
  secondaryCloth?: number;
  stickerUrl?: string | null;
  stickerPos?: number[] | null;
  stickerScale?: number[] | null;
  backStickerPos?: number[] | null;
  backStickerScale?: number[] | null;
}

export interface NeonTightSuitFix {
  maskUrl?: string | null;
  rampUrl?: string | null;
  stripeUrl?: string | null;
  brightness?: number;
  stripeEmissive?: number;
  metalRoughness?: number;
  isJumpStyle?: boolean;
}

export interface CosmicGalaxyFix {
  galaxyUrl: string;
  starsUrl?: string | null;
  fxMaskUrl?: string | null;
  fxMaskChannel?: number[] | null;
  edgeFresnel?: number[];
  fresnelExp?: number;
  galaxyTiling?: number;
  smallStarTiling?: number;
  brightStarTiling?: number;
  brightness?: number;
  isHead?: boolean;
}

export interface TranslucentGlassFix {
  tintColor: number[];
  rimColor: number[];
  thinFilmUrl?: string | null;
  diffuseUrl?: string | null;
  innerOpacity?: number;
  outerOpacity?: number;
  fresnelExp?: number;
  roughness?: number;
}

export interface VfxEnergyFix {
  colorA: number[];
  colorB: number[];
  noiseUrl?: string | null;
  maskUrl?: string | null;
  speed?: number;
  fresnelExp?: number;
  isAdditive?: boolean;
}

export interface VoidEnergyFix {
  coreColor: number[];
  nebulaColorA: number[];
  nebulaColorB: number[];
  rimColor: number[];
  emissiveColor?: number[];
  noiseUrl?: string | null;
  emissiveMapUrl?: string | null;
  fxMaskUrl?: string | null;
  aoUrl?: string | null;
  fresnelExp?: number;
}

export interface CrystalChromeFix {
  maskUrl: string;
  maskChannel?: number[] | null;
  secondaryMaskChannel?: number[] | null;
  gradientUrl: string;
  secondaryGradUrl?: string | null;
  thinFilmUrl?: string | null;
  metallic?: number;
  fresnelExp?: number;
  thinFilmIntensity?: number;
  isThinFilm?: boolean;
  isMetalLut?: boolean;
  rainbowShift?: boolean;
  isPlatinum?: boolean;
  isCustomColorThinFilm?: boolean;
  isEqualizerScreen?: boolean;
}

export interface SuperLevelFix {
  maskUrl?: string | null;
  mask2Url?: string | null;
  gradientUrl?: string | null;
  baseColor?: number[] | null;
  secondaryColor?: number[] | null;
  tertiaryColor?: number[] | null;
  emissiveColor?: number[] | null;
  accentColor?: number[] | null;
  hairColor?: number[] | null;
  hairColor2?: number[] | null;
  useDataColors?: boolean;
  isHairMat?: boolean;
  tier?: number;
  intensity?: number;
  channelRemap?: number[] | null;
  slMode?: number;
  invertBaseCover?: boolean;
  gradMix?: number;
}

export interface InfernoGlowFix {
  maskUrl?: string | null;
  noiseUrl?: string | null;
  gradientUrl?: string | null;
  coreColor?: number[] | null;
  edgeColor?: number[] | null;
  fullMesh?: boolean;
  intensity?: number;
}

export interface DfVisorFix {
  dfUrl: string;
  maskUrl?: string | null;
  maskChannel?: number[] | null;
  useUv1?: boolean;
  color?: number[] | null;
  uvOffsetX?: number;
  uvOffsetY?: number;
  distOffset?: number;
  scanlines?: boolean;
  intensity?: number;
}

export interface BlockStackFix {
  skinDiffuseUrl?: string | null;
  fxMaskUrl?: string | null;
  maskUrl?: string | null;
  colorR?: number[] | null;
  colorG?: number[] | null;
  skinTint?: number[] | null;
  useColorCustom?: boolean;
}

export interface PixiePartsFix {
  fxMaskUrl?: string | null;
  fx1MaskUrl?: string | null;
  aoMaskUrl?: string | null;
  mat1Color?: number[] | null;
  mat2Color?: number[] | null;
  mat3Color?: number[] | null;
  mat4Color?: number[] | null;
  mat5Color?: number[] | null;
  matMetal?: number[] | null;
  matRough?: number[] | null;
  energyColor1?: number[] | null;
  energyColor2?: number[] | null;
  energyIntensity?: number;
}

export interface SpriteCreatureFix {
  hasBodyTexture?: boolean;
  baseColorA?: number[] | null;
  baseColorB?: number[] | null;
  baseColorC?: number[] | null;
  innerGlowColor?: number[] | null;
  rimColor?: number[] | null;
  eyeUrl?: string | null;
  mouthUrl?: string | null;
  eyeRows?: number;
  eyeCols?: number;
  mouthRows?: number;
  mouthCols?: number;
  eyeScale?: number;
  eyeOffsetX?: number;
  eyeOffsetY?: number;
  mouthScale?: number;
  mouthOffsetX?: number;
  mouthOffsetY?: number;
}

export interface FpSurfaceFxFix {
  fxMaskUrl?: string | null;
  emissiveFxChannel?: number[] | null;
  emissiveCompMask?: number[] | null;
  emissiveFresnel?: boolean;
  emissiveFresnelPow?: number;
  emissiveFresnelInv?: boolean;
  clothFuzzChannel?: number[] | null;
  clothFuzzTint?: number[] | null;
  clothFuzzExp?: number;
  clothFuzzBlend?: number;
  silkChannel?: number[] | null;
  silkTint?: number[] | null;
  silkFresnel?: number;
  clearCoatChannel?: number[] | null;
  sequinChannel?: number[] | null;
  sequinCol1?: number[] | null;
  sequinCol2?: number[] | null;
  sequinSparkle?: number[] | null;
  sequinTile?: number;
  pulseFxUrl?: string | null;
  pulseLineColor?: number[] | null;
  pulseGradColor?: number[] | null;
  pulseCrop?: number[] | null;
}

export interface MaterialFix {
  emissiveMult?: number | null;
  emissiveColor?: number[] | null;
  emissiveUrl?: string | null;
  emissiveUVBox?: number[] | null;
  baseColorFactor?: number[] | null;
  roughnessValue?: number | null;
  metallicValue?: number | null;
  roughnessMult?: number | null;
  isHumanSkin?: boolean;
  isInvHullOutline?: boolean;
  isHiddenOverlay?: boolean;
  forceOpaque?: boolean;
  flipbookFace?: FlipbookFaceFix | null;
  hairCards?: HairCardsFix | null;
  eyeTeeth?: EyeTeethFix | null;
  eyeShell?: EyeShellFix | null;
  eyelashUdim?: EyelashUdimFix | null;
  eyelashCard?: EyelashUdimFix | null;
  diffuseUrl?: string | null;
  normalUrl?: string | null;
  forceBaseTextures?: boolean;
  srmUrl?: string | null;
  srmSwapGB?: boolean;
  uv2Composite?: Uv2CompositeFix | null;
  animeCel?: AnimeCelFix | null;
  skinBasecolorBakedUrl?: string | null;
  hideElements?: HideElementsFix | null;
  animeEye?: AnimeEyeFix | null;
  hologram?: HologramFix | null;
  slurpLiquid?: SlurpLiquidFix | null;
  regionTint?: RegionTintFix | null;
  elasticSuit?: ElasticSuitFix | null;
  neonTightSuit?: NeonTightSuitFix | null;
  cosmicGalaxy?: CosmicGalaxyFix | null;
  translucentGlass?: TranslucentGlassFix | null;
  vfxEnergy?: VfxEnergyFix | null;
  voidEnergy?: VoidEnergyFix | null;
  crystalChrome?: CrystalChromeFix | null;
  superLevel?: SuperLevelFix | null;
  infernoGlow?: InfernoGlowFix | null;
  dfVisor?: DfVisorFix | null;
  blockStack?: BlockStackFix | null;
  pixieParts?: PixiePartsFix | null;
  spriteCreature?: SpriteCreatureFix | null;
  fpSurfaceFx?: FpSurfaceFxFix | null;
  impulseColors?: {
    top: number[];
    pants: number[];
    scarf: number[];
    gloves: number[];
    socks: number[];
    boots: number[];
  } | null;
  imitatorFace?: {
    visorEmissiveUrl?: string | null;
    flipbookUrl?: string | null;
    faceTint?: number[];
    flipbookTint?: number[];
  } | null;
  skinBoostTint?: number[] | null;
  astroCoat?: {
    coatMaskUrl: string;
    noiseUrl?: string | null;
    panSpeed?: number[];
  } | null;
  gmapLayers?: {
    maskUrl: string;
    layer1Url?: string | null;
    layer2Url?: string | null;
    layer3Url?: string | null;
    layer4Url?: string | null;
    layer5Url?: string | null;
    useAlphaMask?: boolean;
    metalness?: number[];
    roughness?: number[];
  } | null;
}

export interface PartSocketAttachment {
  socketName?: string;
  targetSlot?: string;
  boneName?: string;
  locOffset?: number[];
  rotOffset?: number[];
  scale?: number[];
}

export interface PhysicsBoneDef {
  bone: string;
  parent?: string | null;
  source: "rb" | "ad" | "spring";
  swingLimitDeg: number;
  twistLimitDeg: number;
  stiffness: number;
  damping: number;
  linearDamping?: number | null;
  angularDamping?: number | null;
  gravityScale: number;
  windScale: number;
  radius: number;
  localTipOffset?: number[] | null;
}

export interface PhysicsColliderDef {
  bone: string;
  type: "capsule" | "sphere" | "plane";
  p0: number[];
  p1?: number[] | null;
  radius: number;
  inner?: boolean;
}

export interface PartPhysicsConfig {
  gravity?: number;
  bones: PhysicsBoneDef[];
  colliders: PhysicsColliderDef[];
}

export interface DnaFacialRigData {
  kind: "dna";
  source: string;
  rotOrder?: "XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX";
  joints: string[];
  rawControls: string[];
  psdCount: number;
  psds: number[][];
  rows: number[][];
}

export interface PoseFacialRigData {
  kind: "pose";
  source: string;
  poses: string[];
  bones: string[];
  entries: number[][];
}

export type FacialRigData = DnaFacialRigData | PoseFacialRigData;

export interface ShoeTransformDef {
  pos: number[];
  rot: number[];
  scale: number[];
}

export interface ShoeFittingData {
  scale: number;
  leftTransform?: ShoeTransformDef | null;
  rightTransform?: ShoeTransformDef | null;
}

export interface ExportedCosmeticPart {
  slot: string;
  mesh: string;
  url: string;
  materialFixes?: Record<string, MaterialFix>;
  attachTo?: PartSocketAttachment | null;
  physics?: PartPhysicsConfig | null;
  facialRigUrl?: string | null;
  morphWeights?: Record<string, number> | null;
  shoeFitting?: ShoeFittingData | null;
  isBackpack?: boolean;
  hidePlaceholderMesh?: boolean;
  isNiagaraBackBlingMesh?: boolean;
  isHoloMesh?: boolean;
  vfxBackBlingSprite?: {
    name: string;
    url: string;
    subImages?: number[];
  } | null;
}

export interface ExportedVariantPresetEntry {
  channelTag: string;
  optionTag: string;
}

export interface ExportedVariantOption {
  tag: string;
  name: string;
  isDefault: boolean;
  previewUrl?: string | null;
  swatchColor?: string | null;
  presetEntries?: ExportedVariantPresetEntry[] | null;
}

export interface ExportedVariantChannel {
  channelTag: string;
  channelName: string;
  isPreset?: boolean;
  options: ExportedVariantOption[];
}

export interface ExportedCharacterVfx {
  name: string;
  partSlot?: string;
  socketName?: string;
  targetSockets?: string[];
  spriteUrl?: string | null;
  subImages?: number[];
  color?: number[] | null;
  colors?: number[][] | null;
}

export interface ExportedLobbyPose {
  animPath: string | null;
  syncedBodyAnimPath?: string | null;
  fallbackAnimPath?: string | null;
  isCustomOverride: boolean;
  source: string;
  gender: string;
  bodyType: string;
}

export interface ExportedCosmeticPayload {
  id: string;
  type: string;
  assetPath: string;
  parts: ExportedCosmeticPart[];
  variants?: ExportedVariantChannel[];
  characterVfx?: ExportedCharacterVfx[];
  lobbyPose?: ExportedLobbyPose | null;
  kicksSupport?: { supported: boolean } | null;
  error?: string;
}

export interface ExportedAnimTrack {
  bone: string;
  pos?: number[] | null;
  rot?: number[] | null;
}

export interface ExportedAnimData {
  name: string;
  assetPath: string;
  duration: number;
  fps: number;
  numFrames: number;
  times: number[];
  curves?: Record<string, number[]> | null;
  tracks: ExportedAnimTrack[];
}

export interface EmoteSoundTrack {
  url: string;
  loopUrl?: string | null;
  variants?: string[] | null;
  startTime: number;
  loop: boolean;
  isFoley: boolean;
  volume?: number;
}

export interface EmotePropDef {
  name: string;
  socketName: string;
  startTime: number;
  duration: number;
  endTime: number;
  url: string;
  materialFixes?: Record<string, MaterialFix>;
  propAnimPath?: string | null;
  locOffset?: number[];
  rotOffset?: number[];
  scale?: number[];
}

export interface EmoteVfxDef {
  name: string;
  socketName: string;
  propName?: string | null;
  startTime: number;
  duration: number;
  endTime: number;
  locOffset?: number[];
  rotOffset?: number[];
  scale?: number[];
  spriteUrl?: string | null;
  subImages?: number[];
  color?: number[] | null;
  colors?: number[][] | null;
  effectStyle?: "firework" | "beam" | "burst" | "flame" | "ambient" | string;
  boundsMaxY?: number | null;
  hasLight?: boolean;
}

export interface ExportedEmotePayload {
  id: string;
  type: "emote";
  assetPath: string;
  animPath: string | null;
  femaleAnimPath?: string | null;
  isLooping: boolean;
  loopStartTime: number;
  hasSeparateLoop?: boolean;
  sounds?: EmoteSoundTrack[];
  props?: EmotePropDef[];
  vfx?: EmoteVfxDef[];
  error?: string;
}

export interface ExportedPickaxeSwingClip {
  name: string;
  path: string;
  femalePath?: string | null;
  duration: number;
}

export interface ExportedWeaponAttach {
  socketName: string;
  boneName: string;
  locOffset: number[];
  rotOffset: number[];
  scale?: number[];
}

export interface ExportedPickaxePayload {
  id: string;
  type: "pickaxe";
  assetPath: string;
  widPath?: string;
  primaryUrl: string;
  primaryMaterialFixes?: Record<string, MaterialFix>;
  primaryScale?: number[] | null;
  rightSocketName?: string | null;
  rightAttach?: ExportedWeaponAttach | null;
  offhandUrl?: string | null;
  offhandMaterialFixes?: Record<string, MaterialFix> | null;
  offhandScale?: number[] | null;
  offhandSocketName?: string | null;
  offhandAttach?: ExportedWeaponAttach | null;
  isDualWield: boolean;
  isOneHanded: boolean;
  isEmptyVfxOnlyMesh?: boolean;
  weaponCoreAnimation?: string | null;
  maleIdleAnimPath: string;
  femaleIdleAnimPath: string;
  idleNoiseAnimPath?: string | null;
  equipAnimPath?: string | null;
  swingClips: ExportedPickaxeSwingClip[];
  swingSound?: EmoteSoundTrack | null;
  equipSound?: EmoteSoundTrack | null;
  idleVfx?: ExportedCharacterVfx | null;
  error?: string;
}
