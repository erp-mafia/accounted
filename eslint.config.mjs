import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": ["warn", {
        argsIgnorePattern: "^_",
        varsIgnorePattern: "^_",
        destructuredArrayIgnorePattern: "^_",
      }],
    },
  },
  // eslint-plugin-react-hooks 7 (pulled in by eslint-config-next) ships new
  // React Compiler-powered rules at error severity. ~33 legacy components
  // predate them; refactoring those effects is behavior-sensitive work that
  // happens per component, not in a lint sweep. Same pattern as no-console
  // below: warn (not error) until the legacy sites are migrated, then flip
  // each rule back to "error" so the floor is enforced. New violations still
  // surface as warnings in every lint run and PR review.
  {
    rules: {
      "react-hooks/set-state-in-effect": "warn",
      "react-hooks/static-components": "warn",
      "react-hooks/purity": "warn",
      "react-hooks/preserve-manual-memoization": "warn",
    },
  },
  // No raw console.* in lib/ or app/api/. Use createLogger from @/lib/logger
  // so log lines carry requestId + structured context. lib/logger.ts and
  // app/api/log/route.ts are the two intentional exemptions because they ARE
  // the logger plumbing.
  {
    files: ["src/lib/**/*.ts", "src/lib/**/*.tsx", "src/app/api/**/*.ts", "src/app/api/**/*.tsx"],
    ignores: [
      "src/lib/logger.ts",
      "src/app/api/log/route.ts",
      // Test files have legitimate console use for assertions / debugging.
      "**/__tests__/**",
      "**/*.test.ts",
      "**/*.bench.test.ts",
      "**/*.pg.test.ts",
    ],
    rules: {
      // warn (not error) until the remaining ~20 routes/lib files migrate.
      // Flip to "error" once the count drops to zero so the floor is enforced.
      "no-console": "warn",
    },
  },
  // The Skatteverket extension handles redovisare and arbetsgivare ids, which
  // for an enskild firma are the owner's personnummer, plus declaration
  // payloads. Raw console.* skips the redacting logger, so here it is an error.
  {
    files: ["src/extensions/general/skatteverket/**/*.ts", "src/extensions/general/skatteverket/**/*.tsx"],
    ignores: ["**/__tests__/**", "**/*.test.ts", "**/*.pg.test.ts"],
    rules: {
      "no-console": "error",
    },
  },
  // One icon set and one way into Motion.
  // Icons come from @/components/icons, the only module that may import the
  // animated package: its adapter sizes them from className, plays them on
  // hover of the surrounding control and stills them under reduced motion.
  {
    files: ["src/**/*.ts", "src/**/*.tsx"],
    ignores: ["src/components/icons/**"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: [
          { name: "lucide-react", message: "Icons come from @/components/icons (Heroicons)." },
          { name: "framer-motion", message: "Import Motion from motion/react." },
        ],
        patterns: [
          {
            group: ["@heroicons-animated/react", "@heroicons-animated/react/*"],
            message: "Import icons from @/components/icons; add a missing one there.",
          },
        ],
      }],
    },
  },
  // React runs onInputCapture in a listener of its own, before the one that
  // runs onChange. A state update made there renders in between, with the
  // field's old value, and onChange never hears of the character. The booking
  // page lost the first character typed on it that way.
  {
    files: ["src/**/*.tsx"],
    rules: {
      "no-restricted-syntax": ["error", {
        selector: "JSXAttribute[name.name='onInputCapture']",
        message: "A state update in onInputCapture drops the character just typed. Put onInput on the wrapper: it runs together with the field's onChange.",
      }],
    },
  },
  globalIgnores([
    ".e2e/**",
    "playwright-report/**",
    "test-results/**",
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Claude Code session worktrees are full repo copies: without this,
    // local `npm run lint` / `check:lint` walks them (and their node_modules
    // siblings) and reports every copy's files.
    ".claude/worktrees/**",
  ]),
]);

export default eslintConfig;
