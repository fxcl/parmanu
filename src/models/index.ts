/**
 * The model layer's public surface: only what production code outside src/models actually uses.
 * The rest (provider auth fetches, catalog internals, presets) stays submodule-private; a boundary
 * test fails on a direct submodule import from outside. Inside the layer, siblings import directly.
 * When a new symbol is needed outside, add it here deliberately — that is the review point.
 */
export { authPath, removeKey, setKey } from './auth';
export { syncCatalog } from './catalog';
export { choicesFrom, filterChoices, type ModelChoice } from './choices';
export { costOf, formatCost } from '../llm/profiles';
export { listLocal, unloadLocal, type LocalModel } from './local';
export { makeClient, profileForModel } from './make';
export { DEFAULT_BASE_URL, keyFor, loadRegistry, resolveModel, type ModelDef, type Registry } from './registry';
export { LEVELS, LevelLLM, nextLevel, parseLevel, thinkingFor, type Level } from './thinking';
