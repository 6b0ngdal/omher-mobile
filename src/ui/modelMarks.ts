export interface ModelMark {
  title: string;
  viewBox: string;
  body: string;
}

// Original geometric badges. Only the static paths below go into inline SVG markup.
export function badge(title: string, path: string): ModelMark {
  return {
    title,
    viewBox: "0 0 24 24",
    body: `<path d="${path}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  };
}

export const MODEL_MARKS: Record<string, ModelMark> = {
  claude: badge("Claude", "M3 15l5-8 5 8 4-6 4 6M6 19h12"),
  openai: badge("OpenAI", "M4 5h16v14H4zM9 10l3 3 3-3"),
  gemini: badge("Gemini", "M4 5h6v14H4zM15 5h5v14h-5z"),
  deepseek: badge("DeepSeek", "M3 7l9 5 9-5M3 13l9 5 9-5"),
  grok: badge("Grok", "M4 18V6h6v12h10V6h-5"),
  kimi: badge("Kimi", "M4 18V7l8-4 8 4v11M9 18v-6h6v6"),
  zhipu: badge("GLM", "M4 5h16M4 12h10M4 19h16"),
  qwen: badge("Qwen", "M12 3l9 9-9 9-9-9zM10 12h4"),
  mistral: badge("Mistral", "M4 17V9m5 8V5m6 12V9m5 8V5"),
  meta: badge("Llama", "M4 19V5h16v14zM4 12h16M12 5v14"),
  ollama: badge("Ollama", "M3 7h18v10H3zM8 12h1m6 0h1"),
  openrouter: badge("OpenRouter", "M4 12h6l6-7h4M10 12l6 7h4"),
};