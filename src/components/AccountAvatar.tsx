import { useEffect, useState } from "react";
import type { AccountSummary } from "../types";

interface AccountAvatarProps {
  account: Pick<
    AccountSummary,
    "display_name" | "avatar_url" | "skin_featured_url" | "rarity_color"
  >;
  size?: "xs" | "sm" | "md" | "lg" | "xl";
  preferFeatured?: boolean;
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<AccountAvatarProps["size"]>, string> = {
  xs: "w-5 h-5 text-[10px] rounded-[5px]",
  sm: "w-7 h-7 text-xs rounded-[6px]",
  md: "w-9 h-9 text-sm rounded-[7px]",
  lg: "w-12 h-12 text-base rounded-[8px]",
  xl: "w-20 h-20 text-2xl rounded-[10px]",
};

export function AccountAvatar({
  account,
  size = "md",
  preferFeatured = false,
  className = "",
}: AccountAvatarProps) {
  const src = preferFeatured
    ? account.skin_featured_url || account.avatar_url
    : account.avatar_url;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [src]);

  const sizeClass = SIZE_CLASSES[size];

  if (src && !failed) {
    return (
      <div
        className={`relative shrink-0 overflow-hidden bg-[#23232a] ${sizeClass} ${className}`}
        style={{
          boxShadow: account.rarity_color
            ? `inset 0 0 0 1px ${account.rarity_color}55`
            : "inset 0 0 0 1px rgba(255,255,255,0.09)",
        }}
      >
        <img
          src={src}
          alt={account.display_name}
          onError={() => setFailed(true)}
          className="w-full h-full object-cover object-top"
        />
      </div>
    );
  }

  return (
    <div
      className={`shrink-0 bg-[#24242b] border border-white/[0.08] text-[#e4e4ea] font-semibold flex items-center justify-center uppercase ${sizeClass} ${className}`}
    >
      {account.display_name.charAt(0)}
    </div>
  );
}
