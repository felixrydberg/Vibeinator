import { cx, type CxOptions } from "class-variance-authority";
import { extendTailwindMerge } from "tailwind-merge";
const merge = extendTailwindMerge({ extend: { theme: { text: ["ui", "ui-sm", "chat"] } } });
export function cn(...values: CxOptions) {
  return merge(cx(...values));
}
