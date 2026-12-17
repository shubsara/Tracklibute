import type { TodayTone } from "@/domain/today/today";

const STYLE: Record<TodayTone, string> = {
  risk: "bg-risk-bg text-risk-fg",
  attention: "bg-attention-bg text-attention-fg",
};
const LABEL: Record<TodayTone, string> = { risk: "At risk", attention: "Needs attention" };

/** Status chip. Always carries a text label, never colour alone. */
export function ToneChip({ tone }: { tone: TodayTone }) {
  return <span className={`inline-flex shrink-0 items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${STYLE[tone]}`}>{LABEL[tone]}</span>;
}

export const TONE_EDGE: Record<TodayTone, string> = { risk: "border-risk-edge", attention: "border-attention-edge" };
export const TONE_BOX: Record<TodayTone, string> = {
  risk: "bg-risk-bg text-risk-fg border-risk-edge",
  attention: "bg-attention-bg text-attention-fg border-attention-edge",
};
