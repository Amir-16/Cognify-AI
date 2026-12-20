import { createConfig } from '@cognify/eslint-config';
import nextVitals from 'eslint-config-next/core-web-vitals';

export default [...nextVitals, ...createConfig({ tsconfigRootDir: import.meta.dirname })];
