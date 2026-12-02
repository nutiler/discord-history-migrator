import { node, previewBody } from './dom.js';
import { phaseLabel, progressState, verificationSummary, countLabel } from './status.js';
const $ = (id) => document.getElementById(id);
let session = location.hash.slice(1) || sessionStorage.getItem('migrator-session');
if (session) sessionStorage.setItem('migrator-session', session);
history.replaceState(null, '', '/');
let plan = null,
  destination = null,
  pending = null,
  lastPhase = '',
  polling = false,
  lastJobError = null,
  lastResultPlanId = null;
let announcementFilterPreference = true;
let previewRepairPreference = true;
let selectionUpdating = false;
let lastSelectionId = null;
let jobBusy = false;
async function api(route, body) {
  const response = await fetch(`/api/${route}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      'x-session-token': session || '',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `Request failed: ${response.status}`);
  return data;
}

function showError(error) {
  $('notice').textContent = error.message;
  $('notice').hidden = false;
}
function clearError() {
  $('notice').hidden = true;
}
function credentials() {
  return {
    webhook: $('webhook').value.trim(),
    transmogWebhook: $('enable-transmog').checked ? $('transmog-webhook').value.trim() : '',
    assetWebhook: $('asset-webhook').value.trim(),
    channelLabel: $('destination-label').value.trim(),
  };
}
function assetURL(key) {
  return `/api/media?key=${encodeURIComponent(key)}&session=${encodeURIComponent(session)}`;
}
function showAvatarMode() {
  const backup = $('avatar-mode').value === 'backup';
  $('asset-settings').hidden = !backup;
  $('asset-not-needed').hidden = backup;
  $('avatar-mode-hint').textContent = backup
    ? 'Uploads exported avatars to a separate private assets channel. Keep that channel and its backup messages.'
    : 'Uses each user’s ID and avatar hash. Links are checked during preparation; exported avatar files stay backed up locally.';
}
function showExportAudit(audit) {
  if (!audit) return;
  const card = $('export-audit');
  card.hidden = false;
  card.replaceChildren(
    node('div', 'READ-ONLY CHECK OF YOUR DOWNLOADED TEST EXPORT', 'eyebrow'),
    node('h2', audit.ok ? 'Previous test: content preserved' : 'Previous test: needs attention'),
    node(
      'p',
      `${audit.messages} message texts and ${audit.filesVerified} attachments checked. ${audit.exactFiles} files match byte for byte; ${audit.metadataOnlyFiles} contain only recognized metadata changes.`,
    ),
  );
  if (audit.ok) {
    const png = audit.attachments.filter((a) => a.kind === 'png-exif-removed').length;
    const movies = audit.attachments.filter((a) => a.kind === 'movie-dates-cleared').length;
    if (png)
      card.append(
        node(
          'p',
          `${png} PNG: a non-visual EXIF block was removed. All image data and the color profile are identical.`,
          'hint',
        ),
      );
    if (movies)
      card.append(
        node(
          'p',
          `${movies} videos: embedded creation/modification dates were cleared. Audio, video, and playback timing are identical.`,
          'hint',
        ),
      );
  } else card.append(...audit.errors.map((error) => node('p', error, 'hint')));
  card.append(
    node(
      'p',
      'This check used the copied-channel export and changed no Discord messages. Original files remain in your local backup. Avatar backup-channel messages are outside this export’s scope.',
      'hint',
    ),
  );
}
function disableBusy(busy) {
  busy ||= selectionUpdating;
  for (const id of [
    'prepare',
    'browse',
    'export-path',
    'sample-start',
    'custom-start',
    'avatar-mode',
    'announcement-filter',
    'repair-previews',
    'demo',
  ])
    $(id).disabled = busy;
  $('check').disabled = busy || !plan?.messages.length;
  $('diagnose').disabled = busy;
  $('send').disabled = busy || !destination?.channelId || !!pending || !plan?.messages.length;
  document.querySelectorAll('.message-toggle').forEach((input) => {
    input.disabled = busy;
  });
  document.querySelectorAll('.message-route select').forEach((input) => {
    input.disabled = busy;
  });
  $('enable-transmog').disabled = busy || !plan;
  $('transmog-webhook').disabled = busy;
  $('route-filter').disabled = busy;
  $('restore-messages').disabled = busy || !plan?.manualSelection?.excludedIds.length;
  $('spinner').hidden = !busy;
  $('stop').hidden = !busy || lastPhase !== 'importing';
}
function renderAnnouncementReview(review) {
  $('announcement-review').hidden = !review;
  $('announcement-review-items').replaceChildren();
  if (!review) return;
  $('announcement-review-title').textContent =
    `Review announcement filter: ${review.omitted.length} excluded, ${review.retained.length} kept`;
  $('announcement-review-items').append(
    ...review.retained.map((m) =>
      node(
        'p',
        `KEPT · Row ${m.row} · ${m.timestamp.slice(0, 10)} · ${m.title}\n${m.reasons.join('; ')}`,
      ),
    ),
    ...review.omitted.map((m) =>
      node(
        'p',
        `EXCLUDED · Row ${m.row} · ${m.timestamp.slice(0, 10)} · ${m.title}\n${m.reason} (${m.runLength} consecutive posts).`,
      ),
    ),
  );
}
async function changeMessageSelection(ids, include) {
  if (!plan || selectionUpdating) return;
  const previous = plan,
    selected = new Set(plan.messages.map((message) => message.id));
  for (const id of ids)
    if (include) selected.add(id);
    else selected.delete(id);
  selectionUpdating = true;
  clearError();
  disableBusy(true);
  try {
    const result = await api('select-messages', { planId: plan.id, includedIds: [...selected] });
    renderPlan(result.plan);
  } catch (error) {
    renderPlan(previous);
    showError(error);
  } finally {
    selectionUpdating = false;
    disableBusy(false);
  }
}
function messageToggle(text, ids, checked) {
  const label = node('label', undefined, 'check-option message-choice'),
    input = node('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.className = 'message-toggle';
  if (ids.length === 1) input.dataset.messageId = ids[0];
  else input.dataset.messageIds = ids.join(',');
  input.addEventListener('change', () => changeMessageSelection(ids, input.checked));
  label.append(input, node('span', text));
  return label;
}
async function changeMessageRoute(ids, route, enabled = true) {
  if (!plan || selectionUpdating) return;
  const previous = plan,
    transmog = new Set(plan.routing?.transmogIds || []);
  for (const id of ids)
    if (route === 'transmog') transmog.add(id);
    else transmog.delete(id);
  selectionUpdating = true;
  clearError();
  disableBusy(true);
  try {
    const result = await api('route-messages', {
      planId: plan.id,
      includedIds: plan.messages.map((m) => m.id),
      transmogIds: [...transmog],
      enabled,
    });
    renderPlan(result.plan);
  } catch (error) {
    renderPlan(previous);
    showError(error);
  } finally {
    selectionUpdating = false;
    disableBusy(false);
  }
}
function routeChoice(ids, route) {
  const label = node('label', undefined, 'message-route'),
    select = node('select');
  select.setAttribute(
    'aria-label',
    ids.length === 1 ? 'Message destination' : 'Combined post destination',
  );
  for (const [value, text] of [
    ['primary', 'Main channel'],
    ['transmog', 'Second channel'],
  ]) {
    const option = node('option', text);
    option.value = value;
    select.append(option);
  }
  select.value = route || 'primary';
  select.dataset.messageIds = ids.join(',');
  select.addEventListener('change', () => changeMessageRoute(ids, select.value));
  label.append(node('span', 'Send to'), select);
  return label;
}
function filterPreview() {
  const query = $('preview-search').value.trim().toLowerCase();
  const terms = query ? query.split(/\s+/) : [];
  const route = plan?.routing?.enabled ? $('route-filter').value : 'all';
  const rows = $('messages').querySelectorAll('.message');
  let visible = 0;
  for (const row of rows) {
    row.hidden =
      (route !== 'all' && row.dataset.route !== route) ||
      !terms.every((term) => row.dataset.search.includes(term));
    if (!row.hidden) visible++;
  }
  const status = $('preview-filter-status');
  status.hidden = !query && route === 'all';
  status.textContent = visible
    ? `Showing ${visible} of ${countLabel(rows.length, 'post')}. Your transfer selection stays the same.`
    : 'No posts match these filters.';
  $('clear-preview-search').hidden = !$('preview-search').value;
}
function messageChoices(message) {
  const ids = message.sourceIds || [message.id],
    choices = node('div', undefined, 'message-choices');
  choices.append(
    messageToggle(
      ids.length === 1 ? 'Include message' : `Include these ${ids.length} messages`,
      ids,
      true,
    ),
  );
  if (plan.routing?.enabled) choices.append(routeChoice(ids, message.migrationRoute));
  if (ids.length > 1) {
    const detail = node('details');
    detail.append(node('summary', 'Choose individual messages'));
    for (const id of ids) {
      const member = plan.selectionItems.find((item) => item.id === id);
      if (member) {
        detail.append(
          messageToggle(`${member.timestamp.slice(0, 10)} · ${member.summary}`, [id], true),
        );
        if (plan.routing?.enabled)
          detail.append(routeChoice([id], plan.messages.find((m) => m.id === id)?.migrationRoute));
      }
    }
    choices.append(detail);
  }
  return choices;
}
function renderPlan(value) {
  if (plan?.sourceFile !== value.sourceFile) {
    $('preview-search').value = '';
    $('route-filter').value = 'all';
  }
  plan = value;
  destination = null;
  $('send').disabled = true;
  $('target').hidden = true;
  pending = null;
  $('recovery').hidden = true;
  $('result').replaceChildren();
  $('enable-transmog').checked = !!plan.routing?.enabled;
  $('transmog-settings').hidden = !plan.routing?.enabled;
  $('preview-tools').hidden = !plan.messages.length;
  $('route-filter-field').hidden = !plan.routing?.enabled;
  $('routing-summary').hidden = !plan.routing?.enabled;
  if (plan.routing)
    $('routing-summary').textContent =
      `Main channel: ${countLabel(plan.routing.primaryCount, 'message')} · Second channel: ${countLabel(plan.routing.transmogCount, 'message')}`;
  else $('route-filter').value = 'all';
  lastResultPlanId = value.id;
  $('avatar-mode').value = plan.avatarMode || 'backup';
  showAvatarMode();
  $('announcement-filter').checked = !!plan.announcementFilter?.enabled;
  $('repair-previews').checked = !!plan.repairPreviews;
  $('scope-badge').textContent = plan.importScope === 'full' ? 'Full channel' : '50-message test';
  $('sample-start').value = plan.importScope === 'full' ? 'all' : plan.start === 1 ? '1' : 'custom';
  $('custom-start').value = plan.start;
  $('custom-start').hidden = $('sample-start').value !== 'custom';
  $('preview-title').textContent = `${plan.sourceGuild} / #${plan.sourceChannel}`;
  $('summary').textContent =
    `${plan.messages.length} messages${plan.presentationVersion >= 4 ? ` → ${plan.groupCount} groups` : ''}`;
  const selection = plan.announcementFilter
    ? `${plan.importScope === 'full' ? 'Entire channel' : 'Test selection'} · ${plan.announcementFilter.selectedTotal} source messages → ${plan.messages.length} selected · ${plan.announcementFilter.omitted.length} announcements omitted`
    : plan.manualSelection
      ? `${plan.manualSelection.originalCount} prepared messages → ${plan.messages.length} selected`
      : `${plan.importScope === 'full' ? 'Entire channel · ' : ''}Rows ${plan.start}–${plan.start + plan.messages.length - 1} of ${plan.total}`;
  $('range').textContent =
    `${selection} · ${plan.fileCount} files · ${plan.avatarCount} avatars (${plan.avatarMode === 'direct' ? 'direct links' : 'backup channel'}).`;
  if (plan.manualSelection)
    $('range').textContent += ` ${plan.manualSelection.excludedIds.length} messages unchecked.`;
  $('message-selection-tools').hidden = false;
  const includedIds = new Set(plan.messages.map((message) => message.id));
  const excluded = (plan.selectionItems || []).filter((message) => !includedIds.has(message.id));
  $('excluded-message-review').hidden = !excluded.length;
  $('excluded-message-title').textContent =
    `Excluded messages: ${excluded.length} — check to restore`;
  $('excluded-message-items').replaceChildren(
    ...excluded.map((message) =>
      messageToggle(
        `${message.name} · ${message.timestamp.slice(0, 10)} · ${message.summary}`,
        [message.id],
        false,
      ),
    ),
  );
  renderAnnouncementReview(plan.announcementFilter);
  $('warnings').replaceChildren(...plan.warnings.map((w) => node('p', `• ${w}`)));
  $('messages').replaceChildren();
  if (plan.importHeader) {
    const header = node('div', undefined, 'import-header');
    if (plan.presentationVersion >= 6) {
      const identity = node('div', undefined, 'archiver-identity');
      if (plan.headerAvatar) {
        const avatar = node('img');
        avatar.src = assetURL(plan.headerAvatar);
        avatar.className = 'avatar';
        avatar.alt = '';
        identity.append(avatar);
      }
      identity.append(
        node('strong', plan.archiver?.displayName || 'Channel Archiver'),
        node('span', 'APP', 'badge'),
      );
      const title = node('h2');
      const guild = node(plan.archiver?.inviteURL ? 'a' : 'span', plan.sourceGuild);
      if (plan.archiver?.inviteURL) {
        guild.href = plan.archiver.inviteURL;
        guild.target = '_blank';
        guild.rel = 'noopener noreferrer';
      }
      const targetChannel = node(
        'code',
        plan.presentationVersion >= 7 ? '#destination channel' : 'here',
      );
      if (plan.presentationVersion >= 7) {
        targetChannel.id = 'header-destination';
        targetChannel.title = 'Discord displays the selected channel’s actual name here.';
      }
      title.append(
        node('code', `#${plan.sourceChannel.replace(/^#/, '')}`),
        node('span', ' from '),
        guild,
        node('span', ' → '),
        targetChannel,
      );
      const dates = node('p');
      dates.append(
        node('span', 'From '),
        node('strong', `${plan.headerStart} to ${plan.headerEnd}`),
      );
      const count = node('p');
      count.append(
        node('span', plan.presentationVersion >= 7 ? 'Importing: ' : 'Import: '),
        node('strong', `${plan.messages.length} messages`),
      );
      header.append(identity, title, dates, count);
    } else {
      const lines = plan.importHeader.split('\n');
      header.append(
        node('h2', lines[0].replace(/^# /, '').replaceAll('`', '')),
        node('p', lines[1].replaceAll('**', '')),
      );
    }
    $('messages').append(header);
  }
  const selectedById = new Map(plan.messages.map((message) => [message.id, message]));
  for (const message of plan.posts || plan.messages) {
    const row = node('div', undefined, 'message');
    row.dataset.route = message.migrationRoute || 'primary';
    row.dataset.search = [
      message.name,
      message.body,
      message.caption,
      ...(message.sourceIds || [message.id]).flatMap((id) => {
        const timestamp = selectedById.get(id)?.timestamp;
        return timestamp
          ? [timestamp.slice(0, 10), new Date(timestamp).toISOString().slice(0, 10)]
          : [];
      }),
      ...message.files.map((file) => file.name),
      ...(message.cards || []).flatMap((card) => [
        card.title,
        card.description,
        card.author?.name,
        card.imageName,
      ]),
    ]
      .join(' ')
      .toLowerCase();
    row.addEventListener('click', (event) => {
      if (
        event.target.closest(
          'a, button, input, label, summary, select, textarea, video, audio, [contenteditable], .message-choices',
        )
      )
        return;
      if (row.querySelector('.message-toggle').disabled || !window.getSelection().isCollapsed)
        return;
      changeMessageSelection(message.sourceIds || [message.id], false);
    });
    let avatar;
    if (message.avatar) {
      avatar = node('img');
      avatar.src = assetURL(message.avatar);
      avatar.alt = '';
    } else avatar = node('div', message.name.slice(0, 1));
    avatar.className = 'avatar';
    row.append(avatar);
    const content = node('div');
    const author = node('div');
    author.className = 'message-author';
    author.append(node('span', message.name, 'name'), node('span', 'APP', 'badge'));
    const caption =
      message.caption ||
      (plan.presentationVersion >= 2
        ? `Originally ${new Date(message.timestamp).toISOString().slice(0, 16).replace('T', ' ')}`
        : `Originally ${new Date(message.timestamp).toISOString()} · ${message.name} · ref ${message.id}`);
    content.append(
      author,
      node('div', caption, 'original'),
      messageChoices(message),
      plan.presentationVersion >= 9
        ? previewBody(message.body)
        : node('div', message.body, 'content'),
    );
    const files = node('div', undefined, 'files');
    for (const file of message.files) {
      if (/\.(png|jpe?g|gif|webp)$/i.test(file.name)) {
        const figure = node('div', undefined, 'filepicture');
        const image = node('img');
        image.src = assetURL(file.key);
        image.alt = file.name;
        image.loading = 'lazy';
        image.className = 'picture';
        figure.append(image, node('span', `${file.name} · ${(file.size / 1024).toFixed(0)} KB`));
        files.append(figure);
      } else {
        const link = node('a', `↧ ${file.name} · ${(file.size / 1024).toFixed(0)} KB`, 'file');
        link.href = assetURL(file.key);
        link.download = file.name;
        files.append(link);
      }
    }
    content.append(files);
    for (const card of message.cards || []) {
      const box = node('div', undefined, 'link-card');
      if (Number.isInteger(card.color))
        box.style.borderLeftColor = `#${card.color.toString(16).padStart(6, '0')}`;
      if (card.author?.name) box.append(node('strong', card.author.name, 'card-author'));
      if (card.title) {
        const title = node(card.url ? 'a' : 'strong', card.title, 'card-title');
        if (card.url) {
          title.href = card.url;
          title.target = '_blank';
          title.rel = 'noopener noreferrer';
        }
        box.append(title);
      }
      if (card.description) box.append(node('div', card.description, 'card-description'));
      for (const field of card.fields || []) {
        box.append(node('strong', field.name), node('div', field.value, 'card-description'));
      }
      if (card.imageKey) {
        const picture = node('img');
        picture.src = assetURL(card.imageKey);
        picture.alt = card.title || 'Link preview';
        box.append(picture);
      }
      if (card.footer?.text) box.append(node('div', card.footer.text, 'hint'));
      content.append(box);
    }
    row.append(content);
    $('messages').append(row);
  }
  if (plan.importFooter) {
    const footer = node('div', undefined, 'import-header import-footer');
    footer.id = 'transfer-footer-preview';
    const identity = node('div', undefined, 'archiver-identity');
    if (plan.headerAvatar) {
      const avatar = node('img');
      avatar.src = assetURL(plan.headerAvatar);
      avatar.className = 'avatar';
      avatar.alt = '';
      identity.append(avatar);
    }
    identity.append(
      node('strong', plan.archiver?.displayName || 'Channel Archiver'),
      node('span', 'APP', 'badge'),
    );
    const summary = node('p', undefined, 'transfer-route');
    summary.append(
      node('code', `#${plan.sourceChannel.replace(/^#/, '')}`),
      node('span', ' · '),
      node('strong', `${plan.messages.length} messages`),
    );
    footer.append(identity, node('h2', 'End Transfer'), summary);
    $('messages').append(footer);
  }
  if (!plan.messages.length)
    $('messages').append(
      node('p', 'No messages selected. Restore messages above to continue.', 'hint'),
    );
  filterPreview();
  $('check').disabled = !plan.messages.length;
  $('restore-messages').disabled = !excluded.length;
}
function verificationCard(route) {
  const card = node('section', undefined, 'transfer-report');
  const report = route.verification;
  const heading = node('div', undefined, 'row between');
  heading.append(
    node('strong', route.label),
    node(
      'span',
      report.ok ? 'Verified' : 'Review needed',
      `badge ${report.ok ? 'success' : 'attention'}`,
    ),
  );
  card.append(heading, node('p', verificationSummary(report), 'hint'));
  if (route.completed && !report.ok)
    card.append(
      node(
        'p',
        'Messages finished sending. These checks need review; they do not restart or remove your copied posts.',
        'hint',
      ),
    );
  const issues = [...(report.errors || []), ...(report.warnings || [])];
  if (issues.length) {
    const detail = node('details'),
      list = node('ul');
    detail.append(
      node('summary', `Review ${issues.length} check${issues.length === 1 ? '' : 's'}`),
    );
    for (const issue of issues) list.append(node('li', issue));
    detail.append(list);
    card.append(detail);
  }
  return card;
}
async function checkTarget() {
  const checkedPlan = plan;
  const checkedCredentials = credentials();
  const data = await api('check-target', checkedCredentials);
  if (
    checkedPlan !== plan ||
    Object.entries(credentials()).some(([key, value]) => value !== checkedCredentials[key])
  )
    return;
  destination = data.target;
  destination.transmogChannelId = data.transmog?.channelId;
  destination.continueTransmog = !!data.canContinueTransmog;
  for (const id of ['header-destination'])
    if ($(id)) {
      const link = node(
        'a',
        destination.channelName ? `#${destination.channelName}` : '#webhook channel',
      );
      link.href = `https://discord.com/channels/${destination.guildId}/${destination.channelId}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      $(id).replaceChildren(link);
      if (data.transmog) {
        const secondary = node('a', 'Second channel');
        secondary.href = `https://discord.com/channels/${data.transmog.guildId}/${data.transmog.channelId}`;
        secondary.target = '_blank';
        secondary.rel = 'noopener noreferrer';
        $(id).append(node('span', ' + '), secondary);
      }
    }
  const destinationLink = node(
    'a',
    destination.channelName ? `#${destination.channelName}` : 'Webhook’s channel',
  );
  destinationLink.href = `https://discord.com/channels/${destination.guildId}/${destination.channelId}`;
  destinationLink.target = '_blank';
  destinationLink.rel = 'noopener noreferrer';
  const heading = node('strong');
  heading.append(node('span', 'Destination: '), destinationLink);
  const ids = node('details'),
    idsTitle = node('summary', 'Channel details');
  ids.append(
    idsTitle,
    node('div', `Channel ID: ${destination.channelId}`),
    node('div', `Server ID: ${destination.guildId}`),
    node('div', `Webhook: ${destination.name}`),
  );
  $('target').replaceChildren(
    heading,
    ...(destination.guildName ? [node('div', destination.guildName)] : []),
    node(
      'div',
      destination.channelName
        ? destination.channelNameSource === 'invite'
          ? 'Name resolved from the matching channel invite.'
          : 'Name entered by you and remembered for this channel ID.'
        : 'Destination confirmed from the webhook. Discord will display the channel’s name in the imported heading.',
    ),
    ids,
    ...(data.assets ? [node('div', `Avatar storage channel ID: ${data.assets.channelId}`)] : []),
    node(
      'div',
      data.existingRun
        ? 'Existing import found. Confirmed posts will be reused.'
        : 'This import will append messages to this channel. Earlier posts stay in place.',
    ),
  );
  $('target').hidden = false;
  const reports = (data.routes || []).filter((route) => route.verification);
  if (reports.length) $('result').replaceChildren(...reports.map(verificationCard));
  if (plan.routing?.enabled)
    for (const route of data.routes) {
      const line = node('div'),
        link = node('a', route.key === 'transmog' ? 'Second destination' : 'Main destination');
      link.href = `https://discord.com/channels/${destination.guildId}/${route.channelId}`;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      line.append(link, node('span', ` · ${route.count} messages`));
      $('target').append(line);
    }
  if (data.canContinueTransmog) {
    const main = data.routes.find((route) => route.key === 'primary');
    $('target').append(
      node(
        'div',
        `The main channel finished sending. Continue with the second channel. The main report holds ${countLabel(main.verificationIssues, 'verification issue')}.`,
      ),
    );
  }
  pending = data.pending[0] || null;
  $('recovery').hidden = !pending;
  if (pending)
    $('pending-content').textContent =
      `${pending.kind === 'avatar' ? 'In the avatar backup channel' : pending.route === 'transmog' ? 'In the second channel' : 'In the main channel'}\n\n${pending.content}`;
  $('send').disabled = !!pending || !destination.channelId;
  $('send').textContent = data.canContinueTransmog
    ? `Continue second channel (${countLabel(plan.routing.transmogCount, 'message')})`
    : data.completed
      ? 'Resume and verify existing import'
      : data.transmog
        ? `Import to both channels (${plan.messages.length} messages)`
        : plan.importScope === 'full'
          ? `Import full channel (${plan.messages.length} messages)`
          : `Import ${plan.messages.length}-message test`;
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const { busy, job } = await api('status');
    jobBusy = busy;
    lastPhase = job.phase;
    $('phase').textContent =
      !busy && !plan && lastResultPlanId
        ? 'Prepare the updated selection'
        : phaseLabel(job, !!plan);
    $('phase').dataset.state = job.phase;
    const progress = progressState(job);
    $('transfer-progress').hidden = !progress;
    if (progress) {
      $('progress-label').textContent = progress.label;
      $('progress-bar').max = progress.total;
      if (progress.current === null) $('progress-bar').removeAttribute('value');
      else $('progress-bar').value = progress.current;
    }
    if (job.logs.length) {
      $('log').textContent = job.logs.map((l) => l.message).join('\n');
      $('log').scrollTop = $('log').scrollHeight;
    } else if (job.phase === 'idle' && plan)
      $('log').textContent =
        `Ready: ${plan.messages.length} source messages, ${plan.fileCount} files, ${plan.avatarCount} avatars.\nYour choices are saved locally. Check the destination to start a transfer or resume its saved progress.`;
    disableBusy(busy);
    if (job.error && job.error !== lastJobError) {
      showError(new Error(job.error));
      if (destination && plan) {
        try {
          await checkTarget();
        } catch {
          /* The original error remains visible. */
        }
      }
    }
    lastJobError = job.error;
    if (!plan && job.selection && lastSelectionId !== job.selection.id) {
      lastSelectionId = job.selection.id;
      $('preview-title').textContent =
        `${job.selection.sourceGuild} / #${job.selection.sourceChannel}`;
      $('summary').textContent = `${job.selection.count} messages selected`;
      $('range').textContent =
        `${job.selection.selectedTotal} source messages → ${job.selection.count} selected · ${job.selection.announcementFilter?.omitted.length || 0} announcements omitted · Media preflight must pass before importing.`;
      renderAnnouncementReview(job.selection.announcementFilter);
      $('warnings').replaceChildren();
      $('messages').replaceChildren(
        node(
          'p',
          'The filter review is ready. Media preflight must finish before a conversation preview can be imported.',
          'hint',
        ),
      );
    }
    if (job.result?.plan && lastResultPlanId !== job.result.plan.id) renderPlan(job.result.plan);
    if (job.result?.verification && !$('result').hasChildNodes()) {
      const result = job.result;
      const link = node('a', 'Open the imported channel');
      link.href = result.channelURL;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      $('result').append(
        node(
          'p',
          `Verified ${result.verification.sourceMessages} source messages and ${result.verification.messages} conversation posts. Avatars: ${result.verification.avatarLinks || 0} direct links; ${result.verification.avatars} uploaded backups.`,
        ),
        link,
        node('p', `Saved report: ${result.report}`, 'hint'),
      );
      $('result').append(
        node(
          'p',
          `File content verified: ${result.verification.filesVerified || 0}. Exact files: ${result.verification.exactFiles || 0}; recognized metadata-only changes: ${result.verification.metadataOnlyFiles || 0}.`,
          'hint',
        ),
        ...(result.verification.warnings || []).map((w) => node('p', w, 'hint')),
      );
    }
    if (job.result?.routes && !$('result').hasChildNodes())
      for (const route of job.result.routes) {
        const link = node('a', `Open ${route.label}`);
        link.href = route.channelURL;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        $('result').append(
          node(
            'p',
            `${route.label}: verified ${route.verification.sourceMessages} source messages, ${route.verification.messages} conversation posts, and ${route.verification.filesVerified} files.`,
          ),
          link,
          node('p', `Saved report: ${route.report}`, 'hint'),
        );
      }
    if (job.result?.diagnostic && !$('result').hasChildNodes()) {
      const diagnostic = job.result.diagnostic;
      $('result').append(
        node('p', 'Read-only attachment inspection finished. No Discord messages were changed.'),
        ...diagnostic.files.map((f) =>
          node(
            'p',
            `${f.expectedName}: ${f.expectedBytes} original bytes → ${f.actualDownloadBytes} downloaded bytes. ${f.integrity?.detail || (f.exactBytes ? 'SHA-256 matches.' : 'File bytes differ; evidence saved for investigation.')}`,
            'hint',
          ),
        ),
        ...diagnostic.errors.map((e) => node('p', e, 'hint')),
        node('p', `Saved report: ${diagnostic.reportFile}`, 'hint'),
      );
    }
  } catch (error) {
    showError(error);
  } finally {
    polling = false;
  }
}
function action(id, fn) {
  $(id).addEventListener('click', async () => {
    clearError();
    $(id).disabled = true;
    try {
      await fn();
    } catch (error) {
      showError(error);
    } finally {
      $(id).disabled = false;
      disableBusy(jobBusy);
    }
  });
}
action('demo', async () => {
  plan = null;
  destination = null;
  pending = null;
  lastResultPlanId = null;
  lastSelectionId = null;
  clearError();
  $('result').replaceChildren();
  await api('demo', {});
  await poll();
});
action('browse', async () => {
  const result = await api('choose-file', {});
  if (result.path) {
    $('export-path').value = result.path;
    $('announcement-filter').checked = announcementFilterPreference;
    $('repair-previews').checked = previewRepairPreference;
    invalidateSelection();
  }
});
function invalidateSelection() {
  plan = null;
  destination = null;
  $('check').disabled = true;
  $('send').disabled = true;
  $('target').hidden = true;
  $('result').replaceChildren();
  $('scope-badge').textContent =
    $('sample-start').value === 'all' ? 'Full channel' : '50-message test';
  $('announcement-review').hidden = true;
  $('message-selection-tools').hidden = true;
  $('preview-tools').hidden = true;
  $('preview-search').value = '';
  $('route-filter').value = 'all';
  $('enable-transmog').checked = false;
  $('enable-transmog').disabled = true;
  $('transmog-settings').hidden = true;
  $('preview-title').textContent = 'Prepare your selection';
  $('summary').textContent = 'Not prepared';
  $('range').textContent = 'Prepare again to check this selection.';
  $('warnings').replaceChildren();
  $('messages').replaceChildren();
  $('phase').textContent = 'Selection changed — prepare a new preview';
}
$('sample-start').addEventListener('change', () => {
  $('custom-start').hidden = $('sample-start').value !== 'custom';
  invalidateSelection();
});
$('custom-start').addEventListener('input', invalidateSelection);
$('export-path').addEventListener('input', () => {
  $('announcement-filter').checked = announcementFilterPreference;
  $('repair-previews').checked = previewRepairPreference;
  invalidateSelection();
});
$('announcement-filter').addEventListener('change', () => {
  announcementFilterPreference = $('announcement-filter').checked;
  invalidateSelection();
});
$('repair-previews').addEventListener('change', () => {
  previewRepairPreference = $('repair-previews').checked;
  invalidateSelection();
});
$('avatar-mode').addEventListener('change', () => {
  showAvatarMode();
  invalidateSelection();
});
action('prepare', async () => {
  if (!$('export-path').value.trim()) throw new Error('Choose the JSON export first.');
  plan = null;
  destination = null;
  pending = null;
  lastResultPlanId = null;
  lastSelectionId = null;
  $('recovery').hidden = true;
  $('result').replaceChildren();
  await api('prepare', {
    path: $('export-path').value,
    start: $('sample-start').value === 'custom' ? $('custom-start').value : $('sample-start').value,
    avatarMode: $('avatar-mode').value,
    filterAnnouncements: $('announcement-filter').checked,
    repairPreviews: $('repair-previews').checked,
  });
  await poll();
});
for (const id of ['webhook', 'transmog-webhook', 'asset-webhook', 'destination-label'])
  $(id).addEventListener('input', () => {
    if (id === 'webhook') $('destination-label').value = '';
    destination = null;
    pending = null;
    $('recovery').hidden = true;
    $('send').disabled = true;
    $('target').hidden = true;
  });
$('enable-transmog').addEventListener('change', () =>
  changeMessageRoute([], null, $('enable-transmog').checked),
);
$('route-filter').addEventListener('change', filterPreview);
$('preview-search').addEventListener('input', filterPreview);
$('clear-preview-search').addEventListener('click', () => {
  $('preview-search').value = '';
  filterPreview();
  $('preview-search').focus();
});
action('check', checkTarget);
$('restore-messages').addEventListener('click', () => {
  if (plan)
    changeMessageSelection(
      plan.selectionItems.map((message) => message.id),
      true,
    );
});
action('diagnose', async () => {
  $('result').replaceChildren();
  await api('diagnose', { webhook: $('webhook').value.trim() });
  await poll();
});
action('send', async () => {
  if (!destination?.channelId) throw new Error('Check the destination webhook first.');
  $('result').replaceChildren();
  await api('import', {
    ...credentials(),
    channelId: destination.channelId,
    transmogChannelId: destination.transmogChannelId,
    continueTransmog: destination.continueTransmog,
  });
  await poll();
});
action('stop', async () => {
  await api('stop', {});
});
action('found', async () => {
  await api('reconcile', {
    ...credentials(),
    key: pending.key,
    route: pending.route,
    action: 'found',
    messageId: $('message-id').value.trim(),
  });
  await checkTarget();
});
action('absent', async () => {
  if (
    !confirm(
      'Only continue if you checked the channel and this exact post is absent. The importer will send it again.',
    )
  )
    return;
  await api('reconcile', {
    ...credentials(),
    key: pending.key,
    route: pending.route,
    action: 'absent',
  });
  await checkTarget();
});
try {
  const boot = await api('bootstrap');
  announcementFilterPreference = boot.last.filterAnnouncements ?? true;
  previewRepairPreference = boot.last.repairPreviews ?? true;
  $('announcement-filter').checked = announcementFilterPreference;
  $('repair-previews').checked = previewRepairPreference;
  if (boot.last.path) $('export-path').value = boot.last.path;
  if (boot.plan) renderPlan(boot.plan);
  if (boot.lastDestination?.channelName) {
    $('target').replaceChildren(
      node('strong', `Remembered destination: #${boot.lastDestination.channelName}`),
      node('div', 'Paste its webhook and check the destination to use it.'),
    );
    $('target').hidden = false;
  }
  showExportAudit(boot.exportAudit);
  if (boot.restoreNotice) showError(new Error(boot.restoreNotice));
} catch (error) {
  showError(error);
}
await poll();
setInterval(poll, 1200);
