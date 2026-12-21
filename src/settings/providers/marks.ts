import { badge, type ModelMark } from "../../ui/modelMarks";

// Additional geometric badges for the provider and model catalogues.
export const EXTRA_MARKS: Record<string, ModelMark> = {
  nous: badge("Nous Research", "M3 9l9-5 9 5-9 5zM3 15l9 5 9-5"),
  anthropic: badge("Anthropic", "M4 5h16v6H4zM4 17h6m5 0h5"),
  minimax: badge("MiniMax", "M3 12h5V5h8v14h5"),
  nvidia: badge("NVIDIA", "M5 5h14v14H5zM9 9h6v6H9z"),
  tencent: badge("Tencent", "M4 4v16h16M9 14l5-6 6 6"),
  stepfun: badge("StepFun", "M3 18h6v-6h6V6h6"),
  xiaomi: badge("Xiaomi MiMo", "M4 5h16M4 19h16M8 10v4m8-4v4"),
  upstage: badge("Upstage", "M4 18l8-13 8 13zM12 14v4"),
  sakana: badge("Sakana AI", "M4 6h9l7 6-7 6H4l7-6z"),
};