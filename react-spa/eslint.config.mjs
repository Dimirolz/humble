import { fixupConfigRules } from '@eslint/compat';
import js from '@eslint/js';
import eslintPluginReactQuery from '@tanstack/eslint-plugin-query';
import eslintPluginReactCompiler from 'eslint-plugin-react-compiler';
import reactHooks from 'eslint-plugin-react-hooks';
import reactJsx from 'eslint-plugin-react/configs/jsx-runtime.js';
import react from 'eslint-plugin-react/configs/recommended.js';
import globals from 'globals';
import ts from 'typescript-eslint';

export default [
  { languageOptions: { globals: globals.browser } },
  js.configs.recommended,
  ...ts.configs.recommended,
  ...fixupConfigRules([
    {
      ...react,
      settings: {
        react: { version: 'detect' },
      },
    },
    reactJsx,
  ]),
  {
    plugins: {
      'react-compiler': eslintPluginReactCompiler,
      'react-hooks': reactHooks,
      '@tanstack/react-query': eslintPluginReactQuery,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-compiler/react-compiler': 'error',
    },
  },
  { ignores: ['dist/'] },
];
