import { isAbsolute } from 'node:path';
import { HARNESS_IDS, providerDefault, providerFamily, sessionProviders } from '../../providers/catalog.mjs';
import { withAbort } from '../../providers/async.mjs';

/** An explicit initial selection belongs to the chosen agent family. */
export function validIssueSelection(selection, agent) {
  return selection === undefined || Boolean(selection && typeof selection === 'object' && !Array.isArray(selection)
    && typeof selection.provider === 'string' && selection.provider.length > 0 && selection.provider.length <= 300
    && providerFamily(selection.provider) === agent
    && typeof selection.model === 'string' && selection.model.length > 0 && selection.model.length <= 1000
    && (selection.reasoningEffort === undefined || typeof selection.reasoningEffort === 'string'
      && selection.reasoningEffort.length > 0 && selection.reasoningEffort.length <= 64)
    && Object.keys(selection).every((key) => ['provider', 'model', 'reasoningEffort'].includes(key)));
}

/** Values for all three creation forms, using the same defaults as the session starter. */
export async function issueModels(dsh, { agent, project } = {}) {
  if (![...HARNESS_IDS, 'deepseek'].includes(agent) || !project?.path || !isAbsolute(project.path)) {
    return { outcome: 'needs_clarification', code: 'invalid_arguments' };
  }
  const [catalog, configured] = await withAbort(Promise.all([
    dsh.models(), dsh.defaults?.(agent, { cwd: project.path }),
  ]), AbortSignal.timeout(2800));
  const provider = sessionProviders(catalog).find((entry) => entry.id === agent);
  if (!provider) return { outcome: 'error', code: 'provider_unavailable' };
  const models = provider.groups.flatMap((group) => group.models.map((model) => ({
    id: `${group.id}:${model.id}`, provider: group.id, model: model.id, name: model.name || model.id,
    efforts: model.reasoning?.efforts ?? [],
    ...(model.reasoning?.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
  })));
  const fallback = providerDefault(provider, catalog);
  const current = configured?.model
    ? models.find((model) => model.model === configured.model)
    : models.find((model) => model.provider === fallback.provider && model.model === fallback.model);
  if (!current) return { outcome: 'success', models, selection: null };
  const inherited = current.provider === fallback.provider && current.model === fallback.model ? fallback.reasoningEffort : undefined;
  const effort = configured?.effort ?? inherited ?? current.defaultEffort;
  return {
    outcome: 'success', models,
    selection: {
      provider: current.provider, model: current.model,
      ...(current.efforts.some((level) => level.id === effort) ? { reasoningEffort: effort }
        : current.defaultEffort ? { reasoningEffort: current.defaultEffort } : {}),
    },
  };
}
