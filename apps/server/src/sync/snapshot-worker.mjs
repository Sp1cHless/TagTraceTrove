// Desktop releases run TypeScript through tsx. A new Node thread must
// register its own loader before resolving .js imports to TypeScript.
import { register } from 'tsx/esm/api';
register();
await import('./snapshot-thread.ts');
