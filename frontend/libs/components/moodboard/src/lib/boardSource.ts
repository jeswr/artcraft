// AUTHORED-BY Claude Opus 5.6
import type { LucideIcon } from "lucide-react";

/** The host's other place to open a board from: an entry in the board menu and the empty state. */
export interface BoardSourceAction {
  label: string;
  icon: LucideIcon;
  onSelect: () => void;
}
