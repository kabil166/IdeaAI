# Ideas Worker (optional)

A tiny Cloudflare Worker behind the dashboard's **"✨ Ideas for my channel"** button. It keeps your Gemini key off the website and limits how often each visitor can call it. Free Cloudflare plan is enough.

Without it, everything else still works: the "For You" ranking runs in the browser, and every story has the shared AI ideas from the fetcher.

## Deploy (about 5 minutes)

```bash
cd worker
npx wrangler login                       # opens the browser, free Cloudflare account
npx wrangler kv namespace create RATE_KV # copy the id into wrangler.toml (uncomment that block)
npx wrangler secret put GEMINI_API_KEY   # paste your Google AI Studio key
# edit wrangler.toml: ALLOWED_ORIGINS = "https://<username>.github.io"
npx wrangler deploy                      # prints https://idea-dashboard-ideas.<you>.workers.dev
```

Then put that URL in `docs/config.js` as `ideasWorkerUrl` and push.

## Protection

- **Per-IP daily limit** (`DAILY_LIMIT_PER_IP`, default 20) via the KV store. This is what protects your Gemini quota; keep it enabled.
- **Origin allow-list:** stops other websites calling it from browsers (scripts can fake it, hence the limit above).
- **Input caps:** max 8 headlines, 10 channel titles, 20 topics, all length-limited.
- **Cache:** identical requests (same story, channel and language) are answered from cache for 24h when the worker is on a custom domain. On `workers.dev` the browser's own saved ideas cover this.

## API

`POST /script` powers **Studio → Write with AI**. It returns a full script plus an upload kit.

```json
{
  "lang": "hi-Latn", "format": "short30 | short60 | long", "tone": "satire | serious | explainer",
  "story": {"id": "a1b2c3d4e5", "title": "Video title", "headlines": ["Headline (Source)"], "facts": ["Verified fact"]},
  "channel": {"id": "UC...", "title": "My Channel", "topics": ["gst"], "titles": ["Top video"]}
}
```

`channel` is optional, and `story` needs either `headlines` or `title`. Response: `{"kit": {titles, hooks, script: {beats: [{time, say, onscreen, broll}], cta}, description, hashtags, tags, pinned_comment, thumbnail_text, repurpose: {instagram_caption, x_thread, community_post, whatsapp}}}`.

`POST /ideas`

```json
{
  "lang": "hi-Latn",
  "story":   {"id": "a1b2c3d4e5", "headlines": ["Headline (Source)", "..."]},
  "channel": {"id": "UC...", "title": "My Channel", "topics": ["gst", "tax"], "titles": ["Top video title", "..."]}
}
```

Response: `{"ideas": [{"title": "...", "hook": "...", "short_angle": "..."}, x3]}` or `{"error": "..."}`.
