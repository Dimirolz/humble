import perfectionist from 'eslint-plugin-perfectionist'
import reactCompiler from 'eslint-plugin-react-compiler'
import importPlugin from 'eslint-plugin-import'
import react from 'eslint-plugin-react'
import reactHooks from 'eslint-plugin-react-hooks'
import prettierPlugin from 'eslint-plugin-prettier/recommended'

import tseslint from 'typescript-eslint'
import sortDestructureKeys from 'eslint-plugin-sort-destructure-keys'
import noRelativeImportPaths from 'eslint-plugin-no-relative-import-paths'
import sortKeysFixPlugin from 'eslint-plugin-sort-keys-fix'
import eslint from '@eslint/js'

export default [
  eslint.configs.recommended,
  importPlugin.flatConfigs.recommended,
  ...tseslint.configs.recommended,
  prettierPlugin,

  {
    files: ['**/*.{js,ts,jsx,tsx}'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        project: ['./tsconfig.json'],
        sourceType: 'module',
        tsconfigRootDir: process.cwd(),
      },
      globals: {
        browser: true,
      },
    },
    settings: {
      'import/resolver': {
        typescript: {
          project: './tsconfig.json',
        },
      },
    },

    plugins: {
      'react-compiler': reactCompiler,
      react,
      'react-hooks': reactHooks,
      'sort-destructure-keys': sortDestructureKeys,
      'sort-keys-fix': sortKeysFixPlugin,
      'no-relative-import-paths': noRelativeImportPaths,
      perfectionist,
    },
    rules: {
      'react-compiler/react-compiler': 'warn',
      ...reactHooks.configs.recommended.rules,
      'perfectionist/sort-enums': ['error'],
      'perfectionist/sort-interfaces': [
        'error',
        {
          type: 'alphabetical',
          order: 'asc',
          ignoreCase: true,
          specialCharacters: 'keep',
          ignorePattern: [],
          partitionByComment: false,
          partitionByNewLine: false,
          newlinesBetween: 'ignore',
          groupKind: 'mixed',
          groups: [],
          customGroups: [],
        },
      ],
      'sort-imports': [
        'error',
        {
          ignoreCase: true,
          ignoreDeclarationSort: true, //This setting is typically set to true when using import/order rule
          ignoreMemberSort: false, // This enforces order within destructured imports
          memberSyntaxSortOrder: ['none', 'all', 'multiple', 'single'],
        },
      ],
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-empty-object-type': 'off',
      '@typescript-eslint/no-unused-expressions': 'off',
      '@typescript-eslint/no-non-null-asserted-optional-chain': 'off',
      // 'sort-keys-fix/sort-keys-fix': 'warn',
      'no-relative-import-paths/no-relative-import-paths': [
        'error',
        { rootDir: 'src', prefix: '@' },
      ],
      'prettier/prettier': [
        'error',
        {
          endOfLine: 'auto',
        },
      ],
      'sort-destructure-keys/sort-destructure-keys': [
        'error',
        { caseSensitive: true },
      ],
      // This rule is disable because there is no autofix for this, we have to do it manually
      // TODO enable this rule or remove it
      'sort-keys': [
        'off',
        'asc',
        { caseSensitive: true, minKeys: 2, natural: true },
      ],
      'import/no-named-as-default-member': ['off'],
      'import/no-named-as-default': ['off'],
      '@typescript-eslint/no-unused-vars': [
        'warn',
        {
          argsIgnorePattern: '^_',
          ignoreRestSiblings: true,
          varsIgnorePattern: '^_',
        },
      ],
      '@typescript-eslint/no-explicit-any': ['off'],
      'react/jsx-sort-props': ['error'],
      'react/jsx-curly-brace-presence': [
        'error',
        { props: 'never', children: 'never' },
      ],
      'no-empty-pattern': 'off',
      'no-extra-boolean-cast': 'off',
      'import/no-unresolved': 'error',
      'import/order': [
        'error',
        {
          pathGroups: [
            {
              pattern: 'react',
              group: 'external',
              position: 'before',
            },
            {
              pattern: 'react-dom',
              group: 'external',
              position: 'before',
            },
          ],
          distinctGroup: false,
          pathGroupsExcludedImportTypes: ['react', 'react-dom'],
          groups: [
            'builtin', // Built-in imports (come from NodeJS native) go first
            'external', // <- External imports
            'internal', // <- Absolute imports
            ['sibling', 'parent'], // <- Relative imports, the sibling and parent types they can be mingled together
            'index', // <- index imports
            'unknown', // <- unknown
          ],
          'newlines-between': 'always',
          alphabetize: {
            /* sort in ascending order. Options: ["ignore", "asc", "desc"] */
            order: 'asc',
            /* ignore case. Options: [true, false] */
            caseInsensitive: false,
          },
        },
      ],
    },
  },

  {
    files: ['**/*.tsx', '**/*.jsx'],
    rules: {
      'sort-keys-fix/sort-keys-fix': [
        'warn',
        'asc',
        { caseSensitive: false, natural: true },
      ],
    },
  },

  {
    ignores: [
      '**/dist/**/*',
      '**/eslint.config.mjs',
      '**/rsbuild.config.ts',
      '**/node_modules/*',
    ],
  },
]
