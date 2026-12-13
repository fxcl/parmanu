// The arithmetic lives with Profile in the llm layer (the agent prices its meter line from there);
// this module stays as the models layer's re-export so existing importers keep their path.
export { costOf, formatCost } from '../llm/profiles';
