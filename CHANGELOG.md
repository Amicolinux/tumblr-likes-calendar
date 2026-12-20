# Changelog

All notable changes to Tumblr Likes Calendar.

## 0.5.0 — unreleased

- Followed blogs get their own heatmap calendar: "📆 Post calendar" on the
  Followed blogs tab shows the downloaded posts by the date they were posted,
  one grid per year. Click a day to list that day's posts, with thumbnails,
  right in the panel.
- Every post in a day list now has an "Open on Tumblr ↗" link to the post
  (it was "Open"). Clicking a day still lists it in the panel: Tumblr has no
  reliable address for a whole day of likes.
- New "❓ Help" tab: how to report a bug (GitHub issue, or email if you have no
  GitHub account) and a diagnostic report to download or copy. The report is
  built locally and never sent anywhere; it has versions, record counts, scan
  progress and this session's errors, but no tags, blog names or post links.
- The gallery says "Loading…" while it loads and ignores a filter that has
  already been replaced by a newer one.
- Refreshing your likes now retries temporary errors (such as rate limits)
  with a growing pause instead of stopping, and stops at once with a clear
  message if your Tumblr session has expired.
- Image and post addresses are checked when they are saved, not only when
  they are shown.
- Large libraries are read in batches: the Post calendar, tag suggestions and
  the gallery no longer fail with "The serialized value is too large" when
  hundreds of thousands of followed-blog posts are downloaded.

## 0.4.1 — 2026-11-26

- The gallery is now virtualized: it can show all your liked images, not just
  the 400 most recent, while keeping the page light. Only the rows visible on
  screen are drawn and recycled as you scroll.
- Filter the gallery in place by tag or by `blog:name`; click an image's blog
  caption to filter to that blog.
- A year/month rail on the right of the gallery jumps straight to any period.
- The gallery and tag suggestions open much faster with many likes.
- Clicking a day now lists that day's likes in the panel instead of navigating
  to `tumblr.com/likes?before=…`, which could land on the wrong day.
- Fixed mixed-up results when clicking days, blogs, tags or gallery filters
  quickly one after another.
- Safer links: suspicious post or image addresses are never turned into
  clickable links.
- Clicking a tag on a result now always searches that exact tag.
- Typing just `blog:` now tells you to add a blog name.
- The Heatmap/Gallery buttons always show which view is active.

## 0.4.0 — never published

Development version, folded into 0.4.1.

- Gallery view of your likes: a "Gallery" toggle on the Calendar tab shows your
  liked image posts as a thumbnail grid, newest first.
- Search your likes by blog: type `blog:name` in the search box, or click a blog
  name in any result.

## 0.3.0 — 2026-11-10

- New "Followed blogs" tab: indexes the original image posts of the blogs you
  follow and lets you search them by tag, shown as a thumbnail grid.
- The download is manual, selectable (all blogs or a chosen subset),
  incremental and resumable: it remembers where it stopped for each blog.

## 0.2.0 — 2026-10-22

- Storage moved from localStorage to IndexedDB: each liked post keeps its tags,
  image URLs, blog, permalink and summary, not just a per-day count.
- Tag search: type a tag (or click one of your most-used tags) to list every
  like carrying it, newest first, each linking back to the post.
- Upgrading from 0.1.x needs a one-time full Refresh to populate tags.

## 0.1.2 — 2026-09-30

- User interface translated to English.

## 0.1.1 — 2026-09-30

- Fixed: clicking a day now jumps to the correct date.
- Firefox manifest declares that no data is collected.

## 0.1.0 — 2026-09-10

- First release: heatmap calendar of your Tumblr likes, one panel per year,
  with per-day counts on hover; clicking a day opens the likes from that date.
