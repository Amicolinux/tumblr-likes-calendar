/*
 * Tumblr Likes Calendar  —  v0.5.0
 * --------------------------------
 * Runs in the MAIN world (page context) so it can use window.tumblr.apiFetch,
 * the authenticated fetch helper Tumblr exposes to extensions. No API key,
 * no OAuth: it piggybacks on your logged-in session.
 *
 * What's new in 0.5.0:
 *   - Followed blogs get their own heatmap calendar ("Post calendar"): one
 *     grid per year of the indexed posts, by publication date. Click a day to
 *     list that day's posts with thumbnails, right in the panel.
 *   - Every post in a day list (likes and followed blogs) has an
 *     "Open on Tumblr ↗" link to the post itself. Clicking a day still lists
 *     it in the panel: there is no reliable Tumblr URL for a whole day.
 *   - New "Help" tab: how to report a bug (GitHub issue, or email without a
 *     GitHub account) and a local diagnostic report (versions, record counts,
 *     scan progress, errors of this session) to download or copy. It contains
 *     no tags, blog names or post content, and is never sent anywhere.
 *   - The gallery shows "Loading…" while it loads and ignores a filter that
 *     has already been replaced by a newer one.
 *   - The likes download retries temporary errors (e.g. rate limits) with a
 *     growing pause, and stops at once if the Tumblr session has expired.
 *   - Image and post addresses are checked when they are saved, not only when
 *     they are shown.
 *   - Big libraries are read from the local database in batches, so the post
 *     calendar, tag suggestions and gallery keep working with hundreds of
 *     thousands of followed-blog posts (no "serialized value is too large").
 *
 * What's new in 0.4.1:
 *   - The gallery is now virtualized: it can show ALL your liked images, not
 *     just the 400 most recent, while keeping the page light. Only the rows
 *     visible on screen are drawn in the DOM and recycled as you scroll, so the
 *     browser stays fast even with tens of thousands of likes.
 *   - Filter the gallery in place: a search box above the grid filters by tag,
 *     or by "blog:name", without leaving the gallery. Click an image's blog
 *     caption to filter to that blog.
 *   - A year/month jump rail on the right lets you leap straight to any period
 *     instead of scrolling for ages.
 *   - The gallery and tag suggestions open much faster with many likes.
 *   - Fixed mixed-up results when clicking days, blogs, tags or gallery
 *     filters quickly one after another.
 *   - Safer links: suspicious post or image addresses are never turned into
 *     clickable links.
 *   - Clicking a tag on a result now always searches that exact tag.
 *   - Typing just "blog:" now tells you to add a blog name.
 *   - The Heatmap/Gallery buttons always show which view is active.
 *
 * What's new in 0.4.0:
 *   - Gallery view of your likes: a "Gallery" toggle on the Calendar tab shows
 *     your liked image posts as a thumbnail grid, newest first.
 *   - Search your likes by blog: type "blog:name" in the search box, or click a
 *     blog name in any result, to list every like from that blog.
 *
 * What's new in 0.3.0:
 *   - "Blog seguiti" (followed blogs): a second tab that indexes the original
 *     image posts of the blogs you follow and lets you search them by tag,
 *     shown as a thumbnail grid. Data lives in its own IndexedDB store.
 *   - The scan is manual, selectable (all blogs or a chosen subset),
 *     incremental and RESUMABLE: it remembers where it stopped per blog, so
 *     closing the page and reopening it continues instead of restarting.
 *     Scope for 0.3.0: original posts only, with at least one image.
 *
 * Inherited from 0.2.0 (unchanged):
 *   - Likes heatmap calendar + tag search, backed by IndexedDB.
 *     /v2/user/likes -> response.likedPosts[], paginated via response.links.next.
 *
 * Data flow for followed blogs:
 *   /v2/user/following            -> response.blogs[] (+ response.totalBlogs)
 *   /v2/blog/{blog}/posts?npf=true -> response.posts[] (+ response.totalPosts),
 *                                     paginated via response.links.next.href
 */
(function () {
  'use strict';

  if (window.__tumblrLikesCalendarLoaded) return;
  window.__tumblrLikesCalendarLoaded = true;

  // Keep in step with manifest.json "version" (tests/e2e.cjs checks it): a
  // MAIN-world content script cannot read the manifest at runtime.
  const TLC_VERSION = '0.5.0';
  const LEGACY_CACHE_KEY = 'tlc:cache:v1';  // v0.1.x localStorage key (per-day counts only)
  const DB_NAME = 'TumblrLikesCalendar';
  const DB_VERSION = 2;                 // bumped for the followed-blogs stores
  const STORE_POSTS = 'posts';          // likes
  const STORE_META = 'meta';            // likes summary + followed summary
  const STORE_FOLLOWED = 'followed';    // posts from blogs you follow
  const STORE_SCAN = 'scanState';       // per-blog scan progress (resumable)
  const META_ID = 'summary';            // likes meta id
  const FOLLOW_META_ID = 'followSummary';
  const PAGE_LIMIT = 50;                // likes per API page
  const BLOG_PAGE_LIMIT = 20;           // posts per API page for a followed blog
  const PAGE_SLEEP_MS = 180;            // gentle pause between like pages
  const BLOG_PAGE_SLEEP_MS = 260;       // gentle pause between blog pages (be polite)
  const FOLLOW_PAGE_SLEEP_MS = 160;     // pause between following-list pages
  const TOP_TAGS_KEEP = 40;
  const SEARCH_RESULT_LIMIT = 300;
  const FOLLOWED_RESULT_LIMIT = 400;    // cap rendered thumbnails (followed-blog search)
  // Gallery virtual scrolling: no cap on how many images it can browse — only the
  // on-screen rows live in the DOM at any moment.
  const GAL_MIN = 118;                  // min thumbnail size (px), matches the grid
  const GAL_GAP = 8;                    // gap between thumbnails (px)
  const GAL_OVERSCAN = 3;               // extra rows drawn above/below the viewport
  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const normTag = (t) => String(t == null ? '' : t).trim().toLowerCase();
  // The ONLY gate for Tumblr-supplied URLs before they reach href/src (trap #5):
  // http(s) or protocol-relative "//host/..." pass; javascript:, data:, relative
  // paths, non-strings → ''. Callers skip the attribute when it returns ''.
  const isHttpUrl = (u) => typeof u === 'string' && /^(https?:)?\/\//i.test(u);
  const safeUrl = (u) => {
    const s = typeof u === 'string' ? u.trim() : '';
    return isHttpUrl(s) ? s : '';
  };
  // Post permalink at parse time: a Tumblr-supplied URL only if it passes
  // isHttpUrl; a missing one falls back to https://<blog>.tumblr.com/post/<id>,
  // an unsafe one is dropped ('' = no link) rather than replaced.
  const parsePostUrl = (post, blog, id) => {
    const raw = post.postUrl || post.post_url;
    if (raw) return safeUrl(raw);
    return blogUrl(blog, `/post/${encodeURIComponent(id)}`);
  };
  // https://<blog>.tumblr.com[path] only for a plain Tumblr blog name: a name
  // like "evil.com/x" would otherwise move the link to another host. '' if not.
  const BLOG_NAME_RE = /^[a-z0-9-]+$/i;
  const BLOG_PREFIX_HINT = 'Type a blog name after “blog:”, e.g. blog:staff (blog names are case-sensitive).';
  const blogUrl = (blog, path = '') =>
    (typeof blog === 'string' && BLOG_NAME_RE.test(blog)) ? `https://${blog}.tumblr.com${path}` : '';

  // ---- session error log (for the diagnostic report) ---------------------
  // In memory only, capped. Messages are scrubbed of URLs and blog names so the
  // report can be attached to a public bug report.
  const ERROR_LOG_MAX = 50;
  const errorLog = [];
  function errStatus(err) {
    if (!err || typeof err !== 'object') return null;
    const cands = [err.status, err.statusCode, err.response && err.response.status,
      err.meta && err.meta.status, err.response && err.response.meta && err.response.meta.status];
    for (const c of cands) { const n = Number(c); if (Number.isInteger(n) && n > 0) return n; }
    return null;
  }
  function scrubMessage(msg) {
    return String(msg == null ? '' : msg)
      .replace(/\/v2\/blog\/[^/\s?]+/g, '/v2/blog/<blog>')
      .replace(/(https?:)?\/\/[^\s"')]+/gi, '<url>')
      .slice(0, 300);
  }
  function logError(where, err) {
    errorLog.push({
      at: new Date().toISOString(),
      where,
      status: errStatus(err),
      msg: scrubMessage(err && err.message ? err.message : err),
    });
    if (errorLog.length > ERROR_LOG_MAX) errorLog.splice(0, errorLog.length - ERROR_LOG_MAX);
  }
  const errText = (err) => (err && err.message ? err.message : String(err));

  // ---- IndexedDB layer ----------------------------------------------------
  let _dbPromise = null;
  function openDB() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        // Likes store (v1)
        if (!db.objectStoreNames.contains(STORE_POSTS)) {
          const s = db.createObjectStore(STORE_POSTS, { keyPath: 'key' });
          s.createIndex('tags', 'tags', { multiEntry: true });
          s.createIndex('ts', 'ts', { unique: false });
          s.createIndex('blog', 'blog', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META, { keyPath: 'id' });
        }
        // Followed-blogs posts (v2)
        if (!db.objectStoreNames.contains(STORE_FOLLOWED)) {
          const f = db.createObjectStore(STORE_FOLLOWED, { keyPath: 'key' });
          f.createIndex('tags', 'tags', { multiEntry: true });
          f.createIndex('ts', 'ts', { unique: false });
          f.createIndex('blog', 'blog', { unique: false });
        }
        // Per-blog scan progress (v2)
        if (!db.objectStoreNames.contains(STORE_SCAN)) {
          db.createObjectStore(STORE_SCAN, { keyPath: 'blog' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return _dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }
  function reqDone(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // ---- paged full-store reads --------------------------------------------
  // A getAll() of a WHOLE store is one structured-clone message, and browsers
  // cap its size (Firefox: ~246 MiB — "The serialized value is too large" with
  // 328k followed posts, ~330 MB). A row-by-row cursor would freeze the tab
  // instead (trap #4). So stores that can grow are read in pages of `batch`
  // records by primary key: getAll(lowerBound(lastKey, open), batch). Few
  // round-trips (11k likes = 3), and no single message is ever large.
  const PAGE_READ_BATCH = 5000;
  async function forEachRecordPaged(storeName, batch, fn) {
    const db = await openDB();
    let lower;                          // first page: no range
    for (;;) {
      const tx = db.transaction(storeName, 'readonly');
      const store = tx.objectStore(storeName);
      const keyPath = store.keyPath;    // 'key' ("blog:id", unique) for posts/followed
      const range = lower === undefined ? null : IDBKeyRange.lowerBound(lower, true);
      const recs = await reqDone(store.getAll(range, batch));
      if (!recs.length) break;
      for (const r of recs) fn(r);
      if (recs.length < batch) break;
      lower = recs[recs.length - 1][keyPath];
    }
  }

  // ---- likes storage -----------------------------------------
  async function getMeta() {
    const db = await openDB();
    const tx = db.transaction(STORE_META, 'readonly');
    const res = await reqDone(tx.objectStore(STORE_META).get(META_ID));
    return res || null;
  }

  async function writeAll(records, meta) {
    const db = await openDB();
    const tx = db.transaction([STORE_POSTS, STORE_META], 'readwrite');
    const posts = tx.objectStore(STORE_POSTS);
    const metaStore = tx.objectStore(STORE_META);
    posts.clear();
    for (const r of records) posts.put(r);
    metaStore.put(meta);
    await txDone(tx);
  }

  async function postsByTag(tag) {
    const key = normTag(tag);
    if (!key) return [];
    const db = await openDB();
    const tx = db.transaction(STORE_POSTS, 'readonly');
    const idx = tx.objectStore(STORE_POSTS).index('tags');
    const out = await reqDone(idx.getAll(IDBKeyRange.only(key)));
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return out;
  }

  // All likes whose liked post belongs to a given blog, newest-first.
  async function postsByBlog(blog) {
    const name = String(blog == null ? '' : blog).trim();
    if (!name) return [];
    const db = await openDB();
    const tx = db.transaction(STORE_POSTS, 'readonly');
    const idx = tx.objectStore(STORE_POSTS).index('blog');
    const out = await reqDone(idx.getAll(IDBKeyRange.only(name)));
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return out;
  }

  // All records of `store` (likes by default) whose ts falls on a given LOCAL
  // day (dayKey 'YYYY-MM-DD'), newest-first. Same local-day bucketing as the
  // heatmaps, so the counts match exactly (trap #2).
  async function postsByDay(key, store = STORE_POSTS) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
    if (!m) return [];
    const start = new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0, 0);
    const end = new Date(+m[1], +m[2] - 1, +m[3] + 1, 0, 0, 0, 0);
    const lo = Math.floor(start.getTime() / 1000);
    const hi = Math.floor(end.getTime() / 1000);   // exclusive upper bound
    const db = await openDB();
    const tx = db.transaction(store, 'readonly');
    const idx = tx.objectStore(store).index('ts');
    const out = await reqDone(idx.getAll(IDBKeyRange.bound(lo, hi, false, true)));
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return out;
  }

  // Newest-first liked posts that have at least one image, up to `limit`.
  // Paged getAll() + in-memory filter/sort: a row-by-row cursor fires one event
  // per like and freezes the tab (trap #4); one whole-store getAll() can exceed
  // the serialization cap on a big library.
  async function likesWithImages(limit) {
    const out = [];
    await forEachRecordPaged(STORE_POSTS, PAGE_READ_BATCH, (r) => {
      if (r && r.images && r.images.length) out.push(r);
    });
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return Number.isFinite(limit) ? out.slice(0, Math.max(0, limit)) : out;
  }

  let _distinctTags = null;
  async function distinctTags() {
    if (_distinctTags) return _distinctTags;
    // Paged getAll(), tags collected in memory: a key cursor on the multiEntry
    // 'tags' index fires one event per (tag, like) pair (trap #4).
    // (index.getAllKeys() would return primary keys, not the tags.)
    const set = new Set();
    await forEachRecordPaged(STORE_POSTS, PAGE_READ_BATCH, (r) => {
      if (!r || !Array.isArray(r.tags)) return;
      for (const t of r.tags) if (typeof t === 'string' && t) set.add(t);
    });
    _distinctTags = Array.from(set).sort();
    return _distinctTags;
  }

  // ---- followed-blogs storage --------------------------------------------
  async function getFollowMeta() {
    const db = await openDB();
    const tx = db.transaction(STORE_META, 'readonly');
    const res = await reqDone(tx.objectStore(STORE_META).get(FOLLOW_META_ID));
    return res || null;
  }
  async function setFollowMeta(meta) {
    const db = await openDB();
    const tx = db.transaction(STORE_META, 'readwrite');
    tx.objectStore(STORE_META).put({ ...meta, id: FOLLOW_META_ID });
    await txDone(tx);
  }

  async function putFollowed(records) {
    if (!records.length) return;
    const db = await openDB();
    const tx = db.transaction(STORE_FOLLOWED, 'readwrite');
    const s = tx.objectStore(STORE_FOLLOWED);
    for (const r of records) s.put(r);
    await txDone(tx);
  }

  async function countFollowed() {
    const db = await openDB();
    const tx = db.transaction(STORE_FOLLOWED, 'readonly');
    return reqDone(tx.objectStore(STORE_FOLLOWED).count());
  }

  let _distinctFollowedTags = null;
  async function distinctFollowedTags() {
    if (_distinctFollowedTags) return _distinctFollowedTags;
    // Same as distinctTags(): paged getAll() + in-memory Set, no key cursor
    // (trap #4). The followed store reaches hundreds of thousands of posts: a
    // single whole-store getAll() overflows the serialization cap there.
    const set = new Set();
    await forEachRecordPaged(STORE_FOLLOWED, PAGE_READ_BATCH, (r) => {
      if (!r || !Array.isArray(r.tags)) return;
      for (const t of r.tags) if (typeof t === 'string' && t) set.add(t);
    });
    _distinctFollowedTags = Array.from(set).sort();
    return _distinctFollowedTags;
  }

  // Heatmap data for the followed-blogs store, shaped like the likes meta
  // ({total, counts, minTs, maxTs}). Paged getAll() + in-memory bucketing by
  // LOCAL day (traps #2 and #4): one whole-store getAll() failed live with
  // 328k posts ("The serialized value is too large"). Records without a
  // usable timestamp (ts 0) are left out: they would otherwise open a 1970 grid.
  async function followedHeatmapData() {
    const counts = Object.create(null);
    let total = 0, minTs = Infinity, maxTs = -Infinity;
    await forEachRecordPaged(STORE_FOLLOWED, PAGE_READ_BATCH, (r) => {
      const ts = r && Number(r.ts);
      if (!ts || !isFinite(ts) || ts <= 0) return;
      const k = dayKey(new Date(ts * 1000));
      counts[k] = (counts[k] || 0) + 1;
      total += 1;
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    });
    return { total, counts, minTs: total ? minTs : null, maxTs: total ? maxTs : null };
  }

  async function followedByTag(tag) {
    const key = normTag(tag);
    if (!key) return [];
    const db = await openDB();
    const tx = db.transaction(STORE_FOLLOWED, 'readonly');
    const idx = tx.objectStore(STORE_FOLLOWED).index('tags');
    const out = await reqDone(idx.getAll(IDBKeyRange.only(key)));
    out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    return out;
  }

  async function getScanState(blog) {
    const db = await openDB();
    const tx = db.transaction(STORE_SCAN, 'readonly');
    const res = await reqDone(tx.objectStore(STORE_SCAN).get(blog));
    return res || null;
  }
  async function setScanState(state) {
    const db = await openDB();
    const tx = db.transaction(STORE_SCAN, 'readwrite');
    tx.objectStore(STORE_SCAN).put(state);
    await txDone(tx);
  }
  // Whole-store getAll() is fine here: one small record per followed blog, so
  // it is bounded by the size of the following list, not by the posts.
  async function getAllScanState() {
    const db = await openDB();
    const tx = db.transaction(STORE_SCAN, 'readonly');
    const res = await reqDone(tx.objectStore(STORE_SCAN).getAll());
    return res || [];
  }

  // Record count of every store (one count() each, no data read) + DB version.
  async function storeCounts() {
    const db = await openDB();
    const names = Array.from(db.objectStoreNames);
    const out = { version: db.version, stores: {} };
    if (!names.length) return out;
    const tx = db.transaction(names, 'readonly');
    for (const n of names) out.stores[n] = await reqDone(tx.objectStore(n).count());
    return out;
  }

  // ---- post parsing (shared) ---------------------------------------------
  function pickImageFromMedia(media) {
    if (!Array.isArray(media) || !media.length) return null;
    let best = null;
    for (const m of media) {
      if (!m || !isHttpUrl(m.url)) continue;   // javascript:/data: never stored
      if (!best || (m.width || 0) > (best.width || 0)) best = m;
    }
    return best ? best.url : null;
  }

  function collectFromBlocks(blocks, urls) {
    if (!Array.isArray(blocks)) return;
    for (const b of blocks) {
      if (b && b.type === 'image') {
        const u = pickImageFromMedia(b.media);
        if (u) urls.add(u);
      }
    }
  }

  function extractImages(post) {
    const urls = new Set();
    const photos = post.photos || post.photoset || null;
    if (Array.isArray(photos)) {
      for (const ph of photos) {
        if (!ph) continue;
        const os = ph.originalSize || ph.original_size;
        if (os && isHttpUrl(os.url)) urls.add(os.url);
        else if (isHttpUrl(ph.url)) urls.add(ph.url);
      }
    }
    collectFromBlocks(post.content, urls);
    if (Array.isArray(post.trail)) {
      for (const t of post.trail) if (t) collectFromBlocks(t.content, urls);
    }
    return Array.from(urls);
  }

  function extractTags(post) {
    const raw = Array.isArray(post.tags) ? post.tags : [];
    const seen = new Set();
    const norm = [];
    const display = [];
    for (const t of raw) {
      const n = normTag(t);
      if (!n || seen.has(n)) continue;
      seen.add(n);
      norm.push(n);
      display.push(String(t).trim());
    }
    return { norm, display };
  }

  // Likes record (keyed off likedTimestamp)
  function toRecord(post) {
    const ts = post.likedTimestamp ?? post.liked_timestamp;
    if (!ts) return null;
    const blog = post.blogName || post.blog_name || (post.blog && post.blog.name) || 'unknown';
    const id = post.id != null ? String(post.id)
             : (post.idString || post.id_string || '');
    const { norm, display } = extractTags(post);
    return {
      key: `${blog}:${id}`,
      blog,
      id,
      ts,
      tags: norm,
      tagsRaw: display,
      images: extractImages(post),
      postUrl: parsePostUrl(post, blog, id),
      summary: (post.summary || '').slice(0, 200),
    };
  }

  // Is this post a reblog (rather than an original of `blogName`)?
  function isReblog(post, blogName) {
    if (post.rebloggedRootId || post.reblogged_root_id ||
        post.rebloggedFromId || post.reblogged_from_id) return true;
    const trail = Array.isArray(post.trail) ? post.trail : [];
    for (const t of trail) {
      const n = t && t.blog && (t.blog.name || t.blogName);
      if (n && n !== blogName) return true;
    }
    return false;
  }

  // Followed-blog record (keyed off the post's own timestamp)
  function toFollowedRecord(post, blogName) {
    let ts = post.timestamp ?? post.ts ?? null;
    if (ts == null && post.date) {
      const parsed = Date.parse(post.date);
      if (!isNaN(parsed)) ts = Math.floor(parsed / 1000);
    }
    const id = post.id != null ? String(post.id)
             : (post.idString || post.id_string || '');
    if (!id) return null;
    const blog = blogName || post.blogName || post.blog_name || (post.blog && post.blog.name) || 'unknown';
    const { norm, display } = extractTags(post);
    const images = extractImages(post);
    return {
      key: `${blog}:${id}`,
      blog,
      id,
      ts: ts || 0,
      tags: norm,
      tagsRaw: display,
      images,
      postUrl: parsePostUrl(post, blog, id),
      summary: (post.summary || '').slice(0, 200),
    };
  }

  // ---- styles -------------------------------------------------------------
  function injectStyles() {
    if (document.getElementById('tlc-styles')) return;
    const css = `
      #tlc-launcher {
        position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
        background: #001935; color: #fff; border: 1px solid #ffffff33;
        border-radius: 999px; padding: 10px 16px; font: 600 14px/1 system-ui, sans-serif;
        cursor: pointer; box-shadow: 0 4px 14px #0006;
      }
      #tlc-launcher:hover { background: #00294f; }
      #tlc-overlay {
        position: fixed; inset: 0; z-index: 2147483001; display: none;
        background: #0009; align-items: flex-start; justify-content: center;
        overflow: auto; padding: 40px 16px;
      }
      #tlc-overlay.tlc-open { display: flex; }
      #tlc-panel {
        background: #12181f; color: #e8ecf1; width: min(980px, 100%);
        border-radius: 14px; border: 1px solid #ffffff1f; padding: 20px 22px 26px;
        font: 14px/1.5 system-ui, sans-serif; box-shadow: 0 20px 60px #000a;
      }
      #tlc-panel h2 { margin: 0; font-size: 18px; font-weight: 700; }
      .tlc-head { display: flex; align-items: center; gap: 12px; margin-bottom: 10px; }
      .tlc-head .tlc-spacer { flex: 1; }
      .tlc-btn {
        background: #1f2a37; color: #e8ecf1; border: 1px solid #ffffff26;
        border-radius: 8px; padding: 7px 12px; font: 600 13px system-ui, sans-serif; cursor: pointer;
      }
      .tlc-btn:hover { background: #273240; }
      .tlc-btn[disabled] { opacity: .5; cursor: default; }
      .tlc-btn.tlc-primary { background: #1f6b34; border-color: #2ea04366; }
      .tlc-btn.tlc-primary:hover { background: #24823f; }
      .tlc-sub { color: #9fb0c3; margin: 2px 0 14px; }

      /* tabs */
      .tlc-tabs { display: flex; gap: 6px; margin: 0 0 14px; border-bottom: 1px solid #ffffff14; }
      .tlc-tab {
        background: none; border: none; color: #9fb0c3; cursor: pointer;
        padding: 8px 12px; font: 600 14px system-ui, sans-serif;
        border-bottom: 2px solid transparent; margin-bottom: -1px;
      }
      .tlc-tab:hover { color: #e8ecf1; }
      .tlc-tab.tlc-active { color: #fff; border-bottom-color: #2ea043; }

      .tlc-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 10px; }

      /* search bar */
      .tlc-search { display: flex; gap: 8px; align-items: center; margin: 2px 0 10px; }
      .tlc-search input {
        flex: 1; background: #0d1319; color: #e8ecf1; border: 1px solid #ffffff26;
        border-radius: 8px; padding: 8px 11px; font: 14px system-ui, sans-serif;
      }
      .tlc-search input::placeholder { color: #6b7e92; }
      .tlc-chips { display: flex; flex-wrap: wrap; gap: 6px; margin: 0 0 14px; }
      .tlc-chip {
        background: #182230; color: #bcd; border: 1px solid #ffffff1f; border-radius: 999px;
        padding: 3px 10px; font-size: 12px; cursor: pointer; white-space: nowrap;
      }
      .tlc-chip:hover { background: #22303f; color: #fff; }
      .tlc-chip .tlc-chip-n { color: #6f8197; margin-left: 5px; }
      .tlc-chips-label { color: #8ea0b5; font-size: 12px; margin: 0 0 6px; }

      /* search results (likes list) */
      .tlc-results { margin-top: 4px; }
      .tlc-result {
        display: flex; gap: 12px; align-items: flex-start; padding: 10px 0;
        border-top: 1px solid #ffffff14;
      }
      .tlc-thumb {
        width: 72px; height: 72px; border-radius: 8px; object-fit: cover;
        background: #0d1319; flex: none; border: 1px solid #ffffff14;
      }
      .tlc-thumb.tlc-noimg { display: flex; align-items: center; justify-content: center;
        color: #4d6074; font-size: 22px; }
      .tlc-rmeta { min-width: 0; flex: 1; }
      .tlc-rtop { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
      .tlc-rblog { font-weight: 700; color: #e8ecf1; }
      .tlc-rblog-link { cursor: pointer; }
      .tlc-rblog-link:hover { color: #9ec7ff; text-decoration: underline; }
      .tlc-rdate { color: #8ea0b5; font-size: 12px; }
      .tlc-ropen { margin-left: auto; text-decoration: none; white-space: nowrap; }
      .tlc-rsummary { color: #c3cedb; margin: 3px 0 5px; overflow: hidden;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
      .tlc-rtags { display: flex; flex-wrap: wrap; gap: 5px; }
      .tlc-rtag { color: #7fb2ff; font-size: 12px; cursor: pointer; }
      .tlc-rtag:hover { text-decoration: underline; }
      .tlc-back { color: #7fb2ff; cursor: pointer; font-size: 13px; }
      .tlc-back:hover { text-decoration: underline; }
      .tlc-suggest { color: #9fb0c3; font-size: 13px; margin: 6px 0 2px; }

      /* image grid (followed search) */
      .tlc-grid-imgs { display: grid; grid-template-columns: repeat(auto-fill, minmax(118px, 1fr));
        gap: 8px; margin-top: 6px; }
      .tlc-gi { position: relative; display: block; aspect-ratio: 1 / 1; border-radius: 8px;
        overflow: hidden; background: #0d1319; border: 1px solid #ffffff14; }
      .tlc-gi img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .tlc-gi .tlc-gi-blog { position: absolute; left: 0; right: 0; bottom: 0;
        background: linear-gradient(transparent, #000c); color: #fff; font-size: 11px;
        padding: 14px 6px 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .tlc-gi:hover { outline: 2px solid #2ea043; }
      .tlc-gi-blog.tlc-gi-blog-link { cursor: pointer; }
      .tlc-gi-blog.tlc-gi-blog-link:hover { color: #9ec7ff; text-decoration: underline; }

      /* virtualized gallery */
      .tlc-gallery-bar { display: flex; gap: 8px; align-items: center; margin: 2px 0 8px; }
      .tlc-gallery-bar input {
        flex: 1; background: #0d1319; color: #e8ecf1; border: 1px solid #ffffff26;
        border-radius: 8px; padding: 8px 11px; font: 14px system-ui, sans-serif;
      }
      .tlc-gallery-bar input::placeholder { color: #6b7e92; }
      .tlc-gallery-wrap { display: flex; gap: 10px; align-items: flex-start; }
      .tlc-gallery-scroller {
        position: relative; flex: 1; min-width: 0; max-height: 62vh;
        overflow-y: auto; overflow-x: hidden;
        border: 1px solid #ffffff14; border-radius: 8px; background: #0d131933;
      }
      .tlc-gallery-spacer { position: relative; width: 100%; }
      .tlc-gi-abs { position: absolute; margin: 0; }
      .tlc-rail {
        width: 62px; flex: none; max-height: 62vh; overflow-y: auto;
        font-size: 12px; color: #9fb0c3; padding-right: 2px;
      }
      .tlc-rail-year {
        font-weight: 700; color: #cbd6e2; cursor: pointer; padding: 4px 4px 2px;
        position: sticky; top: 0; background: #12181f; z-index: 1;
      }
      .tlc-rail-year:hover { color: #fff; }
      .tlc-rail-months { display: flex; flex-direction: column; gap: 1px; margin: 0 0 6px 8px; }
      .tlc-rail-month { cursor: pointer; padding: 1px 2px; border-radius: 4px; }
      .tlc-rail-month:hover { color: #fff; background: #ffffff10; }
      .tlc-rail-on { color: #57e06e !important; }

      /* blog list */
      .tlc-bloglist { margin-top: 6px; max-height: 420px; overflow: auto;
        border: 1px solid #ffffff14; border-radius: 8px; }
      .tlc-brow { display: flex; align-items: center; gap: 10px; padding: 7px 12px;
        border-top: 1px solid #ffffff10; }
      .tlc-brow:first-child { border-top: none; }
      .tlc-brow input[type=checkbox] { width: 16px; height: 16px; flex: none; }
      .tlc-bname { font-weight: 600; color: #e8ecf1; overflow: hidden; text-overflow: ellipsis;
        white-space: nowrap; flex: 1; min-width: 0; }
      .tlc-bstat { color: #8ea0b5; font-size: 12px; flex: none; }
      .tlc-bstat.tlc-done { color: #57e06e; }
      .tlc-blist-head { display: flex; align-items: center; gap: 10px; padding: 7px 12px;
        background: #0d1319; border-top-left-radius: 8px; border-top-right-radius: 8px;
        color: #9fb0c3; font-size: 12px; position: sticky; top: 0; }

      /* post-count table */
      .tlc-tablewrap { max-height: 440px; overflow: auto; border: 1px solid #ffffff14;
        border-radius: 8px; margin-top: 6px; }
      .tlc-table { width: 100%; border-collapse: collapse; font-size: 13px; }
      .tlc-table th { text-align: left; color: #9fb0c3; font-weight: 600; padding: 7px 10px;
        border-bottom: 1px solid #ffffff20; position: sticky; top: 0; background: #0d1319; }
      .tlc-table td { padding: 6px 10px; border-bottom: 1px solid #ffffff10; }
      .tlc-table tr:last-child td { border-bottom: none; }
      .tlc-table a { color: #7fb2ff; text-decoration: none; }
      .tlc-table a:hover { text-decoration: underline; }
      .tlc-num { text-align: right; font-variant-numeric: tabular-nums; }
      .tlc-sortable { cursor: pointer; user-select: none; }
      .tlc-sortable:hover { color: #e8ecf1; }

      /* calendar (unchanged) */
      .tlc-year { margin: 22px 0 6px; font-weight: 700; color: #cbd6e2; }
      .tlc-grid-wrap { overflow-x: auto; padding-bottom: 6px; }
      .tlc-months { display: grid; grid-auto-flow: column; grid-auto-columns: 13px;
        gap: 3px; margin: 0 0 4px 26px; color: #8ea0b5; font-size: 10px; height: 12px; }
      .tlc-row { display: flex; align-items: flex-start; }
      .tlc-dows { display: grid; grid-template-rows: repeat(7, 13px); gap: 3px;
        margin-right: 6px; font-size: 9px; color: #8ea0b5; width: 20px; }
      .tlc-dows span { height: 13px; line-height: 13px; }
      .tlc-grid { display: grid; grid-template-rows: repeat(7, 13px);
        grid-auto-flow: column; grid-auto-columns: 13px; gap: 3px; }
      .tlc-cell { width: 13px; height: 13px; border-radius: 3px; background: #1b2530; cursor: pointer; }
      .tlc-cell.l1 { background: #16351f; }
      .tlc-cell.l2 { background: #1f6b34; }
      .tlc-cell.l3 { background: #2ea043; }
      .tlc-cell.l4 { background: #57e06e; }
      .tlc-cell:hover { outline: 1px solid #fff8; }
      .tlc-legend { display: flex; align-items: center; gap: 6px; margin-top: 14px;
        color: #9fb0c3; font-size: 12px; }
      .tlc-legend .tlc-cell { cursor: default; }
      .tlc-empty { color: #9fb0c3; padding: 20px 0; }
      .tlc-dayhint { color: #8ea0b5; font-size: 12px; margin: -8px 0 6px; }

      /* help tab */
      .tlc-h3 { margin: 6px 0 6px; font-size: 15px; font-weight: 700; color: #e8ecf1; }
      .tlc-help-p { margin: 0 0 10px; color: #c3cedb; }
      .tlc-help-p a { color: #7fb2ff; }
      .tlc-help-muted { color: #9fb0c3; font-size: 13px; }
      .tlc-report {
        width: 100%; box-sizing: border-box; min-height: 280px; resize: vertical;
        background: #0d1319; color: #cbd6e2; border: 1px solid #ffffff26; border-radius: 8px;
        padding: 10px; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
      }
      .tlc-err { color: #ff9a9a; padding: 12px 0; white-space: pre-wrap; }
      .tlc-progress { color: #9fb0c3; padding: 10px 0; white-space: pre-wrap; }
    `;
    const style = document.createElement('style');
    style.id = 'tlc-styles';
    style.textContent = css;
    document.head.appendChild(style);
  }

  // ---- data fetching ------------------------------------------------------
  async function waitForApi(timeoutMs = 15000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (window.tumblr && typeof window.tumblr.apiFetch === 'function') return true;
      await sleep(200);
    }
    return false;
  }

  // 401/403 = session expired or access denied: retrying cannot help (trap #9).
  function isAuthError(err) {
    const st = errStatus(err);
    if (st === 401 || st === 403) return true;
    const msg = err && err.message ? String(err.message) : '';
    return /\b(401|403)\b|unauthori[sz]ed|forbidden/i.test(msg);
  }

  // apiFetch with simple exponential backoff (handles transient errors / 429).
  // Auth errors (401/403) are rethrown at once, without retrying.
  async function apiGet(resource, tries = 4) {
    let delay = 900;
    for (let a = 0; a < tries; a++) {
      try {
        return await window.tumblr.apiFetch(resource);
      } catch (err) {
        if (isAuthError(err) || a === tries - 1) throw err;
        await sleep(delay);
        delay *= 2;
      }
    }
  }

  // Likes full scan. Pages go through apiGet (retry + backoff): a single 429
  // must not abort a scan of thousands of likes (trap #9).
  async function scanLikes(onProgress) {
    const records = [];
    const counts = Object.create(null);
    const tagFreq = Object.create(null);
    let total = 0, kept = 0, withImages = 0;
    let minTs = Infinity, maxTs = -Infinity;
    let resource = `/v2/user/likes?limit=${PAGE_LIMIT}`;

    while (resource) {
      const { response } = await apiGet(resource);
      const posts = (response && response.likedPosts) || [];
      for (const p of posts) {
        const rec = toRecord(p);
        if (!rec) continue;
        total += 1;
        kept += 1;
        if (rec.images.length) withImages += 1;
        const d = new Date(rec.ts * 1000);
        const key = dayKey(d);
        counts[key] = (counts[key] || 0) + 1;
        if (rec.ts < minTs) minTs = rec.ts;
        if (rec.ts > maxTs) maxTs = rec.ts;
        for (const t of rec.tags) tagFreq[t] = (tagFreq[t] || 0) + 1;
        records.push(rec);
      }
      if (onProgress) onProgress(total);
      resource = response && response.links && response.links.next && response.links.next.href;
      if (resource) await sleep(PAGE_SLEEP_MS);
    }

    const topTags = Object.keys(tagFreq)
      .sort((a, b) => tagFreq[b] - tagFreq[a])
      .slice(0, TOP_TAGS_KEEP)
      .map((t) => ({ tag: t, n: tagFreq[t] }));

    const meta = {
      id: META_ID,
      total: kept,
      withImages,
      distinctTags: Object.keys(tagFreq).length,
      counts,
      topTags,
      minTs: isFinite(minTs) ? minTs : null,
      maxTs: isFinite(maxTs) ? maxTs : null,
      cachedAt: Date.now(),
    };

    _distinctTags = null;
    await writeAll(records, meta);
    return meta;
  }

  // ---- followed blogs: fetching ------------------------------------------
  async function fetchFollowing(onProgress) {
    const blogs = [];
    const seen = new Set();
    let resource = `/v2/user/following?limit=20`;
    let total = null;
    while (resource) {
      const { response } = await apiGet(resource);
      if (response && response.totalBlogs != null) total = response.totalBlogs;
      const bs = (response && response.blogs) || [];
      for (const b of bs) {
        if (!b || !b.name || seen.has(b.name)) continue;
        seen.add(b.name);
        blogs.push({ name: b.name, title: b.title || b.name, url: b.url || '' });
      }
      if (onProgress) onProgress(blogs.length, total);
      resource = response && response.links && response.links.next && response.links.next.href;
      if (resource) await sleep(FOLLOW_PAGE_SLEEP_MS);
    }
    return blogs;
  }

  // Scan one blog's original image posts, resuming from saved state.
  // onPage({ blog, fetched, totalPosts, stored }) is called after each page.
  async function scanBlog(blog, onPage) {
    const name = blog.name;
    let state = await getScanState(name);
    let resource = (state && state.nextHref) ||
      `/v2/blog/${encodeURIComponent(name)}/posts?npf=true&limit=${BLOG_PAGE_LIMIT}`;
    let fetched = (state && state.fetched) || 0;
    let stored = (state && state.stored) || 0;
    let totalPosts = (state && state.totalPosts) || null;

    while (resource) {
      if (scanStopRequested) break;
      const { response } = await apiGet(resource);
      const posts = (response && response.posts) || [];
      if (response && response.totalPosts != null) totalPosts = response.totalPosts;

      const batch = [];
      for (const p of posts) {
        if (isReblog(p, name)) continue;        // originals only (0.3 scope)
        const rec = toFollowedRecord(p, name);
        if (!rec || !rec.images.length) continue; // images only (0.3 scope)
        batch.push(rec);
      }
      if (batch.length) { await putFollowed(batch); stored += batch.length; }
      fetched += posts.length;

      const next = response && response.links && response.links.next && response.links.next.href;
      await setScanState({
        blog: name, title: blog.title || name,
        nextHref: next || null, done: !next,
        fetched, stored, totalPosts, updatedAt: Date.now(),
      });
      if (onPage) onPage({ blog: name, fetched, totalPosts, stored });

      resource = next;
      if (resource) await sleep(BLOG_PAGE_SLEEP_MS);
    }
    _distinctFollowedTags = null; // invalidate suggestion cache
    return { done: !resource };
  }

  async function requestPersistentStorage() {
    try {
      if (navigator.storage && navigator.storage.persist) await navigator.storage.persist();
    } catch { /* ignore */ }
  }

  // ---- legacy localStorage (likes, first-run display) ---------------------
  function loadLegacyCache() {
    try {
      const raw = localStorage.getItem(LEGACY_CACHE_KEY);
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || !c.counts) return null;
      return c;
    } catch { return null; }
  }
  function clearLegacyCache() {
    try { localStorage.removeItem(LEGACY_CACHE_KEY); } catch { /* ignore */ }
  }

  // ---- calendar rendering (likes + followed blogs) ------------------------------------
  function levelFor(count, max) {
    if (!count) return 0;
    if (max <= 1) return 4;
    const r = count / max;
    if (r > 0.66) return 4;
    if (r > 0.33) return 3;
    if (r > 0.1) return 2;
    return 1;
  }

  // opts.onDay(key) runs on a day click (always in-panel, trap #3);
  // opts.unit labels the tooltip count ("likes" / "posts").
  function buildYear(year, counts, maxDaily, todayKey, opts) {
    const onDay = (opts && opts.onDay) || doDaySearch;
    const unit = (opts && opts.unit) || 'likes';
    const wrap = document.createElement('div');
    const label = document.createElement('div');
    label.className = 'tlc-year';
    label.textContent = String(year);
    wrap.appendChild(label);

    const scroll = document.createElement('div');
    scroll.className = 'tlc-grid-wrap';
    const months = document.createElement('div');
    months.className = 'tlc-months';
    const row = document.createElement('div');
    row.className = 'tlc-row';
    const dows = document.createElement('div');
    dows.className = 'tlc-dows';
    for (let i = 0; i < 7; i++) {
      const s = document.createElement('span');
      s.textContent = (i === 1 || i === 3 || i === 5) ? DOW[i] : '';
      dows.appendChild(s);
    }
    const grid = document.createElement('div');
    grid.className = 'tlc-grid';

    const start = new Date(year, 0, 1);
    const end = new Date(year, 11, 31);
    const firstCol = 0;
    let lastMonthLabeled = -1;

    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const weekday = d.getDay();
      // DST-safe day index: count whole calendar days via UTC (no 23/25-hour
      // days), so the column always matches the real weekday. Using
      // (d - start) in milliseconds drifts by one across DST changes, which
      // misaligned every cell between spring and autumn (e.g. clicking the cell
      // that looked like Oct 19 landed on a different day).
      const dayOfYear = Math.round(
        (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) -
         Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) / 86400000
      );
      const col = Math.floor((dayOfYear + start.getDay()) / 7);
      const key = dayKey(d);
      const c = counts[key] || 0;
      const cell = document.createElement('div');
      cell.className = 'tlc-cell l' + levelFor(c, maxDaily);
      cell.style.gridRow = (weekday + 1);
      cell.style.gridColumn = (col + 1 - firstCol);
      cell.title = `${key} — ${c} ${unit}`;
      if (key <= todayKey) {
        cell.style.cursor = 'pointer';
        cell.addEventListener('click', () => { onDay(key); });
      } else {
        cell.style.visibility = 'hidden';
      }
      grid.appendChild(cell);

      if (d.getDate() === 1 && d.getMonth() !== lastMonthLabeled) {
        lastMonthLabeled = d.getMonth();
        const m = document.createElement('div');
        m.textContent = MONTHS[d.getMonth()];
        m.style.gridColumn = (col + 1);
        months.appendChild(m);
      }
    }

    row.appendChild(dows);
    row.appendChild(grid);
    scroll.appendChild(months);
    scroll.appendChild(row);
    wrap.appendChild(scroll);
    return wrap;
  }

  // Shared by both heatmaps. data = {total, counts, minTs, maxTs};
  // opts = {onDay, unit, emptyText} (defaults: the likes calendar).
  function renderCalendar(container, data, opts) {
    container.innerHTML = '';
    if (!data || !data.total || !data.counts) {
      const e = document.createElement('div');
      e.className = 'tlc-empty';
      e.textContent = (opts && opts.emptyText) || 'No likes found (or not loaded yet). Press “Refresh”.';
      container.appendChild(e);
      return;
    }
    let maxDaily = 0;
    for (const k in data.counts) if (data.counts[k] > maxDaily) maxDaily = data.counts[k];
    const todayKey = dayKey(new Date());
    const minYear = new Date(data.minTs * 1000).getFullYear();
    const maxYear = new Date(data.maxTs * 1000).getFullYear();
    for (let y = maxYear; y >= minYear; y--) {
      container.appendChild(buildYear(y, data.counts, maxDaily, todayKey, opts));
    }
    const legend = document.createElement('div');
    legend.className = 'tlc-legend';
    legend.appendChild(document.createTextNode('Less'));
    for (let l = 0; l <= 4; l++) {
      const c = document.createElement('div');
      c.className = 'tlc-cell l' + l;
      legend.appendChild(c);
    }
    legend.appendChild(document.createTextNode('More'));
    container.appendChild(legend);
  }

  // ---- likes search rendering (unchanged) --------------------------------
  function fmtDate(ts) {
    try { return new Date(ts * 1000).toLocaleDateString('en-US',
      { year: 'numeric', month: 'short', day: 'numeric' }); }
    catch { return ''; }
  }

  // One result row. opts (all optional) adapt it to the followed-blogs tab:
  // onBlog(name) — blog name click (null → plain text), blogTitle(name),
  // onTag(tag) — tag click. Defaults: the likes searches.
  function renderResult(rec, opts) {
    const o = opts || {};
    const onBlog = ('onBlog' in o) ? o.onBlog : doBlogSearch;
    const onTag = o.onTag || doTagSearch;
    const row = document.createElement('div');
    row.className = 'tlc-result';
    const thumbUrl = rec.images && rec.images.length ? safeUrl(rec.images[0]) : '';
    if (thumbUrl) {
      const img = document.createElement('img');
      img.className = 'tlc-thumb';
      img.loading = 'lazy';
      img.src = thumbUrl;
      img.alt = '';
      img.addEventListener('error', () => {
        const ph = document.createElement('div');
        ph.className = 'tlc-thumb tlc-noimg';
        ph.textContent = '\u{1F5BC}';
        img.replaceWith(ph);
      });
      row.appendChild(img);
    } else {
      const ph = document.createElement('div');
      ph.className = 'tlc-thumb tlc-noimg';
      ph.textContent = '\u{1F4C4}';
      row.appendChild(ph);
    }
    const meta = document.createElement('div');
    meta.className = 'tlc-rmeta';
    const top = document.createElement('div');
    top.className = 'tlc-rtop';
    const blog = document.createElement('span');
    blog.textContent = rec.blog;
    if (onBlog) {
      blog.className = 'tlc-rblog tlc-rblog-link';
      blog.title = o.blogTitle ? o.blogTitle(rec.blog) : 'See your likes from ' + rec.blog;
      blog.addEventListener('click', () => onBlog(rec.blog));
    } else {
      blog.className = 'tlc-rblog';
    }
    const date = document.createElement('span');
    date.className = 'tlc-rdate';
    date.textContent = fmtDate(rec.ts);
    top.append(blog, date);
    const postHref = safeUrl(rec.postUrl);
    if (postHref) {
      const open = document.createElement('a');
      open.className = 'tlc-btn tlc-ropen';
      open.textContent = 'Open on Tumblr ↗';
      open.title = 'Open this post on Tumblr (new tab)';
      open.href = postHref;
      open.target = '_blank';
      open.rel = 'noopener';
      top.appendChild(open);
    }
    meta.appendChild(top);
    if (rec.summary) {
      const sum = document.createElement('div');
      sum.className = 'tlc-rsummary';
      sum.textContent = rec.summary;
      meta.appendChild(sum);
    }
    const tagsWrap = document.createElement('div');
    tagsWrap.className = 'tlc-rtags';
    const show = (rec.tagsRaw && rec.tagsRaw.length) ? rec.tagsRaw : rec.tags;
    show.slice(0, 12).forEach((t) => {
      const el = document.createElement('span');
      el.className = 'tlc-rtag';
      el.textContent = '#' + t;
      el.addEventListener('click', () => onTag(t));   // normalized inside
      tagsWrap.appendChild(el);
    });
    meta.appendChild(tagsWrap);
    row.appendChild(meta);
    return row;
  }

  // Search box entry point: "blog:name" (even a bare "blog:") is a blog search,
  // anything else a tag search. Tag chips call doTagSearch() directly, so a tag
  // that literally starts with "blog:" is still searched as a tag.
  async function doSearch(input) {
    const raw = String(input == null ? '' : input).trim();
    const bm = /^blog:\s*(.*)$/i.exec(raw);
    if (bm) { return doBlogSearch(bm[1].trim(), true); }
    return doTagSearch(input);
  }

  async function doTagSearch(tag) {
    const q = normTag(tag);
    const seq = ++likesSearchSeq;
    searchInput.value = tag;
    showingSearch = true;
    calBox.style.display = 'none';
    galleryBox.style.display = 'none';
    chipsBox.style.display = 'none';
    resultsBox.style.display = 'block';
    resultsBox.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'tlc-search';
    const back = document.createElement('span');
    back.className = 'tlc-back';
    back.textContent = '← Back';
    back.addEventListener('click', showBrowse);
    bar.appendChild(back);
    resultsBox.appendChild(bar);

    if (!q) { showBrowse(); return; }

    const header = document.createElement('div');
    header.className = 'tlc-sub';
    resultsBox.appendChild(header);

    let matches = [];
    try {
      matches = await postsByTag(q);
    } catch (err) {
      if (seq !== likesSearchSeq) return;
      logError('tag search', err);
      header.className = 'tlc-err';
      header.textContent = 'Search error: ' + (err && err.message ? err.message : String(err));
      return;
    }
    if (seq !== likesSearchSeq) return;   // a newer search took over

    header.textContent = matches.length
      ? `${matches.length} like${matches.length === 1 ? '' : 's'} tagged “${q}”`
      : `No likes tagged “${q}”`;

    if (!matches.length) {
      try {
        const all = await distinctTags();
        if (seq !== likesSearchSeq) return;
        const near = all.filter((t) => t.includes(q)).slice(0, 30);
        if (near.length) {
          const sug = document.createElement('div');
          sug.className = 'tlc-suggest';
          sug.textContent = 'Tags containing “' + q + '”:';
          resultsBox.appendChild(sug);
          const chips = document.createElement('div');
          chips.className = 'tlc-chips';
          near.forEach((t) => chips.appendChild(makeChip(t)));
          resultsBox.appendChild(chips);
        }
      } catch { /* ignore */ }
      return;
    }

    const list = document.createElement('div');
    list.className = 'tlc-results';
    const shown = matches.slice(0, SEARCH_RESULT_LIMIT);
    for (const rec of shown) list.appendChild(renderResult(rec));
    resultsBox.appendChild(list);

    if (matches.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'tlc-sub';
      more.style.marginTop = '12px';
      more.textContent = `Showing the first ${shown.length} of ${matches.length}.`;
      resultsBox.appendChild(more);
    }
  }

  // fromPrefix: the user typed "blog:" — with no name we show a hint instead of
  // silently going back to the calendar.
  async function doBlogSearch(blog, fromPrefix = false) {
    const name = String(blog == null ? '' : blog).trim();
    const seq = ++likesSearchSeq;
    searchInput.value = name ? ('blog:' + name) : '';
    showingSearch = true;
    calBox.style.display = 'none';
    galleryBox.style.display = 'none';
    chipsBox.style.display = 'none';
    resultsBox.style.display = 'block';
    resultsBox.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'tlc-search';
    const back = document.createElement('span');
    back.className = 'tlc-back';
    back.textContent = '← Back';
    back.addEventListener('click', showBrowse);
    bar.appendChild(back);
    resultsBox.appendChild(bar);

    if (!name && !fromPrefix) { showBrowse(); return; }

    const header = document.createElement('div');
    header.className = 'tlc-sub';
    resultsBox.appendChild(header);
    if (!name) {
      searchInput.value = 'blog:';
      header.textContent = BLOG_PREFIX_HINT;
      return;
    }

    let matches = [];
    try {
      matches = await postsByBlog(name);
    } catch (err) {
      if (seq !== likesSearchSeq) return;
      logError('blog search', err);
      header.className = 'tlc-err';
      header.textContent = 'Search error: ' + (err && err.message ? err.message : String(err));
      return;
    }
    if (seq !== likesSearchSeq) return;   // a newer search took over

    header.textContent = matches.length
      ? `${matches.length} like${matches.length === 1 ? '' : 's'} from “${name}”`
      : `No likes from “${name}”. (Blog names are case-sensitive.)`;
    if (!matches.length) return;

    const list = document.createElement('div');
    list.className = 'tlc-results';
    const shown = matches.slice(0, SEARCH_RESULT_LIMIT);
    for (const rec of shown) list.appendChild(renderResult(rec));
    resultsBox.appendChild(list);

    if (matches.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'tlc-sub';
      more.style.marginTop = '12px';
      more.textContent = `Showing the first ${shown.length} of ${matches.length}.`;
      resultsBox.appendChild(more);
    }
  }

  // 'YYYY-MM-DD' → "Sat, Oct 19, 2024" (local date; the key itself on error).
  function prettyDay(key) {
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
    if (!dm) return key;
    try {
      return new Date(+dm[1], +dm[2] - 1, +dm[3]).toLocaleDateString('en-US',
        { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' });
    } catch { return key; }
  }

  // Short note under a day list: each post has its own Tumblr link.
  function dayOpenHint() {
    const hint = document.createElement('div');
    hint.className = 'tlc-dayhint';
    hint.textContent = 'Use “Open on Tumblr ↗” on a post to see it on Tumblr (new tab).';
    return hint;
  }

  // Show the likes of one LOCAL day inside the panel. Reliable to the day,
  // unlike linking to Tumblr's /likes page: neither ?before= nor ?after= can be
  // pinned to an exact date (Tumblr paginates newest-first and its app re-pages
  // after load, landing on a later day). So there is deliberately NO
  // "open this day on Tumblr" link — each result has its own
  // "Open on Tumblr ↗" link to the post instead (trap #3).
  async function doDaySearch(key) {
    const seq = ++likesSearchSeq;
    showingSearch = true;
    searchInput.value = '';
    calBox.style.display = 'none';
    galleryBox.style.display = 'none';
    chipsBox.style.display = 'none';
    resultsBox.style.display = 'block';
    resultsBox.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'tlc-search';
    const back = document.createElement('span');
    back.className = 'tlc-back';
    back.textContent = '← Back';
    back.addEventListener('click', showBrowse);
    bar.appendChild(back);
    resultsBox.appendChild(bar);

    const header = document.createElement('div');
    header.className = 'tlc-sub';
    resultsBox.appendChild(header);

    let matches = [];
    try {
      matches = await postsByDay(key);
    } catch (err) {
      if (seq !== likesSearchSeq) return;
      logError('day list (likes)', err);
      header.className = 'tlc-err';
      header.textContent = 'Error: ' + errText(err);
      return;
    }
    if (seq !== likesSearchSeq) return;   // a newer search took over

    const pretty = prettyDay(key);
    header.textContent = matches.length
      ? `${matches.length} like${matches.length === 1 ? '' : 's'} on ${pretty}`
      : `No likes on ${pretty}.`;

    if (!matches.length) return;
    resultsBox.appendChild(dayOpenHint());

    const list = document.createElement('div');
    list.className = 'tlc-results';
    const shown = matches.slice(0, SEARCH_RESULT_LIMIT);
    for (const rec of shown) list.appendChild(renderResult(rec));
    resultsBox.appendChild(list);

    if (matches.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'tlc-sub';
      more.style.marginTop = '12px';
      more.textContent = `Showing the first ${shown.length} of ${matches.length}.`;
      resultsBox.appendChild(more);
    }
  }

  function makeChip(tag, n) {
    const chip = document.createElement('span');
    chip.className = 'tlc-chip';
    chip.textContent = '#' + tag;
    if (n != null) {
      const cnt = document.createElement('span');
      cnt.className = 'tlc-chip-n';
      cnt.textContent = n;
      chip.appendChild(cnt);
    }
    chip.addEventListener('click', () => doTagSearch(tag));
    return chip;
  }

  function renderTopTags(meta) {
    chipsBox.innerHTML = '';
    if (!meta || !meta.topTags || !meta.topTags.length) return;
    const label = document.createElement('div');
    label.className = 'tlc-chips-label';
    label.textContent = 'Your most-used tags:';
    chipsBox.appendChild(label);
    const cloud = document.createElement('div');
    cloud.className = 'tlc-chips';
    for (const { tag, n } of meta.topTags) cloud.appendChild(makeChip(tag, n));
    chipsBox.appendChild(cloud);
  }

  function showBrowse() {
    showingSearch = false;
    resultsBox.style.display = 'none';
    resultsBox.innerHTML = '';
    const gal = (browseMode === 'gallery');
    // Button highlight follows browseMode here, so every path that switches
    // mode (setBrowseMode, openPanel, runFetch) keeps it in sync.
    if (calBtn) calBtn.classList.toggle('tlc-primary', !gal);
    if (galBtn) galBtn.classList.toggle('tlc-primary', gal);
    // In gallery mode the gallery has its own filter box, so hide the heatmap's
    // search field and the top-tags chips to keep the view uncluttered.
    if (searchWrap) searchWrap.style.display = gal ? 'none' : 'flex';
    chipsBox.style.display = gal ? 'none' : 'block';
    calBox.style.display = gal ? 'none' : 'block';
    galleryBox.style.display = gal ? 'block' : 'none';
  }

  async function setBrowseMode(mode) {
    browseMode = mode;
    showBrowse();                       // make the gallery visible BEFORE measuring it
    if (mode === 'gallery') await renderLikesGallery();
  }

  // ---- virtualized likes gallery -----------------------------------------
  // galleryItems is a slim projection (one image per liked post) so we can hold
  // every liked image in memory cheaply; the DOM only ever holds the visible rows.
  function galleryFilterTo(q) {
    if (galleryFilterInput) galleryFilterInput.value = q;
    applyGalleryFilter(q);
  }

  async function applyGalleryFilter(q) {
    galleryFilter = String(q == null ? '' : q).trim();
    await renderLikesGallery();
  }

  async function loadGalleryData(filter) {
    const f = String(filter == null ? '' : filter).trim();
    const bm = /^blog:\s*(.*)$/i.exec(f);
    let recs;
    if (bm) recs = bm[1].trim() ? await postsByBlog(bm[1].trim()) : [];
    else if (f) recs = await postsByTag(f);
    else recs = await likesWithImages(Infinity);   // all likes with images, newest-first
    const out = [];
    for (const r of recs) {
      // Skip unusable images here so the virtualized layout never has holes;
      // an unsafe postUrl just leaves the cell without a link.
      const img = r && r.images && r.images.length ? safeUrl(r.images[0]) : '';
      if (img) out.push({ img, blog: r.blog, ts: r.ts || 0, url: safeUrl(r.postUrl) });
    }
    return out;
  }

  function computeGalleryLayout() {
    const w = galleryScroller ? galleryScroller.clientWidth : 0;
    if (w <= 0) { galleryCols = 0; return; }
    const cols = Math.max(1, Math.floor((w + GAL_GAP) / (GAL_MIN + GAL_GAP)));
    const colW = Math.max(1, Math.floor((w - (cols - 1) * GAL_GAP) / cols));
    galleryCols = cols;
    galleryColW = colW;
    galleryRowH = colW + GAL_GAP;
  }

  function galleryRowCount() {
    return galleryCols ? Math.ceil(galleryItems.length / galleryCols) : 0;
  }

  function layoutGallerySpacer() {
    gallerySpacer.style.height = (galleryRowCount() * galleryRowH) + 'px';
  }

  function buildGalleryCell(item, i) {
    const row = Math.floor(i / galleryCols);
    const col = i % galleryCols;
    const a = document.createElement('a');
    a.className = 'tlc-gi tlc-gi-abs';
    a.style.width = galleryColW + 'px';
    a.style.height = galleryColW + 'px';
    a.style.left = (col * (galleryColW + GAL_GAP)) + 'px';
    a.style.top = (row * galleryRowH) + 'px';
    const href = safeUrl(item.url);
    if (href) {
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener';
    }
    a.title = item.blog + (item.ts ? ' — ' + fmtDate(item.ts) : '');
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = safeUrl(item.img);   // already filtered in loadGalleryData
    img.alt = '';
    img.addEventListener('error', () => { a.style.visibility = 'hidden'; });
    const cap = document.createElement('span');
    cap.className = 'tlc-gi-blog tlc-gi-blog-link';
    cap.textContent = item.blog;
    cap.title = 'Filter the gallery to ' + item.blog;
    cap.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      galleryFilterTo('blog:' + item.blog);
    });
    a.append(img, cap);
    return a;
  }

  function currentTopIndex() {
    if (!galleryRowH || !galleryCols) return 0;
    const firstRow = Math.floor(galleryScroller.scrollTop / galleryRowH);
    return firstRow * galleryCols;
  }

  function renderGalleryWindow() {
    if (!galleryItems.length || !galleryCols) return;
    const scrollTop = galleryScroller.scrollTop;
    const vh = galleryScroller.clientHeight || 1;
    const rows = galleryRowCount();
    const firstRow = Math.max(0, Math.floor(scrollTop / galleryRowH) - GAL_OVERSCAN);
    const lastRow = Math.min(rows, Math.ceil((scrollTop + vh) / galleryRowH) + GAL_OVERSCAN);
    const firstIdx = firstRow * galleryCols;
    const lastIdx = Math.min(galleryItems.length, lastRow * galleryCols);

    // Recycle: drop cells that scrolled out, keep the ones still in range.
    for (const [idx, el] of galleryPool) {
      if (idx < firstIdx || idx >= lastIdx) { el.remove(); galleryPool.delete(idx); }
    }
    for (let i = firstIdx; i < lastIdx; i++) {
      if (galleryPool.has(i)) continue;
      const el = buildGalleryCell(galleryItems[i], i);
      gallerySpacer.appendChild(el);
      galleryPool.set(i, el);
    }
  }

  function clearGalleryPool() {
    for (const [, el] of galleryPool) el.remove();
    galleryPool.clear();
  }

  function buildGalleryRail() {
    galleryRail.innerHTML = '';
    if (!galleryItems.length) return;
    // Group consecutive items by year, then by month (items are newest-first).
    let curY = null, curM = null;
    for (let i = 0; i < galleryItems.length; i++) {
      const d = new Date((galleryItems[i].ts || 0) * 1000);
      const y = d.getFullYear(), m = d.getMonth();
      if (!curY || curY.year !== y) {
        curY = document.createElement('div');
        curY.className = 'tlc-rail-year';
        curY.textContent = String(y);
        curY.dataset.idx = i;
        curY.year = y;
        curY.addEventListener('click', () => scrollGalleryToIndex(i));
        galleryRail.appendChild(curY);
        curM = document.createElement('div');
        curM.className = 'tlc-rail-months';
        galleryRail.appendChild(curM);
        curM.month = -1;
      }
      if (curM.month !== m) {
        curM.month = m;
        const mEl = document.createElement('span');
        mEl.className = 'tlc-rail-month';
        mEl.textContent = MONTHS[m];
        mEl.dataset.idx = i;
        mEl.addEventListener('click', () => scrollGalleryToIndex(i));
        curM.appendChild(mEl);
      }
    }
  }

  function updateRailActive() {
    if (!galleryRail || !galleryItems.length) return;
    const topIdx = currentTopIndex();
    let active = null;
    galleryRail.querySelectorAll('[data-idx]').forEach((el) => {
      el.classList.remove('tlc-rail-on');
      if (+el.dataset.idx <= topIdx) active = el;
    });
    if (active) active.classList.add('tlc-rail-on');
  }

  function scrollGalleryToIndex(i) {
    if (!galleryCols) return;
    const row = Math.floor(i / galleryCols);
    galleryScroller.scrollTop = row * galleryRowH;
    renderGalleryWindow();
    updateRailActive();
  }

  function onGalleryScroll() {
    if (galleryRaf) return;
    galleryRaf = requestAnimationFrame(() => {
      galleryRaf = 0;
      renderGalleryWindow();
      updateRailActive();
    });
  }

  function onGalleryResize() {
    if (browseMode !== 'gallery' || !galleryItems.length) return;
    const anchor = currentTopIndex();
    computeGalleryLayout();
    if (!galleryCols) return;
    layoutGallerySpacer();
    clearGalleryPool();                 // positions and column count changed
    const row = Math.floor(anchor / galleryCols);
    galleryScroller.scrollTop = row * galleryRowH;
    renderGalleryWindow();
    updateRailActive();
  }

  // Each call takes a generation number (galleryLoadGen); after the await, a
  // call that is no longer the latest returns without touching galleryItems,
  // the note or the DOM (a slow "all likes" load must not overwrite a newer,
  // faster blog: filter). While loading, the grid is emptied and the note says
  // "Loading…", so stale images never sit under a new filter.
  async function renderLikesGallery() {
    const gen = ++galleryLoadGen;
    const filter = galleryFilter;       // the filter THIS call renders
    clearGalleryPool();
    gallerySpacer.innerHTML = '';
    galleryItems = [];
    gallerySpacer.style.height = '0px';
    galleryRail.innerHTML = '';
    galleryNote.className = 'tlc-sub';
    galleryNote.textContent = filter ? `Loading liked images matching “${filter}”…` : 'Loading your liked images…';
    let items;
    try {
      items = await loadGalleryData(filter);
    } catch (err) {
      if (gen !== galleryLoadGen) return;
      logError('gallery', err);
      galleryNote.className = 'tlc-err';
      galleryNote.textContent = 'Gallery error: ' + errText(err);
      galleryItems = [];
      gallerySpacer.style.height = '0px';
      galleryRail.innerHTML = '';
      return;
    }
    if (gen !== galleryLoadGen) return; // a newer filter took over
    galleryNote.className = 'tlc-sub';
    galleryItems = items;

    if (!items.length) {
      gallerySpacer.style.height = '0px';
      galleryRail.innerHTML = '';
      galleryNote.textContent = /^blog:\s*$/i.test(filter)
        ? BLOG_PREFIX_HINT
        : filter
        ? `No liked images match “${filter}”.`
        : 'No liked posts with images yet. Press “Refresh likes”.';
      return;
    }

    galleryNote.textContent = filter
      ? `${items.length} liked image${items.length === 1 ? '' : 's'} matching “${filter}”.`
      : `${items.length} liked image${items.length === 1 ? '' : 's'} — scroll freely; jump by year on the right.`;

    galleryScroller.scrollTop = 0;
    computeGalleryLayout();
    buildGalleryRail();
    if (galleryCols) {
      layoutGallerySpacer();
      renderGalleryWindow();
      updateRailActive();
    }
    // If the gallery isn't measurable yet (just made visible), the ResizeObserver
    // fires once it has a size and lays everything out.
  }

  // ---- followed-blogs UI --------------------------------------------------
  function makeFollowedChip(tag) {
    const chip = document.createElement('span');
    chip.className = 'tlc-chip';
    chip.textContent = '#' + tag;
    chip.addEventListener('click', () => doFollowedSearch(tag));
    return chip;
  }

  function renderFollowedResults(matches) {
    const grid = document.createElement('div');
    grid.className = 'tlc-grid-imgs';
    const shown = matches.slice(0, FOLLOWED_RESULT_LIMIT);
    for (const rec of shown) {
      const imgUrl = rec.images && rec.images.length ? safeUrl(rec.images[0]) : '';
      if (!imgUrl) continue;   // nothing safe to show
      const a = document.createElement('a');
      a.className = 'tlc-gi';
      const href = safeUrl(rec.postUrl);
      if (href) {
        a.href = href;
        a.target = '_blank';
        a.rel = 'noopener';
      }
      a.title = rec.blog + (rec.ts ? ' — ' + fmtDate(rec.ts) : '');
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = imgUrl;
      img.alt = '';
      img.addEventListener('error', () => { a.style.display = 'none'; });
      const cap = document.createElement('span');
      cap.className = 'tlc-gi-blog';
      cap.textContent = rec.blog;
      a.append(img, cap);
      grid.appendChild(a);
    }
    return { grid, shownCount: shown.length };
  }

  // Hide the browse views (blog list / post calendar) and start a fresh
  // fResultsBox with a "← Back" link to whichever browse view is active.
  function openFollowedResults() {
    fBlogListBox.style.display = 'none';
    fCalBox.style.display = 'none';
    fResultsBox.style.display = 'block';
    fResultsBox.innerHTML = '';
    const bar = document.createElement('div');
    bar.className = 'tlc-search';
    const back = document.createElement('span');
    back.className = 'tlc-back';
    back.textContent = fBrowseMode === 'calendar' ? '← Back to post calendar' : '← Back to blog list';
    back.addEventListener('click', showFollowedList);
    bar.appendChild(back);
    fResultsBox.appendChild(bar);
  }

  async function doFollowedSearch(tag) {
    const q = normTag(tag);
    const seq = ++followedSearchSeq;
    fSearchInput.value = tag;
    openFollowedResults();

    if (!q) { showFollowedList(); return; }

    const header = document.createElement('div');
    header.className = 'tlc-sub';
    fResultsBox.appendChild(header);

    let matches = [];
    try {
      matches = await followedByTag(q);
    } catch (err) {
      if (seq !== followedSearchSeq) return;
      logError('followed tag search', err);
      header.className = 'tlc-err';
      header.textContent = 'Search error: ' + (err && err.message ? err.message : String(err));
      return;
    }
    if (seq !== followedSearchSeq) return;   // a newer search / count took over

    header.textContent = matches.length
      ? `${matches.length} post${matches.length === 1 ? '' : 's'} tagged “${q}”`
      : `No followed-blog posts tagged “${q}”`;

    if (!matches.length) {
      try {
        const all = await distinctFollowedTags();
        if (seq !== followedSearchSeq) return;
        const near = all.filter((t) => t.includes(q)).slice(0, 30);
        if (near.length) {
          const sug = document.createElement('div');
          sug.className = 'tlc-suggest';
          sug.textContent = 'Tags containing “' + q + '”:';
          fResultsBox.appendChild(sug);
          const chips = document.createElement('div');
          chips.className = 'tlc-chips';
          near.forEach((t) => chips.appendChild(makeFollowedChip(t)));
          fResultsBox.appendChild(chips);
        } else {
          const hint = document.createElement('div');
          hint.className = 'tlc-sub';
          hint.textContent = 'Nothing indexed yet for this tag. Download some blogs first (below), then search.';
          fResultsBox.appendChild(hint);
        }
      } catch { /* ignore */ }
      return;
    }

    const { grid, shownCount } = renderFollowedResults(matches);
    fResultsBox.appendChild(grid);
    if (matches.length > shownCount) {
      const more = document.createElement('div');
      more.className = 'tlc-sub';
      more.style.marginTop = '12px';
      more.textContent = `Showing the first ${shownCount} of ${matches.length}.`;
      fResultsBox.appendChild(more);
    }
  }

  // Back to the active browse view of the Followed blogs tab: the blog list or
  // the post calendar (fBrowseMode). Name kept from 0.3 (it was list-only).
  function showFollowedList() {
    followedSearchSeq++;   // drop any followed search / day list still in flight
    fResultsBox.style.display = 'none';
    fResultsBox.innerHTML = '';
    const cal = fBrowseMode === 'calendar';
    fBlogListBox.style.display = cal ? 'none' : 'block';
    fCalBox.style.display = cal ? 'block' : 'none';
    fListBtn.classList.toggle('tlc-primary', !cal);
    fCalBtn.classList.toggle('tlc-primary', cal);
  }

  async function setFollowedBrowseMode(mode) {
    fBrowseMode = mode;
    showFollowedList();
    if (mode === 'calendar') await renderFollowedCalendar();
  }

  // Heatmap of the followed-blogs posts (by post date). Rendered on demand
  // (not at panel open) and re-rendered after a scan; a generation counter
  // drops a slow render that a newer one replaced.
  async function renderFollowedCalendar() {
    const gen = ++followedCalGen;
    fCalBox.innerHTML = '';
    const prog = document.createElement('div');
    prog.className = 'tlc-progress';
    prog.textContent = 'Building the post calendar…';
    fCalBox.appendChild(prog);
    let data;
    try {
      data = await followedHeatmapData();
    } catch (err) {
      if (gen !== followedCalGen) return;
      logError('followed calendar', err);
      prog.className = 'tlc-err';
      prog.textContent = 'Calendar error: ' + errText(err);
      return;
    }
    if (gen !== followedCalGen) return;
    renderCalendar(fCalBox, data, {
      onDay: doFollowedDaySearch,
      unit: 'posts',
      emptyText: 'No followed-blog posts indexed yet. Load your following list, download some blogs, then come back here.',
    });
    if (data.total) {
      const note = document.createElement('div');
      note.className = 'tlc-sub';
      note.style.margin = '6px 0 0';
      note.textContent = `${data.total} indexed post${data.total === 1 ? '' : 's'}, by the date they were posted. Click a day to list its posts.`;
      fCalBox.insertBefore(note, fCalBox.firstChild);
    }
  }

  // Posts of the followed blogs published on one LOCAL day, in the panel
  // (never a Tumblr navigation, trap #3); each row links to its own post.
  async function doFollowedDaySearch(key) {
    const seq = ++followedSearchSeq;
    fSearchInput.value = '';
    openFollowedResults();
    const header = document.createElement('div');
    header.className = 'tlc-sub';
    fResultsBox.appendChild(header);

    let matches = [];
    try {
      matches = await postsByDay(key, STORE_FOLLOWED);
    } catch (err) {
      if (seq !== followedSearchSeq) return;
      logError('day list (followed)', err);
      header.className = 'tlc-err';
      header.textContent = 'Error: ' + errText(err);
      return;
    }
    if (seq !== followedSearchSeq) return;   // a newer search / count took over

    const pretty = prettyDay(key);
    header.textContent = matches.length
      ? `${matches.length} followed-blog post${matches.length === 1 ? '' : 's'} on ${pretty}`
      : `No followed-blog posts on ${pretty}.`;
    if (!matches.length) return;
    fResultsBox.appendChild(dayOpenHint());

    const list = document.createElement('div');
    list.className = 'tlc-results';
    const shown = matches.slice(0, SEARCH_RESULT_LIMIT);
    // Blog names are plain text here (the likes blog search would be the wrong
    // data set); tags search the followed-blogs index.
    for (const rec of shown) list.appendChild(renderResult(rec, { onBlog: null, onTag: doFollowedSearch }));
    fResultsBox.appendChild(list);
    if (matches.length > shown.length) {
      const more = document.createElement('div');
      more.className = 'tlc-sub';
      more.style.marginTop = '12px';
      more.textContent = `Showing the first ${shown.length} of ${matches.length}.`;
      fResultsBox.appendChild(more);
    }
  }

  async function refreshFollowStatus() {
    let n = 0;
    try { n = await countFollowed(); } catch { /* ignore */ }
    let scanned = 0;
    try {
      const states = await getAllScanState();
      scanned = states.filter((s) => s.fetched > 0).length;
    } catch { /* ignore */ }
    let size = '';
    try {
      const est = await navigator.storage.estimate();
      if (est && est.usage) size = ` · ~${(est.usage / 1048576).toFixed(0)} MB used`;
    } catch { /* ignore */ }
    const followedCount = followBlogs.length ? followBlogs.length : '—';
    fSub.textContent = `${followedCount} followed blogs · ${n} posts indexed`
      + (scanned ? ` from ${scanned} blog${scanned === 1 ? '' : 's'}` : '') + size;
  }

  async function renderBlogList() {
    let states = [];
    try { states = await getAllScanState(); } catch { /* ignore */ }
    const byName = Object.create(null);
    for (const s of states) byName[s.blog] = s;

    fBlogListBox.innerHTML = '';

    if (!followBlogs.length) {
      const hint = document.createElement('div');
      hint.className = 'tlc-empty';
      hint.textContent = 'Press “Load following” to list the blogs you follow, then download the ones you want.';
      fBlogListBox.appendChild(hint);
      return;
    }

    const head = document.createElement('div');
    head.className = 'tlc-blist-head';
    const selAll = document.createElement('input');
    selAll.type = 'checkbox';
    selAll.addEventListener('change', () => {
      fBlogListBox.querySelectorAll('input.tlc-bcheck').forEach((c) => { c.checked = selAll.checked; });
    });
    const headLabel = document.createElement('span');
    headLabel.style.flex = '1';
    headLabel.textContent = `${followBlogs.length} blogs — tick the ones to download, or use “Download all”.`;
    head.append(selAll, headLabel);
    fBlogListBox.appendChild(head);

    for (const b of followBlogs) {
      const row = document.createElement('div');
      row.className = 'tlc-brow';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'tlc-bcheck';
      cb.value = b.name;
      const name = document.createElement('span');
      name.className = 'tlc-bname';
      name.textContent = b.name;
      const stat = document.createElement('span');
      stat.className = 'tlc-bstat';
      const st = byName[b.name];
      if (st) {
        const tot = st.totalPosts != null ? ('/' + st.totalPosts) : '';
        stat.textContent = `${st.stored || 0} imgs · ${st.fetched || 0}${tot} scanned`;
        if (st.done) { stat.textContent += ' ✓'; stat.classList.add('tlc-done'); }
      } else {
        stat.textContent = 'not downloaded';
      }
      row.append(cb, name, stat);
      fBlogListBox.appendChild(row);
    }
  }

  function selectedBlogNames() {
    const out = [];
    fBlogListBox.querySelectorAll('input.tlc-bcheck:checked').forEach((c) => out.push(c.value));
    return out;
  }

  function setScanButtonsState() {
    const hasBlogs = followBlogs.length > 0;
    fLoadBtn.disabled = scanRunning;
    fCountBtn.disabled = scanRunning;
    fScanAllBtn.disabled = scanRunning || !hasBlogs;
    fScanSelBtn.disabled = scanRunning || !hasBlogs;
    fStopBtn.disabled = !scanRunning;
  }

  async function loadFollowing() {
    fProgress.textContent = 'Loading the list of blogs you follow…';
    try {
      followBlogs = await fetchFollowing((n, total) => {
        fProgress.textContent = `Found ${n}${total ? '/' + total : ''} followed blogs…`;
      });
      followLoaded = true;
      fProgress.textContent = `${followBlogs.length} followed blogs.`;
    } catch (err) {
      logError('load following', err);
      fProgress.className = 'tlc-err';
      fProgress.textContent = 'Could not load your following list: ' + errText(err);
      return;
    }
    await renderBlogList();
    await refreshFollowStatus();
    setScanButtonsState();
  }

  async function runScan(names) {
    if (scanRunning) return;
    scanRunning = true;
    scanStopRequested = false;
    setScanButtonsState();
    fProgress.className = 'tlc-progress';
    await requestPersistentStorage();

    const list = (names && names.length) ? names : followBlogs.map((b) => b.name);
    const total = list.length;
    let i = 0;
    for (const name of list) {
      if (scanStopRequested) break;
      i += 1;
      const blog = followBlogs.find((b) => b.name === name) || { name, title: name };
      fProgress.textContent = `Blog ${i}/${total}: ${name}…`;
      try {
        await scanBlog(blog, (p) => {
          const tot = p.totalPosts != null ? ('/' + p.totalPosts) : '';
          fProgress.textContent = `Blog ${i}/${total}: ${name} — ${p.fetched}${tot} scanned, ${p.stored} images kept`;
        });
      } catch (err) {
        logError('followed scan', err);
        fProgress.textContent = `Error on ${name}: ${errText(err)} — moving on…`;
        await sleep(1200);
      }
      await renderBlogList();
      await refreshFollowStatus();
    }

    scanRunning = false;
    fProgress.textContent = scanStopRequested
      ? 'Scan stopped. It will resume where it left off next time.'
      : 'Scan complete.';
    setScanButtonsState();
    await refreshFollowStatus();
    if (fBrowseMode === 'calendar' && fCalBox.style.display !== 'none') await renderFollowedCalendar();
  }

  // Count total posts per followed blog (one light call each, reads totalPosts)
  // without downloading them. Lets you size up a scan before launching it.
  async function countPostsPerBlog() {
    if (scanRunning) return;
    if (!followBlogs.length) {
      await loadFollowing();
      if (!followBlogs.length) return;
    }
    scanRunning = true;
    scanStopRequested = false;
    setScanButtonsState();
    followedSearchSeq++;   // drop any followed search still in flight
    fBlogListBox.style.display = 'none';
    fCalBox.style.display = 'none';
    fResultsBox.style.display = 'block';
    fResultsBox.innerHTML = '';
    fProgress.className = 'tlc-progress';

    const rows = [];
    const total = followBlogs.length;
    let i = 0;
    for (const b of followBlogs) {
      if (scanStopRequested) break;
      i += 1;
      fProgress.textContent = `Counting ${i}/${total}: ${b.name}…`;
      try {
        const { response } = await apiGet(`/v2/blog/${encodeURIComponent(b.name)}/posts?limit=1`);
        const n = response ? (response.totalPosts ?? response.total_posts) : null;
        rows.push({ blog: b.name, posts: (n == null ? null : n) });
      } catch (err) {
        logError('count posts', err);
        rows.push({ blog: b.name, posts: null });
      }
      await sleep(150);
    }

    scanRunning = false;
    setScanButtonsState();
    fProgress.textContent = scanStopRequested
      ? `Count stopped (${rows.length}/${total} blogs).`
      : 'Count complete.';
    renderCountTable(rows);
  }

  function renderCountTable(rows) {
    fResultsBox.innerHTML = '';

    const bar = document.createElement('div');
    bar.className = 'tlc-search';
    const back = document.createElement('span');
    back.className = 'tlc-back';
    back.textContent = fBrowseMode === 'calendar' ? '← Back to post calendar' : '← Back to blog list';
    back.addEventListener('click', showFollowedList);
    bar.appendChild(back);
    fResultsBox.appendChild(bar);

    let sortKey = 'posts', sortDir = -1;

    const wrap = document.createElement('div');
    wrap.className = 'tlc-tablewrap';
    const table = document.createElement('table');
    table.className = 'tlc-table';

    const thead = document.createElement('thead');
    const htr = document.createElement('tr');
    const h0 = document.createElement('th');
    h0.textContent = '#';
    const h1 = document.createElement('th');
    h1.textContent = 'Blog';
    h1.className = 'tlc-sortable';
    h1.addEventListener('click', () => { sortDir = (sortKey === 'blog') ? -sortDir : 1; sortKey = 'blog'; draw(); });
    const h2 = document.createElement('th');
    h2.textContent = 'Posts';
    h2.className = 'tlc-sortable tlc-num';
    h2.addEventListener('click', () => { sortDir = (sortKey === 'posts') ? -sortDir : -1; sortKey = 'posts'; draw(); });
    htr.append(h0, h1, h2);
    thead.appendChild(htr);

    const tbody = document.createElement('tbody');
    table.append(thead, tbody);
    wrap.appendChild(table);
    fResultsBox.appendChild(wrap);

    function draw() {
      const sorted = rows.slice().sort((a, b) => {
        if (sortKey === 'blog') return sortDir * a.blog.localeCompare(b.blog);
        return sortDir * ((a.posts || 0) - (b.posts || 0));
      });
      tbody.innerHTML = '';
      sorted.forEach((r, idx) => {
        const tr = document.createElement('tr');
        const td0 = document.createElement('td');
        td0.textContent = String(idx + 1);
        const td1 = document.createElement('td');
        const blogHref = safeUrl(blogUrl(r.blog));
        if (blogHref) {
          const a = document.createElement('a');
          a.href = blogHref;
          a.target = '_blank';
          a.rel = 'noopener';
          a.textContent = r.blog;
          td1.appendChild(a);
        } else {
          td1.textContent = r.blog;   // invalid blog name: text only, no link
        }
        const td2 = document.createElement('td');
        td2.className = 'tlc-num';
        td2.textContent = (r.posts == null) ? '—' : r.posts.toLocaleString();
        tr.append(td0, td1, td2);
        tbody.appendChild(tr);
      });
    }
    draw();

    const totalPosts = rows.reduce((s, r) => s + (r.posts || 0), 0);
    const missing = rows.filter((r) => r.posts == null).length;
    const foot = document.createElement('div');
    foot.className = 'tlc-sub';
    foot.style.marginTop = '10px';
    foot.textContent =
      `Total: ${totalPosts.toLocaleString()} posts across ${rows.length} blogs`
      + (missing ? ` (${missing} unavailable)` : '')
      + ' — all post types. Rough DB ceiling ≈ '
      + `${(totalPosts / 1024).toFixed(1)} MB; the real size will be smaller (images-only).`;
    fResultsBox.appendChild(foot);
  }

  // ---- panel / UI ---------------------------------------------------------
  let overlay, panelTitle;
  // calendar view elements
  let calBox, chipsBox, resultsBox, subEl, refreshBtn, searchInput, searchWrap, calRoot,
      galleryBox, calBtn, galBtn;
  let browseMode = 'calendar';          // 'calendar' | 'gallery'
  // virtualized gallery elements + state
  let galleryFilterInput, galleryNote, galleryScroller, gallerySpacer, galleryRail, galleryRO;
  let galleryLoadGen = 0;               // bumped by every renderLikesGallery() call
  let galleryItems = [];                 // [{img, blog, ts, url}] newest-first
  let galleryFilter = '';                // '', a tag, or 'blog:name'
  let galleryCols = 0, galleryColW = 0, galleryRowH = 0;
  let galleryRaf = 0;
  const galleryPool = new Map();         // index -> rendered cell element
  // followed view elements
  let followedRoot, fSub, fProgress, fSearchInput, fResultsBox, fBlogListBox,
      fLoadBtn, fCountBtn, fScanAllBtn, fScanSelBtn, fStopBtn,
      fCalBox, fListBtn, fCalBtn;
  let fBrowseMode = 'list';             // 'list' (blog list) | 'calendar' (post heatmap)
  let followedCalGen = 0;               // bumped by every renderFollowedCalendar() call
  // help view elements
  let helpRoot, reportBox, reportStatus;
  let tabCalBtn, tabFollowBtn, tabHelpBtn;

  let showingSearch = false;
  // Bumped by every likes search (tag, blog:, day). They all render into the
  // same resultsBox, so after each await a search checks it is still the
  // latest one and quietly drops its results otherwise.
  let likesSearchSeq = 0;
  // Same idea for the Followed blogs tab (fResultsBox): followed searches and
  // the "Count posts" table both bump it, so a slow search never lands late.
  let followedSearchSeq = 0;
  let currentMeta = null;
  let viewMode = 'calendar';
  // followed state
  let followBlogs = [];
  let followLoaded = false;
  let scanRunning = false;
  let scanStopRequested = false;

  // mode: 'calendar' (likes) | 'followed' | 'help'
  function showView(mode) {
    viewMode = mode;
    const cal = mode === 'calendar', fol = mode === 'followed', help = mode === 'help';
    calRoot.style.display = cal ? 'block' : 'none';
    followedRoot.style.display = fol ? 'block' : 'none';
    helpRoot.style.display = help ? 'block' : 'none';
    tabCalBtn.classList.toggle('tlc-active', cal);
    tabFollowBtn.classList.toggle('tlc-active', fol);
    tabHelpBtn.classList.toggle('tlc-active', help);
    panelTitle.textContent = cal ? 'Your likes calendar' : fol ? 'Followed blogs' : 'Help & bug reports';
    if (fol && !followLoaded && !scanRunning) {
      // auto-load the (cheap) following list the first time
      loadFollowing();
    }
  }

  function buildCalendarView() {
    calRoot = document.createElement('div');

    const controls = document.createElement('div');
    controls.className = 'tlc-controls';
    refreshBtn = document.createElement('button');
    refreshBtn.className = 'tlc-btn';
    refreshBtn.textContent = 'Refresh likes';
    refreshBtn.addEventListener('click', runFetch);
    calBtn = document.createElement('button');
    calBtn.className = 'tlc-btn tlc-primary';
    calBtn.textContent = '📅 Heatmap';
    calBtn.addEventListener('click', () => setBrowseMode('calendar'));
    galBtn = document.createElement('button');
    galBtn.className = 'tlc-btn';
    galBtn.textContent = '🖼 Gallery';
    galBtn.addEventListener('click', () => setBrowseMode('gallery'));
    controls.append(refreshBtn, calBtn, galBtn);
    subEl = document.createElement('div');
    subEl.className = 'tlc-sub';
    subEl.style.margin = '0';
    controls.appendChild(subEl);

    searchWrap = document.createElement('div');
    searchWrap.className = 'tlc-search';
    searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.placeholder = 'Search likes by tag, or blog:name…';
    searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doSearch(searchInput.value); }
    });
    const searchBtn = document.createElement('button');
    searchBtn.className = 'tlc-btn';
    searchBtn.textContent = 'Search';
    searchBtn.addEventListener('click', () => doSearch(searchInput.value));
    searchWrap.append(searchInput, searchBtn);

    chipsBox = document.createElement('div');
    resultsBox = document.createElement('div');
    resultsBox.style.display = 'none';
    calBox = document.createElement('div');
    galleryBox = document.createElement('div');
    galleryBox.style.display = 'none';
    buildGallerySkeleton();

    calRoot.append(controls, searchWrap, chipsBox, resultsBox, calBox, galleryBox);
    return calRoot;
  }

  // Build the gallery's static DOM once: filter bar, note, scroller + spacer, and
  // the year/month rail. Data is (re)loaded later by renderLikesGallery().
  function buildGallerySkeleton() {
    const bar = document.createElement('div');
    bar.className = 'tlc-gallery-bar';
    galleryFilterInput = document.createElement('input');
    galleryFilterInput.type = 'search';
    galleryFilterInput.placeholder = 'Filter likes by tag, or blog:name…';
    galleryFilterInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applyGalleryFilter(galleryFilterInput.value); }
    });
    const goBtn = document.createElement('button');
    goBtn.className = 'tlc-btn';
    goBtn.textContent = 'Filter';
    goBtn.addEventListener('click', () => applyGalleryFilter(galleryFilterInput.value));
    const clearBtn = document.createElement('button');
    clearBtn.className = 'tlc-btn';
    clearBtn.textContent = 'Clear';
    clearBtn.addEventListener('click', () => { galleryFilterInput.value = ''; applyGalleryFilter(''); });
    bar.append(galleryFilterInput, goBtn, clearBtn);

    galleryNote = document.createElement('div');
    galleryNote.id = 'tlc-gallery-note';
    galleryNote.className = 'tlc-sub';
    galleryNote.style.margin = '0 0 8px';

    const wrap = document.createElement('div');
    wrap.className = 'tlc-gallery-wrap';
    galleryScroller = document.createElement('div');
    galleryScroller.className = 'tlc-gallery-scroller';
    gallerySpacer = document.createElement('div');
    gallerySpacer.className = 'tlc-gallery-spacer';
    galleryScroller.appendChild(gallerySpacer);
    galleryRail = document.createElement('div');
    galleryRail.className = 'tlc-rail';
    wrap.append(galleryScroller, galleryRail);

    galleryScroller.addEventListener('scroll', onGalleryScroll);
    if (typeof ResizeObserver === 'function') {
      galleryRO = new ResizeObserver(() => onGalleryResize());
      galleryRO.observe(galleryScroller);
    } else {
      window.addEventListener('resize', onGalleryResize);
    }

    galleryBox.append(bar, galleryNote, wrap);
  }

  function buildFollowedView() {
    followedRoot = document.createElement('div');
    followedRoot.style.display = 'none';

    fSub = document.createElement('div');
    fSub.className = 'tlc-sub';
    fSub.style.margin = '0 0 8px';

    const controls = document.createElement('div');
    controls.className = 'tlc-controls';
    fLoadBtn = document.createElement('button');
    fLoadBtn.className = 'tlc-btn';
    fLoadBtn.textContent = 'Load following';
    fLoadBtn.addEventListener('click', loadFollowing);
    fCountBtn = document.createElement('button');
    fCountBtn.className = 'tlc-btn';
    fCountBtn.textContent = 'Count posts';
    fCountBtn.title = 'Count how many posts each followed blog has, before downloading';
    fCountBtn.addEventListener('click', countPostsPerBlog);
    fScanAllBtn = document.createElement('button');
    fScanAllBtn.className = 'tlc-btn tlc-primary';
    fScanAllBtn.textContent = 'Download all';
    fScanAllBtn.addEventListener('click', () => runScan(null));
    fScanSelBtn = document.createElement('button');
    fScanSelBtn.className = 'tlc-btn';
    fScanSelBtn.textContent = 'Download selected';
    fScanSelBtn.addEventListener('click', () => {
      const sel = selectedBlogNames();
      if (!sel.length) { fProgress.textContent = 'Tick at least one blog first.'; return; }
      runScan(sel);
    });
    fStopBtn = document.createElement('button');
    fStopBtn.className = 'tlc-btn';
    fStopBtn.textContent = 'Stop';
    fStopBtn.addEventListener('click', () => { scanStopRequested = true; fProgress.textContent = 'Stopping…'; });
    controls.append(fLoadBtn, fCountBtn, fScanAllBtn, fScanSelBtn, fStopBtn);

    fProgress = document.createElement('div');
    fProgress.className = 'tlc-progress';

    const search = document.createElement('div');
    search.className = 'tlc-search';
    fSearchInput = document.createElement('input');
    fSearchInput.type = 'search';
    fSearchInput.placeholder = 'Search downloaded posts by tag…';
    fSearchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); doFollowedSearch(fSearchInput.value); }
    });
    const searchBtn = document.createElement('button');
    searchBtn.className = 'tlc-btn';
    searchBtn.textContent = 'Search';
    searchBtn.addEventListener('click', () => doFollowedSearch(fSearchInput.value));
    search.append(fSearchInput, searchBtn);

    // Browse toggle: the blog list (download status) or the post calendar.
    // Labels avoid the word "Heatmap", which names the likes-tab button.
    const browse = document.createElement('div');
    browse.className = 'tlc-controls';
    fListBtn = document.createElement('button');
    fListBtn.className = 'tlc-btn tlc-primary';
    fListBtn.textContent = '📋 Blog list';
    fListBtn.addEventListener('click', () => setFollowedBrowseMode('list'));
    fCalBtn = document.createElement('button');
    fCalBtn.className = 'tlc-btn';
    fCalBtn.textContent = '📆 Post calendar';
    fCalBtn.title = 'Heatmap of the downloaded posts, by the date they were posted';
    fCalBtn.addEventListener('click', () => setFollowedBrowseMode('calendar'));
    browse.append(fListBtn, fCalBtn);

    fResultsBox = document.createElement('div');
    fResultsBox.style.display = 'none';
    fBlogListBox = document.createElement('div');
    fBlogListBox.className = 'tlc-bloglist';
    fCalBox = document.createElement('div');
    fCalBox.style.display = 'none';

    followedRoot.append(fSub, controls, fProgress, browse, search, fResultsBox, fBlogListBox, fCalBox);
    return followedRoot;
  }

  // ---- help tab: bug reports + local diagnostic report --------------------
  const ISSUES_URL = 'https://github.com/Amicolinux/tumblr-likes-calendar/issues';
  const SUPPORT_EMAIL = 'amicolinux@gmx.us';

  function fmtStamp(ms) {
    if (!ms || !isFinite(ms)) return '—';
    try { return new Date(ms).toISOString(); } catch { return '—'; }
  }

  // Plain-text report, built only from local state. Deliberately aggregate:
  // no tags, blog names, post URLs or content, so it can be attached to a
  // public GitHub issue. Nothing is sent anywhere by the extension.
  async function buildDiagnosticReport() {
    const L = [];
    const now = new Date();
    let tz = '';
    try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch { /* ignore */ }
    const off = -now.getTimezoneOffset();
    const offStr = 'UTC' + (off >= 0 ? '+' : '-') + pad(Math.floor(Math.abs(off) / 60)) + ':' + pad(Math.abs(off) % 60);

    L.push('Tumblr Likes Calendar — diagnostic report');
    L.push('=========================================');
    L.push(`Generated:         ${now.toISOString()}`);
    L.push(`Extension version: ${TLC_VERSION}`);
    L.push(`Browser:           ${navigator.userAgent}`);
    L.push(`Language:          ${navigator.language || '—'}`);
    L.push(`Time zone:         ${tz || '—'} (${offStr})`);
    L.push(`Page path:         ${location.pathname}`);
    L.push(`Tumblr API helper: ${window.tumblr && typeof window.tumblr.apiFetch === 'function' ? 'available' : 'NOT available (logged out, or Tumblr changed it)'}`);
    L.push('');

    L.push('[IndexedDB]');
    try {
      const c = await storeCounts();
      L.push(`Database:          ${DB_NAME}, version ${c.version} (expected ${DB_VERSION})`);
      const names = Object.keys(c.stores);
      if (!names.length) L.push('Stores:            none');
      for (const n of names) L.push(`  ${(n + ':').padEnd(16)} ${c.stores[n]} record${c.stores[n] === 1 ? '' : 's'}`);
    } catch (err) {
      L.push('Could not read the database: ' + scrubMessage(errText(err)));
    }
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        const mb = (b) => (b / 1048576).toFixed(1) + ' MB';
        L.push(`Storage:           ${est.usage != null ? mb(est.usage) : '—'} used of ${est.quota != null ? mb(est.quota) : '—'}`);
      }
      if (navigator.storage && navigator.storage.persisted) {
        L.push(`Persistent:        ${(await navigator.storage.persisted()) ? 'yes' : 'no'}`);
      }
    } catch { /* ignore */ }
    L.push('');

    L.push('[Likes]');
    try {
      const m = await getMeta();
      if (m) {
        L.push(`Likes stored:      ${m.total}`);
        L.push(`With images:       ${m.withImages != null ? m.withImages : '—'}`);
        L.push(`Distinct tags:     ${m.distinctTags != null ? m.distinctTags : '—'}`);
        L.push(`Days with likes:   ${m.counts ? Object.keys(m.counts).length : '—'}`);
        L.push(`Oldest like:       ${m.minTs ? fmtStamp(m.minTs * 1000) : '—'}`);
        L.push(`Newest like:       ${m.maxTs ? fmtStamp(m.maxTs * 1000) : '—'}`);
        L.push(`Last refresh:      ${fmtStamp(m.cachedAt)}`);
      } else {
        L.push('No likes summary yet (never refreshed).');
      }
    } catch (err) {
      L.push('Could not read the likes summary: ' + scrubMessage(errText(err)));
    }
    L.push(`Legacy 0.1 cache:  ${loadLegacyCache() ? 'present' : 'none'}`);
    L.push('');

    L.push('[Followed blogs]');
    L.push(`Following list:    ${followLoaded ? `loaded this session (${followBlogs.length} blogs)` : 'not loaded this session'}`);
    L.push(`Scan running:      ${scanRunning ? 'yes' : 'no'}`);
    try {
      const states = await getAllScanState();
      const done = states.filter((st) => st.done).length;
      const started = states.filter((st) => !st.done && st.fetched > 0).length;
      const fetched = states.reduce((n, st) => n + (st.fetched || 0), 0);
      const stored = states.reduce((n, st) => n + (st.stored || 0), 0);
      const last = states.reduce((t, st) => Math.max(t, st.updatedAt || 0), 0);
      L.push(`Blogs with state:  ${states.length} (${done} complete, ${started} partial, resumable)`);
      L.push(`Posts scanned:     ${fetched}`);
      L.push(`Images kept:       ${stored}`);
      L.push(`Last scan update:  ${fmtStamp(last)}`);
    } catch (err) {
      L.push('Could not read the scan state: ' + scrubMessage(errText(err)));
    }
    L.push('');

    L.push('[Current view]');
    L.push(`Tab: ${viewMode} · likes view: ${browseMode} · followed view: ${fBrowseMode}`
      + ` · gallery filter: ${galleryFilter ? 'set' : 'none'}`);
    L.push('');

    L.push(`[Errors this session] (${errorLog.length}${errorLog.length >= ERROR_LOG_MAX ? ', oldest dropped' : ''})`);
    if (!errorLog.length) L.push('none');
    for (const e of errorLog) {
      L.push(`${e.at}  ${e.where}${e.status ? ' [HTTP ' + e.status + ']' : ''}: ${e.msg}`);
    }
    L.push('');
    L.push('This report contains no tags, blog names, post addresses or post content.');
    L.push('Web addresses in error messages are replaced by <url>. Please read it before sharing.');
    return L.join('\n') + '\n';
  }

  function reportFileName() {
    const d = new Date();
    return `tumblr-likes-calendar-report-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`
      + `-${pad(d.getHours())}${pad(d.getMinutes())}.txt`;
  }

  // Save text as a local file: a Blob URL on a temporary <a download>
  // (outside the panel, removed at once). No network involved.
  function downloadText(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  async function showReport(download) {
    reportStatus.className = 'tlc-sub';
    reportStatus.textContent = 'Building the report…';
    let text;
    try {
      text = await buildDiagnosticReport();
    } catch (err) {
      logError('diagnostic report', err);
      reportStatus.className = 'tlc-err';
      reportStatus.textContent = 'Could not build the report: ' + errText(err);
      return;
    }
    reportBox.value = text;
    reportBox.style.display = 'block';
    if (download) {
      try {
        const name = reportFileName();
        downloadText(name, text);
        reportStatus.textContent = `Saved as ${name} in your downloads. You can also copy it from the box below.`;
      } catch (err) {
        logError('report download', err);
        reportStatus.textContent = 'Download failed — copy the report from the box below instead.';
      }
    } else {
      reportStatus.textContent = 'Report ready — review it below, then download or copy it.';
    }
  }

  async function copyReport() {
    if (!reportBox.value) await showReport(false);
    try {
      await navigator.clipboard.writeText(reportBox.value);
      reportStatus.textContent = 'Report copied to the clipboard.';
    } catch {
      reportBox.focus();
      reportBox.select();
      reportStatus.textContent = 'Press Ctrl+C (⌘C on Mac) to copy the selected report.';
    }
  }

  function buildHelpView() {
    helpRoot = document.createElement('div');
    helpRoot.id = 'tlc-help';   // its two fixed links (issues, mailto:) are not Tumblr data
    helpRoot.style.display = 'none';

    const h = document.createElement('h3');
    h.className = 'tlc-h3';
    h.textContent = 'Found a bug?';

    const p1 = document.createElement('p');
    p1.className = 'tlc-help-p';
    p1.append('Please report it as a GitHub issue: ');
    const issues = document.createElement('a');
    issues.href = ISSUES_URL;
    issues.target = '_blank';
    issues.rel = 'noopener';
    issues.textContent = 'github.com/Amicolinux/tumblr-likes-calendar/issues ↗';
    p1.append(issues, '.');

    const p2 = document.createElement('p');
    p2.className = 'tlc-help-p';
    p2.append('No GitHub account? Send an email to ');
    const mail = document.createElement('a');
    mail.href = `mailto:${SUPPORT_EMAIL}?subject=` + encodeURIComponent(`Tumblr Likes Calendar ${TLC_VERSION} — bug report`);
    mail.textContent = SUPPORT_EMAIL;
    p2.append(mail, '.');

    const p3 = document.createElement('p');
    p3.className = 'tlc-help-p';
    p3.textContent = 'Either way, describe what you did and what went wrong, and attach the diagnostic '
      + 'report below: it tells us your browser and extension version, how many records are stored, '
      + 'how far the scans got and which errors happened in this session.';

    const h2 = document.createElement('h3');
    h2.className = 'tlc-h3';
    h2.textContent = 'Diagnostic report';
    const p4 = document.createElement('p');
    p4.className = 'tlc-help-p tlc-help-muted';
    p4.textContent = 'Built on your computer from local data only and never sent anywhere. It contains no tags, '
      + 'blog names, post addresses or post content. You can read it before attaching it.';

    const controls = document.createElement('div');
    controls.className = 'tlc-controls';
    const dlBtn = document.createElement('button');
    dlBtn.className = 'tlc-btn tlc-primary';
    dlBtn.textContent = '⬇ Download report (.txt)';
    dlBtn.addEventListener('click', () => showReport(true));
    const viewBtn = document.createElement('button');
    viewBtn.className = 'tlc-btn';
    viewBtn.textContent = 'Show report';
    viewBtn.addEventListener('click', () => showReport(false));
    const copyBtn = document.createElement('button');
    copyBtn.className = 'tlc-btn';
    copyBtn.textContent = 'Copy report';
    copyBtn.addEventListener('click', copyReport);
    controls.append(dlBtn, viewBtn, copyBtn);

    reportStatus = document.createElement('div');
    reportStatus.className = 'tlc-sub';
    reportBox = document.createElement('textarea');
    reportBox.className = 'tlc-report';
    reportBox.readOnly = true;
    reportBox.spellcheck = false;
    reportBox.style.display = 'none';

    helpRoot.append(h, p1, p2, p3, h2, p4, controls, reportStatus, reportBox);
    return helpRoot;
  }

  function buildPanel() {
    injectStyles();

    overlay = document.createElement('div');
    overlay.id = 'tlc-overlay';
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closePanel(); });

    const panel = document.createElement('div');
    panel.id = 'tlc-panel';

    const head = document.createElement('div');
    head.className = 'tlc-head';
    panelTitle = document.createElement('h2');
    panelTitle.textContent = 'Your likes calendar';
    const spacer = document.createElement('div');
    spacer.className = 'tlc-spacer';
    const closeBtn = document.createElement('button');
    closeBtn.className = 'tlc-btn';
    closeBtn.textContent = 'Close';
    closeBtn.addEventListener('click', closePanel);
    head.append(panelTitle, spacer, closeBtn);

    const tabs = document.createElement('div');
    tabs.className = 'tlc-tabs';
    tabCalBtn = document.createElement('button');
    tabCalBtn.className = 'tlc-tab tlc-active';
    tabCalBtn.textContent = '📅 Calendar';
    tabCalBtn.addEventListener('click', () => showView('calendar'));
    tabFollowBtn = document.createElement('button');
    tabFollowBtn.className = 'tlc-tab';
    tabFollowBtn.textContent = '👥 Followed blogs';
    tabFollowBtn.addEventListener('click', () => showView('followed'));
    tabHelpBtn = document.createElement('button');
    tabHelpBtn.className = 'tlc-tab';
    tabHelpBtn.textContent = '❓ Help';
    tabHelpBtn.title = 'Report a bug, diagnostic report';
    tabHelpBtn.addEventListener('click', () => showView('help'));
    tabs.append(tabCalBtn, tabFollowBtn, tabHelpBtn);

    const calView = buildCalendarView();
    const followView = buildFollowedView();
    const helpView = buildHelpView();

    panel.append(head, tabs, calView, followView, helpView);
    overlay.appendChild(panel);
    document.body.appendChild(overlay);
  }

  async function openPanel() {
    if (!overlay) buildPanel();
    overlay.classList.add('tlc-open');
    showView('calendar');
    browseMode = 'calendar';
    showBrowse();

    let meta = null;
    try { meta = await getMeta(); } catch (err) { logError('open panel', err); }
    currentMeta = meta;

    if (meta && meta.total) {
      subEl.textContent = describeMeta(meta);
      renderTopTags(meta);
      renderCalendar(calBox, meta);
    } else {
      const legacy = loadLegacyCache();
      if (legacy && legacy.total) {
        subEl.textContent = 'Upgraded — press “Refresh likes” once to enable tag search '
          + '(your old calendar is shown below in the meantime).';
        renderTopTags(null);
        renderCalendar(calBox, legacy);
      } else {
        subEl.textContent = 'First run: press “Refresh likes” to download your likes.';
        renderTopTags(null);
        renderCalendar(calBox, null);
      }
    }

    // Prime the followed status line (cheap counts) without loading the list.
    try { await refreshFollowStatus(); } catch { /* ignore */ }
  }
  function closePanel() { if (overlay) overlay.classList.remove('tlc-open'); }

  function describeMeta(meta) {
    const when = new Date(meta.cachedAt).toLocaleString('en-US');
    const imgs = meta.withImages != null ? ` · ${meta.withImages} with images` : '';
    return `${meta.total} likes total${imgs} · updated ${when} · click a day, or search by tag`;
  }

  async function runFetch() {
    refreshBtn.disabled = true;
    browseMode = 'calendar';
    showBrowse();
    chipsBox.innerHTML = '';
    calBox.innerHTML = '';
    const prog = document.createElement('div');
    prog.className = 'tlc-progress';
    prog.textContent = 'Waiting for the Tumblr API…';
    calBox.appendChild(prog);

    const ok = await waitForApi();
    if (!ok) {
      logError('likes refresh', new Error('window.tumblr.apiFetch not available'));
      prog.className = 'tlc-err';
      prog.textContent = 'window.tumblr.apiFetch is not available. Make sure you are logged in to Tumblr and reload the page.';
      refreshBtn.disabled = false;
      return;
    }

    try {
      const meta = await scanLikes((n) => { prog.textContent = `Found ${n} likes…`; });
      clearLegacyCache();
      currentMeta = meta;
      subEl.textContent = describeMeta(meta);
      renderTopTags(meta);
      renderCalendar(calBox, meta);
    } catch (err) {
      logError('likes refresh', err);
      prog.className = 'tlc-err';
      prog.textContent = 'Error while fetching likes:\n' + errText(err)
        + (isAuthError(err) ? '\nYour Tumblr session seems to have expired: reload the page, log in again and retry.' : '')
        + '\nIf it keeps happening, the “Help” tab explains how to report it.';
    } finally {
      refreshBtn.disabled = false;
    }
  }

  // ---- launcher + SPA route handling -------------------------------------
  function onLikesPage() { return /^\/likes(\/|$)/.test(location.pathname); }

  function ensureLauncher() {
    injectStyles();
    let launcher = document.getElementById('tlc-launcher');
    if (onLikesPage()) {
      if (!launcher) {
        launcher = document.createElement('button');
        launcher.id = 'tlc-launcher';
        launcher.textContent = '📅 Likes calendar';
        launcher.addEventListener('click', openPanel);
        document.body.appendChild(launcher);
      }
    } else if (launcher) {
      launcher.remove();
      closePanel();
    }
  }

  function patchHistory() {
    const fire = () => window.dispatchEvent(new Event('tlc:locationchange'));
    for (const m of ['pushState', 'replaceState']) {
      const orig = history[m];
      history[m] = function () { const r = orig.apply(this, arguments); fire(); return r; };
    }
    window.addEventListener('popstate', fire);
    window.addEventListener('tlc:locationchange', ensureLauncher);
  }

  patchHistory();
  ensureLauncher();
})();
