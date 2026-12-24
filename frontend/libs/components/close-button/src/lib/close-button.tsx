import { XIcon } from "lucide-react";
import { twMerge } from "tailwind-merge";

interface CloseButtonProps {
  onClick: () => void;
  className?: string;
  size?: "sm" | "md" | "lg";
  /** The accessible name, "Close" by default; the icon has none of its own. */
  label?: string;
}

export const CloseButton = ({
  onClick,
  className,
  size = "md",
  label = "Close",
}: CloseButtonProps) => {
  const sizeClasses = {
    sm: "h-5 w-5 text-sm",
    md: "h-7 w-7 text-md",
    lg: "h-9 w-9 text-xl",
  };

  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      className={twMerge(
        "flex items-center justify-center rounded-[3px] bg-black/40 text-white/60 transition-colors hover:bg-white hover:text-black",
        sizeClasses[size],
        className,
      )}
    >
      <XIcon />
    </button>
  );
};

export default CloseButton;
