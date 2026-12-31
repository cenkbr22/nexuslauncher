import { Zap, Shield, Users, Crosshair, Scale } from "lucide-react";
import type { StwPowerBreakdown } from "../types";

interface PowerTierStyle {
  pillBg: string;
  pillBorder: string;
  boltColor: string;
  boltGlow: string;
  barFill: string;
  accentText: string;
  heroGlow: string;
  iconBoxBg: string;
  tierName: string;
}

function getPowerTierStyle(powerLevel: number): PowerTierStyle {
  if (powerLevel >= 130) {
    return {
      pillBg: "bg-gradient-to-r from-[#f59e0b]/22 via-[#eab308]/14 to-[#f59e0b]/10",
      pillBorder: "border-[#fbbf24]/45",
      boltColor: "text-[#fde047]",
      boltGlow: "drop-shadow-[0_0_6px_rgba(250,204,21,0.7)]",
      barFill: "bg-gradient-to-r from-[#f59e0b] to-[#fde047]",
      accentText: "text-[#fde047]",
      heroGlow:
        "radial-gradient(ellipse 60% 90% at 0% 0%, rgba(245, 158, 11, 0.16), transparent 70%)",
      iconBoxBg: "bg-[#f59e0b]/18 border-[#fbbf24]/40",
      tierName: "Üst Düzey",
    };
  }
  if (powerLevel >= 100) {
    return {
      pillBg: "bg-gradient-to-r from-[#0ea5e9]/24 via-[#38bdf8]/14 to-[#0284c7]/10",
      pillBorder: "border-[#38bdf8]/45",
      boltColor: "text-[#38bdf8]",
      boltGlow: "drop-shadow-[0_0_6px_rgba(56,189,248,0.75)]",
      barFill: "bg-gradient-to-r from-[#0284c7] to-[#38bdf8]",
      accentText: "text-[#7dd3fc]",
      heroGlow:
        "radial-gradient(ellipse 60% 90% at 0% 0%, rgba(14, 165, 233, 0.18), transparent 70%)",
      iconBoxBg: "bg-[#0ea5e9]/18 border-[#38bdf8]/40",
      tierName: "Dikiz Tepeler",
    };
  }
  if (powerLevel >= 70) {
    return {
      pillBg: "bg-gradient-to-r from-[#a855f7]/22 via-[#c084fc]/14 to-[#7c3aed]/10",
      pillBorder: "border-[#c084fc]/45",
      boltColor: "text-[#d8b4fe]",
      boltGlow: "drop-shadow-[0_0_6px_rgba(192,132,252,0.7)]",
      barFill: "bg-gradient-to-r from-[#9333ea] to-[#d8b4fe]",
      accentText: "text-[#d8b4fe]",
      heroGlow:
        "radial-gradient(ellipse 60% 90% at 0% 0%, rgba(168, 85, 247, 0.16), transparent 70%)",
      iconBoxBg: "bg-[#a855f7]/18 border-[#c084fc]/40",
      tierName: "Tekinli Vadi",
    };
  }
  if (powerLevel >= 40) {
    return {
      pillBg: "bg-gradient-to-r from-[#10b981]/22 via-[#34d399]/14 to-[#059669]/10",
      pillBorder: "border-[#34d399]/40",
      boltColor: "text-[#6ee7b7]",
      boltGlow: "drop-shadow-[0_0_6px_rgba(52,211,153,0.65)]",
      barFill: "bg-gradient-to-r from-[#059669] to-[#34d399]",
      accentText: "text-[#6ee7b7]",
      heroGlow:
        "radial-gradient(ellipse 60% 90% at 0% 0%, rgba(16, 185, 129, 0.15), transparent 70%)",
      iconBoxBg: "bg-[#10b981]/18 border-[#34d399]/35",
      tierName: "Kalaslı",
    };
  }
  return {
    pillBg: "bg-gradient-to-r from-[#60a5fa]/18 via-[#93c5fd]/10 to-white/[0.04]",
    pillBorder: "border-[#93c5fd]/35",
    boltColor: "text-[#93c5fd]",
    boltGlow: "drop-shadow-[0_0_5px_rgba(147,197,253,0.55)]",
    barFill: "bg-gradient-to-r from-[#3b82f6] to-[#93c5fd]",
    accentText: "text-[#bfdbfe]",
    heroGlow:
      "radial-gradient(ellipse 60% 90% at 0% 0%, rgba(96, 165, 250, 0.14), transparent 70%)",
    iconBoxBg: "bg-[#60a5fa]/16 border-[#93c5fd]/35",
    tierName: "Taşlıorman",
  };
}

function buildTooltip(power: StwPowerBreakdown): string {
  const lines = [
    `Güç Seviyesi: ${power.power_level.toFixed(2)} (%${power.progress_pct} → ${
      power.power_level_int + 1
    })`,
    `Ana Üs (%58): ${power.homebase_rating.toFixed(2)}`,
    `Kahraman Dizilimi (%21): ${power.commander_loadout_rating.toFixed(2)}`,
    `Çanta / Silah (%21): ${power.backpack_rating.toFixed(2)}`,
  ];
  if (power.rating_delta >= 0.01) {
    lines.push(`Denge Farkı: -${power.rating_delta.toFixed(2)}`);
  }
  return lines.join("\n");
}

function splitPowerParts(power: StwPowerBreakdown): {
  whole: number;
  frac: string;
} {
  const fixed = Math.max(0, power.power_level).toFixed(2);
  const [w, f] = fixed.split(".");
  return { whole: Number(w), frac: f ?? "00" };
}

interface StwPowerBadgeProps {
  power: StwPowerBreakdown;
  size?: "xs" | "sm" | "md";
  showDecimal?: boolean;
  onClick?: () => void;
  className?: string;
}

export function StwPowerBadge({
  power,
  size = "md",
  showDecimal,
  onClick,
  className = "",
}: StwPowerBadgeProps) {
  const tier = getPowerTierStyle(power.power_level);
  const { whole, frac } = splitPowerParts(power);
  const pct = Math.max(0, Math.min(100, power.progress_pct));
  const withDecimal = showDecimal ?? size !== "xs";
  const tooltip = buildTooltip(power);

  if (size === "xs") {
    const content = (
      <span
        title={tooltip}
        className={`inline-flex items-center gap-0.5 px-1.5 py-[1px] rounded-[5px] border ${tier.pillBg} ${tier.pillBorder} text-white font-bold text-[10.5px] leading-tight tabular-nums shrink-0 select-none ${className}`}
      >
        <Zap
          className={`w-2.5 h-2.5 fill-current shrink-0 ${tier.boltColor}`}
          strokeWidth={2.2}
        />
        <span>{whole}</span>
      </span>
    );
    return content;
  }

  const isMd = size === "md";
  const inner = (
    <>
      <span className="inline-flex items-baseline gap-1 relative z-10">
        <Zap
          className={`${
            isMd ? "w-3.5 h-3.5" : "w-3 h-3"
          } fill-current shrink-0 self-center ${tier.boltColor} ${tier.boltGlow}`}
          strokeWidth={2.2}
        />
        <span
          className={`${
            isMd ? "text-[13.5px]" : "text-[12px]"
          } font-extrabold tracking-[-0.02em] text-white leading-none tabular-nums`}
        >
          {whole}
        </span>
        {withDecimal && (
          <span
            className={`${
              isMd ? "text-[10.5px]" : "text-[9.5px]"
            } font-semibold text-white/65 leading-none tabular-nums -ml-0.5`}
          >
            .{frac}
          </span>
        )}
      </span>
      {/* Sleek bottom progress bar toward next Power Level */}
      <span className="absolute inset-x-0 bottom-0 h-[2px] bg-black/35 overflow-hidden">
        <span
          className={`block h-full ${tier.barFill} transition-all duration-300`}
          style={{ width: `${pct}%` }}
        />
      </span>
    </>
  );

  const baseClasses = `relative overflow-hidden inline-flex items-center ${
    isMd ? "h-[26px] px-2.5 pb-[2px] rounded-[7px]" : "h-[22px] px-2 pb-[2px] rounded-[6px]"
  } border ${tier.pillBg} ${tier.pillBorder} shadow-[0_1px_10px_rgba(0,0,0,0.28)] shrink-0 select-none ${
    onClick ? "cursor-pointer hover:brightness-115 transition-all" : ""
  } ${className}`;

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        title={tooltip}
        className={baseClasses}
      >
        {inner}
      </button>
    );
  }

  return (
    <span title={tooltip} className={baseClasses}>
      {inner}
    </span>
  );
}

interface StwPowerHeroCardProps {
  power: StwPowerBreakdown;
  commanderLevel?: number;
}

export function StwPowerHeroCard({
  power,
  commanderLevel,
}: StwPowerHeroCardProps) {
  const tier = getPowerTierStyle(power.power_level);
  const { whole, frac } = splitPowerParts(power);
  const pct = Math.max(0, Math.min(100, power.progress_pct));
  const totalFort =
    power.fort_fortitude +
    power.fort_offense +
    power.fort_resistance +
    power.fort_technology;

  return (
    <section
      className="relative overflow-hidden rounded-[12px] bg-[#13141b] border border-white/[0.08] p-5"
      style={{ backgroundImage: tier.heroGlow }}
    >
      <div className="flex flex-col lg:flex-row lg:items-center gap-5">
        {/* Left: Primary Power Level Showcase */}
        <div className="flex items-center gap-4 lg:min-w-[270px] shrink-0">
          <div
            className={`w-14 h-14 rounded-[12px] border ${tier.iconBoxBg} flex items-center justify-center shrink-0 shadow-[0_4px_20px_rgba(0,0,0,0.3)]`}
          >
            <Zap
              className={`w-7 h-7 fill-current ${tier.boltColor} ${tier.boltGlow}`}
              strokeWidth={2}
            />
          </div>

          <div className="flex-1 min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[#9b9fae]">
                Güç Seviyesi
              </span>
              <span
                className={`text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/[0.06] border border-white/[0.08] ${tier.accentText}`}
              >
                {tier.tierName}
              </span>
            </div>

            <div className="flex items-baseline gap-1 mt-1">
              <span className="text-[36px] font-extrabold tracking-[-0.03em] text-white leading-none tabular-nums">
                {whole}
              </span>
              <span className="text-[17px] font-semibold text-white/55 leading-none tabular-nums">
                .{frac}
              </span>
              {commanderLevel !== undefined && commanderLevel > 0 && (
                <span className="ml-2 text-[11.5px] text-[#787b8a] tabular-nums">
                  · Komutan Sv. {commanderLevel}
                </span>
              )}
            </div>

            <div className="mt-2.5 space-y-1">
              <div className="w-full max-w-[220px] h-1.5 rounded-full bg-white/[0.08] overflow-hidden">
                <div
                  className={`h-full rounded-full ${tier.barFill} transition-all duration-300`}
                  style={{ width: `${pct}%` }}
                />
              </div>
              <div className="flex items-center justify-between max-w-[220px] text-[10.5px] text-[#8a8d9e] tabular-nums">
                <span>
                  PL {power.power_level_int} → {power.power_level_int + 1}
                </span>
                <span className="font-semibold text-[#d4d6e0]">%{pct}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Right: Formula Breakdown Grid */}
        <div className="flex-1 grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="rounded-[9px] bg-[#0d0e14]/85 border border-white/[0.06] px-3.5 py-2.5">
            <div className="flex items-center justify-between text-[10.5px] text-[#787b8a]">
              <span className="inline-flex items-center gap-1">
                <Shield className="w-3 h-3 text-[#38bdf8]" />
                Ana Üs
              </span>
              <span className="font-medium text-[#9b9fae]">%58</span>
            </div>
            <div className="text-[18px] font-bold text-[#f4f4f6] tabular-nums mt-1">
              {power.homebase_rating.toFixed(2)}
            </div>
            <div className="text-[10.5px] text-[#6d7080] tabular-nums mt-0.5 truncate">
              {totalFort.toLocaleString("tr-TR")} FORT
            </div>
          </div>

          <div className="rounded-[9px] bg-[#0d0e14]/85 border border-white/[0.06] px-3.5 py-2.5">
            <div className="flex items-center justify-between text-[10.5px] text-[#787b8a]">
              <span className="inline-flex items-center gap-1">
                <Users className="w-3 h-3 text-[#c084fc]" />
                Kahraman
              </span>
              <span className="font-medium text-[#9b9fae]">%21</span>
            </div>
            <div className="text-[18px] font-bold text-[#f4f4f6] tabular-nums mt-1">
              {power.commander_loadout_rating.toFixed(2)}
            </div>
            <div className="text-[10.5px] text-[#6d7080] mt-0.5 truncate">
              Komutan + 5 Destek
            </div>
          </div>

          <div className="rounded-[9px] bg-[#0d0e14]/85 border border-white/[0.06] px-3.5 py-2.5">
            <div className="flex items-center justify-between text-[10.5px] text-[#787b8a]">
              <span className="inline-flex items-center gap-1">
                <Crosshair className="w-3 h-3 text-[#fbbf24]" />
                Çanta / Silah
              </span>
              <span className="font-medium text-[#9b9fae]">%21</span>
            </div>
            <div className="text-[18px] font-bold text-[#f4f4f6] tabular-nums mt-1">
              {power.backpack_rating.toFixed(2)}
            </div>
            <div className="text-[10.5px] text-[#6d7080] mt-0.5 truncate">
              En güçlü 3 silah
            </div>
          </div>

          <div className="rounded-[9px] bg-[#0d0e14]/85 border border-white/[0.06] px-3.5 py-2.5">
            <div className="flex items-center justify-between text-[10.5px] text-[#787b8a]">
              <span className="inline-flex items-center gap-1">
                <Scale className="w-3 h-3 text-[#94a3b8]" />
                Denge Farkı
              </span>
              <span className="font-medium text-[#9b9fae]">%24</span>
            </div>
            <div
              className={`text-[18px] font-bold tabular-nums mt-1 ${
                power.rating_delta >= 0.05
                  ? "text-[#fbbf24]"
                  : "text-[#86efac]"
              }`}
            >
              {power.rating_delta >= 0.01
                ? `-${power.rating_delta.toFixed(2)}`
                : "0.00"}
            </div>
            <div className="text-[10.5px] text-[#6d7080] mt-0.5 truncate">
              {power.rating_delta >= 0.05 ? "Ana Üs / Ekipman" : "Dengeli"}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
