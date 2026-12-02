import path from 'node:path';
import {
  hash,
  atomicJSON,
  readJSON,
  selectPreparedMessages,
  assertMessageSelectionCompatible,
  assertJournalCompatible,
  assertPreparedMedia,
  journalFileFor,
  importPlan,
} from './core.mjs';

export async function routePreparedMessages(
  base,
  includedIds,
  transmogIds,
  dataDir,
  enabled = true,
) {
  if (
    !Array.isArray(transmogIds) ||
    transmogIds.some((id) => typeof id !== 'string') ||
    new Set(transmogIds).size !== transmogIds.length
  )
    throw new Error('Choose valid messages for the second channel.');
  const selected = await selectPreparedMessages(base, includedIds, dataDir);
  const included = new Set(includedIds),
    routed = new Set(transmogIds);
  if ([...routed].some((id) => !included.has(id)))
    throw new Error('Only included messages can be sent to the second channel.');
  if (!enabled) return selected;
  const ordered = base.messages.filter((m) => routed.has(m.id)).map((m) => m.id);
  const plan = {
    ...selected,
    id: hash(`${selected.id}:routing:v1:${ordered.join(',')}`).slice(0, 20),
    manualSelection: {
      basePlanId: base.id,
      excludedIds: base.messages.filter((m) => !included.has(m.id)).map((m) => m.id),
      originalCount: base.messages.length,
    },
    routing: { enabled: true, transmogIds: ordered },
    messages: selected.messages.map((m) => ({
      ...m,
      migrationRoute: routed.has(m.id) ? 'transmog' : 'primary',
    })),
  };
  await atomicJSON(path.join(dataDir, 'plans', `${plan.id}.json`), plan);
  return plan;
}

export async function splitPreparedRoutes(plan, dataDir) {
  if (!plan.routing?.enabled) return [{ key: 'primary', label: 'Main channel', plan }];
  const baseId = plan.manualSelection?.basePlanId;
  if (!/^[a-f0-9]{20}$/.test(baseId || ''))
    throw new Error('The original routing plan is missing. Prepare the export again.');
  const base = await readJSON(path.join(dataDir, 'plans', `${baseId}.json`), null);
  if (!base || base.fingerprint !== plan.fingerprint)
    throw new Error('The original routing plan is missing. Prepare the export again.');
  const result = [];
  for (const key of ['primary', 'transmog']) {
    const messages = plan.messages.filter((m) => (m.migrationRoute || 'primary') === key);
    if (!messages.length) continue;
    const ids = messages.map((m) => m.id),
      selected = await selectPreparedMessages(base, ids, dataDir);
    const subset = {
      ...selected,
      id: hash(`${base.id}:destination-route:v1:${key}:${ids.join(',')}`).slice(0, 20),
      // Keep reply context for parents assigned to the other channel. Only
      // truly unchecked parents retain the excluded-message placeholder.
      messages,
      manualSelection: {
        basePlanId: base.id,
        excludedIds: base.messages.filter((m) => !ids.includes(m.id)).map((m) => m.id),
        originalCount: base.messages.length,
      },
      routingSubset: { key },
      transferFooterVersion: plan.transferFooterVersion,
    };
    await atomicJSON(path.join(dataDir, 'plans', `${subset.id}.json`), subset);
    result.push({
      key,
      label: key === 'transmog' ? 'Second channel' : 'Main channel',
      plan: subset,
    });
  }
  return result;
}

export async function checkRouteTargets(plan, dataDir, primary, transmog = null, assets = null) {
  const routes = await splitPreparedRoutes(plan, dataDir),
    primaryInfo = await primary.get();
  if (String(primaryInfo.guild_id) === String(plan.sourceGuild.id))
    throw new Error('Choose destination webhooks in the server you are keeping.');
  let transmogInfo = null;
  if (routes.some((route) => route.key === 'transmog')) {
    if (!transmog)
      throw new Error('Paste the second channel webhook for the messages assigned there.');
    transmogInfo = await transmog.get();
    if (
      String(transmogInfo.guild_id) !== String(primaryInfo.guild_id) ||
      String(transmogInfo.channel_id) === String(primaryInfo.channel_id)
    )
      throw new Error(
        'The second webhook must point to a different channel in the same destination server.',
      );
  }
  let assetInfo = null;
  if (plan.avatarMode !== 'direct' && Object.keys(plan.avatars).length) {
    if (!assets) throw new Error('Paste the avatar backup webhook.');
    assetInfo = await assets.get();
    if (
      String(assetInfo.guild_id) !== String(primaryInfo.guild_id) ||
      [primaryInfo.channel_id, transmogInfo?.channel_id]
        .filter(Boolean)
        .some((id) => String(id) === String(assetInfo.channel_id))
    )
      throw new Error(
        'Avatar storage must be separate from both destination channels, in the same server.',
      );
  }
  for (const route of routes) {
    route.target = route.key === 'transmog' ? transmog : primary;
    route.info = route.key === 'transmog' ? transmogInfo : primaryInfo;
    route.journalFile = await journalFileFor(route.plan, dataDir, route.target.webhook.id);
    await assertMessageSelectionCompatible(route.plan, route.info, dataDir);
    await assertJournalCompatible(route.plan, route.info, route.journalFile);
    route.journal = await readJSON(route.journalFile, null);
    if (
      route.journal &&
      (String(route.journal.destination.channel_id) !== String(route.info.channel_id) ||
        String(route.journal.destination.guild_id) !== String(route.info.guild_id))
    )
      throw new Error(
        'A webhook moved to a different channel after this import started. Restore its original channel to resume.',
      );
  }
  return { routes, primaryInfo, transmogInfo, assetInfo };
}

export function routeFinishedSending(route) {
  const journal = route?.journal;
  if (
    !journal?.completedAt ||
    Object.values(journal.posts || {}).some((post) => post.status !== 'sent')
  )
    return false;
  if (journal.presentationVersion >= 2 && journal.posts.header?.status !== 'sent') return false;
  if (journal.transferFooterVersion && journal.posts.footer?.status !== 'sent') return false;
  const sent = new Set(Object.values(journal.posts).map((post) => post.id));
  return route.plan.messages.every(
    (message) =>
      journal.copied[message.id]?.length && journal.copied[message.id].every((id) => sent.has(id)),
  );
}

export async function importRoutedPlan(
  plan,
  source,
  dataDir,
  primary,
  transmog,
  assets,
  expected,
  log = () => {},
  shouldStop = () => false,
  { onlyTransmog = null } = {},
) {
  if (!plan.messages.length) throw new Error('Select at least one message before importing.');
  const checked = await checkRouteTargets(plan, dataDir, primary, transmog, assets);
  // Older open app tabs can safely resume after this update as well. A fully
  // sent primary route with verification issues is left alone while the
  // still-unfinished transmog route continues; its report is never cleared.
  if (onlyTransmog === null)
    onlyTransmog =
      routeFinishedSending(checked.routes.find((route) => route.key === 'primary')) &&
      checked.routes.some(
        (route) => route.key === 'primary' && route.journal?.verification?.ok === false,
      ) &&
      checked.routes.some((route) => route.key === 'transmog' && !route.journal?.completedAt);
  if (
    String(checked.primaryInfo.channel_id) !== String(expected.channelId) ||
    (checked.transmogInfo &&
      String(checked.transmogInfo.channel_id) !== String(expected.transmogChannelId))
  )
    throw new Error('A destination changed. Check both webhooks again.');
  if (
    checked.routes.some((route) =>
      Object.values(route.journal?.posts || {}).some((post) => post.status === 'pending'),
    )
  )
    throw new Error('Resolve the interrupted post before importing either channel.');
  let routes = checked.routes;
  if (onlyTransmog) {
    const main = checked.routes.find((route) => route.key === 'primary'),
      secondary = checked.routes.find((route) => route.key === 'transmog');
    if (!routeFinishedSending(main) || !secondary)
      throw new Error(
        'Continuing the second channel is available after every main-channel post has been confirmed sent, with the same selection.',
      );
    routes = [secondary];
    await atomicJSON(
      path.join(
        dataDir,
        'routing-continuations',
        `${plan.id}-${primary.webhook.id}-${transmog.webhook.id}.json`,
      ),
      {
        continuedAt: new Date().toISOString(),
        planId: plan.id,
        action: 'transmog-only',
        primaryReport: main.journalFile,
        primaryCompletedAt: main.journal.completedAt,
        primaryVerification: main.journal.verification || null,
        transmogPlanId: secondary.plan.id,
        transmogMessages: secondary.plan.messages.length,
        note: 'Continue only the transmog route. The completed primary import and its verification report are preserved; deleted primary posts are not recreated.',
      },
    );
    log(
      `Leaving the completed main-channel import unchanged. Its ${main.journal.verification?.errors.length || 0} verification issue(s) remain in its saved report.`,
    );
  }
  // Validate both routes before the first upload, even if the second route is
  // the one whose local backup has been damaged.
  await assertPreparedMedia(onlyTransmog ? routes[0].plan : plan);
  const results = [];
  for (const route of routes) {
    const journal = await importPlan(
      route.plan,
      source,
      route.target,
      assets,
      route.journalFile,
      (message) => log(`${route.label}: ${message}`),
      shouldStop,
    );
    results.push({
      key: route.key,
      label: route.label,
      verification: journal.verification,
      report: route.journalFile,
      channelURL: `https://discord.com/channels/${journal.destination.guild_id}/${journal.destination.channel_id}`,
    });
  }
  return results;
}
