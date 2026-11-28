import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "spikes/**",
      "**/dist/**",
      "**/build/**",
      "**/node_modules/**",
      "**/coverage/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // DESIGN.md §11 adapter boundary: session/, pipeline/, and vad/ in apps/server
    // may import adapter interfaces from adapters/types.ts only, never vendor SDKs,
    // concrete vendor adapters, or adapters/factory.ts.
    files: [
      "apps/server/src/session/**/*.ts",
      "apps/server/src/pipeline/**/*.ts",
      "apps/server/src/vad/**/*.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "**/adapters/factory*",
                "**/adapters/stt/*",
                "**/adapters/llm/*",
                "**/adapters/tts/*",
                "**/adapters/fakes/*",
                "../adapters/factory*",
                "../adapters/stt/*",
                "../adapters/llm/*",
                "../adapters/tts/*",
                "../adapters/fakes/*",
              ],
              message:
                "Import interfaces from adapters/types.js only; concrete adapters and factory are forbidden here.",
            },
            {
              group: [
                "@deepgram/*",
                "groq-sdk",
                "@google/genai",
                "@google/generative-ai",
                "openai",
              ],
              message:
                "Vendor SDKs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
            },
          ],
        },
      ],
    },
  },
);
