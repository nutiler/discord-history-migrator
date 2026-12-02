import {
  importHeader,
  importFooter,
  messageCaption,
  messageBody,
  conversationUnits,
} from '../core.mjs';
import { buildCards } from '../link-cards.mjs';

export function createPlanView(plan, source, basePlan = null) {
  if (!plan) return null;
  const version = plan.presentationVersion || 1;
  const units = conversationUnits(plan);
  const viewMessage = (m) => {
    const cards = version >= 9 ? buildCards(m) : [];
    const embedded = new Set(cards.flatMap((c) => c.files));
    return {
      id: m.id,
      sourceIds: m.sourceIds || [m.id],
      migrationRoute: m.migrationRoute || 'primary',
      name: m.displayName,
      timestamp: m.timestamp,
      caption: messageCaption(m, version).replace(/^-# /, ''),
      body: messageBody(m, source, {}, {}, version),
      avatar: plan.avatars[m.avatarKey]?.key,
      cards: cards.map((c) => ({
        ...c.embed,
        imageKey: c.files[0]?.key,
        imageName: c.files[0]?.name,
      })),
      files: m.assets
        .filter((f) => !embedded.has(f))
        .map((f) => ({ key: f.key, name: f.name, size: f.size })),
    };
  };
  return {
    id: plan.id,
    presentationVersion: plan.presentationVersion || 1,
    importHeader: plan.messages.length && plan.presentationVersion >= 2 ? importHeader(plan) : null,
    archiver: plan.archiver || null,
    headerAvatar: plan.headerAvatar?.key,
    headerStart: plan.messages.length
      ? new Date(plan.messages[0].timestamp).toISOString().slice(0, 10)
      : null,
    headerEnd: plan.messages.length
      ? new Date(plan.messages.at(-1).timestamp).toISOString().slice(0, 10)
      : null,
    sourceGuild: plan.sourceGuild.name,
    sourceChannel: plan.sourceChannel.name,
    sourceFile: plan.sourceFile,
    importScope: plan.importScope || 'sample',
    start: plan.start,
    total: source.messages.length,
    announcementFilter: plan.announcementFilter || null,
    repairPreviews: plan.repairPreviews || false,
    importFooter: plan.messages.length && plan.transferFooterVersion ? importFooter(plan) : null,
    manualSelection: plan.manualSelection || null,
    routing: plan.routing
      ? {
          ...plan.routing,
          primaryCount: plan.messages.filter((m) => m.migrationRoute !== 'transmog').length,
          transmogCount: plan.messages.filter((m) => m.migrationRoute === 'transmog').length,
        }
      : null,
    selectionItems: (basePlan || plan).messages.map((m) => ({
      id: m.id,
      name: m.displayName,
      timestamp: m.timestamp,
      summary: String(
        m.content ||
          m.embeds?.find((e) => e.title)?.title ||
          m.assets.map((f) => f.name).join(', ') ||
          '[Message]',
      )
        .replace(/\s+/g, ' ')
        .slice(0, 220),
    })),
    avatarCount: Object.keys(plan.avatars).length,
    avatarMode: plan.avatarMode || 'backup',
    fileCount: plan.messages.reduce((n, m) => n + m.assets.length, 0),
    warnings: plan.warnings,
    messages: plan.messages.map(viewMessage),
    posts: units.map(viewMessage),
    groupCount: units.length,
  };
}
