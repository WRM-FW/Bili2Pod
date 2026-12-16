# Bili2Pod

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

<p align="center">
  <a href="https://github.com/WRM-FW/Bili2Pod/actions/workflows/sync.yml"><img src="https://github.com/WRM-FW/Bili2Pod/actions/workflows/sync.yml/badge.svg" alt="Sync workflow"></a>
  <a href="https://github.com/WRM-FW/Bili2Pod/blob/main/LICENSE"><img src="https://img.shields.io/github/license/WRM-FW/Bili2Pod" alt="License"></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white" alt="Node.js 20+"></a>
  <a href="https://developers.cloudflare.com/workers/"><img src="https://img.shields.io/badge/Cloudflare-Workers-F38020?logo=cloudflare&logoColor=white" alt="Cloudflare Workers"></a>
  <a href="https://modelcontextprotocol.io/"><img src="https://img.shields.io/badge/MCP-Remote%20Server-6E56CF" alt="Remote MCP Server"></a>
</p>

Bili2Pod is a self-hosted, personal podcast tool that turns Bilibili creators, personal favorites folders, and the "Watch Later" list into separate private RSS feeds. Audio is stored as AAC files in your own Cloudflare R2 bucket. You can then subscribe to these feeds in Apple Podcasts or any other podcast app that supports RSS.

Bili2Pod is designed for individual use and does not require an always-on server. GitHub Actions handles fetching (dispatched nightly at 23:30 China Standard Time by Muse; GitHub's own `schedule` trigger is not used), while a Cloudflare Worker handles data ingestion, RSS generation, and audio delivery. For everyday management, the recommended approach is to connect the remote MCP Server to an AI agent. You can check status, add sources, change retention limits, trigger synchronization, and create aggregate feeds using natural language—even from a phone. The web dashboard is available for initial setup and supplementary tasks such as configuring credentials and copying RSS URLs.

> This project is not affiliated with, endorsed by, or partnered with Bilibili. Before deploying, read [Privacy & Security](#privacy--security), [Disclaimer](#disclaimer), and [License](#license).

## Features

- **Three source types:** Bilibili creators, favorites folders, and Watch Later. Each source gets its own private RSS feed.
- **Multi-part video handling:** Multi-part videos from creator and favorites sources are expanded into one episode per part. Multi-part videos in Watch Later are skipped entirely: they are neither downloaded nor added to RSS. If the same video is referenced by multiple sources, its audio file is shared.
- **Per-source episode retention:** Each source can retain the latest 10 episodes by default, all available episodes, or a custom number. Choose the limit when adding a source or change it later from its dashboard card. Episode descriptions include links to the original videos. Creator feeds are sorted by video publication time; favorites and Watch Later feeds are sorted by the time an item was added, so a newly added older video appears near the top.
- **Liquid-glass dashboard:** A responsive interface with translucent, frosted-glass cards and pill-shaped controls, usable on desktop and mobile. Navigation has four tabs—Overview, Sources, Aggregates, and Settings (a bottom dock on mobile); aggregates have their own tab.
- **Nightly or manual synchronization:** Muse dispatches a run every day at 23:30 China Standard Time (UTC+8) via the MCP `sync_all` tool; GitHub's own `schedule` trigger was removed after observed delays of many hours. You can also start a run from the dashboard or the GitHub Actions page. Adding a source does not automatically trigger synchronization. Self-hosters can call MCP `sync_all` from their own scheduler/agent, or trigger runs manually.
- **Podcast-friendly audio delivery:** Audio is stored in R2 and served with HTTP Range support, enabling seeking and resume playback in podcast apps.
- **Retention-aware fetching:** For a source retaining N episodes, the fetcher considers at most N+2 candidates after expanding multi-part videos. The extra 2 provide a failure buffer, and excess episodes are deleted during cleanup. Older candidates are not created as episodes or downloaded. With "all episodes" enabled, the fetcher paginates through the available list; downloads have a success quota of 150 episodes per run with round-robin fairness across sources (failures and skips do not consume the quota). Multi-part Watch Later items are always skipped, and episodes whose audio exceeds 100MB or that require charging/payment are not stored; the admin labels them as oversize or paid and they are not retried. Daily cleanup trims each source's associations to its candidate limit (except that "all episodes" sources are not trimmed by episode count; skipped multi-part Watch Later associations are still removed). Orphaned episodes and audio files with no source references are deleted.
- **Storage lifecycle and safeguards:** Audio copies are retained for 30 days from fetch time. After expiration, the audio copy is deleted while episode metadata remains. If total R2 usage exceeds 9 GB, the oldest audio copies by fetch time are deleted—including copies less than 30 days old—until usage falls below 8.5 GB. Deleting a source also deletes episodes and audio used only by that source; files shared by other sources are retained.
- **Private, revocable feed URLs:** RSS, audio, and cover URLs use a token unique to each source. Regenerating a source's token immediately invalidates its previous RSS URL.
- **Remote MCP Server (recommended management method):** Deploy a separate Worker on your own domain and connect an AI agent to check statistics, list sources and episode storage usage, add sources, change retention limits, pause/resume sources, trigger synchronization, and create, edit, or pause aggregate feeds. See [MCP Server (Recommended)](#mcp-server-recommended) for the tool list and security boundaries.
- **Aggregate RSS feeds:** Create multiple aggregates that mix several channels into one feed, with a custom name and your choice of channels. By default an aggregate includes all stored episodes from the selected channels, so its episode count is the sum of the selected channels' counts (an optional custom cap is available). Episodes are mixed by video publication time and titles carry a channel-name prefix. The cover is customizable: upload an image in the dashboard (stored in R2) or set an https image URL, including via `cover_url` when creating or editing through MCP; otherwise the default cover is used (1400×1400 recommended). Aggregates can be paused (RSS returns an empty feed, URL unchanged), resumed, or deleted without affecting channels or audio. Copy the link and subscribe right after creating one—no need to wait for a sync.
- **Web dashboard (supplementary):** Add, enable/disable, and delete sources; configure retention limits; inspect fetched, stored, pending-download, and storage-usage statistics per source and per episode; copy RSS URLs; and create, edit, pause, or delete aggregates with custom covers in the Aggregates tab.

## Architecture

```text
GitHub Actions (scripts/fetch.mjs; dispatched nightly at 23:30 by Muse, or manually triggered)
    |  Fetch Bilibili lists and audio (using your own login Cookie)
    v
Cloudflare Worker ingest endpoint (ADMIN_TOKEN authentication)
    |  Store metadata and stream audio into storage
    v
D1 (sources / episodes / sync records / RSS cache)   R2 (AAC audio)   KV (retention binding)
    |
    v
Cloudflare Worker (dashboard / private RSS / audio delivery)
    |------------------------------------------------------> Apple Podcasts and other podcast apps
    ^
    | Admin API (internal forwarding)
Separate MCP Worker (mcp/, MCP_TOKEN authentication) <----- AI agent (desktop / mobile)
```

**Why fetching runs outside the Worker:** In testing, Bilibili returned HTTP 412 to requests originating from Cloudflare Workers egress IPs, even when a valid login Cookie was supplied. The current architecture therefore performs fetching from GitHub Actions. The Worker handles ingestion, storage, RSS, and playback; it does not directly call Bilibili's fetching APIs.

**Why a custom domain is recommended:** The `*.workers.dev` domain is generally inaccessible from mainland China, which can prevent mobile podcast apps from retrieving RSS feeds and audio. Bind a subdomain you control to the Worker (for example, `pod.example.com`) and use it for the dashboard, RSS, and audio URLs. GitHub Actions can send ingestion requests to either the `workers.dev` address or your custom domain.

### Component responsibilities

| Component | Responsibility |
|---|---|
| GitHub Actions | Runs `scripts/fetch.mjs` when dispatched by an external scheduler or manually; fetches lists, downloads audio, and sends data to the Worker |
| Cloudflare Worker | Serves the static dashboard, management API, ingestion endpoint, RSS feeds, and audio/cover files |
| Separate MCP Worker (`mcp/`) | Remote MCP Server and AI-agent control endpoint; internally forwards requests to the Admin API |
| Cloudflare D1 | Stores sources, episode/audio metadata, sync records, RSS cache, and encrypted Bilibili Cookie data |
| Cloudflare R2 | Stores AAC audio files in the `bili2pod-audio` bucket |
| Cloudflare KV | Provides the `CACHE_KV` binding, which must be created and configured |

## Deployment

### Prerequisites

- A Cloudflare account with R2 enabled. **Enabling R2 requires adding a payment method**, even if your actual usage stays within the free tier. See [Pricing & Free Allowances](#pricing--free-allowances).
- A GitHub account and your own copy of this repository (fork it or clone and push it to your account) to run synchronization workflows.
- Node.js 20 or later.
- A domain you control that is already managed by Cloudflare, for binding custom domains to Workers. A custom domain may be omitted if you only use the service outside mainland China, but it is still recommended.
- A Bilibili account login Cookie containing `SESSDATA`. A Cookie is required for favorites folders and Watch Later.

### 1. Create Cloudflare resources

```bash
npm install

# Create the D1 database; put the returned database_id in wrangler.toml
npx wrangler d1 create bili2pod
npx wrangler d1 migrations apply bili2pod --remote

# Create the KV namespace; put the returned id in wrangler.toml
npx wrangler kv namespace create CACHE_KV

# Create the R2 bucket (the name must match bucket_name in wrangler.toml)
npx wrangler r2 bucket create bili2pod-audio
```

Edit `wrangler.toml`: replace `database_id` and the KV namespace `id` with the values created in your own Cloudflare account. Confirm that `STORAGE_MODE = "r2"` and that the `AUDIO` R2 binding points to your bucket. Do not reuse example IDs that may be present in the repository.

### 2. Configure Worker secrets

Set the following secrets with Wrangler only. Do not put them in source code, configuration files, or Git:

```bash
npx wrangler secret put ADMIN_TOKEN       # Dashboard login token; generate a long random value
npx wrangler secret put TOKEN_SECRET      # Separate long random value for deriving RSS tokens
npx wrangler secret put ENCRYPTION_KEY    # Base64-encoded 32-byte random key, e.g. output of openssl rand -base64 32
npx wrangler secret put OWNER_EMAIL       # Optional email for itunes:owner in RSS
```

| Secret | Purpose |
|---|---|
| `ADMIN_TOKEN` | Authenticates the dashboard and management API. Set the same value as GitHub Actions' `INGEST_TOKEN`. |
| `TOKEN_SECRET` | Derives each source's RSS/audio access token. Changing it invalidates all existing RSS URLs. |
| `ENCRYPTION_KEY` | AES-GCM key used to encrypt the Bilibili Cookie and GitHub Token stored in D1. If lost or changed, saved credentials cannot be decrypted and must be entered again. |
| `OWNER_EMAIL` | Optional email written to the RSS `itunes:owner` field. Apple Podcasts recommends providing one. |

There is also a non-secret variable, `PUBLIC_ORIGIN`, configured in `wrangler.toml`. It fixes the public domain used in RSS links; see the next step.

### 3. Deploy the Worker and configure a custom domain

The repository does not include generated binary cover assets. Generate the default cover and icons before deployment:

```bash
python3 scripts/make-cover.py   # Generates public/podcast-cover.jpg, favicon.jpg, apple-touch-icon.jpg
npx wrangler deploy
```

After deployment, first verify that the dashboard opens at `https://bili2pod.<your-subdomain>.workers.dev/`. Then bind a custom domain: in the Cloudflare dashboard, open the Worker and go to **Settings → Domains & Routes → Add Custom Domain**. Enter a domain or subdomain you control (for example, `podcast.example.com`) and follow the DNS setup instructions.

Set `PUBLIC_ORIGIN` in `wrangler.toml` to the same domain (for example, `https://podcast.example.com`) and deploy again. This ensures that RSS links—including audio, cover, and self links—use the custom domain. Use that domain consistently for the dashboard, RSS, and audio. You may keep the old domain during a transition, but new subscriptions should use RSS URLs generated from the new domain.

### 4. Configure GitHub Actions synchronization

The workflow is `.github/workflows/sync.yml`. It only supports `workflow_dispatch`; there is no GitHub `schedule` trigger (observed delays reached many hours). Muse dispatches it nightly at 23:30 China Standard Time via the MCP `sync_all` tool. Self-hosters can do the same from their own scheduler/agent, or trigger it manually.

After deploying to your own repository:

1. Edit `WORKER_BASE` in the workflow to point to your Worker, using either `https://bili2pod.<your-subdomain>.workers.dev` or your custom domain, such as `https://pod.example.com`.
2. In your repository, open **Settings → Secrets and variables → Actions** and add these secrets:

| Actions secret | Value |
|---|---|
| `BILI_COOKIE` | Your Bilibili login Cookie, including `SESSDATA` |
| `INGEST_TOKEN` | The same value as the Worker's `ADMIN_TOKEN` |

Keep the Cookie and token in GitHub Secrets. Never commit them to the repository or print them in logs. Forked repositories may have Actions disabled by default; enable the workflow from the **Actions** tab if necessary.

### 5. Verify the first run

Manually run the `bili2pod-sync` workflow from the repository's **Actions** page. Confirm that the run succeeds and that episodes and sync records appear in the dashboard. Then add an RSS feed to your podcast app.

For local development, copy `.dev.vars.example` to `.dev.vars`, fill in placeholder values, apply local D1 migrations, and start the development server:

```bash
npx wrangler d1 migrations apply bili2pod --local
npm run dev
```

The `.dev.vars` file is ignored by `.gitignore`. Do not commit real credentials.

## Usage

For everyday management, use the [MCP Server](#mcp-server-recommended) with an AI agent. The dashboard is mainly for initial setup and operations not exposed through MCP, such as deleting sources, regenerating RSS tokens, entering a Cookie or GitHub Token, and copying RSS URLs.

1. Open the dashboard at `https://pod.example.com/` and sign in with your `ADMIN_TOKEN`.
2. Add a source:
   - **Creator:** Enter the creator's UID or profile URL.
   - **Favorites folder:** Enter the numeric folder ID. To load and select your own folder list in the dashboard, first save your login Cookie in the dashboard's **Bilibili Cookie** section. Note that the dashboard Cookie and the GitHub Actions `BILI_COOKIE` are separate configurations. Actual fetching uses the Actions secret, so update both locations when the Cookie changes or rotates.
   - **Watch Later:** No input is required; add it directly.
3. Synchronize. Muse dispatches synchronization daily at 23:30 China Standard Time. Adding a source does not start a run, so manually trigger one for a new source or wait for the next nightly run.
   
   To trigger a run from the dashboard, use **Sync** or **Sync All Now**. This requires a fine-grained GitHub token saved in the dashboard's **GitHub Token (Sync Trigger)** card. Grant it access only to this repository, with **Actions: Read and write** permission. The token is encrypted in D1. If it has not been configured, the dashboard will ask you to configure it first. You can also start `bili2pod-sync` directly from the GitHub Actions page.
4. After synchronization, select **Copy RSS** on the source card.
5. In Apple Podcasts on iPhone, open **Library**, choose the option to add a show by URL, and paste the RSS URL. The process is similar in other RSS-compatible podcast apps.
6. Aggregate feed (optional): In the dashboard's **Aggregates** tab, select **Create Aggregate**, enter a name, choose channels, and keep the default episode count (all episodes, the sum of the selected channels) or set a custom cap. Upload a cover image or enter an https image URL. You can also ask an AI agent to create one through MCP. An aggregate mixes all stored episodes from the selected channels by publication time (the total is the sum of the selected channels' counts; the same episode appearing in multiple selected channels appears once per channel). Copy the link and subscribe right away. Pausing an aggregate makes its RSS return an empty feed; resuming restores the episodes with the same URL.

### Usage notes

- The number of episodes in RSS is controlled by each source's retention setting. By default, the feed contains the latest 10 episodes; "all episodes" includes all episodes that have been stored. Changes to the setting take effect in RSS immediately. The fetching range is adjusted during the next synchronization or daily cleanup. Episodes already downloaded by a podcast app are unaffected.
- Audio files are retained in R2 for 30 days from fetch time. Expired files, or files evicted when R2 usage exceeds 9 GB, are deleted (oldest first). If an episode remains within a source's candidate range, a later sync can fetch its audio again.
- The fetch range depends on the retention limit. A source retaining N episodes considers only the latest N+2 candidates; older items are not created as episodes or downloaded. "All episodes" paginates through the full list, but multi-part Watch Later items are still skipped.
- An RSS URL contains an access token and should be treated like a password. If you suspect it has been exposed, regenerate the token for that source in the dashboard and subscribe again using the new URL.
- If your Cookie expires (for example, after changing your password, logging out, or triggering account security checks), synchronization may fail. Update the GitHub Actions `BILI_COOKIE` secret—and the dashboard Cookie if one is saved—then rerun the workflow.

## Pricing & Free Allowances

Personal use will often fit within the free allowances of the services involved. However, **Cloudflare R2 requires a payment method to be added before it can be enabled**. This requirement applies even if your usage remains within the free allowance and your bill is zero. Without adding a payment method, you cannot create an R2 bucket, so this project's audio storage cannot be used.

The approximate allowances below reflect the information available when this README was written. Provider policies and prices may change; check the official Cloudflare and GitHub pricing pages for current details.

| Service | Approximate free allowance | What happens when exceeded |
|---|---|---|
| Cloudflare Workers | 100,000 requests per day | Requests over the free-plan limit are rejected until the next day |
| Cloudflare D1 | 5 GB storage, 5 million rows read/day, 100,000 rows written/day | Queries over the free-plan limit are rejected |
| Cloudflare KV | 1 GB storage, 100,000 reads/day, 1,000 writes/day | Operations over the free-plan limit fail |
| Cloudflare R2 | 10 GB-month storage, 1 million Class A operations/month, 10 million Class B operations/month; free egress | Pay-as-you-go pricing (storage is approximately USD 0.015/GB-month; operations are billed per million requests) |
| GitHub Actions | Free for public repositories; private repositories receive monthly included minutes depending on the account plan | Additional minutes may be billed or workflows may be paused, depending on the plan |

To reduce the risk of unexpected R2 charges, the application includes storage cleanup. When total R2 usage exceeds 9 GB (during daily cleanup or before a new audio upload), it deletes the oldest audio copies by fetch time—including files less than 30 days old—until usage is below 8.5 GB. If usage is still above 9 GB after eviction, new uploads are paused and an error is returned.

This is an application-level safeguard, **not** a hard spending limit enforced by Cloudflare. Monitor usage and billing in the Cloudflare dashboard and configure usage alerts if needed.

## Privacy & Security

- This is a single-user, self-hosted application. The dashboard has one `ADMIN_TOKEN`; there are no multiple users or role-based permissions. Do not share the dashboard URL or token.
- A Bilibili Cookie is an account login credential. On the Actions side, it is stored in GitHub Secrets. A Cookie saved through the dashboard is encrypted with AES-GCM before being stored in D1; it is not echoed back or written to RSS feeds or logs. Never commit a Cookie to Git, send it in chat, or post it publicly. If it may have been exposed, log out of Bilibili to invalidate the old Cookie, then update both configurations.
- Tokens in RSS, audio, and cover URLs are derived using `TOKEN_SECRET`. Anyone who obtains an RSS URL can listen to all episodes in that source. Treat the URL like a password and regenerate the source token if it is exposed.
- Store `ADMIN_TOKEN`, `TOKEN_SECRET`, and `ENCRYPTION_KEY` only as Cloudflare Worker secrets. Store `BILI_COOKIE` and `INGEST_TOKEN` only as GitHub Actions secrets. Rotate any credential that is exposed and update dependent configurations. For example, changing `ADMIN_TOKEN` also requires changing Actions' `INGEST_TOKEN`.
- Audio and metadata are stored in your own Cloudflare account. RSS feeds include a directive discouraging directory indexing, but this is not access control: anyone who knows a URL can still access it.
- Do not put real domain names, tokens, RSS URLs, Cookies, email addresses, or account IDs in a public repository, issue, or screenshot.

## MCP Server (Recommended)

MCP is the recommended way to manage Bili2Pod. Deploy the remote MCP Server once, connect an AI agent, and manage your service using natural language instead of opening the web dashboard.

The `mcp/` directory contains a separately deployed remote MCP Server. It runs as its own Cloudflare Worker and does not replace or modify the main Bili2Pod Worker. Any AI client that supports remote MCP over Streamable HTTP can connect, including supported mobile clients, so you can manage your service without a computer.

The MCP Worker forwards requests to the Admin API over HTTPS. The main Worker's `ADMIN_TOKEN` is stored only as a secret on the MCP Worker; the client authenticates with a separate `MCP_TOKEN` sent as a Bearer token.

### Available tools

- **Read-only:** `get_stats` (overview statistics), `list_sources` (sources and per-source storage usage; private RSS URLs are redacted), `list_episodes` (episodes and storage usage for a source), `list_sync_runs` (sync history), `cookie_status`, `gh_token_status`, `list_fav_folders` (favorites folders), `get_rss_url` (retrieve one source's private RSS URL), `list_aggregates` (aggregates; private URLs redacted), and `get_aggregate_rss_url` (retrieve one aggregate's private RSS URL).
- **Regular write operations:** `add_source` (add a source; does not trigger sync), `set_keep_limit` (change the retention limit), `pause_source` / `resume_source`, `sync_source` / `sync_all` (manually trigger synchronization; protected by a 10-minute cooldown to prevent repeated triggering), `create_aggregate` / `update_aggregate` (create or edit an aggregate, optionally with an https `cover_url`), `pause_aggregate` / `resume_aggregate`, and `delete_aggregate` (requires `confirm: true`; deletes only the aggregate itself).
- **Not exposed through MCP:** deleting sources, regenerating RSS tokens, and immediate cleanup. Writing or updating the Bilibili Cookie and GitHub Token is also not exposed. The ingestion endpoint is never exposed. Use the web dashboard for these operations. Uploading an aggregate cover image is also done in the dashboard.

### Deploy the MCP Worker

The main Bili2Pod Worker must already be deployed.

```bash
cd mcp

# Edit wrangler.toml and set the Admin API URL to your own domain,
# for example https://podcast.example.com
npx wrangler deploy

npx wrangler secret put ADMIN_TOKEN   # Same value as the main Worker's ADMIN_TOKEN
npx wrangler secret put MCP_TOKEN     # Generate a separate long random value, e.g. openssl rand -base64 32
```

Then bind a subdomain to this Worker (for example, `mcp.podcast.example.com`). In the Cloudflare dashboard, open the MCP Worker and go to **Settings → Domains & Routes → Add Custom Domain**.

Put `MCP_TOKEN` only in your MCP client configuration, never in source code or Git. If it is exposed, rotate it with `wrangler secret put MCP_TOKEN`.

### Client configuration and usage

Replace the domain and token with your own values:

```json
{
  "mcpServers": {
    "bili2pod": {
      "url": "https://mcp.podcast.example.com/mcp",
      "headers": { "Authorization": "Bearer <MCP_TOKEN>" }
    }
  }
}
```

Once connected, the agent can discover the available tools and their descriptions. You can then use natural-language requests such as:

- "Check the status of Bili2Pod."
- "Add this Bilibili creator as a source and keep 20 episodes."
- "Synchronize all sources."
- "Combine these three channels into an aggregate feed called Commute Picks."

Anyone with your `MCP_TOKEN` can add sources and trigger synchronization. Only configure it in AI agents you control; do not share it.

An agent does not need to wait for a synchronization Action to finish, since a run may take some time. Once the Action has been submitted, it can return the RSS subscription URL. Episodes will continue to be downloaded and stored in the background.

## Troubleshooting

- **Synchronization fails or a workflow reports an error:** Check the GitHub Actions run log and the error shown on the source card in the dashboard. Bilibili risk-control errors such as `-352`, `-799`, or `412` may succeed after waiting and retrying manually. If the Cookie has expired, update `BILI_COOKIE` and rerun the workflow. A failure on one source does not affect other sources, and failed runs do not clear existing data.
- **The dashboard or RSS cannot be opened from mainland China:** Make sure a custom domain is bound to the Worker and access it through that domain instead of the `workers.dev` address.
- **Apple Podcasts cannot add the feed or does not refresh:** Check that the RSS URL is complete, its token has not been regenerated, and the latest synchronization succeeded. The number of episodes in the feed follows the source's retention setting; older episodes disappearing can be expected.
- **An episode cannot be played:** Its audio may have been deleted after 30 days, or the previous sync may not have stored it successfully. Check the episode status in the dashboard. A later synchronization may fetch it again.
- **New episodes are not being stored:** Check R2 usage and synchronization logs for storage eviction or HTTP 507 errors. Also check whether the episode is outside the source's retention limit plus the 2-candidate buffer, or labeled oversize (>100MB) / paid, which are intentionally not stored. "All episodes" has no candidate-count limit; each run has a success quota of 150 downloads. Confirm that you have manually triggered synchronization or are waiting for the nightly 23:30 dispatch.

## Development & Testing

```bash
npm test           # Unit tests using node:test
npm run typecheck  # TypeScript type checking (tsc --noEmit)
```

## Disclaimer

- This project is an independently developed tool for personal learning and use. It has no affiliation with, authorization from, or partnership with Bilibili. Names and trademarks mentioned in this README belong to their respective owners.
- Copyright in audio and program content obtained through this tool remains with the original creators and other relevant rights holders. This project provides technical functionality only and grants no rights to any content. Do not redistribute, publicly broadcast, or use downloaded content commercially.
- This tool relies on unofficial interfaces. API fields, risk-control policies, and availability may change at any time, and some or all features may stop working. Continued availability is not guaranteed.
- Automating access with your own account Cookie may violate the platform's Terms of Service and may result in account restrictions, suspension, or other consequences. You are solely responsible for deciding whether and how to use the tool and for all resulting risks and liabilities.
- This software is provided "as is", without warranties of any kind, express or implied. The author is not liable for damages arising from its use (see Sections 15 and 16 of GPL-3.0 in the LICENSE file).

## License

This project is licensed under the [GNU General Public License v3.0](LICENSE) (SPDX: `GPL-3.0-only`).

In brief:

- You may use, copy, modify, and distribute this software, including for commercial purposes.
- If you distribute this software or derivative works (including modified versions), you must license them under GPL-3.0, make the corresponding source code available to recipients, and retain copyright and license notices.
- You may not make this software or derivative works proprietary or impose restrictions that conflict with GPL-3.0.

This is a plain-language summary, not legal advice. The full [LICENSE](LICENSE) governs your rights and obligations.
