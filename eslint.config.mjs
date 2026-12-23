import { builtinModules } from "node:module";
import js from "@eslint/js";
import tseslint from "typescript-eslint";

const bareNodeBuiltins = builtinModules.filter((m) => !m.startsWith("node:"));

export default tseslint.config(
  {
    ignores: [
      "spikes/**",
      "**/dist/**",
      "**/build/**",
      "**/node_modules/**",
      "**/coverage/**",
      // Workflow scripts run inside an async function of the Workflow tool:
      // they use a top-level `return` and the globals agent, parallel, phase, log, args.
      ".claude/workflows/**",
      // Private notes and the run folders of the orchestrate workflow. The folder is in
      // .gitignore, but ESLint does not read .gitignore, and agents write scripts there.
      "handoff/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // DESIGN.md §11 adapter boundary: vendor SDKs and provider URLs are
    // restricted to apps/server/src/adapters/<kind>/<vendor>.ts.
    files: ["apps/server/src/**/*.ts"],
    ignores: ["apps/server/src/adapters/*/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "@deepgram/*",
                "groq-sdk",
                "openai",
                "@google/genai",
                "@google/generative-ai",
                "undici",
                "onnxruntime-node",
              ],
              message:
                "Vendor SDKs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "Literal[value=/deepgram\\.com|groq\\.com|generativelanguage\\.googleapis\\.com/]",
          message:
            "Provider URLs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
        },
        {
          selector:
            "TemplateElement[value.raw=/deepgram\\.com|groq\\.com|generativelanguage\\.googleapis\\.com/]",
          message:
            "Provider URLs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
        },
      ],
    },
  },
  {
    // DESIGN.md §11 adapter boundary: session/, pipeline/, and vad/ in apps/server
    // may import adapter interfaces from adapters/types.ts only, never concrete
    // vendor adapters or adapters/factory.ts.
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
                "openai",
                "@google/genai",
                "@google/generative-ai",
                "undici",
                "onnxruntime-node",
              ],
              message:
                "Vendor SDKs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
            },
          ],
        },
      ],
    },
  },
  {
    // DESIGN.md §3 purity guard: session/ (except runtime.ts and manager.ts) must
    // remain pure with no I/O, timers, clocks, globals, or non-type adapter imports.
    files: ["apps/server/src/session/**/*.ts"],
    ignores: [
      "apps/server/src/session/runtime.ts",
      "apps/server/src/session/manager.ts",
    ],
    rules: {
      "no-restricted-imports": "off",
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: bareNodeBuiltins.map((mod) => ({
            name: mod,
            message:
              "Node builtins are forbidden in pure session/ modules; perform I/O in session/runtime.ts.",
          })),
          patterns: [
            {
              group: ["node:*"],
              message:
                "Node builtins are forbidden in pure session/ modules; perform I/O in session/runtime.ts.",
            },
            {
              group: [
                "ws",
                "ws/*",
                "fastify",
                "fastify/*",
                "@fastify/*",
                "undici",
                "undici/*",
              ],
              message:
                "Network and server packages are forbidden in pure session/ modules.",
            },
            {
              group: [
                "@deepgram/*",
                "groq-sdk",
                "openai",
                "@google/genai",
                "@google/generative-ai",
                "undici",
                "onnxruntime-node",
              ],
              message:
                "Vendor SDKs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
            },
            {
              group: [
                "../adapters/**",
                "**/adapters/**",
                "!../adapters/types.js",
                "!../adapters/types.ts",
                "!../adapters/types",
              ],
              message:
                "Import only type-only contracts from ../adapters/types.js in session/.",
            },
            {
              group: [
                "../adapters/types",
                "../adapters/types.js",
                "../adapters/types.ts",
              ],
              allowTypeImports: true,
              message:
                "Only type-only imports from ../adapters/types.js are allowed in session/.",
            },
            {
              group: [
                "../echo/*",
                "../echo/**",
                "../app",
                "../app.*",
                "../app/*",
                "../main",
                "../main.*",
                "../main/*",
              ],
              message:
                "session/ must not import echo, app, or main modules.",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        {
          name: "setTimeout",
          message: "Timers are forbidden in pure session/ modules; emit schedule_timeout effects instead.",
        },
        {
          name: "setInterval",
          message: "Timers are forbidden in pure session/ modules.",
        },
        {
          name: "clearTimeout",
          message: "Timers are forbidden in pure session/ modules; emit cancel_timeout effects instead.",
        },
        {
          name: "clearInterval",
          message: "Timers are forbidden in pure session/ modules.",
        },
        {
          name: "setImmediate",
          message: "Timers are forbidden in pure session/ modules.",
        },
        {
          name: "queueMicrotask",
          message: "Async scheduling is forbidden in pure session/ modules.",
        },
        {
          name: "performance",
          message: "Clocks are forbidden in pure session/ modules; use event.at.",
        },
        {
          name: "crypto",
          message: "crypto is forbidden in pure session/ modules.",
        },
        {
          name: "fetch",
          message: "Network I/O is forbidden in pure session/ modules.",
        },
        {
          name: "process",
          message: "process global is forbidden in pure session/ modules.",
        },
      ],
      "no-restricted-properties": [
        "error",
        {
          object: "Date",
          property: "now",
          message: "Date.now() is forbidden in pure session/ modules; use event.at.",
        },
        {
          object: "Math",
          property: "random",
          message: "Math.random() is forbidden in pure session/ modules.",
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "Literal[value=/deepgram\\.com|groq\\.com|generativelanguage\\.googleapis\\.com/]",
          message:
            "Provider URLs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
        },
        {
          selector:
            "TemplateElement[value.raw=/deepgram\\.com|groq\\.com|generativelanguage\\.googleapis\\.com/]",
          message:
            "Provider URLs are restricted to apps/server/src/adapters/<kind>/<vendor>.ts.",
        },
        {
          selector: "NewExpression[callee.name='Date']",
          message: "new Date(...) is forbidden in pure session/ modules.",
        },
      ],
    },
  },
);
