# yt-playlist-prune

A browser console script that removes videos from one of your own YouTube
playlists, including Watch later, according to rules you write in JavaScript.

YouTube has no way to empty a playlist or to keep only part of it. Watch later
and every other playlist stop accepting new videos at 5,000 entries, and
"Remove watched videos" only catches what YouTube counts as watched.

## Usage

1. Sign in to YouTube with the account that owns the playlist.
2. Open the playlist, e.g. `https://www.youtube.com/playlist?list=WL` for
   Watch later.
3. Open the developer tools console (F12, or Ctrl+Shift+J / Cmd+Option+J).
4. Copy [`playlist-prune.js`](playlist-prune.js), adjust `CONFIG` at the top
   and paste it into the console. Browsers may ask you to type a phrase such
   as `allow pasting` before they accept pasted code.

The script starts with `dryRun: true`. It then only prints which videos it
would keep and remove, and downloads the playlist as JSON. Check the result,
set `dryRun: false` and paste it again. You will be asked to confirm before
anything is removed. Removed videos cannot be restored except by adding them
again.

Only paste code into the console that you have read and understood. Code run
there acts with your signed-in account.

## Rules

A video is removed when `remove(v)` returns true and `keep(v)` returns false.
The default keeps the 20 most recently added videos and removes the rest:

```js
keep: (v) => v.addedRank < 20,
remove: (v) => true,
```

More examples:

```js
keep: (v) => v.addedRank >= v.total - 20          // keep the 20 added first
keep: () => false                                 // empty the playlist
remove: (v) => v.unavailable                      // only private/deleted videos
remove: (v) => v.watchedPercent >= 90             // watched
remove: (v) => v.ageDays > 365 * 2                // published over two years ago
remove: (v) => v.isShort                          // Shorts
remove: (v) => v.durationSeconds > 3 * 3600       // longer than three hours
remove: (v) => v.channel === 'Some Channel'       // one channel
```

Fields of `v`:

| Field | Meaning |
| --- | --- |
| `position` | 0-based position in the playlist's current order |
| `total` | number of videos in the playlist |
| `addedRank` | 0 = most recently added; needs the playlist sorted by "Date added" |
| `videoId` | YouTube video id |
| `title`, `channel`, `channelId` | as shown by YouTube |
| `durationSeconds` | length, `null` if unknown |
| `watchedPercent` | 0–100 from the red progress bar |
| `isShort` | true for Shorts |
| `unavailable` | private, deleted or otherwise unplayable |
| `ageDays` | approximate age since publishing, from "3 years ago" |
| `views` | approximate view count, from "1.2M" |

`ageDays` and `views` are rounded by YouTube and only approximate.

YouTube does not expose the date a video was added. `addedRank` is derived
from the playlist order, so set the playlist's sort to "Date added (newest)"
or "Date added (oldest)" before running a rule that uses it. If the order is
anything else, the script stops with an error instead of guessing.

## Notes

- The script uses the same internal endpoints as the YouTube web page. YouTube
  changes them without notice, so it may stop working.
- Requests are sent in English regardless of your interface language, so the
  rules see the same values for every user.
- Unavailable videos that the page hides are included.
- Liked videos are not supported; removing them means unliking.
- In playlists that YouTube already renders in its newer layout, entries are
  removed by video id. If a video is in the playlist more than once and a rule
  keeps one copy, the script skips it, because removal by id would drop every
  copy.

## License

[MIT](LICENSE)
