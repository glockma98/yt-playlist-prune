// yt-playlist-prune: remove videos from one of your own YouTube playlists by rule.
// Paste into the browser DevTools console on https://www.youtube.com/playlist?list=<id>.
// See README.md for the fields available to the rules.
(async () => {
  const CONFIG = {
    // Only report what would happen. Set to false to actually remove videos.
    dryRun: true,
    // Download the whole playlist with every decision as JSON first.
    exportList: true,
    // Abort unless this channel handle is signed in, e.g. '@example'. Empty: no check.
    expectedHandle: '',
    // A video is removed when remove(v) is true and keep(v) is false.
    keep: (v) => v.addedRank < 20,
    remove: (v) => true,

    // Other rules, for example:
    //   keep: (v) => v.addedRank >= v.total - 20          keep the 20 added first
    //   keep: () => false                                 empty the playlist
    //   remove: (v) => v.unavailable                      only private/deleted videos
    //   remove: (v) => v.watchedPercent >= 90             watched (YouTube's own threshold differs)
    //   remove: (v) => v.ageDays > 365 * 2                published more than two years ago
    //   remove: (v) => v.isShort                          Shorts only
    //   remove: (v) => v.durationSeconds > 3 * 3600       longer than three hours
    //   remove: (v) => /^@?somechannel$/i.test(v.channel) one channel
  };

  const BATCH = 100;
  const PAUSE_MS = 300;
  // Protobuf {104: {1: 0}}: the "show unavailable videos" switch of the playlist page.
  const SHOW_UNAVAILABLE = 'wgYCCAA=';
  // playlistVideoOrder values of the playlist sort menu.
  const ORDER_ADDED_NEWEST = 1;
  const ORDER_ADDED_OLDEST = 2;

  const log = (...a) => console.log('%c[prune]', 'color:#e33;font-weight:bold', ...a);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const playlistId = new URLSearchParams(location.search).get('list');
  if (location.hostname !== 'www.youtube.com' || !playlistId) {
    throw new Error('Open the playlist page first: https://www.youtube.com/playlist?list=...');
  }
  if (playlistId === 'LL' || playlistId === 'LM') {
    throw new Error('Liked videos are removed by unliking them, which this script does not do.');
  }

  async function authHeader() {
    const cookies = Object.fromEntries(document.cookie.split('; ').map((c) => {
      const i = c.indexOf('=');
      return [c.slice(0, i), c.slice(i + 1)];
    }));
    const sapisid = cookies.SAPISID || cookies['__Secure-3PAPISID'];
    if (!sapisid) throw new Error('Not signed in.');
    const ts = Math.floor(Date.now() / 1000);
    const hash = await crypto.subtle.digest('SHA-1',
      new TextEncoder().encode(`${ts} ${sapisid} https://www.youtube.com`));
    const hex = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `SAPISIDHASH ${ts}_${hex}`;
  }

  async function api(endpoint, body) {
    // English responses keep the text parsing below independent of the UI language.
    const context = structuredClone(ytcfg.get('INNERTUBE_CONTEXT'));
    context.client.hl = 'en';
    context.client.gl = 'US';
    const res = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: await authHeader(),
        'X-Origin': 'https://www.youtube.com',
        // Picks the Google account the page is signed in with when several are.
        'X-Goog-AuthUser': String(ytcfg.get('SESSION_INDEX') ?? 0),
        'X-Youtube-Client-Name': '1',
        'X-Youtube-Client-Version': ytcfg.get('INNERTUBE_CLIENT_VERSION'),
      },
      body: JSON.stringify({ context, ...body }),
    });
    if (!res.ok) throw new Error(`${endpoint}: HTTP ${res.status}`);
    return res.json();
  }

  function findAll(node, key, acc = []) {
    if (!node || typeof node !== 'object') return acc;
    if (node[key] !== undefined) acc.push(node[key]);
    for (const k in node) findAll(node[k], key, acc);
    return acc;
  }

  function parseDuration(text) {
    if (!text || !/^\d+(:\d+)+$/.test(text.trim())) return null;
    return text.trim().split(':').reduce((s, p) => s * 60 + Number(p), 0);
  }

  const AGE_UNITS = [
    [/^(mo|months?)$/, 30.44], [/^(y|years?)$/, 365.25], [/^(w|weeks?)$/, 7],
    [/^(d|days?)$/, 1], [/^(h|hours?)$/, 1 / 24], [/^(m|min|minutes?)$/, 1 / 1440],
    [/^(s|seconds?)$/, 1 / 86400],
  ];

  // Parses e.g. "1.1M • 3d ago", "17K 8y ago", "1,234 views • 2 years ago".
  function parseInfo(text) {
    let ageDays = null;
    let views = null;
    const age = text.match(/(\d+)\s*([a-z]+)\s+ago/i);
    if (age) {
      const unit = AGE_UNITS.find(([re]) => re.test(age[2].toLowerCase()));
      if (unit) ageDays = Number(age[1]) * unit[1];
      text = text.replace(age[0], '');
    }
    if (/no views/i.test(text)) views = 0;
    const v = text.match(/(\d[\d,]*(?:\.\d+)?)\s*([KMB])?/);
    if (views === null && v) {
      views = Number(v[1].replace(/,/g, '')) * ({ K: 1e3, M: 1e6, B: 1e9 }[v[2]] ?? 1);
    }
    return { ageDays, views };
  }

  const isUnavailableTitle = (t) => /^\[(private|deleted|unavailable) video\]$/i.test(t);

  function fromPlaylistVideoRenderer(r) {
    const title = r.title?.runs?.map((x) => x.text).join('') ?? r.title?.simpleText ?? '';
    const byline = r.shortBylineText?.runs?.[0];
    const info = (r.videoInfo?.runs ?? []).map((x) => x.text).join('');
    return {
      videoId: r.videoId,
      setVideoId: r.setVideoId ?? null,
      title,
      channel: byline?.text ?? '',
      channelId: byline?.navigationEndpoint?.browseEndpoint?.browseId ?? null,
      durationSeconds: r.lengthSeconds != null ? Number(r.lengthSeconds) : null,
      watchedPercent: findAll(r, 'percentDurationWatched')[0] ?? 0,
      isShort: !!r.navigationEndpoint?.reelWatchEndpoint,
      unavailable: r.isPlayable === false || isUnavailableTitle(title),
      ...parseInfo(info),
    };
  }

  function fromLockup(l) {
    const meta = l.metadata?.lockupMetadataViewModel ?? {};
    const title = meta.title?.content ?? '';
    const rows = meta.metadata?.contentMetadataViewModel?.metadataRows ?? [];
    const channelIds = findAll(meta, 'browseId').filter((id) => id.startsWith('UC'));
    const info = rows.slice(1).flatMap((r) => (r.metadataParts ?? []).map((p) => p.text?.content ?? '')).join(' ');
    const badge = findAll(l.contentImage, 'thumbnailBadgeViewModel').map((b) => b.text).find(parseDuration);
    return {
      videoId: l.contentId,
      // The new layout only exposes the playlist entry id through a lazily loaded menu.
      setVideoId: findAll(l, 'setVideoId')[0] ?? null,
      title,
      channel: rows[0]?.metadataParts?.[0]?.text?.content ?? '',
      channelId: channelIds[0] ?? null,
      durationSeconds: parseDuration(badge),
      watchedPercent: findAll(l.contentImage, 'thumbnailOverlayProgressBarViewModel')[0]?.startPercent ?? 0,
      isShort: l.contentType === 'LOCKUP_CONTENT_TYPE_SHORT' || findAll(l, 'reelWatchEndpoint').length > 0,
      unavailable: isUnavailableTitle(title),
      ...parseInfo(info),
    };
  }

  const SKIP_KEYS = new Set(['header', 'sidebar', 'microformat', 'frameworkUpdates', 'topbar', 'responseContext']);

  function collect(node, out) {
    if (!node || typeof node !== 'object') return;
    if (node.playlistVideoRenderer) return void out.items.push(fromPlaylistVideoRenderer(node.playlistVideoRenderer));
    if (node.lockupViewModel && /VIDEO|SHORT/.test(node.lockupViewModel.contentType ?? '')) {
      return void out.items.push(fromLockup(node.lockupViewModel));
    }
    if (node.continuationCommand?.token) out.cont = node.continuationCommand.token;
    for (const k in node) if (!SKIP_KEYS.has(k)) collect(node[k], out);
  }

  async function loadPlaylist() {
    let first = await api('browse', { browseId: `VL${playlistId}`, params: SHOW_UNAVAILABLE });
    let out = { items: [], cont: null };
    collect(first, out);
    if (!out.items.length) {
      first = await api('browse', { browseId: `VL${playlistId}` });
      out = { items: [], cont: null };
      collect(first, out);
    }
    const items = [...out.items];
    while (out.cont) {
      const d = await api('browse', { continuation: out.cont });
      out = { items: [], cont: null };
      collect(d.onResponseReceivedActions ?? d, out);
      if (!out.items.length) break;
      items.push(...out.items);
      log(`loaded ${items.length}`);
    }
    return { first, items };
  }

  const menu = await api('account/account_menu', {});
  const account = findAll(menu, 'activeAccountHeaderRenderer')[0] ?? {};
  const accountName = account.accountName?.simpleText ?? '?';
  const handle = account.channelHandle?.simpleText ?? '?';
  log(`account: ${accountName} ${handle}`);
  if (CONFIG.expectedHandle && handle.toLowerCase() !== CONFIG.expectedHandle.toLowerCase()) {
    throw new Error(`Signed in as ${handle}, expected ${CONFIG.expectedHandle}.`);
  }

  const { first, items } = await loadPlaylist();
  if (findAll(first.header, 'isEditable')[0] === false) {
    throw new Error('This playlist is not editable by the signed-in account.');
  }
  const title = findAll(first.header, 'pageTitle').find((t) => typeof t === 'string')
    ?? findAll(first.header, 'title').map((t) => t.simpleText ?? t.runs?.[0]?.text).find(Boolean)
    ?? playlistId;

  const sortItem = (findAll(first, 'sortFilterSubMenuRenderer')[0]?.subMenuItems ?? []).find((i) => i.selected);
  const order = findAll(sortItem, 'playlistVideoOrder')[0];
  const total = items.length;
  log(`playlist: ${title} (${playlistId}), ${total} videos, sort: ${sortItem?.title ?? 'unknown'}`);

  items.forEach((v, position) => {
    v.position = position;
    v.total = total;
    // A getter that throws instead of undefined: `undefined < 20` is false and would remove everything.
    Object.defineProperty(v, 'addedRank', {
      enumerable: false,
      get() {
        if (order === ORDER_ADDED_NEWEST) return position;
        if (order === ORDER_ADDED_OLDEST) return total - 1 - position;
        throw new Error(`addedRank needs the playlist sorted by "Date added"; current sort: ${sortItem?.title ?? 'unknown'}.`);
      },
    });
  });

  // Decide everything before touching the playlist so a broken rule cannot leave it half pruned.
  for (const v of items) v.decision = !CONFIG.keep(v) && CONFIG.remove(v) ? 'remove' : 'keep';
  const toRemove = items.filter((v) => v.decision === 'remove');
  const kept = items.filter((v) => v.decision === 'keep');

  // Removal by video id drops every copy of that video, including ones the rules keep.
  const keptIds = new Set(kept.map((v) => v.videoId));
  const blocked = toRemove.filter((v) => !v.setVideoId && keptIds.has(v.videoId));
  const actions = toRemove.filter((v) => !blocked.includes(v));

  const row = (v) => ({ pos: v.position + 1, title: v.title, channel: v.channel, age: v.ageDays?.toFixed(0), watched: v.watchedPercent });
  log(`keep ${kept.length}, remove ${actions.length}${blocked.length ? `, skipped ${blocked.length} duplicates of kept videos` : ''}`);
  console.log('kept:');
  console.table(kept.slice(0, 100).map(row));
  console.log('removed:');
  console.table(actions.slice(0, 100).map(row));
  if (kept.length > 100 || actions.length > 100) log('tables show the first 100 entries; the export has all');

  if (CONFIG.exportList) {
    const rank = (v) => { try { return v.addedRank; } catch { return null; } };
    const data = {
      exported: new Date().toISOString(), account: handle, playlistId, title, sort: sortItem?.title ?? null,
      items: items.map((v) => ({ ...v, addedRank: rank(v) })),
    };
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    a.download = `playlist-${playlistId}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    log(`exported ${a.download}`);
  }

  if (CONFIG.dryRun) return log('dryRun is on, nothing was removed');
  if (!actions.length) return log('nothing to remove');
  if (!confirm(`Remove ${actions.length} of ${total} videos from "${title}" on ${handle}?`)) return log('aborted');

  const toAction = (v) => (v.setVideoId
    ? { action: 'ACTION_REMOVE_VIDEO', setVideoId: v.setVideoId }
    : { action: 'ACTION_REMOVE_VIDEO_BY_VIDEO_ID', removedVideoId: v.videoId });
  const send = async (batch) => {
    const r = await api('browse/edit_playlist', { playlistId, actions: batch.map(toAction) }).catch((e) => ({ error: e }));
    return r.status === 'STATUS_SUCCEEDED';
  };

  let removed = 0;
  const failed = [];
  for (let i = 0; i < actions.length; i += BATCH) {
    const batch = actions.slice(i, i + BATCH);
    if (await send(batch)) {
      removed += batch.length;
    } else {
      // A single stale entry rejects the whole batch ("Precondition check failed").
      for (const v of batch) {
        if (await send([v])) removed++;
        else failed.push(v);
      }
    }
    log(`removed ${removed}/${actions.length}`);
    await sleep(PAUSE_MS);
  }
  log(`done: removed ${removed}, failed ${failed.length}. Reload the page to see the result.`);
  if (failed.length) console.table(failed.map(row));
})();
