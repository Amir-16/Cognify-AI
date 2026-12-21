import { createConfig } from '@cognify/eslint-config';
import globals from 'globals';

export default [
  // Generated code and the Prisma CLI config (loaded by Prisma, not compiled by tsc).
  { ignores: ['src/generated/**', 'prisma.config.ts'] },
  ...createConfig({ tsconfigRootDir: import.meta.dirname }),
  {
    rules: {
      // Nest's DI reads constructor types at runtime (emitDecoratorMetadata).
      // `import type` would erase them, so this rule must stay off here.
      '@typescript-eslint/consistent-type-imports': 'off',
      // Nest modules are decorated empty classes by design.
      '@typescript-eslint/no-extraneous-class': 'off',
      // Nest takes plain option objects typed as classes; this rule misfires on them.
      '@typescript-eslint/no-unsafe-class-instance-assignment': 'off',
    },
  },
  {
    files: ['**/*.spec.ts', 'test/**/*.ts'],
    languageOptions: { globals: { ...globals.jest } },
    rules: { '@typescript-eslint/unbound-method': 'off' },
  },
];
