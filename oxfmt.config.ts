import { defineConfig } from 'oxfmt';

export default defineConfig({
  quoteProps: 'as-needed',
  jsdoc: {
    preferCodeFences: true,
    capitalizeDescriptions: false,
  },
  arrowParens: 'always',
  bracketSpacing: true,
  singleQuote: true,
  endOfLine: 'lf',
  sortPackageJson: true,
  objectWrap: 'preserve',
  printWidth: 80,
  insertFinalNewline: true,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  sortImports: {
    groups: [
      'builtin',
      'testing',
      'external',
      ['parent', 'sibling', 'index'],
      'unknown',
    ],
    customGroups: [
      {
        groupName: 'testing',
        elementNamePattern: ['vitest', 'vitest/**'],
      },
    ],
    newlinesBetween: false,
    order: 'asc',
    ignoreCase: true,
  },
  proseWrap: 'preserve',
  overrides: [
    {
      files: ['**/*.{json,jsonc}'],
      options: {
        trailingComma: 'none',
      },
    },
  ],
});
