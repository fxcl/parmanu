// Deprecated compatibility shim: the models facade (index.ts) re-exports these from ../llm/profiles
// directly now. This module stays only so existing deep importers (the package exports ./src/*) keep
// their path; planned for removal in a future major version.
export { costOf, formatCost } from '../llm/profiles';
