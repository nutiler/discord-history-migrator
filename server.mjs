import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  loadExport,
  chooseSample,
  analyzeSelection,
  prepare,
  selectPreparedMessages,
  assertMessageSelectionCompatible,
  Discord,
  importPlan,
  readJSON,
  atomicJSON,
  reconcile,
  journalFileFor,
} from './core.mjs';
import { diagnosePreviousImport } from './diagnose.mjs';
import { createPlanView } from './lib/plan-view.mjs';
import { loadSettings } from './lib/settings.mjs';
import { cleanError, readBody, json, mediaType } from './lib/http.mjs';
import { chooseFile } from './lib/file-picker.mjs';
import { destinationKey, resolveDestinationLabel } from './destination-label.mjs';
import {
  routePreparedMessages,
  splitPreparedRoutes,
  checkRouteTargets,
  importRoutedPlan,
  routeFinishedSending,
} from './routing.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const {
  dataDir: DATA,
  archiver: ARCHIVER_PROFILE,
  missingEmbedImages: MEDIA_EXCEPTIONS,
} = await loadSettings(ROOT);
// An explicitly requested local restart can retain the same origin/session so
// an already-open app keeps its in-memory webhook fields. No webhook is saved.
const restartRuntime =
  process.env.MIGRATOR_REUSE_RUNTIME === '1'
    ? await readJSON(path.join(DATA, 'runtime.json'), null)
    : null;
let restartURL = null;
if (restartRuntime) {
  const previous = new URL(restartRuntime.url);
  if (
    previous.protocol !== 'http:' ||
    previous.hostname !== '127.0.0.1' ||
    previous.username ||
    previous.password ||
    previous.pathname !== '/' ||
    previous.search ||
    !/^#[a-f0-9]{64}$/.test(previous.hash) ||
    !Number.isInteger(Number(previous.port)) ||
    Number(previous.port) < 1024 ||
    Number(previous.port) > 65535 ||
    Number(previous.port) !== restartRuntime.port
  )
    throw new Error('Invalid local restart session.');
  restartURL = previous;
}
const TOKEN = restartURL?.hash.slice(1) || crypto.randomBytes(32).toString('hex');
let source = null,
  plan = null,
  basePlan = null,
  busy = false,
  stopped = false,
  port = 0;
let job = { phase: 'idle', logs: [], error: null, result: null };
let restoreNotice = null;
const media = new Map();
function log(message) {
  job.logs.push({ time: new Date().toISOString(), message });
  if (job.logs.length > 500) job.logs.shift();
}
function registerMedia() {
  media.clear();
  if (!plan) return;
  for (const file of [
    ...Object.values(plan.avatars),
    ...plan.messages.flatMap((m) => m.assets),
    ...(plan.headerAvatar ? [plan.headerAvatar] : []),
  ])
    media.set(file.key, file);
}
const planView = () => createPlanView(plan, source, basePlan);

async function journalPath(target, selectedPlan = plan) {
  return journalFileFor(selectedPlan, DATA, target.webhook.id);
}
function startJob(phase, work) {
  if (busy) throw new Error('Another operation is still running.');
  busy = true;
  stopped = false;
  job = { phase, logs: [], error: null, result: null };
  Promise.resolve()
    .then(work)
    .then((result) => {
      job.result = result;
      job.phase = 'complete';
    })
    .catch((error) => {
      job.error = cleanError(error);
      job.phase = 'error';
      log(job.error);
    })
    .finally(() => {
      busy = false;
    });
}
function requirePlan() {
  if (!plan || !source) throw new Error('Prepare an export first.');
  if (!plan.messages.length) throw new Error('Select at least one message before importing.');
}

const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  try {
    const host = `127.0.0.1:${port}`;
    if (req.headers.host !== host) return json(res, { error: 'Invalid host.' }, 403);
    const url = new URL(req.url, `http://${host}`);
    if (url.pathname.startsWith('/api/')) {
      if (req.headers.origin && req.headers.origin !== `http://${host}`)
        return json(res, { error: 'Local requests only.' }, 403);
      const token =
        req.headers['x-session-token'] ||
        (url.pathname === '/api/media' ? url.searchParams.get('session') : null);
      if (token !== TOKEN)
        return json(res, { error: 'Open the app using Start Migrator.cmd to reconnect.' }, 403);
      if (req.method === 'GET' && url.pathname === '/api/status') return json(res, { busy, job });
      if (req.method === 'GET' && url.pathname === '/api/bootstrap')
        return json(res, {
          last: await readJSON(path.join(DATA, 'last-input.json'), {}),
          lastDestination: await readJSON(path.join(DATA, 'last-destination.json'), null),
          plan: planView(),
          exportAudit: await readJSON(path.join(DATA, 'verification-from-export.json'), null),
          restoreNotice,
        });
      if (req.method === 'GET' && url.pathname === '/api/media') {
        const file = media.get(url.searchParams.get('key'));
        if (!file) return json(res, { error: 'No such preview asset.' }, 404);
        const bytes = await fs.readFile(file.cache);
        const mime = mediaType(bytes);
        res.writeHead(200, {
          'Content-Type': mime,
          ...(mime === 'application/octet-stream'
            ? { 'Content-Disposition': 'attachment; filename="asset"' }
            : {}),
        });
        return res.end(bytes);
      }
      if (req.method !== 'POST') return json(res, { error: 'No such route.' }, 404);
      const body = await readBody(req);
      if (url.pathname === '/api/stop') {
        stopped = true;
        return json(res, { ok: true });
      }
      if (busy)
        throw new Error('Wait for the current operation to finish, or stop the import first.');
      if (url.pathname === '/api/choose-file') return json(res, { path: await chooseFile() });
      if (['/api/prepare', '/api/demo'].includes(url.pathname)) {
        const demo = url.pathname === '/api/demo';
        if (demo)
          Object.assign(body, {
            path: path.join(ROOT, 'examples', 'demo.json'),
            start: 'all',
            avatarMode: 'direct',
            filterAnnouncements: false,
            repairPreviews: true,
          });
        const previousSelection =
          plan?.manualSelection && basePlan
            ? {
                excludedIds: plan.manualSelection.excludedIds,
                routing: plan.routing,
                fingerprint: basePlan.fingerprint,
                ids: basePlan.messages.map((message) => message.id),
              }
            : null;
        plan = null;
        basePlan = null;
        media.clear();
        startJob('preparing', async () => {
          source = await loadExport(body.path);
          restoreNotice = null;
          const selection = chooseSample(source, body.start || 'auto');
          const analysis = analyzeSelection(source, selection, body.filterAnnouncements === true);
          job.selection = {
            id: crypto.randomUUID(),
            sourceGuild: source.guild.name,
            sourceChannel: source.channel.name,
            selectedTotal: selection.messages.length,
            count: analysis.messages.length,
            announcementFilter: analysis.announcementFilter,
          };
          const missingEmbedImages = MEDIA_EXCEPTIONS;
          const prepared = await prepare(source, selection, DATA, log, fetch, {
            avatarMode: body.avatarMode || 'direct',
            archiver: demo ? { displayName: 'Channel Archiver' } : ARCHIVER_PROFILE,
            missingEmbedImages,
            filterAnnouncementRuns: body.filterAnnouncements === true,
            includeTransferFooter: true,
            repairPreviews: body.repairPreviews === true,
          });
          basePlan = prepared;
          plan = prepared;
          if (
            previousSelection?.fingerprint === prepared.fingerprint &&
            JSON.stringify(previousSelection.ids) ===
              JSON.stringify(prepared.messages.map((message) => message.id))
          ) {
            const excluded = new Set(previousSelection.excludedIds);
            const includedIds = basePlan.messages
              .filter((message) => !excluded.has(message.id))
              .map((message) => message.id);
            plan = previousSelection.routing
              ? await routePreparedMessages(
                  basePlan,
                  includedIds,
                  previousSelection.routing.transmogIds.filter((id) => includedIds.includes(id)),
                  DATA,
                )
              : await selectPreparedMessages(basePlan, includedIds, DATA);
          }
          await atomicJSON(path.join(DATA, 'last-input.json'), {
            path: source.file,
            start: selection.scope === 'full' ? 'all' : selection.start,
            filterAnnouncements: body.filterAnnouncements === true,
            repairPreviews: body.repairPreviews === true,
            planId: plan.id,
          });
          registerMedia();
          log(
            `Ready: ${plan.messages.length} source messages, ${Object.keys(plan.avatars).length} avatars. Nothing has been sent to Discord.`,
          );
          return { plan: planView() };
        });
        return json(res, { ok: true });
      }
      if (['/api/select-messages', '/api/route-messages'].includes(url.pathname)) {
        if (!plan || !basePlan || body.planId !== plan.id)
          throw new Error('The preview changed. Prepare or reload it before selecting messages.');
        busy = true;
        try {
          const editingRoutes = url.pathname === '/api/route-messages';
          const routingEnabled = editingRoutes ? body.enabled === true : !!plan.routing?.enabled;
          const transmogIds = editingRoutes
            ? body.transmogIds
            : (plan.routing?.transmogIds || []).filter((id) => body.includedIds?.includes(id));
          const selected = routingEnabled
            ? await routePreparedMessages(basePlan, body.includedIds, transmogIds, DATA)
            : await selectPreparedMessages(basePlan, body.includedIds, DATA);
          const last = await readJSON(path.join(DATA, 'last-input.json'), {});
          await atomicJSON(path.join(DATA, 'last-input.json'), { ...last, planId: selected.id });
          plan = selected;
          registerMedia();
          job = { phase: 'idle', logs: [], error: null, result: null };
          return json(res, { plan: planView() });
        } finally {
          busy = false;
        }
      }
      if (url.pathname === '/api/check-target') {
        requirePlan();
        const target = new Discord(body.webhook);
        const secondary = body.transmogWebhook ? new Discord(body.transmogWebhook) : null;
        const assetClient =
          plan.avatarMode !== 'direct' && body.assetWebhook ? new Discord(body.assetWebhook) : null;
        const checked = await checkRouteTargets(plan, DATA, target, secondary, assetClient);
        const info = checked.primaryInfo;
        const savedLabels = await readJSON(path.join(DATA, 'destination-labels.json'), {});
        const label = await resolveDestinationLabel(info, body.channelLabel, savedLabels);
        if (label) {
          savedLabels[destinationKey(info)] = label;
          await atomicJSON(path.join(DATA, 'destination-labels.json'), savedLabels);
          await atomicJSON(path.join(DATA, 'last-destination.json'), label);
        }
        return json(res, {
          target: {
            id: info.id,
            name: info.name,
            guildId: info.guild_id,
            channelId: info.channel_id,
            channelName: label?.channelName || null,
            channelNameSource: label?.source || null,
            guildName: label?.guildName || null,
          },
          transmog: checked.transmogInfo
            ? { channelId: checked.transmogInfo.channel_id, guildId: checked.transmogInfo.guild_id }
            : null,
          routes: checked.routes.map((route) => ({
            key: route.key,
            label: route.label,
            count: route.plan.messages.length,
            channelId: route.info.channel_id,
            completed: !!route.journal?.completedAt,
            verificationIssues: route.journal?.verification?.errors.length || 0,
            verification: route.journal?.verification
              ? { ...route.journal.verification, attachments: undefined }
              : null,
          })),
          canContinueTransmog:
            !!plan.routing?.enabled &&
            routeFinishedSending(checked.routes.find((route) => route.key === 'primary')) &&
            checked.routes.some(
              (route) => route.key === 'transmog' && !route.journal?.verification?.ok,
            ),
          assets: checked.assetInfo ? { channelId: checked.assetInfo.channel_id } : null,
          existingRun: checked.routes.some((route) => !!route.journal),
          pending: checked.routes.flatMap((route) =>
            Object.entries(route.journal?.posts || {})
              .filter(([, p]) => p.status === 'pending')
              .map(([key, p]) => ({ key, route: route.key, content: p.content, kind: p.kind })),
          ),
          completed: checked.routes.every((route) => !!route.journal?.completedAt),
        });
      }
      if (url.pathname === '/api/diagnose') {
        const target = new Discord(body.webhook);
        startJob('diagnosing', async () => ({
          diagnostic: await diagnosePreviousImport(target, DATA, log),
        }));
        return json(res, { ok: true });
      }
      if (url.pathname === '/api/import') {
        requirePlan();
        const selectedPlan = plan,
          selectedSource = source;
        const target = new Discord(body.webhook);
        const assets =
          selectedPlan.avatarMode !== 'direct' && body.assetWebhook
            ? new Discord(body.assetWebhook)
            : null;
        if (selectedPlan.routing?.enabled) {
          const secondary = body.transmogWebhook ? new Discord(body.transmogWebhook) : null;
          startJob('importing', async () => ({
            routes: await importRoutedPlan(
              selectedPlan,
              selectedSource,
              DATA,
              target,
              secondary,
              assets,
              body,
              log,
              () => stopped,
              {
                onlyTransmog:
                  body.continueTransmog === undefined ? null : body.continueTransmog === true,
              },
            ),
          }));
          return json(res, { ok: true });
        }
        if (body.channelId === String(source.channel.id))
          throw new Error('Cannot post back into the source channel.');
        const journalFile = await journalPath(target);
        startJob('importing', async () => {
          const checked = await target.get();
          if (String(checked.channel_id) !== String(body.channelId))
            throw new Error('The destination changed. Check the webhooks again.');
          await assertMessageSelectionCompatible(selectedPlan, checked, DATA);
          const journal = await importPlan(
            selectedPlan,
            selectedSource,
            target,
            assets,
            journalFile,
            log,
            () => stopped,
          );
          return {
            verification: journal.verification,
            report: journalFile,
            channelURL: `https://discord.com/channels/${journal.destination.guild_id}/${journal.destination.channel_id}`,
          };
        });
        return json(res, { ok: true });
      }
      if (url.pathname === '/api/reconcile') {
        requirePlan();
        const routeKey = body.route === 'transmog' ? 'transmog' : 'primary';
        const routed = (await splitPreparedRoutes(plan, DATA)).find(
          (route) => route.key === routeKey,
        );
        if (!routed) throw new Error('That destination has no selected messages.');
        const target = new Discord(routeKey === 'transmog' ? body.transmogWebhook : body.webhook);
        const key = String(body.key);
        const client = key.startsWith('avatar:') ? new Discord(body.assetWebhook) : target;
        await reconcile(
          await journalPath(target, routed.plan),
          key,
          body.action,
          body.messageId,
          client,
        );
        return json(res, { ok: true });
      }
      return json(res, { error: 'No such route.' }, 404);
    }
    const pages = {
      '/': ['index.html', 'text/html'],
      '/app.js': ['app.js', 'text/javascript'],
      '/style.css': ['style.css', 'text/css'],
      '/dom.js': ['dom.js', 'text/javascript'],
      '/status.js': ['status.js', 'text/javascript'],
    };
    const page = pages[url.pathname];
    if (req.method !== 'GET' || !page) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.setHeader('Content-Type', `${page[1]}; charset=utf-8`);
    res.end(await fs.readFile(path.join(ROOT, 'web', page[0])));
  } catch (error) {
    json(res, { error: cleanError(error) }, 400);
  }
});

await fs.mkdir(DATA, { recursive: true });
try {
  const last = await readJSON(path.join(DATA, 'last-input.json'), {});
  if (last.path && /^[a-f0-9]{20}$/.test(last.planId || '')) {
    const restoredSource = await loadExport(last.path);
    const restoredPlan = await readJSON(path.join(DATA, 'plans', `${last.planId}.json`), null);
    if (restoredPlan?.fingerprint !== restoredSource.fingerprint)
      throw new Error('Saved preview does not match the export.');
    {
      if (restoredPlan.transferFooterVersion !== 2) {
        restoredPlan.transferFooterVersion = 2;
        await atomicJSON(path.join(DATA, 'plans', `${restoredPlan.id}.json`), restoredPlan);
      }
      source = restoredSource;
      plan = restoredPlan;
      if (plan.manualSelection && !/^[a-f0-9]{20}$/.test(plan.manualSelection.basePlanId))
        throw new Error('Invalid original selection.');
      basePlan = plan.manualSelection
        ? await readJSON(path.join(DATA, 'plans', `${plan.manualSelection.basePlanId}.json`), null)
        : plan;
      if (!basePlan || basePlan.fingerprint !== plan.fingerprint)
        throw new Error('The original prepared selection is missing.');
      basePlan.transferFooterVersion = plan.transferFooterVersion;
      registerMedia();
    }
  }
} catch {
  source = null;
  plan = null;
  basePlan = null;
  media.clear();
  restoreNotice =
    'Your last export could not be reopened. Choose its JSON file again to continue. Saved migration reports and media backups are still in the data folder.';
}
server.listen(restartURL ? Number(restartURL.port) : 0, '127.0.0.1', async () => {
  port = server.address().port;
  const url = `http://127.0.0.1:${port}/#${TOKEN}`;
  await atomicJSON(path.join(DATA, 'runtime.json'), { pid: process.pid, port, url });
  console.log(`Discord history migrator: ${url}`);
  console.log(
    'Leave this process running while using the app. Discord webhook credentials are kept in memory only.',
  );
});
